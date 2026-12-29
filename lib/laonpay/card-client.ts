import { z } from "zod";
import { isLaonpayCardOrder } from "@/lib/order-guard";
import { cardPartnerConfig, signedPartnerTransport, type PartnerCallResult } from "./billing-client";

export type CardOrderRequest = {
  orderId: string;
  amount: number;
  goodsName: string;
  expiresAt: string;
};
const path = "/api/partner/v1/card-orders";
const checkoutUrl = /^https:\/\/pay\.laonpay\.com\/pay\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const response = z.object({
  orderId: z.string().refine(isLaonpayCardOrder),
  amount: z.number().int().min(1000).max(2147483647),
  status: z.enum(["READY", "PENDING", "PAID", "FAILED", "CANCELED"]),
  checkoutUrl: z.string().regex(checkoutUrl).nullable(),
  paymentId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).nullable(),
  approvalNo: z.string().regex(/^[A-Za-z0-9]{1,20}$/).nullable(),
  paidAt: z.string().datetime().nullable(),
  cardName: z.string().trim().min(1).max(100).nullable(),
}).strict().refine((data) => {
  if ((data.status === "READY") !== (data.checkoutUrl !== null)) return false;
  if (data.status === "PAID" || data.status === "CANCELED") {
    return !!data.paymentId && !!data.approvalNo && !!data.paidAt;
  }
  return !data.paymentId && !data.approvalNo && !data.paidAt && !data.cardName;
});
export type CardOrderResult = z.infer<typeof response>;

export function isLaonpayCardEnabled() {
  return process.env.LAONPAY_CARD_ENABLED === "1";
}

export function isLaonpayCardConfigured() {
  return isLaonpayCardEnabled() && cardPartnerConfig() !== null;
}

async function callCardOrder(
  orderId: string, body?: CardOrderRequest,
): Promise<PartnerCallResult<CardOrderResult>> {
  if (!isLaonpayCardOrder(orderId)) return { ok: false, outcome: "REJECTED" };
  if (body && !isLaonpayCardEnabled()) return { ok: false, outcome: "NOT_CONFIGURED" };
  const send = signedPartnerTransport(cardPartnerConfig());
  // 고유 주문의 UUID를 재사용해 응답을 잃어도 두 번째 결제 링크를 만들지 않는다.
  const result = await send<CardOrderResult>(
    body ? { method: "POST", pathWithQuery: path, idempotencyKey: orderId.slice(2), body }
      : { method: "GET", pathWithQuery: `${path}/${orderId}` },
    response,
  );
  if (result.ok && (result.data.orderId !== orderId || (body && result.data.amount !== body.amount))) {
    return { ok: false, outcome: "UNKNOWN" };
  }
  return result;
}

export function createCardOrder(input: CardOrderRequest) {
  return callCardOrder(input.orderId, input);
}

export function getCardOrder(orderId: string) {
  return callCardOrder(orderId);
}
