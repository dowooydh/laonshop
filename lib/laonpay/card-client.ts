import { z } from "zod";
import { isLaonpayCardOrder } from "@/lib/order-guard";
import { cardCheckoutUrl, isCardAttemptId } from "./card-id";
import { cardPartnerConfig, signedPartnerTransport, type PartnerCallResult } from "./billing-client";

export type CardOrderRequest = {
  orderId: string;
  amount: number;
  goodsName: string;
  expiresAt: string;
};
const path = "/api/partner/v1/card-orders";
const orderFields = {
  orderId: z.string().refine(isLaonpayCardOrder),
  amount: z.number().int().min(1000).max(2147483647),
};
const response = z.object({
  ...orderFields,
  status: z.enum(["READY", "PENDING", "PAID", "FAILED", "CANCELED"]),
  checkoutUrl: z.string().regex(cardCheckoutUrl).nullable(),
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

// 재개 가능 여부는 전용 조회에서만 받는다. 기존 주문 조회는 기존 8개 필드만 허용한다.
const utcMillis = z.string().datetime({ precision: 3 });
const resumeFields = { ...orderFields, expiresAt: utcMillis, nextCheckAt: utcMillis.nullable() };
const resumeResponse = z.discriminatedUnion("status", [
  z.object({
    ...resumeFields, status: z.literal("RESUMABLE"), attemptId: z.string().refine(isCardAttemptId),
  }).strict(),
  z.object({
    ...resumeFields, status: z.literal("BLOCKED"), attemptId: z.null(),
  }).strict(),
]);
export type CardResumeResult = z.infer<typeof resumeResponse>;

export function isLaonpayCardEnabled() {
  return process.env.LAONPAY_CARD_ENABLED === "1";
}

function enabledCardConfig() {
  return isLaonpayCardEnabled() ? cardPartnerConfig() : null;
}

export function isLaonpayCardConfigured() {
  return enabledCardConfig() !== null;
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

export async function getCardResume(input: CardOrderRequest): Promise<PartnerCallResult<CardResumeResult>> {
  const { orderId, amount, expiresAt } = input;
  if (!isLaonpayCardOrder(orderId)) return { ok: false, outcome: "REJECTED" };
  const send = signedPartnerTransport(enabledCardConfig());
  const result = await send<CardResumeResult>(
    { method: "GET", pathWithQuery: `${path}/${orderId}/resume` },
    resumeResponse,
  );
  if (result.ok && (result.data.orderId !== orderId || result.data.amount !== amount || result.data.expiresAt !== expiresAt)) {
    return { ok: false, outcome: "UNKNOWN" };
  }
  return result;
}

export async function resumeCardOrder(
  input: CardOrderRequest, attemptId: string,
): Promise<PartnerCallResult<CardOrderResult>> {
  const { orderId, amount, goodsName, expiresAt } = input;
  if (!isLaonpayCardOrder(orderId) || !isCardAttemptId(attemptId)) return { ok: false, outcome: "REJECTED" };
  const send = signedPartnerTransport(enabledCardConfig());
  // 같은 창에서 보낸 중복 요청은 라온페이가 발급한 동일한 시도 ID로 처리한다.
  const result = await send<CardOrderResult>({
    method: "POST",
    pathWithQuery: `${path}/${orderId}/resume`,
    idempotencyKey: attemptId,
    body: { orderId, amount, goodsName, expiresAt, attemptId },
  }, response);
  if (result.ok && (result.data.orderId !== orderId || result.data.amount !== amount)) {
    return { ok: false, outcome: "UNKNOWN" };
  }
  return result;
}
