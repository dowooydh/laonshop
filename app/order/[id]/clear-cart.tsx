"use client";
import { useEffect, useState } from "react";
import { Button } from "@/lib/ui/button";
import { getCheckoutNonce, rotateCheckoutNonce } from "@/lib/checkout-idempotency";
import { clearCart, getCart } from "@/lib/cart";

// 결제 완료(PAID) 시 장바구니 비우기
export function ClearCartOnPaid() {
  useEffect(() => {
    clearCart();
  }, []);
  return null;
}

// 주문별로 장바구니 nonce만 이 탭에 저장한다. 결제 링크나 고객 정보는 저장하지 않는다.
export function rememberCardCart(orderId: string, nonce: string) {
  try {
    sessionStorage.setItem(`laonshop-card-cart:${orderId}`, nonce);
  } catch {
    // 탭 저장소를 차단한 경우에도 결제를 계속할 수 있다.
  }
}

// 기존 주문 재방문이나 다른 탭에서 변경한 장바구니는 건드리지 않는다.
export function finishCardCart(orderId: string, paid: boolean) {
  try {
    const key = `laonshop-card-cart:${orderId}`;
    const nonce = sessionStorage.getItem(key);
    if (!nonce) return;
    sessionStorage.removeItem(key);
    if (nonce !== getCheckoutNonce()) return;
    if (paid) clearCart();
    else rotateCheckoutNonce();
  } catch {
    // 브라우저의 저장소 오류가 나더라도 서버가 확인한 결과는 표시한다.
  }
}

export function FinishCardCart({ orderId, paid }: { orderId: string; paid: boolean }) {
  useEffect(() => {
    finishCardCart(orderId, paid);
  }, [orderId, paid]);
  return null;
}

// 탭 저장소를 사용할 수 없었어도, 확정 종료 주문에서는 사용자가 새 주문을 선택할 수 있다.
export function NewCartOrder() {
  const [hasCart, setHasCart] = useState(false);
  useEffect(() => {
    setHasCart(getCart().length > 0);
  }, []);
  if (!hasCart) return null;
  return (
    <Button
      type="button"
      variant="outline"
      className="mt-5 min-h-12 w-full !h-auto py-3 !whitespace-normal"
      onClick={() => {
        try {
          rotateCheckoutNonce();
        } catch {
          // 저장소에 쓸 수 없더라도 장바구니를 확인할 수 있다.
        }
        window.location.href = "/cart";
      }}
    >
      장바구니에서 새로 주문하기
    </Button>
  );
}
