import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as guard from "../../lib/order-guard";
import * as cardId from "../../lib/laonpay/card-id";
import * as billing from "../../lib/billing";
import * as policy from "../../lib/laonpay/billing-policy";
import * as commercePolicy from "../../lib/commerce/policy";
import { canFulfilOrder } from "../../lib/commerce/policy";
import type { CardOrderRequest, CardOrderResult } from "../../lib/laonpay/card-client";
import type { CheckoutInput } from "../../app/checkout/actions";

const nativeRequire = createRequire(import.meta.url);
function script(file: string) {
  return ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}
const cardSource = script("lib/laonpay/card-order.ts");
const checkoutSource = script("app/checkout/actions.ts");
const actionsSource = script("app/order/actions.ts");
const shipmentSource = script("lib/commerce/mutations.ts");
const input: CheckoutInput = {
  method: "card", items: [{ productId: "shirt", qty: 1, size: "M" }], idempotencyKey: "a".repeat(64),
  receiverName: "격리", receiverPhone: "synthetic", address: "격리주소",
};
const now = new Date();
const sellerUrl = "https://pay.laonpay.com/pay/synthetic-only";
const attempt = "ab000000-0000-4000-a000-000000000001";
const noOrder = { ok: false, outcome: "REJECTED", httpStatus: 404, errorCode: "CARD_ORDER_NOT_FOUND" };
const evidence = { paymentId: "reference_000001", approvalNo: "12345678", cardName: "격리카드", paidAt: now.toISOString() };

function harness() {
  const order = {
    id: "lh00000000-0000-4000-a000-000000000001", moid: "LP001", userId: "buyer_001", totalAmount: 1000,
    status: "PENDING", createdAt: now, updatedAt: now, approvalNo: guard.LAONPAY_CARD_PROCESSING_MARKER as string | null,
    pgTrno: null as string | null, paidAt: null as Date | null, receiverName: input.receiverName,
    receiverPhone: input.receiverPhone, address: input.address,
    items: [{ productId: "shirt", qty: 1, size: "M", price: 1000, name: "가나다\n" + "의류".repeat(24) }],
  };
  const calls: CardOrderRequest[] = [];
  const state = {
    exists: true, enabled: true, configured: true, posts: 0, gets: 0, writes: 0, kspays: 0,
    remote: { status: "READY", checkoutUrl: sellerUrl } as Partial<CardOrderResult>,
    postError: null as null | object, getError: null as null | object,
    admin: true, shipments: 0, events: 0, inTransaction: false, queriedInTransaction: false,
    onAuth: undefined as ((target?: string) => void) | undefined,
    onGet: undefined as (() => void) | undefined, onPost: undefined as (() => void) | undefined,
    onOrderLock: undefined as (() => void) | undefined,
    offered: attempt as string | null, inspections: 0, resumes: [] as string[],
    inspectError: false, resumeError: false,
    onInspect: undefined as (() => void) | undefined, onResume: undefined as (() => void) | undefined,
  };
  const result = () => ({ ok: true, data: {
    orderId: order.id, amount: 1000, paymentId: null, approvalNo: null, paidAt: null,
    checkoutUrl: null, cardName: null, ...state.remote,
  } });
  const client = {
    isLaonpayCardEnabled: () => state.enabled,
    isLaonpayCardConfigured: () => state.configured && state.enabled,
    getCardOrder: async () => {
      state.gets++;
      if (state.inTransaction) state.queriedInTransaction = true;
      state.onGet?.();
      return state.getError ?? result();
    },
    createCardOrder: async (request: CardOrderRequest) => {
      state.posts++;
      calls.push(request);
      state.onPost?.();
      return state.postError ?? result();
    },
    getCardResume: async (request: CardOrderRequest) => {
      state.inspections++;
      if (state.inTransaction) state.queriedInTransaction = true;
      state.onInspect?.();
      return state.inspectError ? noOrder : { ok: true, data: {
        orderId: request.orderId, amount: request.amount, expiresAt: request.expiresAt,
        status: state.offered ? "RESUMABLE" : "BLOCKED", attemptId: state.offered, nextCheckAt: null,
      } };
    },
    resumeCardOrder: async (_request: CardOrderRequest, attemptId: string) => {
      state.resumes.push(attemptId);
      if (state.inTransaction) state.queriedInTransaction = true;
      state.onResume?.();
      if (state.resumeError) return { ok: false, outcome: "UNKNOWN" };
      return { ok: true, data: { ...result().data, status: "READY", checkoutUrl: sellerUrl } };
    },
  };
  let shipment: { id: string; carrier: string; trackingNumber: string; status: string } | null = null;
  const shopOrder = {
    async findFirst({ where }: { where: { id: string; userId: string } }) {
      return state.exists && where.id === order.id && where.userId === order.userId ? { ...order } : null;
    },
    async findUnique({ where }: { where: { moid?: string; id?: string } }) {
      return state.exists && (where.moid === order.moid || where.id === order.id) ? { ...order, shipment } : null;
    },
    async findMany() {
      return state.exists && order.status === "PENDING" ? [{ ...order }] : [];
    },
    async create({ data }: { data: Record<string, unknown> }) {
      assert.equal(state.exists, false);
      state.exists = true;
      Object.assign(order, { ...data, items: order.items });
      return { ...order };
    },
    async update({ data }: { data: object }) {
      state.writes++;
      Object.assign(order, data);
      return { ...order };
    },
    async updateMany({ where, data }: { where: Partial<typeof order>; data: object }) {
      if (order.status !== where.status || order.id !== where.id || order.userId !== where.userId) return { count: 0 };
      state.writes++;
      Object.assign(order, data);
      return { count: 1 };
    },
  };
  const shopUser = {
    async findFirst({ where }: { where: { id: string; role: string; deletedAt: null } }) {
      return state.admin && where.id === "admin_001" && where.role === "ADMIN" && where.deletedAt === null
        ? { id: where.id } : null;
    },
  };
  const tx = {
    shopOrder, shopUser,
    async $queryRaw({ text, args }: { text: string; args: unknown[] }) {
      if (text.includes('FROM "ShopUser"')) {
        assert.match(text, /FOR SHARE/);
        return state.admin && args[0] === "admin_001" ? [{ id: args[0] }] : [];
      }
      state.onOrderLock?.();
      return [];
    },
    shopShipment: {
      async create({ data }: { data: { orderId: string; userId: string; carrier: string; trackingNumber: string } }) {
        assert.equal(data.orderId, order.id);
        assert.equal(data.userId, order.userId);
        state.shipments++;
        shipment = { ...data, id: "shipment_001", status: "SHIPPED" };
        return shipment;
      },
    },
    shopShipmentEvent: { async create() { state.events++; } },
  };
  let lock = Promise.resolve();
  const prisma = { shopOrder, shopUser, async $transaction<T>(fn: (t: typeof tx) => Promise<T>) {
    const prior = lock;
    let release!: () => void;
    lock = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    state.inTransaction = true;
    try { return await fn(tx); } finally { state.inTransaction = false; release(); }
  } };
  const modules: Record<string, unknown> = {
    "@/lib/db": { prisma, Prisma: { sql: (parts: TemplateStringsArray, ...args: unknown[]) => ({ text: parts.join("?"), args }) } },
    "./policy": commercePolicy, "./queries": { getCommerceReadiness: async () => ({ ready: true }) },
    "@/lib/auth": { requireShopUser: async (target?: string) => {
      state.onAuth?.(target);
      return { id: "buyer_001", email: "isolated@example.test" };
    } },
    "@/lib/kspay": { getPgProvider: () => { state.kspays++; throw new Error("unexpected KSPAY"); } },
    "@/lib/kspay/webfep": { isKspayRestLiveEnabled: () => false },
    "@/lib/kspay/result-token": {}, "@/lib/format": {}, "@/lib/billing": billing,
    "@/lib/manual-payment-demo": { resolveManualPaymentMode: () => "disabled" },
    "@/lib/laonpay/billing-client": {}, "@/lib/laonpay/billing-policy": policy, "./billing-policy": policy,
    "@/lib/laonpay/card-client": client, "./card-client": client, "./card-id": cardId,
    "@/lib/order-guard": {
      ...guard, acquireTransactionLock: async () => undefined,
      lockAndValidateInventory: async () => ({ ok: true, total: 1000, items: order.items }),
    },
    "next/cache": { revalidatePath: () => undefined }, "next/navigation": {},
  };
  function load<T>(source: string): T {
    const exports = {};
    runInNewContext(source, {
      exports, Buffer, Date,
      require: (name: string) => name in modules ? modules[name] : nativeRequire(name),
    });
    return exports as T;
  }
  const cards = load<typeof import("../../lib/laonpay/card-order")>(cardSource);
  modules["@/lib/laonpay/card-order"] = cards;
  const checkout = load<typeof import("../../app/checkout/actions")>(checkoutSource);
  const actions = load<typeof import("../../app/order/actions")>(actionsSource);
  const { recordShipment } = load<typeof import("../../lib/commerce/mutations")>(shipmentSource);
  const ship = (actor = "admin_001") => recordShipment(actor, {
    orderId: order.id, carrier: "CJ", trackingNumber: "111122223333",
  });
  return { order, state, calls, cards, checkout, actions, ship, sync: () => cards.syncCardOrder(order.id, "buyer_001") };
}

test("결제 재개·조회 도중 세션이 끝나면 원주문 조회 주소만 로그인으로 전달한다", async () => {
  const h = harness();
  const targets: string[] = [];
  h.state.onAuth = (target) => { targets.push(target ?? ""); throw new Error("RELOGIN"); };
  await assert.rejects(h.actions.refreshCardOrderFormAction(h.order.id), /RELOGIN/);
  await assert.rejects(h.actions.continueCardOrderFormAction(h.order.id), /RELOGIN/);
  await assert.rejects(h.actions.inspectCardOrderAction(h.order.id), /RELOGIN/);
  await assert.rejects(h.actions.resumeCardOrderAction(h.order.id, attempt), /RELOGIN/);
  assert.deepEqual(targets, Array(4).fill(`/order/${h.order.id}?laonpay=1`));
  assert.equal(h.state.gets + h.state.posts + h.state.writes + h.state.kspays, 0);
});

test("원주문 조회는 결제창을 교체하지 않고 명시 클릭만 조회했던 시도로 재개한다", async () => {
  const h = harness();
  h.state.remote = { status: "PENDING" };
  const { id } = h.order;
  await h.sync();
  assert.equal(h.state.inspections, 0);
  const info = await h.actions.inspectCardOrderAction(id);
  assert.equal(info.path, `/order/${id}?cardRefresh=PENDING`);
  assert.equal(info.attemptId, attempt);
  assert.equal(h.state.resumes.length, 0);
  assert.equal(await h.actions.resumeCardOrderAction(id, info.attemptId), sellerUrl);
  assert.deepEqual(h.state.resumes, [attempt]);
  assert.equal(h.state.inspections, 2);
  assert.equal(h.state.queriedInTransaction, false);
  assert.equal(h.state.writes + h.state.posts + h.state.kspays, 0);
  assert.equal(h.order.approvalNo, guard.LAONPAY_CARD_PROCESSING_MARKER);
});

test("구버전·차단·다른 탭의 시도·404·변조·타인은 재개나 기존 링크로 우회하지 않는다", async () => {
  for (const reason of ["legacy", "blocked", "changed", "invalid", "other", "missing", "ready", "disabled", "amount", "paid"]) {
    const h = harness();
    h.state.remote = { status: "PENDING" };
    if (reason === "legacy") h.state.inspectError = true;
    if (reason === "blocked") h.state.offered = null;
    if (reason === "changed") h.state.offered = attempt.replace(/1$/, "2");
    if (reason === "missing") h.state.getError = noOrder;
    if (reason === "ready") h.state.remote = { status: "READY", checkoutUrl: sellerUrl };
    if (reason === "disabled") h.state.enabled = false;
    if (reason === "amount") h.state.remote.amount = 999;
    if (reason === "paid") h.state.onInspect = () => {
      Object.assign(h.order, { status: "PAID", paidAt: now, pgTrno: evidence.paymentId });
      h.state.offered = null;
    };
    const path = await h.cards.resumeCardCheckout(h.order.id, reason === "other" ? "other" : h.order.userId,
      reason === "invalid" ? attempt.toUpperCase() : attempt);
    assert.match(path, /^\/order\/.+\?cardRefresh=(PENDING|UNKNOWN)$/);
    if (reason === "paid") assert.match(path, /UNKNOWN$/);
    assert.equal(h.state.inspections, ["legacy", "blocked", "changed", "paid"].includes(reason) ? 1 : 0);
    assert.equal(h.state.resumes.length + h.state.posts + h.state.writes + h.state.kspays, 0);
  }
});

test("재개 POST의 결과가 불명확하면 v1만 다시 대조하고 승인·취소를 우선한다", async () => {
  for (const status of ["PAID", "CANCELED", "PENDING", "READY", "UNKNOWN"] as const) {
    const h = harness();
    h.state.remote = { status: "PENDING" };
    h.state.resumeError = true;
    h.state.onResume = () => {
      if (status === "UNKNOWN") h.state.getError = noOrder;
      else if (status === "READY") h.state.remote = { status, checkoutUrl: sellerUrl };
      else if (status !== "PENDING") h.state.remote = { status, ...evidence };
    };
    const path = await h.actions.resumeCardOrderAction(h.order.id, attempt);
    assert.ok(path.startsWith(`/order/${h.order.id}?cardRefresh=`));
    assert.doesNotMatch(path, /READY|NOT_CREATED/);
    assert.equal(h.state.gets, 2);
    assert.deepEqual(h.state.resumes, [attempt]);
    assert.equal(h.state.posts + h.state.kspays, 0);
    const settled = status === "PAID" || status === "CANCELED";
    assert.equal(h.order.status, settled ? status : "PENDING");
    assert.equal(h.order.approvalNo, settled ? evidence.approvalNo : guard.LAONPAY_CARD_PROCESSING_MARKER);
  }
});

test("재개 조회와 클릭·응답 사이에 기한이 지나면 링크를 열거나 시간을 연장하지 않는다", async (t) => {
  const expires = now.getTime() + 30 * 60_000;
  const clock = t.mock.method(Date, "now", () => expires);
  for (const point of ["before", "inspect", "resume"]) {
    const h = harness();
    h.state.remote = { status: "PENDING" };
    clock.mock.mockImplementation(() => point === "before" ? expires : expires - 1);
    const expire = () => clock.mock.mockImplementation(() => expires);
    if (point === "inspect") h.state.onInspect = expire;
    if (point === "resume") h.state.onResume = expire;
    assert.match(await h.actions.resumeCardOrderAction(h.order.id, attempt), /cardRefresh=UNKNOWN$/);
    assert.equal(h.state.resumes.length, point === "resume" ? 1 : 0);
    assert.equal(h.state.inspections, point === "before" ? 0 : 1);
    assert.equal(h.state.writes + h.state.posts, 0);
    assert.equal(h.order.createdAt, now);
  }
});

test("복귀 조회는 준비된 결제도 기존 주문으로만 보내며 결제창을 열거나 새로 만들지 않는다", async () => {
  const h = harness();
  assert.equal(await h.actions.refreshCardOrderAction(h.order.id), `/order/${h.order.id}?cardRefresh=READY`);
  assert.equal(h.state.gets, 1);
  assert.equal(h.state.posts + h.state.kspays, 0);
  h.state.getError = noOrder;
  assert.equal(await h.actions.refreshCardOrderAction(h.order.id), `/order/${h.order.id}?cardRefresh=NOT_CREATED`);
  assert.equal(h.state.posts + h.state.kspays, 0);
  assert.equal(h.order.status, "PENDING");
});

test("신규 카드만 서버 금액·주문 생성시각 기준 일회용 링크를 쓰고, 같은 주문 재진입은 조회로 회수", async () => {
  const h = harness();
  h.state.exists = false;
  const res = await h.checkout.createOrderAction(input);
  assert.ok(res.ok && "redirect" in res);
  assert.equal(res.redirect, sellerUrl);
  assert.equal(res.cardOrderId, h.order.id);
  assert.ok(guard.isLaonpayCardOrder(h.order.id));
  assert.equal(h.calls[0].amount, 1000);
  assert.equal(Date.parse(h.calls[0].expiresAt), now.getTime() + 30 * 60_000);
  assert.ok(Buffer.byteLength(h.calls[0].goodsName) <= 100);
  assert.doesNotMatch(h.calls[0].goodsName, /\n|�/u);
  assert.equal((await h.checkout.createOrderAction(input)).ok, true);
  assert.equal(h.state.posts, 1);
  assert.equal(h.state.gets, 1);
  assert.equal(h.state.kspays, 0);
});

test("다른 수단·nonce와 KSPAY 재개를 막되 별도 장바구니까지 막지 않는다", async () => {
  const h = harness();
  const other = await h.checkout.createOrderAction({ ...input, method: "bank" });
  assert.ok(!other.ok && other.recoveryOrderId === h.order.id);
  assert.equal(h.cards.matchesCardCart(h.order.items, [{ productId: "shirt", qty: 1, size: "L" }]), false);
  assert.equal((await h.actions.retryPaymentAction({ orderId: h.order.id, method: "card" })).ok, false);
  assert.equal(h.state.kspays + h.state.writes + h.state.posts, 0);
  assert.equal(guard.shouldStartKspayApproval("PENDING", h.order.approvalNo, true, false), false);
  assert.equal(canFulfilOrder({ ...h.order, status: "PAID", paidAt: now }), false);
});

test("서명 키 미준비와 타인 주문·변조 ID는 새 링크와 대체 PG를 모두 차단", async () => {
  const h = harness();
  h.state.configured = false;
  assert.equal((await h.checkout.createOrderAction(input)).ok, false);
  assert.equal((await h.cards.syncCardOrder(h.order.id, "different")).status, "UNKNOWN");
  assert.equal((await h.cards.syncCardOrder("../unknown", h.order.userId)).status, "UNKNOWN");
  assert.equal(h.state.gets + h.state.posts + h.state.kspays, 0);
});

test("승인 대기·타임아웃·잘못된 원거래는 결제 재개와 원장 변경을 차단", async () => {
  const h = harness();
  for (const remote of [
    { status: "PENDING" }, { status: "PAID", ...evidence, amount: 999 },
    { status: "PAID", ...evidence, orderId: "different" }, { status: "PAID", ...evidence, approvalNo: null },
    { status: "PAID", ...evidence, paymentId: null }, { status: "PAID", ...evidence, paidAt: "invalid" },
  ] as Partial<CardOrderResult>[]) {
    h.state.remote = remote;
    const dest = await h.cards.cardCheckoutDestination(h.order.id, h.order.userId, "CONTINUE");
    assert.match(dest, /^\/order\/.+\?cardRefresh=(PENDING|UNKNOWN)$/);
  }
  h.state.getError = { ok: false, outcome: "UNKNOWN" };
  assert.equal((await h.sync()).status, "UNKNOWN");
  h.state.getError = null;
  h.order.items[0].price = 500;
  assert.equal((await h.sync()).status, "UNKNOWN");
  assert.equal(h.order.status, "PENDING");
  assert.equal(h.state.posts + h.state.writes, 0);
});

test("비활성화 후 승인 조회 중복도 한 번만 반영하고 취소 접수는 같은 거래 전액취소와만 대조", async () => {
  const h = harness();
  h.state.enabled = false;
  h.state.remote = { status: "PAID", ...evidence };
  const paid = await Promise.all([h.sync(), h.sync()]);
  assert.equal(paid.filter((value) => value.newlyPaid).length, 1);
  assert.equal(h.order.status, "PAID");
  assert.equal(h.order.pgTrno, evidence.paymentId);
  assert.equal((await h.actions.requestCancelAction({ orderId: h.order.id })).ok, true);
  assert.equal(h.order.status, "CANCEL_REQUESTED");
  await h.sync();
  assert.equal(h.order.status, "CANCEL_REQUESTED");
  h.state.remote = { status: "CANCELED", ...evidence, paymentId: "different" };
  assert.equal((await h.sync()).status, "UNKNOWN");
  h.state.remote = { status: "CANCELED", ...evidence };
  await Promise.all([h.sync(), h.sync()]);
  assert.equal(h.order.status, "CANCELED");
  assert.equal(h.state.writes, 3);
  assert.equal(h.state.posts, 0);
});

test("생성 미전달은 조회만으로 재개하지 않고, 사용자 재개 시에만 동일 주문으로 연결", async () => {
  const h = harness();
  h.state.getError = noOrder;
  assert.equal((await h.sync()).status, "NOT_CREATED");
  assert.equal(h.state.posts, 0);
  assert.equal(await h.cards.cardCheckoutDestination(h.order.id, h.order.userId, "CONTINUE"), sellerUrl);
  assert.equal(h.state.posts, 1);
  assert.equal(h.calls[0].orderId, h.order.id);
});

test("단순 만료나 404로 예약을 풀지 않고 원격 생성 잠금 안에서의 만료 확인만 종료", async () => {
  const h = harness();
  h.order.createdAt = new Date(Date.now() - 31 * 60_000);
  h.state.getError = noOrder;
  assert.equal((await h.sync()).status, "UNKNOWN");
  assert.equal(h.state.posts, 0);
  h.order.createdAt = new Date(Date.now() - 36 * 60_000);
  h.state.postError = { ok: false, outcome: "UNKNOWN" };
  assert.equal((await h.sync()).status, "UNKNOWN");
  assert.equal(h.order.status, "PENDING");
  h.state.postError = { ok: false, outcome: "REJECTED", httpStatus: 409, errorCode: "CARD_ORDER_EXPIRED" };
  assert.equal((await h.sync()).status, "FAILED");
  assert.equal(h.order.approvalNo, null);
  assert.equal(h.state.writes, 1);
});

test("조회 중 만료되거나 만료 전 생성이 늦게 거절돼도 예약을 해제하지 않는다", async (t) => {
  const expires = now.getTime() + 30 * 60_000;
  const clock = t.mock.method(Date, "now", () => expires - 1);
  for (const boundary of ["get", "post", "create"]) {
    const h = harness();
    clock.mock.mockImplementation(() => expires - 1);
    const advance = () => clock.mock.mockImplementation(() => expires + 1);
    h.state.getError = noOrder;
    h.state.postError = { ok: false, outcome: "REJECTED", httpStatus: 409, errorCode: "CARD_ORDER_EXPIRED" };
    if (boundary === "get") h.state.onGet = advance;
    else h.state.onPost = advance;
    const mode = boundary === "create" ? "CREATE" : "CONTINUE";
    const path = await h.cards.cardCheckoutDestination(h.order.id, h.order.userId, mode);
    assert.equal(path, `/order/${h.order.id}?cardRefresh=UNKNOWN`);
    assert.equal(h.state.posts, boundary === "get" ? 0 : 1);
    assert.equal(h.state.writes, 0);
    assert.equal(h.order.approvalNo, guard.LAONPAY_CARD_PROCESSING_MARKER);
  }
});

test("준비 조회 뒤 승인 대기·만료·취소 또는 다른 구매자의 주문이면 이전 버튼으로 열지 않는다", async () => {
  for (const change of ["pending", "expired", "canceled", "other", "disabled"]) {
    const h = harness();
    assert.equal((await h.sync()).status, "READY");
    if (change === "pending") h.state.remote = { status: "PENDING" };
    if (change === "expired") h.order.createdAt = new Date(Date.now() - 31 * 60_000);
    if (change === "canceled") h.state.onGet = () => { h.order.status = "CANCELED"; };
    if (change === "disabled") h.state.enabled = false;
    const actor = change === "other" ? "other_user" : h.order.userId;
    const path = await h.cards.cardCheckoutDestination(h.order.id, actor, "CONTINUE");
    assert.match(path, /^\/order\/.+\?cardRefresh=(PENDING|UNKNOWN|CANCELED)$/);
    assert.equal(h.state.posts + h.state.writes + h.state.kspays, 0);
    assert.equal(h.state.gets, change === "other" ? 1 : 2);
  }
});

test("링크 유실 응답보다 승인이 먼저 반영되면 원주문 생성도 재전송하지 않는다", async () => {
  const h = harness();
  h.state.getError = noOrder;
  h.state.onGet = () => {
    Object.assign(h.order, { status: "PAID", paidAt: now, pgTrno: evidence.paymentId, approvalNo: evidence.approvalNo });
  };
  const path = await h.cards.cardCheckoutDestination(h.order.id, h.order.userId, "CONTINUE");
  assert.equal(path, `/order/${h.order.id}?cardRefresh=UNKNOWN`);
  assert.equal(h.state.posts + h.state.writes, 0);
  assert.equal(h.order.status, "PAID");
});

test("유료 상품과 0원 상품을 함께 담아도 원금으로 조회하며 음수나 잘못된 수량은 전송하지 않는다", async () => {
  const h = harness();
  const gift = { ...h.order.items[0], productId: "gift", name: "증정품", price: 0 };
  h.order.items.push(gift);
  assert.equal((await h.sync()).status, "READY");
  gift.qty = 0;
  assert.equal((await h.sync()).status, "UNKNOWN");
  gift.qty = 1;
  gift.price = -1;
  h.order.items[0].price = 1001;
  assert.equal((await h.sync()).status, "UNKNOWN");
  assert.equal(h.state.gets, 1);
  assert.equal(h.state.posts, 0);
});

function paidShipment() {
  const h = harness();
  Object.assign(h.order, { status: "PAID", paidAt: now, pgTrno: evidence.paymentId, approvalNo: evidence.approvalNo });
  h.state.remote = { status: "PAID", ...evidence };
  return h;
}

test("홀빅 최초 송장만 트랜잭션 밖에서 구매자 원승인을 조회하고 동일 송장을 중복 저장하지 않는다", async () => {
  const h = paidShipment();
  h.state.enabled = false;
  assert.equal((await h.ship()).status, "success");
  assert.equal((await h.ship()).status, "success");
  assert.equal(h.state.gets, 1);
  assert.equal(h.state.queriedInTransaction, false);
  assert.equal(h.state.posts + h.state.writes, 0);
  assert.equal(h.state.shipments, 1);
  assert.equal(h.state.events, 1);
});

test("구매자·미결제·취소 접수 주문은 송장 등록으로 파트너 조회나 생성을 시작하지 않는다", async () => {
  const h = paidShipment();
  assert.equal((await h.ship(h.order.userId)).status, "error");
  h.order.status = "CANCEL_REQUESTED";
  assert.equal((await h.ship()).status, "error");
  const pending = harness();
  pending.order.createdAt = new Date(Date.now() - 36 * 60_000);
  pending.state.getError = noOrder;
  assert.equal((await pending.ship()).status, "error");
  for (const { state } of [h, pending]) {
    assert.equal(state.gets + state.posts + state.shipments + state.events, 0);
  }
});

test("라온페이에서 먼저 전액 취소한 주문은 취소 대사만 저장하고 출고를 거절한다", async () => {
  const h = paidShipment();
  h.state.remote = { status: "CANCELED", ...evidence };
  assert.equal((await h.ship()).status, "error");
  assert.equal(h.order.status, "CANCELED");
  assert.equal(h.state.writes, 1);
  assert.equal(h.state.gets, 1);
  assert.equal(h.state.posts + h.state.shipments + h.state.events, 0);
});

test("승인 불일치·미확정·무응답·원격 주문 없음은 송장과 원장을 그대로 둔다", async () => {
  for (const remote of [
    { status: "PENDING" }, { status: "PAID", ...evidence, orderId: "other" },
    { status: "PAID", ...evidence, amount: 1001 }, { status: "PAID", ...evidence, approvalNo: "87654321" },
    { status: "CANCELED", ...evidence, paymentId: "other_payment" },
    { status: "PAID", ...evidence, paidAt: new Date(now.getTime() + 1000).toISOString() },
  ] as Partial<CardOrderResult>[]) {
    const h = paidShipment();
    h.state.remote = remote;
    assert.equal((await h.ship()).status, "error");
    assert.equal(h.state.gets, 1);
    assert.equal(h.state.writes + h.state.posts + h.state.shipments + h.state.events, 0);
  }
  for (const failure of [noOrder, { ok: false, outcome: "UNKNOWN" }]) {
    const h = paidShipment();
    h.state.getError = failure;
    assert.equal((await h.ship()).status, "error");
    assert.equal(h.state.gets, 1);
    assert.equal(h.state.writes + h.state.posts + h.state.shipments + h.state.events, 0);
  }
});

test("조회 중 관리자 권한 철회나 발송 잠금 전 취소·구매자·원승인 변경은 발송을 차단한다", async () => {
  const revoked = paidShipment();
  revoked.state.onGet = () => { revoked.state.admin = false; };
  assert.equal((await revoked.ship()).status, "error");
  assert.equal(revoked.state.gets, 1);
  assert.equal(revoked.state.shipments + revoked.state.events, 0);
  const revokedOnLock = paidShipment();
  revokedOnLock.state.onOrderLock = () => { revokedOnLock.state.admin = false; };
  assert.equal((await revokedOnLock.ship()).status, "error");
  assert.equal(revokedOnLock.state.shipments + revokedOnLock.state.events, 0);
  for (const change of [
    { status: "CANCEL_REQUESTED" }, { userId: "other_buyer" }, { pgTrno: "other_payment" },
    { totalAmount: 2000 }, { updatedAt: new Date(now.getTime() + 1000) },
  ]) {
    const h = paidShipment();
    h.state.onOrderLock = () => { Object.assign(h.order, change); };
    assert.equal((await h.ship()).status, "error");
    assert.equal(h.state.gets, 1);
    assert.equal(h.state.writes + h.state.posts + h.state.shipments + h.state.events, 0);
  }
});

test("기존 KSPAY와 등록카드 송장은 일반 카드 조회와 무관하다", async () => {
  for (const cardName of ["격리카드", billing.createLaonpayBillingOrderCardName("격리카드")]) {
    const h = paidShipment();
    Object.assign(h.order, { id: "legacy_order", cardName });
    h.state.getError = { ok: false, outcome: "UNKNOWN" };
    assert.equal((await h.ship()).status, "success");
    assert.equal(h.state.gets + h.state.posts, 0);
    assert.equal(h.state.shipments, 1);
    assert.equal(h.state.events, 1);
  }
});
