// 기존 CUID 주문과 별도 네임스페이스다. 승인 후 마커가 사라져도 PG 경로는 바뀌지 않는다.
export function isLaonpayCardOrder(orderId: string): boolean {
  return typeof orderId === "string" &&
    /^lh[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(orderId);
}
