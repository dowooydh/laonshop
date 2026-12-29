import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, randomUUID, verify, createHash } from "node:crypto";
import { createCardOrder, getCardOrder, isLaonpayCardConfigured } from "../../lib/laonpay/card-client";

test("일반 카드 API는 결제키 없이 서명하며 고정 경로와 원주문, 금액, 승인 증거를 검증한다", async (t) => {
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
  const uid = randomUUID();
  const orderId = "lh" + uid;
  const input = { orderId, goodsName: "상의", amount: 11000, expiresAt: new Date(Date.now()+900000).toISOString() };
  const initial = {orderId,amount:11000,status:"READY",checkoutUrl:"https://pay.laonpay.com/pay/"+randomUUID(),
    paymentId:null, approvalNo:null, cardName:null, paidAt:null};
  let answer: Record<string, unknown> = initial;
  const calls: boolean[] = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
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
      && verify(null, Buffer.from(message), pair.publicKey, Buffer.from(headers.get("x-laonpay-signature")!, "base64url")));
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
