import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { finishCardCart, rememberCardCart } from "../../app/order/[id]/clear-cart";
import { CART_STORAGE_KEY } from "../../lib/cart";
import { CHECKOUT_NONCE_KEY } from "../../lib/checkout-idempotency";

function withCart(run: (cart: Map<string, string>) => void) {
  const storage = () => {
    const values = new Map<string, string>();
    return {
      values,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
  };
  const local = storage();
  const controls = { window: { dispatchEvent: () => true }, localStorage: local, sessionStorage: storage() };
  const original = new Map(Object.keys(controls).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const [key, value] of Object.entries(controls)) {
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    local.setItem(CART_STORAGE_KEY, "cart");
    local.setItem(CHECKOUT_NONCE_KEY, "original");
    run(local.values);
  } finally {
    for (const [key, previous] of original) {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test("홀빅 승인 복귀는 이 탭에서 결제한 주문의 변경되지 않은 카트만 한 번 비운다", () => {
  withCart((cart) => {
    rememberCardCart("first", "original");
    finishCardCart("other", true);
    assert.equal(cart.get(CART_STORAGE_KEY), "cart");
    finishCardCart("first", true);
    assert.equal(cart.has(CART_STORAGE_KEY), false);
    assert.notEqual(cart.get(CHECKOUT_NONCE_KEY), "original");
    cart.set(CART_STORAGE_KEY, "new");
    finishCardCart("first", true);
    assert.equal(cart.get(CART_STORAGE_KEY), "new");
  });
});

test("다른 탭에서 카트를 바꾸면 이전 승인이 지우지 않고, 확정 실패 시에는 카트를 남긴다", () => {
  withCart((cart) => {
    rememberCardCart("first", "original");
    cart.set(CHECKOUT_NONCE_KEY, "changed");
    finishCardCart("first", true);
    assert.equal(cart.get(CART_STORAGE_KEY), "cart");
    assert.equal(cart.get(CHECKOUT_NONCE_KEY), "changed");
    rememberCardCart("second", "changed");
    finishCardCart("second", false);
    assert.equal(cart.get(CART_STORAGE_KEY), "cart");
    assert.notEqual(cart.get(CHECKOUT_NONCE_KEY), "changed");
  });
});

test("일반 카드 복귀 시 기본 POST는 상태 조회이며, 미확정 주문에 KSPAY 재결제·전표를 표시하지 않는다", () => {
  const page = readFileSync("app/order/[id]/page.tsx", "utf8");
  const actions = readFileSync("app/order/[id]/card-order-actions.tsx", "utf8");
  assert.match(page, /const cardOrder = isLaonpayCardOrder\(order.id\)/);
  assert.match(page, /const retryable = !cardOrder && !processing/);
  assert.match(page, /!cardOrder && billingRefreshNotice &&/);
  assert.match(page, /!cardOrder && billingCancelRefreshMessage &&/);
  assert.match(page, /if \(!cardOrder && .*order\.pgTrno\)/);
  assert.match(page, /autoRefresh=\{laonpay === "1" \|\| checkLink\}/);
  assert.match(page, /cardRefresh === "READY" \|\| cardRefresh === "NOT_CREATED"/);
  assert.doesNotMatch(page, /allowContinue=/);
  assert.match(actions, /path === prefix \+ "READY" \|\| path === prefix \+ "NOT_CREATED"/);
  assert.match(actions, /checked.current = true;\s*form.current.requestSubmit\(\)/);
  assert.match(actions, /<form ref=\{form\}[^>]*action=\{refreshCardOrderFormAction\.bind/);
  assert.match(actions, /await inspectCardOrderAction\(orderId\)/);
  assert.match(actions, /type="button" onClick=\{onResume\}/);
  assert.match(actions, /await resumeCardOrderAction\(orderId, open.attemptId\)/);
  assert.match(actions, /if \(open && cardCheckoutUrl\.test\(path\)[^{]+\{[^}]*window\.location\.assign\(path\)/);
  assert.doesNotMatch(actions, /(?:localStorage|sessionStorage|searchParams|document\.cookie)/);
  assert.match(actions, /window\.location\.replace\(path\)/);
  assert.match(actions, /trigger\?\.hasAttribute\("data-continue-card"\)/);
  assert.match(actions, /allowContinue && \([\s\S]*formAction=\{continueCardOrderFormAction\.bind/);
});
