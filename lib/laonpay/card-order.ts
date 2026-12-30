import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  acquireTransactionLock,
  isLaonpayCardOrder,
  isPaymentProcessingMarker,
  LAONPAY_CARD_PROCESSING_MARKER,
  mergeRequestedItems,
  PENDING_RESERVATION_MINUTES,
  type RequestedOrderItem,
} from "@/lib/order-guard";
import {
  createCardOrder,
  getCardOrder,
  getCardResume,
  isLaonpayCardConfigured,
  resumeCardOrder,
  type CardOrderRequest,
  type CardOrderResult,
} from "./card-client";
import { isCardAttemptId } from "./card-id";

const UNKNOWN = { status: "UNKNOWN" } as const;
const EXPIRY_GRACE_MS = 5 * 60_000;

type CardSync = {
  status: CardOrderResult["status"] | "UNKNOWN" | "NOT_CREATED";
  newlyPaid?: true;
};

const orderSelect = {
  id: true, status: true, totalAmount: true, createdAt: true, moid: true, updatedAt: true,
  pgTrno: true, approvalNo: true, paidAt: true,
  items: { select: { name: true, price: true, qty: true } },
} as const;
type Order = Prisma.ShopOrderGetPayload<{ select: typeof orderSelect }>;

// 결제창을 열거나 예약을 해제할 때에는 다른 결제·취소·배송 기록이 없어야 한다.
const awaitingCard = {
  status: "PENDING", approvalNo: LAONPAY_CARD_PROCESSING_MARKER,
  paidAt: null, pgTrno: null, cardName: null, cancelRequestedAt: null, cancelReason: null,
  billingCharge: null, shipment: null,
} satisfies Prisma.ShopOrderWhereInput;

function pendingSnapshot(order: Order) {
  return { AND: awaitingCard, moid: order.moid, updatedAt: order.updatedAt };
}

function cartKey(items: RequestedOrderItem[]): string {
  return JSON.stringify(mergeRequestedItems(items)
    .map(({ productId, size, qty }) => JSON.stringify([productId, size, qty]))
    .sort());
}

export function matchesCardCart(first: RequestedOrderItem[], second: RequestedOrderItem[]): boolean {
  return first.length > 0 && second.length > 0 && cartKey(first) === cartKey(second);
}

// 같은 사용자가 nonce나 수단을 바꾸더라도 미확정 주문과 같은 장바구니만 막는다.
// 호출자는 사용자 단위 잠금을 먼저 얻고 같은 tx에서 신규 주문을 생성한다.
export async function pendingCardForCart(
  tx: Prisma.TransactionClient,
  userId: string,
  items: RequestedOrderItem[],
): Promise<string | undefined> {
  if (!items.length) return undefined;
  const candidates = await tx.shopOrder.findMany({
    where: {
      userId, status: "PENDING", approvalNo: LAONPAY_CARD_PROCESSING_MARKER,
      items: { some: { productId: items[0].productId } },
    },
    select: { id: true, items: { select: { productId: true, qty: true, size: true } } },
  });
  return candidates.find((order) => matchesCardCart(order.items, items))?.id;
}

function requestFor(order: Order): CardOrderRequest {
  // 관계 조회 순서와 상관없이 최초 요청과 같은 본문을 만든다. 한글/이모지를 자르지 않는다.
  const names = order.items.map(({ name }) => name.replace(/\p{Cc}/gu, " ").trim()).sort();
  const suffix = names.length > 1 ? ` 외 ${names.length - 1}건` : "";
  let title = "";
  for (const character of names[0] || "라온샵 상품") {
    const candidate = title + character + suffix;
    if (candidate.length > 80 || Buffer.byteLength(candidate) > 100) break;
    title += character;
  }
  return {
    orderId: order.id,
    amount: order.totalAmount,
    goodsName: title.trimEnd() + suffix,
    expiresAt: new Date(order.createdAt.getTime() + PENDING_RESERVATION_MINUTES * 60_000).toISOString(),
  };
}

// 주문 저장 시 재고 검사와 동일하게 유료 상품에 함께 담긴 0원 상품을 허용한다.
function matchesTotal(order: Order): boolean {
  let total = 0;
  for (const { price, qty } of order.items) {
    if (!Number.isSafeInteger(price) || price < 0 || !Number.isInteger(qty) || qty < 1 || qty > 99) return false;
    total += price * qty;
  }
  return Number.isSafeInteger(total) && total >= 1000 && total <= 2147483647 && total === order.totalAmount;
}

function pending(order: Order): boolean {
  return order.status === "PENDING" && !order.paidAt && !order.pgTrno &&
    order.approvalNo === LAONPAY_CARD_PROCESSING_MARKER;
}

function matchesRequest(order: Order, input: CardOrderRequest): boolean {
  if (order.totalAmount !== input.amount || !matchesTotal(order)) return false;
  const current = requestFor(order);
  return current.expiresAt === input.expiresAt && current.goodsName === input.goodsName;
}

// 라온페이만 승인·취소를 실행한다. 브라우저 복귀 주소나 전달된 상태로 확정하지 않는다.
// 재고는 원상품 수량을 수정하지 않고 order-guard가 주문 상태별로 합산한다.
async function applyResult(
  userId: string, input: CardOrderRequest, result: CardOrderResult, expectedPending?: Order,
): Promise<CardSync> {
  if (result.orderId !== input.orderId || result.amount !== input.amount) return UNKNOWN;
  return prisma.$transaction(async (tx): Promise<CardSync> => {
    await acquireTransactionLock(tx, `order:${input.orderId}`);
    const where = {
      id: input.orderId, userId,
      ...(expectedPending && pendingSnapshot(expectedPending)),
    };
    const current = await tx.shopOrder.findFirst({ where, select: orderSelect });
    if (!current || !matchesRequest(current, input)) return UNKNOWN;

    if (current.status === "CANCELED" || current.status === "FAILED") {
      return { status: current.status };
    }
    if (result.status === "READY" || result.status === "PENDING") {
      if (!pending(current)) return UNKNOWN;
      if (result.status === "READY" && (Date.parse(input.expiresAt) <= Date.now() || !isLaonpayCardConfigured())) {
        return UNKNOWN;
      }
      return { status: result.status };
    }
    if (result.status === "FAILED") {
      if (!pending(current) || result.paymentId || result.approvalNo || result.paidAt) return UNKNOWN;
      await tx.shopOrder.update({ where, data: { status: "FAILED", approvalNo: null } });
      return { status: "FAILED" };
    }

    if (
      !result.paymentId || !result.approvalNo || !result.paidAt ||
      isPaymentProcessingMarker(result.approvalNo) || result.approvalNo.startsWith("DEMO-")
    ) return UNKNOWN;
    const paidAt = new Date(result.paidAt);
    if (!Number.isFinite(paidAt.getTime())) return UNKNOWN;
    if (pending(current)) {
      // 최초 조회 전에 전액 취소됐을 수도 있다. 승인 스냅샷과 최종 상태를 한 번에 반영한다.
      await tx.shopOrder.update({
        where,
        data: {
          status: result.status, approvalNo: result.approvalNo, pgTrno: result.paymentId,
          paidAt, cardName: result.cardName,
        },
      });
      return result.status === "PAID" ? { status: "PAID", newlyPaid: true } : { status: "CANCELED" };
    }
    if (
      !["PAID", "CANCEL_REQUESTED"].includes(current.status) ||
      current.pgTrno !== result.paymentId || current.approvalNo !== result.approvalNo ||
      current.paidAt?.getTime() !== paidAt.getTime()
    ) return UNKNOWN;
    // 신청 후 지연 도착한 승인 응답은 접수 상태를 되돌리지 않는다.
    if (result.status === "CANCELED") {
      await tx.shopOrder.update({ where, data: { status: "CANCELED" } });
    }
    return { status: result.status };
  });
}

type CardOperation = "CREATE" | "CONTINUE" | "CHECK" | "SCHEDULED" | "INSPECT" | { attemptId: string };
type CardInspection = CardSync & { attemptId?: string; nextCheckAt?: string | null };
type CardOutcome = CardInspection & { checkoutUrl?: string };

// 일반 조회, 출고 확인, 자동 대사는 결제 시도를 교체할 수 없다.
// 구매자의 화면 조회와 명시적인 클릭만 이 경로에 진입한다.
async function checkAttempt(
  userId: string, order: Order, input: CardOrderRequest, mode: "INSPECT" | { attemptId: string },
): Promise<CardOutcome> {
  const expires = Date.parse(input.expiresAt);
  if (!isLaonpayCardConfigured() || Date.now() >= expires) return { status: "PENDING" };
  const decision = await getCardResume(input);
  if (!decision.ok) return UNKNOWN;
  const { status, attemptId, nextCheckAt } = decision.data;

  // 외부 조회 도중 원장 변경·취소·만료가 생겼으면 버튼과 재개 요청 모두 차단한다.
  const current = await prisma.shopOrder.findFirst({
    where: { id: order.id, userId, ...pendingSnapshot(order) }, select: orderSelect,
  });
  if (!current || !pending(current) || !matchesRequest(current, input) ||
    Date.now() >= expires || !isLaonpayCardConfigured()) return UNKNOWN;
  if (status === "BLOCKED") return { status: "PENDING", nextCheckAt };
  if (!isCardAttemptId(attemptId) || (mode !== "INSPECT" && mode.attemptId !== attemptId)) return UNKNOWN;
  if (mode === "INSPECT") return { status: "PENDING", attemptId };

  // 원격 승인 잠금과 구창 무효화는 라온페이에서 한 번에 처리한다.
  // 클릭 당시 ID를 재사용한다. 뒤늦게 다른 시도가 생겨도 대체하지 않는다.
  const result = await resumeCardOrder(input, mode.attemptId);
  if (result.ok && result.data.status === "READY" && result.data.checkoutUrl) {
    const state = await applyResult(userId, input, result.data, order);
    return state.status === "READY" ? { ...state, checkoutUrl: result.data.checkoutUrl } : state;
  }
  // 타임아웃·충돌 뒤에는 재전송하거나 v1 URL을 대신 열지 않는다.
  // 승인·취소는 확정 증빙을 우선하고 나머지는 원거래 GET으로만 대조한다.
  const final = result.ok && (result.data.status === "PAID" || result.data.status === "CANCELED")
    ? result : await getCardOrder(order.id);
  if (!final.ok || final.data.status === "READY") return UNKNOWN;
  return applyResult(userId, input, final.data, final.data.status === "FAILED" ? order : undefined);
}

async function reconcile(orderId: string, userId: string, mode: CardOperation): Promise<CardOutcome> {
  if (!isLaonpayCardOrder(orderId) || !userId) return UNKNOWN;
  const scheduled = mode === "SCHEDULED";
  const resuming = typeof mode === "object";
  if (resuming && (!isCardAttemptId(mode.attemptId) || !isLaonpayCardConfigured())) return UNKNOWN;
  const order = await prisma.shopOrder.findFirst({
    where: { id: orderId, userId, ...((scheduled || resuming) && awaitingCard) }, select: orderSelect,
  });
  if (!order || !matchesTotal(order)) return UNKNOWN;
  if (order.status === "CANCELED" || order.status === "FAILED") return { status: order.status };
  if (!pending(order) && !["PAID", "CANCEL_REQUESTED"].includes(order.status)) return UNKNOWN;

  const input = requestFor(order);
  const expires = Date.parse(input.expiresAt);
  if (resuming && (!pending(order) || Date.now() >= expires)) return UNKNOWN;
  if (scheduled && (Date.now() < expires || !/^LP[A-F0-9]{30}$/.test(order.moid))) return UNKNOWN;
  const mayOpen = (mode === "CREATE" || mode === "CONTINUE") &&
    pending(order) && isLaonpayCardConfigured() && Date.now() < expires;
  let checkingExpiry = false;
  let response = mode === "CREATE" && mayOpen
    ? await createCardOrder(input)
    : await getCardOrder(orderId);
  if (!response.ok && response.httpStatus === 404 && response.errorCode === "CARD_ORDER_NOT_FOUND" && pending(order)) {
    // GET 도중 승인·취소가 반영되거나 링크가 만료될 수 있다. 처음 계산한 mayOpen을 재사용하지 않는다.
    if (mode === "CREATE" || resuming || !isLaonpayCardConfigured()) return UNKNOWN;
    const current = await prisma.shopOrder.findFirst({
      where: { id: orderId, userId, ...pendingSnapshot(order) }, select: orderSelect,
    });
    if (!current || !pending(current) || !matchesRequest(current, input)) return UNKNOWN;
    const now = Date.now();
    if (now < expires) {
      if (mode === "CHECK" || mode === "INSPECT") return { status: "NOT_CREATED" };
      if (mode !== "CONTINUE" || !mayOpen) return UNKNOWN;
    } else {
      if (now < expires + EXPIRY_GRACE_MS) return UNKNOWN;
      checkingExpiry = true;
    }
    // 생성 유실 회수와 만료 대조 모두 원주문의 키와 본문만 사용한다.
    response = await createCardOrder(input);
  }
  if (!response.ok) {
    // 만료 전에 보낸 생성·이어 열기의 늦은 409는 미승인 증거가 아니다.
    if (checkingExpiry && response.httpStatus === 409 && response.errorCode === "CARD_ORDER_EXPIRED") {
      return applyResult(userId, input, {
        orderId, amount: input.amount, status: "FAILED", checkoutUrl: null,
        paymentId: null, approvalNo: null, paidAt: null, cardName: null,
      }, order);
    }
    return UNKNOWN;
  }
  // 취소 대사는 기존 권한과 원승인 확인 절차를 거친다.
  if (scheduled && response.data.status !== "FAILED" && response.data.status !== "PAID") return UNKNOWN;
  if (resuming && response.data.status === "READY") return UNKNOWN;
  const inspectPending = (mode === "INSPECT" || resuming) && response.data.status === "PENDING";
  const needsReservation = scheduled || inspectPending || response.data.status === "READY" || response.data.status === "FAILED";
  const state = await applyResult(userId, input, response.data, needsReservation ? order : undefined);
  if ((mode === "INSPECT" || resuming) && state.status === "PENDING") return checkAttempt(userId, order, input, mode);
  if (mayOpen && state.status === "READY" && response.data.checkoutUrl) {
    return { status: "READY", checkoutUrl: response.data.checkoutUrl };
  }
  return state;
}

export function syncCardOrder(orderId: string, userId: string): Promise<CardSync> {
  return reconcile(orderId, userId, "CHECK").catch(() => UNKNOWN);
}

export function inspectCardOrder(orderId: string, userId: string): Promise<CardInspection> {
  return reconcile(orderId, userId, "INSPECT").catch(() => UNKNOWN);
}

export async function resumeCardCheckout(orderId: string, userId: string, attemptId: string): Promise<string> {
  const state: CardOutcome = await reconcile(orderId, userId, { attemptId }).catch(() => UNKNOWN);
  return state.checkoutUrl ?? cardStatusPath(orderId, state);
}

export async function reconcileExpiredReservations() {
  const now = Date.now();
  const where = {
    ...awaitingCard, id: { startsWith: "lh" },
    createdAt: { lte: new Date(now - PENDING_RESERVATION_MINUTES * 60_000) },
  };
  // 같은 보류 주문이 앞 페이지를 계속 차지해도 다음 주문을 확인한다.
  // 별도 시각 갱신이나 영속 커서 없이 안정적인 정렬 기준으로 5분마다 순환한다.
  const take = 12;
  const total = await prisma.shopOrder.count({ where });
  const summary = { checked: 0, failed: 0, paid: 0, held: 0, remaining: total };
  if (!total) return summary;
  const page = Math.floor(now / (5 * 60_000)) % Math.ceil(total / take);
  const orders = await prisma.shopOrder.findMany({
    where, select: { id: true, userId: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take, skip: page * take,
  });
  // 외부 조회는 DB 잠금 밖에서 제한된 수만 병렬 실행한다.
  for (let i = 0; i < orders.length; i += 3) {
    const group = orders.slice(i, i + 3);
    const results = await Promise.all(group.map(({ id, userId }) =>
      reconcile(id, userId, "SCHEDULED").catch(() => UNKNOWN)));
    for (const result of results) {
      summary.checked++;
      if (result.status === "FAILED") summary.failed++;
      else if (result.status === "PAID") summary.paid++;
      else summary.held++;
    }
  }
  summary.remaining = Math.max(0, total - summary.checked);
  return summary;
}

export function cardStatusPath(orderId: string, result: CardSync): string {
  return `/order/${encodeURIComponent(orderId)}?cardRefresh=${result.status}${result.newlyPaid ? "&receipt=1" : ""}`;
}

export async function cardCheckoutDestination(
  orderId: string, userId: string, mode: "CREATE" | "CONTINUE",
): Promise<string> {
  const state: CardOutcome = await reconcile(orderId, userId, mode).catch(() => UNKNOWN);
  return state.checkoutUrl ?? cardStatusPath(orderId, state);
}
