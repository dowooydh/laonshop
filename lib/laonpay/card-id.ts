// 기존 CUID 주문과 별도 네임스페이스다. 승인 후 마커가 사라져도 PG 경로는 바뀌지 않는다.
export function isLaonpayCardOrder(orderId: string): boolean {
  return typeof orderId === "string" &&
    /^lh[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(orderId);
}

export function isCardAttemptId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

// 서버 응답 검증과 브라우저 이동에 동일한 대상만 허용한다.
export const cardCheckoutUrl = /^https:\/\/pay\.laonpay\.com\/pay\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
