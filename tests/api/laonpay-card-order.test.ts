import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as guard from "../../lib/order-guard";
import * as billing from "../../lib/billing";
import * as policy from "../../lib/laonpay/billing-policy";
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
const input: CheckoutInput = {
  method: "card", items: [{ productId: "shirt", qty: 1, size: "M" }], idempotencyKey: "a".repeat(64),
  receiverName: "격리", receiverPhone: "synthetic", address: "격리주소",
};
const now = new Date();
const sellerUrl = "https://pay.laonpay.com/pay/synthetic-only";
const noOrder = { ok: false, outcome: "REJECTED", httpStatus: 404, errorCode: "CARD_ORDER_NOT_FOUND" };
const evidence = { paymentId: "reference_000001", approvalNo: "12345678", cardName: "격리카드", paidAt: now.toISOString() };

function harness() {
  const order = {
    id: "lh00000000-0000-4000-a000-000000000001", moid: "LP001", userId: "buyer_001", totalAmount: 1000,
    status: "PENDING", createdAt: now, approvalNo: guard.LAONPAY_CARD_PROCESSING_MARKER as string | null,
    pgTrno: null as string | null, paidAt: null as Date | null, receiverName: input.receiverName,
    receiverPhone: input.receiverPhone, address: input.address,
    items: [{ productId: "shirt", qty: 1, size: "M", price: 1000, name: "가나다\n" + "의류".repeat(24) }],
  };
  const calls: CardOrderRequest[] = [];
  const state = {
    exists: true, enabled: true, configured: true, posts: 0, gets: 0, writes: 0, kspays: 0,
    remote: { status: "READY", checkoutUrl: sellerUrl } as Partial<CardOrderResult>,
    postError: null as null | object, getError: null as null | object,
  };
  const result = () => ({ ok: true, data: {
    orderId: order.id, amount: 1000, paymentId: null, approvalNo: null, paidAt: null,
    checkoutUrl: null, cardName: null, ...state.remote,
  } });
  const client = {
    isLaonpayCardEnabled: () => state.enabled,
    isLaonpayCardConfigured: () => state.configured && state.enabled,
    getCardOrder: async () => { state.gets++; return state.getError ?? result(); },
    createCardOrder: async (request: CardOrderRequest) => { state.posts++; calls.push(request); return state.postError ?? result(); },
  };
  const shopOrder = {
    async findFirst({ where }: { where: { id: string; userId: string } }) {
      return state.exists && where.id === order.id && where.userId === order.userId ? { ...order } : null;
    },
    async findUnique({ where }: { where: { moid: string } }) {
      return state.exists && where.moid === order.moid ? { ...order } : null;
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
  const tx = { shopOrder };
  let lock = Promise.resolve();
  const prisma = { shopOrder, async $transaction<T>(fn: (t: typeof tx) => Promise<T>) {
    const prior = lock;
    let release!: () => void;
    lock = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    try { return await fn(tx); } finally { release(); }
  } };
  const modules: Record<string, unknown> = {
    "@/lib/db": { prisma },
    "@/lib/auth": { requireShopUser: async () => ({ id: "buyer_001", email: "isolated@example.test" }) },
    "@/lib/kspay": { getPgProvider: () => { state.kspays++; throw new Error("unexpected KSPAY"); } },
    "@/lib/kspay/webfep": { isKspayRestLiveEnabled: () => false },
    "@/lib/kspay/result-token": {}, "@/lib/format": {}, "@/lib/billing": billing,
    "@/lib/manual-payment-demo": { resolveManualPaymentMode: () => "disabled" },
    "@/lib/laonpay/billing-client": {}, "@/lib/laonpay/billing-policy": policy, "./billing-policy": policy,
    "@/lib/laonpay/card-client": client, "./card-client": client,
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
  return { order, state, calls, cards, checkout, actions, sync: () => cards.syncCardOrder(order.id, "buyer_001") };
}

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
