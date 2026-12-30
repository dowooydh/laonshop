import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { generateKeyPairSync, randomUUID, verify, createHash } from "node:crypto";
import {
  createCardOrder, getCardOrder, getCardResume, isLaonpayCardConfigured, resumeCardOrder,
} from "../../lib/laonpay/card-client";
import { isCardAttemptId } from "../../lib/laonpay/card-id";

function preparePartner(t: TestContext) {
  const pair = generateKeyPairSync("ed25519");
  const settings = {
    VERCEL_ENV: "production", LAONPAY_PARTNER_KEY_ID: "qa",
    LAONPAY_PARTNER_PRIVATE_KEY: pair.privateKey.export({format:"der", type:"pkcs8"}).toString("base64"),
    LAONPAY_CARD_ENABLED: "1", LAONPAY_BILLING_FEATURE_ENABLED: "0", LAONPAY_BILLING_SCHEMA_READY: "0",
  };
  for (const [key, value] of Object.entries(settings)) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = value;
  }
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  return pair.publicKey;
}

test("일반 카드 API는 결제키 없이 서명하며 고정 경로와 원주문, 금액, 승인 증거를 검증한다", async (t) => {
  const publicKey = preparePartner(t);
  const uid = randomUUID();
  const orderId = "lh" + uid;
  const input = { orderId, goodsName: "상의", amount: 11000, expiresAt: new Date(Date.now()+900000).toISOString() };
  const initial = {orderId,amount:11000,status:"READY",checkoutUrl:"https://pay.laonpay.com/pay/"+randomUUID(),
    paymentId:null, approvalNo:null, cardName:null, paidAt:null};
  let answer: Record<string, unknown> = initial;
  const calls: boolean[] = [];
  globalThis.fetch = async (url, init) => {
    const actual = new URL(String(url));
    const headers = new Headers(init?.headers);
    const post = init?.method === "POST";
    const key = post ? uid : "";
    const body = post ? JSON.stringify(input) : "";
    const message = ["v1",init?.method,actual.pathname,headers.get("x-laonpay-timestamp"),
      headers.get("x-laonpay-nonce"),key,createHash("sha256").update(body).digest("hex")].join("\n");
    calls.push(actual.href === "https://pay.laonpay.com/api/partner/v1/card-orders"+(post?"":"/"+orderId)
      && init?.redirect === "error" && headers.get("x-laonpay-partner-id") === "laonshop"
      && (headers.get("idempotency-key") ?? "") === key && (init?.body ?? "") === body
      && verify(null, Buffer.from(message), publicKey, Buffer.from(headers.get("x-laonpay-signature")!, "base64url")));
    return Response.json(answer);
  };
  assert.equal(isLaonpayCardConfigured(), true);
  assert.equal((await createCardOrder(input)).ok, true);
  for (const change of [
    {checkoutUrl:initial.checkoutUrl+"?to=redirect"}, {checkoutUrl:"https://pay.laonpay.com.example/pay/"+randomUUID()},
    {amount:10000}, {orderId:"lh"+randomUUID()}, {status:"PAID",checkoutUrl:null}, {status:"PENDING"},
  ]) {
    answer = {...initial,...change};
    assert.equal((await createCardOrder(input)).ok, false);
  }
  answer = {...initial, status:"PAID",checkoutUrl:null,approvalNo:"12345678",paidAt:new Date().toISOString(),paymentId:"payment_123"};
  process.env.LAONPAY_CARD_ENABLED = "0";
  assert.equal((await createCardOrder(input)).ok,false);
  assert.equal((await getCardOrder(orderId)).ok,true);
  process.env.VERCEL_ENV = "preview";
  assert.equal((await getCardOrder(orderId)).ok,false);
  assert.equal(calls.length,8);
  assert.ok(calls.every(Boolean));
});

function resumeFixture() {
  const orderId = "lh" + randomUUID();
  const amount = 11000;
  const expiresAt = new Date(Date.now() + 900_000).toISOString();
  const attemptId = randomUUID();
  return {
    input: { orderId, amount, goodsName: "격리 상의", expiresAt },
    resumable: { orderId, amount, expiresAt, status: "RESUMABLE", attemptId, nextCheckAt: null },
    ready: {
      orderId, amount, status: "READY", checkoutUrl: "https://pay.laonpay.com/pay/" + randomUUID(),
      paymentId: null, approvalNo: null, cardName: null, paidAt: null,
    },
  };
}

test("재개 조회는 본문 없이 서명하고 중복 재개는 같은 시도 ID와 원주문 본문으로 서명한다", async (t) => {
  const publicKey = preparePartner(t);
  const { input, resumable, ready } = resumeFixture();
  const { orderId, amount, goodsName, expiresAt } = input;
  const { attemptId } = resumable;
  const path = `/api/partner/v1/card-orders/${orderId}/resume`;
  const requests: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return Response.json(init.method === "GET" ? resumable : ready);
  };
  assert.deepEqual(await getCardResume(input), { ok: true, data: resumable });
  const withExtra = { ...input, unrelated: "do-not-send" };
  for (const result of await Promise.all([resumeCardOrder(input, attemptId), resumeCardOrder(withExtra, attemptId)])) {
    assert.deepEqual(result, { ok: true, data: ready });
  }
  assert.deepEqual(requests.map(r => r.init.method), ["GET", "POST", "POST"]);
  for (const { url, init } of requests) {
    const headers = new Headers(init.headers);
    const post = init.method === "POST";
    const body = post ? JSON.stringify({ orderId, amount, goodsName, expiresAt, attemptId }) : undefined;
    assert.equal(url, "https://pay.laonpay.com" + path);
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.body, body);
    assert.equal(headers.get("idempotency-key"), post ? attemptId : null);
    assert.equal(headers.get("x-laonpay-partner-id"), "laonshop");
    const canonical = [
      "v1", init.method, path, headers.get("x-laonpay-timestamp"), headers.get("x-laonpay-nonce"),
      post ? attemptId : "", createHash("sha256").update(body ?? "").digest("hex"),
    ].join("\n");
    const signature = Buffer.from(headers.get("x-laonpay-signature")!, "base64url");
    assert.ok(verify(null, Buffer.from(canonical), publicKey, signature));
  }
});

test("재개 조회는 원주문과 UTC 만료 시각, 상태별 시도 ID를 대조하고 구버전 응답과 구분한다", async (t) => {
  preparePartner(t);
  const { input, resumable, ready } = resumeFixture();
  const blocked = { ...resumable, status: "BLOCKED", attemptId: null, nextCheckAt: input.expiresAt };
  let response: object = blocked;
  globalThis.fetch = async () => Response.json(response);
  assert.deepEqual(await getCardResume(input), { ok: true, data: blocked });
  const unknown = { ok: false, outcome: "UNKNOWN" };
  for (const change of [
    { orderId: "lh" + randomUUID() }, { amount: input.amount + 1 },
    { expiresAt: new Date(Date.parse(input.expiresAt) + 1).toISOString() },
    { status: "BLOCKED" }, { status: "READY" }, { attemptId: null },
    { attemptId: "abcdef01-0000-4000-a000-000000000001".toUpperCase() },
    { nextCheckAt: undefined }, { nextCheckAt: "2030-01-01T12:30:00Z" },
    { nextCheckAt: "2030-01-01T12:30:00.123+00:00" }, { checkoutUrl: ready.checkoutUrl },
  ]) {
    response = { ...resumable, ...change };
    assert.deepEqual(await getCardResume(input), unknown);
  }
  response = ready;
  assert.deepEqual(await getCardResume(input), unknown);
  assert.deepEqual(await getCardOrder(input.orderId), { ok: true, data: ready });
  for (const change of [
    { orderId: "lh" + randomUUID() }, { amount: input.amount + 1 }, { attemptId: resumable.attemptId },
    { checkoutUrl: ready.checkoutUrl + "?to=redirect" }, { status: "PENDING" },
  ]) {
    response = { ...ready, ...change };
    assert.deepEqual(await resumeCardOrder(input, resumable.attemptId), unknown);
  }
  globalThis.fetch = async () => new Response(null, { status: 404 });
  assert.equal((await getCardResume(input)).ok, false);
  assert.equal((await resumeCardOrder(input, resumable.attemptId)).ok, false);
});

test("재개는 잘못된 주문·시도 ID, 기능 중단, 미설정, 미리보기에서 전송하지 않는다", async (t) => {
  preparePartner(t);
  const { input, resumable } = resumeFixture();
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected fetch"); };
  assert.ok(isCardAttemptId(resumable.attemptId));
  assert.equal(isCardAttemptId(null), false);
  for (const invalid of ["", "../resume", "abcdef01-0000-3000-a000-000000000001", "abcdef01-0000-4000-c000-000000000001"]) {
    assert.deepEqual(await resumeCardOrder(input, invalid), { ok: false, outcome: "REJECTED" });
  }
  const badOrder = { ...input, orderId: input.orderId + "?query" };
  assert.equal((await getCardResume(badOrder)).ok, false);
  assert.equal((await resumeCardOrder(badOrder, resumable.attemptId)).ok, false);
  for (const [name, value] of [["LAONPAY_CARD_ENABLED", "0"], ["LAONPAY_PARTNER_KEY_ID", ""], ["VERCEL_ENV", "preview"]]) {
    const prior = process.env[name]!;
    process.env[name] = value;
    assert.equal(isLaonpayCardConfigured(), false);
    assert.deepEqual(await getCardResume(input), { ok: false, outcome: "NOT_CONFIGURED" });
    assert.deepEqual(await resumeCardOrder(input, resumable.attemptId), { ok: false, outcome: "NOT_CONFIGURED" });
    process.env[name] = prior;
  }
  assert.equal(calls, 0);
});
