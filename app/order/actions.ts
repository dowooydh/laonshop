"use server";
// KSPAY 주문은 취소 신청만 기록해 KSTA 수동 처리하고, LAONPAY 등록카드 주문은
// 부분취소 없이 관리자 취소 요청만 생성한다. 어느 경로도 이 Action에서 PG 취소하지 않는다.
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { requireShopUser } from "@/lib/auth";
import { getPgProvider } from "@/lib/kspay";
import { sanitizePgParam } from "@/lib/format";
import {
  createLaonpayBillingOrderCardName,
  getDisabledBillingResult,
  isLaonpayBillingOrderCardName,
} from "@/lib/billing";
import { createKspayResultToken } from "@/lib/kspay/result-token";
import {
  cardCheckoutDestination,
  cardStatusPath,
  inspectCardOrder,
  pendingCardForCart,
  resumeCardCheckout,
  syncCardOrder,
} from "@/lib/laonpay/card-order";
import { createLaonpayBillingClient } from "@/lib/laonpay/billing-client";
import type {
  BillingCancelRequestStatus,
  BillingCharge,
} from "@/lib/laonpay/billing-contract";
import {
  billingRequestFingerprint,
  canRecoverStaleBillingChargeRequest,
  canClaimBillingChargeAttempt,
  calculateOrderAmount,
  isBillingIntegrationAccount,
  isBillingIntegrationEnabled,
  isBillingReconciliationEnabled,
  isProvablyLocalBillingCharge,
  orderGoodsName,
} from "@/lib/laonpay/billing-policy";
import {
  acquireTransactionLock,
  isLaonpayCardOrder,
  isPaymentProcessingMarker,
  LAONPAY_BILLING_PROCESSING_MARKER,
  lockAndValidateInventory,
} from "@/lib/order-guard";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

const TX_OPTIONS = { maxWait: 5_000, timeout: 15_000 } as const;

const schema = z.object({
  orderId: z.string().min(1),
  reason: z.string().trim().max(200, "사유는 200자 이내로 입력해 주세요.").optional(),
});

export type CancelResult =
  | { ok: true }
  | { ok: false; error: string; retryBlocked?: true };

async function recordCancelRequest(
  orderId: string,
  userId: string,
  reason: string | undefined,
): Promise<CancelResult> {
  // 취소 신청만 접수한다. 실제 취소는 각 원거래 경로에서 별도로 처리한다.
  const updated = await prisma.shopOrder.updateMany({
    where: { id: orderId, userId, status: "PAID" },
    data: {
      status: "CANCEL_REQUESTED",
      cancelRequestedAt: new Date(),
      cancelReason: reason || null,
    },
  });
  if (updated.count === 0) return { ok: false, error: "취소 신청할 수 없는 주문입니다." };

  revalidatePath(`/order/${orderId}`);
  return { ok: true };
}

export async function requestCancelAction(input: { orderId: string; reason?: string }): Promise<CancelResult> {
  const user = await requireShopUser();
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "입력값을 확인해 주세요." };

  const orderSnapshot = await prisma.shopOrder.findFirst({
    where: { id: parsed.data.orderId, userId: user.id, status: "PAID" },
    select: { cardName: true },
  });
  if (!orderSnapshot) return { ok: false, error: "취소 신청할 수 없는 주문입니다." };
  if (isLaonpayCardOrder(parsed.data.orderId)) {
    return recordCancelRequest(parsed.data.orderId, user.id, parsed.data.reason);
  }
  const labeledBillingOrder = isLaonpayBillingOrderCardName(orderSnapshot.cardName);

  if (!isBillingIntegrationEnabled(user.email)) {
    // 연동 환경이 일시적으로 제거되어도 이미 승인된 등록카드 주문을 KSPAY 수동취소
    // 경로로 잘못 전환하지 않는다.
    if (labeledBillingOrder) {
      return {
        ok: false,
        error: "등록카드 취소 연동을 확인할 수 없습니다. 재신청하지 말고 고객센터에 문의해 주세요.",
        retryBlocked: true,
      };
    }
    return recordCancelRequest(parsed.data.orderId, user.id, parsed.data.reason);
  }

  // 결제 원장 스키마가 아직 적용되지 않은 배포에서는 기존 KSPAY 취소로 추정해
  // 우회하지 않는다. 등록카드 결제를 일반 취소로 잘못 접수하는 것보다 안전하게 차단한다.
  const existingCharge = await prisma.shopBillingCharge
    .findFirst({
      where: { orderId: parsed.data.orderId, userId: user.id },
      select: { id: true, status: true, paymentMethodId: true },
    })
    .catch(() => undefined);
  if (existingCharge === undefined) {
    return { ok: false, error: "취소 신청 상태를 확인하지 못했습니다. 잠시 후 다시 확인해 주세요." };
  }
  if (!existingCharge) {
    if (labeledBillingOrder) {
      return {
        ok: false,
        error: "등록카드 결제 내역을 확인할 수 없습니다. 재신청하지 말고 고객센터에 문의해 주세요.",
      };
    }
    return recordCancelRequest(parsed.data.orderId, user.id, parsed.data.reason);
  }
  // 등록카드 거절 뒤 같은 주문번호로 KSPAY 재결제에 성공한 주문은 기존의
  // DECLINED 원장이 남아 있어도 현재 결제수단 기준으로 KSPAY 취소 신청을 사용한다.
  if (!labeledBillingOrder && existingCharge.status === "DECLINED") {
    return recordCancelRequest(parsed.data.orderId, user.id, parsed.data.reason);
  }
  if (existingCharge.status !== "PAID") {
    return {
      ok: false,
      error: "주문 결제 원장 상태를 확인할 수 없습니다. 재신청하지 말고 고객센터에 문의해 주세요.",
    };
  }

  // 등록카드 결제는 외부 취소를 직접 실행하지 않고 LAONPAY 관리자 취소 요청만
  // 한 번 생성한다. 부분취소 금액은 전달하지 않으며 기존 요청이 있으면 재호출하지 않는다.
  const prepared = await prisma.$transaction(async (tx) => {
    await acquireTransactionLock(tx, `order:${parsed.data.orderId}`);
    await acquireTransactionLock(tx, `billing-method:${existingCharge.paymentMethodId}`);
    const [order, charge, paymentMethod] = await Promise.all([
      tx.shopOrder.findFirst({
        where: { id: parsed.data.orderId, userId: user.id },
      }),
      tx.shopBillingCharge.findFirst({
        where: { orderId: parsed.data.orderId, userId: user.id },
        include: { cancelRequest: true },
      }),
      tx.shopBillingPaymentMethod.findFirst({
        where: { id: existingCharge.paymentMethodId, userId: user.id },
        select: { id: true, status: true },
      }),
    ]);
    if (
      !order ||
      !charge ||
      !paymentMethod ||
      order.status !== "PAID" ||
      charge.status !== "PAID" ||
      charge.paymentMethodId !== paymentMethod.id ||
      !charge.laonpayChargeId
    ) {
      return { ok: false as const, error: "취소 신청할 수 없는 주문입니다." };
    }
    if (paymentMethod.status === "DEREGISTERING" || paymentMethod.status === "UNKNOWN") {
      return {
        ok: false as const,
        error: "카드 해지 상태를 확인 중이어서 취소 신청을 시작할 수 없습니다.",
      };
    }
    if (
      charge.cancelRequest &&
      (charge.cancelRequest.status !== "REQUESTING" ||
        charge.cancelRequest.requestSentAt)
    ) {
      return {
        ok: false as const,
        error: "이미 취소 신청을 처리 중입니다. 새로 신청하지 말고 주문 상태를 확인해 주세요.",
        retryBlocked: true as const,
      };
    }
    // 외부 호출 전 프로세스가 중단된 REQUESTING 행만 같은 멱등키/저장 사유로
    // 이어갈 수 있다. requestSentAt이 있는 행은 어떤 경우에도 재호출하지 않는다.
    const cancelRequest =
      charge.cancelRequest ??
      (await tx.shopBillingCancelRequest.create({
        data: {
          userId: user.id,
          chargeId: charge.id,
          idempotencyKey: randomUUID(),
          reason: parsed.data.reason || null,
          status: "REQUESTING",
        },
      }));
    if (
      charge.cancelRequest &&
      charge.cancelRequest.reason !== (parsed.data.reason || null)
    ) {
      return {
        ok: false as const,
        error: "이미 시작한 취소 신청의 사유와 일치하지 않습니다. 주문 상태를 확인해 주세요.",
      };
    }
    return { ok: true as const, order, charge, cancelRequest };
  }, TX_OPTIONS).catch(() => null);

  if (!prepared) {
    return { ok: false, error: "취소 신청 상태를 확인하지 못했습니다. 잠시 후 다시 확인해 주세요." };
  }
  if (!prepared.ok) return { ok: false, error: prepared.error };

  const sendClaimed = await prisma.$transaction(async (tx) => {
    await acquireTransactionLock(tx, `order:${prepared.order.id}`);
    await acquireTransactionLock(tx, `billing-method:${prepared.charge.paymentMethodId}`);
    const claimed = await tx.shopBillingCancelRequest.updateMany({
      where: {
        id: prepared.cancelRequest.id,
        userId: user.id,
        chargeId: prepared.charge.id,
        status: "REQUESTING",
        requestSentAt: null,
      },
      data: { requestSentAt: new Date() },
    });
    return claimed.count === 1;
  }, TX_OPTIONS).catch(() => false);
  if (!sendClaimed) {
    return {
      ok: false,
      error: "이미 취소 신청을 처리 중입니다. 새로 신청하지 말고 주문 상태를 확인해 주세요.",
      retryBlocked: true,
    };
  }

  const result = await createLaonpayBillingClient().createCancelRequest(
    prepared.charge.laonpayChargeId!,
    user.id,
    prepared.cancelRequest.reason ?? undefined,
    prepared.cancelRequest.idempotencyKey,
  );

  const sameRemoteCharge =
    result.ok &&
    result.data.charge.id === prepared.charge.laonpayChargeId &&
    result.data.charge.externalOrderId === prepared.order.id &&
    result.data.charge.amount === prepared.charge.amount &&
    result.data.charge.paymentId === prepared.charge.providerPaymentId;
  const accepted =
    sameRemoteCharge &&
    result.ok &&
    result.data.charge.status === "CANCEL_REQUESTED" &&
    (result.data.cancelRequest.status === "REQUESTED" ||
      result.data.cancelRequest.status === "PROCESSING");
  // HTTP 4xx(특히 IDEMPOTENCY_CONFLICT)는 원격에 기존 요청이 존재할 수 있어
  // terminal 반려 근거가 아니다. 서명된 full envelope의 REJECTED+PAID만 확정한다.
  const rejected =
    result.ok &&
    sameRemoteCharge &&
    result.data.charge.status === "PAID" &&
    result.data.cancelRequest.status === "REJECTED";

  const finalized = await prisma.$transaction(async (tx) => {
    await acquireTransactionLock(tx, `order:${prepared.order.id}`);
    await acquireTransactionLock(tx, `billing-method:${prepared.charge.paymentMethodId}`);
    const [order, charge, cancelRequest] = await Promise.all([
      tx.shopOrder.findUnique({ where: { id: prepared.order.id } }),
      tx.shopBillingCharge.findUnique({ where: { id: prepared.charge.id } }),
      tx.shopBillingCancelRequest.findUnique({ where: { id: prepared.cancelRequest.id } }),
    ]);
    if (
      !order ||
      !charge ||
      !cancelRequest ||
      order.userId !== user.id ||
      charge.userId !== user.id ||
      cancelRequest.userId !== user.id ||
      charge.orderId !== order.id ||
      cancelRequest.chargeId !== charge.id ||
      order.status !== "PAID" ||
      charge.status !== "PAID" ||
      cancelRequest.status !== "REQUESTING"
    ) {
      return { ok: false as const };
    }

    if (accepted && result.ok) {
      await tx.shopBillingCancelRequest.update({
        where: { id: cancelRequest.id },
        data: {
          laonpayCancelRequestId: result.data.cancelRequest.id,
          status: result.data.cancelRequest.status,
          reason: result.data.cancelRequest.reason,
          rejectReason: result.data.cancelRequest.rejectReason,
          providerProcessedAt: result.data.cancelRequest.processedAt
            ? new Date(result.data.cancelRequest.processedAt)
            : null,
        },
      });
      await tx.shopBillingCharge.update({
        where: { id: charge.id },
        data: { status: "CANCEL_REQUESTED" },
      });
      await tx.shopOrder.update({
        where: { id: order.id },
        data: {
          status: "CANCEL_REQUESTED",
          cancelRequestedAt: new Date(),
          // 최초 원장에 저장하고 실제 LAONPAY 요청에 사용한 값과 일치시킨다.
          cancelReason: result.data.cancelRequest.reason,
        },
      });
      return { ok: true as const, accepted: true as const };
    }

    await tx.shopBillingCancelRequest.update({
      where: { id: cancelRequest.id },
      data: {
        ...(result.ok && sameRemoteCharge
          ? {
              laonpayCancelRequestId: result.data.cancelRequest.id,
              reason: result.data.cancelRequest.reason,
              rejectReason: result.data.cancelRequest.rejectReason,
              providerProcessedAt: result.data.cancelRequest.processedAt
                ? new Date(result.data.cancelRequest.processedAt)
                : null,
            }
          : {}),
        status: rejected ? "REJECTED" : "UNKNOWN",
      },
    });
    return { ok: true as const, accepted: false as const };
  }, TX_OPTIONS).catch(() => null);

  if (!finalized?.ok || !finalized.accepted) {
    return {
      ok: false,
      error: rejected
        ? "취소 신청이 접수되지 않았습니다. 고객센터에 문의해 주세요."
        : "취소 신청 결과를 확인하지 못했습니다. 재신청하지 말고 고객센터에 문의해 주세요.",
      retryBlocked: true,
    };
  }

  revalidatePath(`/order/${parsed.data.orderId}`);
  return { ok: true };
}

// ── LAONPAY 등록카드 취소 상태 대사 ──────────────────────────────────────

const refreshBillingCancelSchema = z.object({
  orderId: z.string().min(1),
});

export type RefreshBillingCancelResult =
  | { ok: true; status: "CANCELED" | "PENDING" | "REJECTED" | "UNKNOWN" }
  | { ok: false; error: string };

export async function refreshBillingCancelStatusAction(input: {
  orderId: string;
}): Promise<RefreshBillingCancelResult> {
  const user = await requireShopUser();
  const parsed = refreshBillingCancelSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "주문 정보를 확인해 주세요." };
  if (!isBillingReconciliationEnabled(user.email)) {
    return { ok: false, error: "등록카드 취소 상태 조회가 준비되지 않았습니다." };
  }

  const prepared = await prisma
    .$transaction(async (tx) => {
      await acquireTransactionLock(tx, `order:${parsed.data.orderId}`);
      const chargeProbe = await tx.shopBillingCharge.findFirst({
        where: { orderId: parsed.data.orderId, userId: user.id },
        select: { id: true, paymentMethodId: true },
      });
      if (!chargeProbe) {
        return { ok: false as const, error: "등록카드 결제 내역을 찾을 수 없습니다." };
      }
      // 결제·해지·취소가 같은 결제수단을 수정할 때 항상 order → paymentMethod 순서로 잠근다.
      await acquireTransactionLock(tx, `billing-method:${chargeProbe.paymentMethodId}`);
      const charge = await tx.shopBillingCharge.findUnique({
        where: { id: chargeProbe.id },
        include: {
          order: { include: { items: true } },
          paymentMethod: true,
          cancelRequest: true,
        },
      });
      if (
        !charge ||
        !charge.cancelRequest ||
        charge.userId !== user.id ||
        charge.order.userId !== user.id ||
        charge.paymentMethod.userId !== user.id ||
        charge.orderId !== charge.order.id ||
        charge.paymentMethodId !== charge.paymentMethod.id ||
        charge.cancelRequest.userId !== user.id ||
        charge.cancelRequest.chargeId !== charge.id ||
        !charge.laonpayChargeId ||
        charge.order.items.length === 0
      ) {
        return { ok: false as const, error: "등록카드 취소 내역을 확인할 수 없습니다." };
      }
      if (
        charge.order.status === "CANCELED" &&
        charge.status === "CANCELED" &&
        charge.cancelRequest.status === "DONE"
      ) {
        return { ok: true as const, done: true as const, status: "CANCELED" as const };
      }
      if (
        charge.order.status === "PAID" &&
        charge.status === "PAID" &&
        charge.cancelRequest.status === "REJECTED" &&
        !charge.cancelRequest.laonpayCancelRequestId
      ) {
        return { ok: true as const, done: true as const, status: "REJECTED" as const };
      }

      const acceptedRequest =
        charge.order.status === "CANCEL_REQUESTED" &&
        charge.status === "CANCEL_REQUESTED" &&
        (charge.cancelRequest.status === "REQUESTED" ||
          charge.cancelRequest.status === "PROCESSING");
      // POST 응답 유실 또는 외부 호출 직후 프로세스 중단 상태. requestSentAt이 있어야
      // 실제 외부 요청 가능성이 있으므로, 이 경우에만 읽기 전용 GET 대사를 허용한다.
      const uncertainRequest =
        charge.order.status === "PAID" &&
        charge.status === "PAID" &&
        (charge.cancelRequest.status === "REQUESTING" ||
          charge.cancelRequest.status === "UNKNOWN") &&
        charge.cancelRequest.requestSentAt !== null;
      // POST가 LAONPAY에 먼저 존재하던 취소요청을 재사용해 REJECTED를 반환한
      // 경우에는 최소 POST 응답만으로 원격 사유를 알 수 없다. 저장된 외부 ID로
      // signed GET을 수행해 원격 원장을 최종 근거로 보강한다.
      const rejectedRequestToRefresh =
        charge.order.status === "PAID" &&
        charge.status === "PAID" &&
        charge.cancelRequest.status === "REJECTED" &&
        charge.cancelRequest.laonpayCancelRequestId !== null;
      if (!acceptedRequest && !uncertainRequest && !rejectedRequestToRefresh) {
        return { ok: false as const, error: "상태를 조회할 수 없는 취소 요청입니다." };
      }

      const amount = calculateOrderAmount(charge.order.items);
      if (amount !== charge.order.totalAmount || amount !== charge.amount) {
        return {
          ok: false as const,
          error: "주문 결제 금액이 일치하지 않아 취소 상태 조회를 중단했습니다.",
        };
      }
      return {
        ok: true as const,
        done: false as const,
        charge,
        amount,
      };
    }, TX_OPTIONS)
    .catch(() => null);

  if (!prepared) {
    return { ok: false, error: "취소 상태를 확인하지 못했습니다. 잠시 후 다시 확인해 주세요." };
  }
  if (!prepared.ok) return { ok: false, error: prepared.error };
  if (prepared.done) return { ok: true, status: prepared.status };

  type RemoteCancelState =
    | {
        source: "cancel-request";
        charge: BillingCharge;
        cancelRequest: {
          id: string;
          status: BillingCancelRequestStatus;
          reason: string | null;
          rejectReason: string | null;
          processedAt: string | null;
        };
      }
    | {
        source: "charge-fallback";
        charge: BillingCharge;
        cancelRequest: null;
      };

  // 취소 요청 POST는 어떤 경우에도 재호출하지 않는다. 응답에서 저장한 취소요청 ID가
  // 있으면 전용 signed GET을 source of truth로 사용한다. 최초 POST 응답을 통째로 잃어
  // 외부 ID가 없는 경우에만 charge GET으로 접수/완료 여부를 제한적으로 확인하며,
  // 이 fallback에서 PAID를 거절로 추론하지 않는다.
  const client = createLaonpayBillingClient();
  let remote: RemoteCancelState;
  const providerCancelRequestId =
    prepared.charge.cancelRequest!.laonpayCancelRequestId;
  if (providerCancelRequestId) {
    const result = await client.getCancelRequest(providerCancelRequestId);
    if (
      !result.ok ||
      result.data.cancelRequest.id !== providerCancelRequestId ||
      result.data.charge.id !== prepared.charge.laonpayChargeId ||
      result.data.charge.externalOrderId !== prepared.charge.order.id ||
      result.data.charge.amount !== prepared.amount ||
      result.data.charge.paymentId !== prepared.charge.providerPaymentId
    ) {
      return {
        ok: false,
        error:
          "취소 처리 결과를 확인하지 못했습니다. 다시 취소하지 말고 고객센터에 문의해 주세요.",
      };
    }
    const validStatusPair =
      ((result.data.cancelRequest.status === "REQUESTED" ||
        result.data.cancelRequest.status === "PROCESSING") &&
        result.data.charge.status === "CANCEL_REQUESTED") ||
      (result.data.cancelRequest.status === "DONE" &&
        result.data.charge.status === "CANCELED") ||
      (result.data.cancelRequest.status === "REJECTED" &&
        result.data.charge.status === "PAID");
    if (!validStatusPair) {
      return {
        ok: false,
        error:
          "취소 처리 상태가 일치하지 않습니다. 다시 취소하지 말고 고객센터에 문의해 주세요.",
      };
    }
    remote = {
      source: "cancel-request",
      charge: result.data.charge,
      cancelRequest: result.data.cancelRequest,
    };
  } else {
    const result = await client.getCharge(prepared.charge.laonpayChargeId!);
    if (
      !result.ok ||
      result.data.charge.id !== prepared.charge.laonpayChargeId ||
      result.data.charge.externalOrderId !== prepared.charge.order.id ||
      result.data.charge.amount !== prepared.amount ||
      result.data.charge.paymentId !== prepared.charge.providerPaymentId
    ) {
      return {
        ok: false,
        error:
          "취소 처리 결과를 확인하지 못했습니다. 다시 취소하지 말고 고객센터에 문의해 주세요.",
      };
    }
    remote = {
      source: "charge-fallback",
      charge: result.data.charge,
      cancelRequest: null,
    };
  }

  const finalized = await prisma
    .$transaction(async (tx) => {
      await acquireTransactionLock(tx, `order:${prepared.charge.order.id}`);
      await acquireTransactionLock(
        tx,
        `billing-method:${prepared.charge.paymentMethod.id}`,
      );
      const charge = await tx.shopBillingCharge.findUnique({
        where: { id: prepared.charge.id },
        include: {
          order: { include: { items: true } },
          paymentMethod: true,
          cancelRequest: true,
        },
      });
      if (
        !charge ||
        !charge.cancelRequest ||
        charge.userId !== user.id ||
        charge.order.userId !== user.id ||
        charge.paymentMethod.userId !== user.id ||
        charge.orderId !== prepared.charge.order.id ||
        charge.paymentMethodId !== prepared.charge.paymentMethod.id ||
        charge.cancelRequest.userId !== user.id ||
        charge.cancelRequest.chargeId !== charge.id ||
        charge.laonpayChargeId !== remote.charge.id ||
        charge.providerPaymentId !== remote.charge.paymentId ||
        (remote.source === "cancel-request"
          ? charge.cancelRequest.laonpayCancelRequestId !== remote.cancelRequest.id
          : charge.cancelRequest.laonpayCancelRequestId !== null)
      ) {
        return { ok: false as const };
      }
      const currentAmount = calculateOrderAmount(charge.order.items);
      if (
        currentAmount !== charge.order.totalAmount ||
        currentAmount !== charge.amount ||
        currentAmount !== remote.charge.amount
      ) {
        return { ok: false as const };
      }
      if (
        charge.order.status === "CANCELED" &&
        charge.status === "CANCELED" &&
        charge.cancelRequest.status === "DONE"
      ) {
        return { ok: true as const, status: "CANCELED" as const };
      }
      if (
        charge.order.status === "PAID" &&
        charge.status === "PAID" &&
        charge.cancelRequest.status === "REJECTED"
      ) {
        if (
          remote.source !== "cancel-request" ||
          remote.cancelRequest.status !== "REJECTED"
        ) {
          return { ok: false as const };
        }
        await tx.shopBillingCancelRequest.update({
          where: { id: charge.cancelRequest.id },
          data: {
            // seller-first 요청을 재사용한 경우 로컬 입력과 다를 수 있으므로,
            // signed GET의 안전한 원격 사유를 취소 원장의 최종값으로 채택한다.
            reason: remote.cancelRequest.reason,
            rejectReason: remote.cancelRequest.rejectReason,
            providerProcessedAt: remote.cancelRequest.processedAt
              ? new Date(remote.cancelRequest.processedAt)
              : null,
          },
        });
        return { ok: true as const, status: "REJECTED" as const };
      }

      const acceptedRequest =
        charge.order.status === "CANCEL_REQUESTED" &&
        charge.status === "CANCEL_REQUESTED" &&
        (charge.cancelRequest.status === "REQUESTED" ||
          charge.cancelRequest.status === "PROCESSING");
      const uncertainRequest =
        charge.order.status === "PAID" &&
        charge.status === "PAID" &&
        (charge.cancelRequest.status === "REQUESTING" ||
          charge.cancelRequest.status === "UNKNOWN") &&
        charge.cancelRequest.requestSentAt !== null;
      if (!acceptedRequest && !uncertainRequest) {
        return { ok: false as const };
      }

      if (
        remote.source === "cancel-request" &&
        remote.cancelRequest.status === "DONE"
      ) {
        await tx.shopBillingCancelRequest.update({
          where: { id: charge.cancelRequest.id },
          data: {
            status: "DONE",
            reason: remote.cancelRequest.reason,
            rejectReason: null,
            providerProcessedAt: remote.cancelRequest.processedAt
              ? new Date(remote.cancelRequest.processedAt)
              : null,
          },
        });
        await tx.shopBillingCharge.update({
          where: { id: charge.id },
          data: { status: "CANCELED" },
        });
        await tx.shopOrder.update({
          where: { id: charge.order.id },
          data: {
            status: "CANCELED",
            ...(uncertainRequest
              ? { cancelRequestedAt: charge.cancelRequest.requestSentAt }
              : {}),
            cancelReason: remote.cancelRequest.reason,
          },
        });
        return { ok: true as const, status: "CANCELED" as const };
      }

      if (
        remote.source === "cancel-request" &&
        (remote.cancelRequest.status === "REQUESTED" ||
          remote.cancelRequest.status === "PROCESSING")
      ) {
        await tx.shopBillingCancelRequest.update({
          where: { id: charge.cancelRequest.id },
          data: {
            status:
              charge.cancelRequest.status === "PROCESSING" &&
              remote.cancelRequest.status === "REQUESTED"
                ? "PROCESSING"
                : remote.cancelRequest.status,
            reason: remote.cancelRequest.reason,
            rejectReason: null,
            providerProcessedAt: remote.cancelRequest.processedAt
              ? new Date(remote.cancelRequest.processedAt)
              : null,
          },
        });
        if (uncertainRequest) {
          await tx.shopBillingCharge.update({
            where: { id: charge.id },
            data: { status: "CANCEL_REQUESTED" },
          });
        }
        await tx.shopOrder.update({
          where: { id: charge.order.id },
          data: {
            ...(uncertainRequest
              ? {
                  status: "CANCEL_REQUESTED",
                  cancelRequestedAt: charge.cancelRequest.requestSentAt,
                }
              : {}),
            cancelReason: remote.cancelRequest.reason,
          },
        });
        return { ok: true as const, status: "PENDING" as const };
      }

      if (
        remote.source === "cancel-request" &&
        remote.cancelRequest.status === "REJECTED"
      ) {
        await tx.shopBillingCancelRequest.update({
          where: { id: charge.cancelRequest.id },
          data: {
            status: "REJECTED",
            reason: remote.cancelRequest.reason,
            rejectReason: remote.cancelRequest.rejectReason,
            providerProcessedAt: remote.cancelRequest.processedAt
              ? new Date(remote.cancelRequest.processedAt)
              : null,
          },
        });
        await tx.shopBillingCharge.update({
          where: { id: charge.id },
          data: { status: "PAID" },
        });
        await tx.shopOrder.update({
          where: { id: charge.order.id },
          data: {
            status: "PAID",
            cancelRequestedAt: null,
            cancelReason: null,
          },
        });
        return { ok: true as const, status: "REJECTED" as const };
      }

      if (
        remote.source === "charge-fallback" &&
        remote.charge.status === "CANCELED"
      ) {
        await tx.shopBillingCancelRequest.update({
          where: { id: charge.cancelRequest.id },
          data: { status: "DONE" },
        });
        await tx.shopBillingCharge.update({
          where: { id: charge.id },
          data: { status: "CANCELED" },
        });
        await tx.shopOrder.update({
          where: { id: charge.order.id },
          data: {
            status: "CANCELED",
            cancelRequestedAt: charge.cancelRequest.requestSentAt,
            cancelReason: charge.cancelRequest.reason,
          },
        });
        return { ok: true as const, status: "CANCELED" as const };
      }

      if (
        remote.source === "charge-fallback" &&
        remote.charge.status === "CANCEL_REQUESTED"
      ) {
        if (uncertainRequest) {
          await tx.shopBillingCancelRequest.update({
            where: { id: charge.cancelRequest.id },
            // charge GET은 취소 접수 상태만 증명한다. 외부 cancelRequest ID를
            // 만들지는 않되 반복 조회가 가능하도록 기존 제한 상태를 유지한다.
            data: { status: "REQUESTED" },
          });
          await tx.shopBillingCharge.update({
            where: { id: charge.id },
            data: { status: "CANCEL_REQUESTED" },
          });
          await tx.shopOrder.update({
            where: { id: charge.order.id },
            data: {
              status: "CANCEL_REQUESTED",
              cancelRequestedAt: charge.cancelRequest.requestSentAt,
              cancelReason: charge.cancelRequest.reason,
            },
          });
        }
        return { ok: true as const, status: "PENDING" as const };
      }

      // charge fallback의 PAID를 취소 거절로 해석할 수 없다. 나머지 상태도 기존
      // 취소 원장을 진행·회귀시키지 않고 명시적 확인 대기로 남긴다.
      return { ok: true as const, status: "UNKNOWN" as const };
    }, TX_OPTIONS)
    .catch(() => null);

  if (!finalized?.ok) {
    return {
      ok: false,
      error: "취소 상태 저장을 확인하지 못했습니다. 다시 취소하지 말고 고객센터에 문의해 주세요.",
    };
  }
  revalidatePath(`/order/${parsed.data.orderId}`);
  revalidatePath("/mypage");
  return { ok: true, status: finalized.status };
}

export async function refreshBillingCancelStatusFormAction(
  orderId: string,
  _formData: FormData,
): Promise<void> {
  const result = await refreshBillingCancelStatusAction({ orderId });
  const outcome = result.ok ? result.status.toLowerCase() : "error";
  redirect(`/order/${encodeURIComponent(orderId)}?billingCancelRefresh=${outcome}`);
}

// ── LAONPAY 등록카드 결제 상태 대사 ──────────────────────────────────────

const refreshBillingChargeSchema = z.object({
  orderId: z.string().min(1),
});

export type RefreshBillingChargeResult =
  | { ok: true; status: "PAID" | "DECLINED" | "PENDING" | "UNKNOWN" }
  | { ok: false; error: string };

export async function refreshBillingChargeStatusAction(input: {
  orderId: string;
}): Promise<RefreshBillingChargeResult> {
  const user = await requireShopUser();
  const featureEnabled = isBillingIntegrationEnabled(user.email);
  const parsed = refreshBillingChargeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "주문 정보를 확인해 주세요." };
  if (!isBillingReconciliationEnabled(user.email)) {
    return { ok: false, error: "등록카드 결제 상태 조회가 준비되지 않았습니다." };
  }

  const prepared = await prisma.$transaction(async (tx) => {
    await acquireTransactionLock(tx, `order:${parsed.data.orderId}`);
    const chargeProbe = await tx.shopBillingCharge.findFirst({
      where: { orderId: parsed.data.orderId, userId: user.id },
      select: { id: true, paymentMethodId: true },
    });
    if (!chargeProbe) {
      return { ok: false as const, error: "등록카드 결제 내역을 찾을 수 없습니다." };
    }
    await acquireTransactionLock(tx, `billing-method:${chargeProbe.paymentMethodId}`);
    const charge = await tx.shopBillingCharge.findUnique({
      where: { id: chargeProbe.id },
      include: {
        order: { include: { items: true } },
        paymentMethod: true,
      },
    });
    if (
      !charge ||
      charge.order.userId !== user.id ||
      charge.paymentMethod.userId !== user.id
    ) {
      return { ok: false as const, error: "등록카드 결제 내역을 찾을 수 없습니다." };
    }
    if (charge.status === "PAID" && charge.order.status === "PAID") {
      return { ok: true as const, done: true as const, status: "PAID" as const };
    }
    if (charge.status === "DECLINED" && charge.order.status === "FAILED") {
      return { ok: true as const, done: true as const, status: "DECLINED" as const };
    }
    if (
      charge.order.status !== "PENDING" ||
      charge.order.approvalNo !== LAONPAY_BILLING_PROCESSING_MARKER ||
      !["REQUESTING", "PENDING", "UNKNOWN"].includes(charge.status) ||
      charge.order.items.length === 0
    ) {
      return { ok: false as const, error: "상태를 조회할 수 없는 주문입니다." };
    }

    const amount = calculateOrderAmount(charge.order.items);
    const requestBody = {
      externalCustomerId: user.id,
      externalOrderId: charge.order.id,
      amount,
      goodsName: orderGoodsName(charge.order.items),
      buyerName: (charge.order.receiverName ?? user.name).slice(0, 100),
      ...(charge.order.receiverPhone
        ? { buyerPhone: charge.order.receiverPhone.replace(/\D/g, "").slice(0, 20) }
        : {}),
      buyerEmail: user.email,
    };
    const requestFingerprint = billingRequestFingerprint(requestBody);
    const localRequestChanged =
      amount !== charge.order.totalAmount ||
      amount !== charge.amount ||
      requestFingerprint !== charge.requestFingerprint;
    if (localRequestChanged && isProvablyLocalBillingCharge(charge)) {
      const closedCharge = await tx.shopBillingCharge.updateMany({
        where: {
          id: charge.id,
          userId: user.id,
          orderId: charge.order.id,
          paymentMethodId: charge.paymentMethod.id,
          amount: charge.amount,
          requestFingerprint: charge.requestFingerprint,
          status: "REQUESTING",
          requestAttempts: 0,
          laonpayChargeId: null,
          providerPaymentId: null,
        },
        data: {
          status: "DECLINED",
          failureCode:
            amount !== charge.order.totalAmount ||
            charge.amount !== amount
              ? "LOCAL_AMOUNT_CHANGED"
              : "LOCAL_REQUEST_CHANGED",
        },
      });
      if (closedCharge.count !== 1) throw new Error("로컬 빌링 청구 종료 경합");
      const closedOrder = await tx.shopOrder.updateMany({
        where: {
          id: charge.order.id,
          userId: user.id,
          status: "PENDING",
          approvalNo: LAONPAY_BILLING_PROCESSING_MARKER,
        },
        data: { status: "FAILED", approvalNo: null },
      });
      if (closedOrder.count !== 1) throw new Error("로컬 빌링 주문 종료 경합");
      return { ok: true as const, done: true as const, status: "DECLINED" as const };
    }
    if (localRequestChanged) {
      return { ok: false as const, error: "주문 결제 정보가 일치하지 않아 상태 조회를 중단했습니다." };
    }
    let claimedCharge = charge;
    let claimedRequestBody = requestBody;
    if (!charge.laonpayChargeId) {
      // checkout 최초 호출과 같은 잠금 범위를 사용해 전체 생명주기에서 POST를
      // 최초 1회 + reconciliation 1회로 제한한다.
      await acquireTransactionLock(tx, `billing-charge:${charge.id}`);
      const latestCharge = await tx.shopBillingCharge.findUnique({
        where: { id: charge.id },
        include: {
          order: { include: { items: true } },
          paymentMethod: true,
        },
      });
      if (
        !latestCharge ||
        latestCharge.userId !== user.id ||
        latestCharge.orderId !== charge.orderId
      ) {
        return {
          ok: false as const,
          error: "등록카드 결제 내역을 확인할 수 없습니다.",
        };
      }
      if (latestCharge.laonpayChargeId) {
        claimedCharge = latestCharge;
      } else {
        const latestAmount = calculateOrderAmount(latestCharge.order.items);
        const latestRequestBody = {
          externalCustomerId: user.id,
          externalOrderId: latestCharge.order.id,
          amount: latestAmount,
          goodsName: orderGoodsName(latestCharge.order.items),
          buyerName: (latestCharge.order.receiverName ?? user.name).slice(0, 100),
          ...(latestCharge.order.receiverPhone
            ? {
                buyerPhone: latestCharge.order.receiverPhone
                  .replace(/\D/g, "")
                  .slice(0, 20),
              }
            : {}),
          buyerEmail: user.email,
        };
        const latestExpected = {
          userId: user.id,
          orderId: charge.orderId,
          paymentMethodId: charge.paymentMethodId,
          amount: latestAmount,
          requestFingerprint: billingRequestFingerprint(latestRequestBody),
        };
        if (
          latestCharge.order.userId !== user.id ||
          latestCharge.order.status !== "PENDING" ||
          latestCharge.order.approvalNo !== LAONPAY_BILLING_PROCESSING_MARKER ||
          latestCharge.order.items.length === 0 ||
          latestCharge.order.totalAmount !== latestAmount ||
          latestCharge.paymentMethod.userId !== user.id ||
          latestCharge.paymentMethod.status !== "ACTIVE" ||
          latestCharge.paymentMethod.id !== charge.paymentMethodId ||
          latestCharge.paymentMethod.laonpayPaymentMethodId !==
            charge.paymentMethod.laonpayPaymentMethodId
        ) {
          return {
            ok: false as const,
            error:
              "결제 요청 원장을 다시 확인할 수 없습니다. 재요청하지 말고 고객센터에 문의해 주세요.",
          };
        }
        let claimableCharge = latestCharge;
        if (
          latestCharge.status === "REQUESTING" &&
          latestCharge.requestAttempts === 1
        ) {
          // 첫 POST의 8초 timeout보다 충분히 긴 5분 동안은 진행 중으로만
          // 표시한다. 프로세스 중단으로 남은 stale 원장만 UNKNOWN으로 전환해
          // 명시적 상태조회에서 reconciliation 1회를 허용한다.
          if (!canRecoverStaleBillingChargeRequest(latestCharge)) {
            return {
              ok: true as const,
              done: true as const,
              status: "PENDING" as const,
            };
          }
          const recovered = await tx.shopBillingCharge.updateMany({
            where: {
              id: latestCharge.id,
              userId: user.id,
              orderId: charge.orderId,
              paymentMethodId: charge.paymentMethodId,
              amount: latestExpected.amount,
              requestFingerprint: latestExpected.requestFingerprint,
              idempotencyKey: latestCharge.idempotencyKey,
              status: "REQUESTING",
              requestAttempts: 1,
              laonpayChargeId: null,
              providerPaymentId: null,
              updatedAt: latestCharge.updatedAt,
            },
            data: {
              status: "UNKNOWN",
              failureCode: "RESULT_UNCONFIRMED",
            },
          });
          if (recovered.count !== 1) {
            return {
              ok: false as const,
              error:
                "결제 요청 원장을 다시 확인할 수 없습니다. 재요청하지 말고 고객센터에 문의해 주세요.",
            };
          }
          claimableCharge = {
            ...latestCharge,
            status: "UNKNOWN",
            failureCode: "RESULT_UNCONFIRMED",
          };
        }
        if (
          !canClaimBillingChargeAttempt(
            claimableCharge,
            latestExpected,
            claimableCharge.requestAttempts,
            featureEnabled,
          )
        ) {
          if (
            !featureEnabled &&
            claimableCharge.status === "REQUESTING" &&
            claimableCharge.requestAttempts === 0
          ) {
            return {
              ok: true as const,
              done: true as const,
              status: "PENDING" as const,
            };
          }
          return {
            ok: false as const,
            error:
              "결제 요청 원장을 다시 확인할 수 없습니다. 재요청하지 말고 고객센터에 문의해 주세요.",
          };
        }
        const claimed = await tx.shopBillingCharge.updateMany({
          where: {
            id: claimableCharge.id,
            userId: user.id,
            orderId: charge.orderId,
            paymentMethodId: charge.paymentMethodId,
            amount: latestAmount,
            requestFingerprint: latestExpected.requestFingerprint,
            status: claimableCharge.status,
            requestAttempts: claimableCharge.requestAttempts,
            laonpayChargeId: null,
            providerPaymentId: null,
          },
          data: { requestAttempts: { increment: 1 } },
        });
        if (claimed.count !== 1) {
          return {
            ok: false as const,
            error:
              "결제 요청 원장을 다시 확인할 수 없습니다. 재요청하지 말고 고객센터에 문의해 주세요.",
          };
        }
        const claimedLatestCharge = await tx.shopBillingCharge.findUnique({
          where: { id: claimableCharge.id },
          include: {
            order: { include: { items: true } },
            paymentMethod: true,
          },
        });
        if (!claimedLatestCharge) {
          return {
            ok: false as const,
            error: "등록카드 결제 내역을 확인할 수 없습니다.",
          };
        }
        claimedCharge = claimedLatestCharge;
        claimedRequestBody = latestRequestBody;
      }
    }
    return {
      ok: true as const,
      done: false as const,
      charge: claimedCharge,
      requestBody: claimedRequestBody,
    };
  }, TX_OPTIONS).catch(() => null);

  if (!prepared) {
    return { ok: false, error: "결제 상태를 확인하지 못했습니다. 잠시 후 다시 확인해 주세요." };
  }
  if (!prepared.ok) return { ok: false, error: prepared.error };
  if (prepared.done) return { ok: true, status: prepared.status };

  const client = createLaonpayBillingClient();
  // provider ID가 있으면 GET만 사용한다. ID를 잃은 최초 POST의 응답 미수신 상태에서만
  // 저장한 같은 key+동일 body로 reconciliation POST를 정확히 한 번 호출한다.
  const result = prepared.charge.laonpayChargeId
    ? await client.getCharge(prepared.charge.laonpayChargeId)
    : await client.chargePaymentMethod(
        prepared.charge.paymentMethod.laonpayPaymentMethodId,
        prepared.requestBody,
        prepared.charge.idempotencyKey,
      );
  const reconciliationRejected =
    !prepared.charge.laonpayChargeId &&
    !result.ok &&
    result.outcome === "REJECTED";

  if (
    !result.ok ||
    result.data.charge.externalOrderId !== prepared.charge.order.id ||
    result.data.charge.amount !== prepared.charge.amount ||
    (prepared.charge.laonpayChargeId &&
      result.data.charge.id !== prepared.charge.laonpayChargeId)
  ) {
    await prisma.shopBillingCharge
      .updateMany({
        where: {
          id: prepared.charge.id,
          userId: user.id,
          status: { in: ["REQUESTING", "PENDING", "UNKNOWN"] },
        },
        data: {
          status: "UNKNOWN",
          failureCode: reconciliationRejected
            ? result.errorCode?.slice(0, 64) ?? "PARTNER_REJECTED"
            : "RESULT_UNCONFIRMED",
          // ID 없는 POST가 명시적으로 거절되면 응답 유실 대사가 아니므로,
          // 다음 상태조회에서 같은 POST를 다시 만들지 않게 남은 시도를 소진한다.
          ...(reconciliationRejected ? { requestAttempts: 2 } : {}),
        },
      })
      .catch(() => undefined);
    return {
      ok: false,
      error: "결제 결과를 확인하지 못했습니다. 새로 결제하지 말고 고객센터에 문의해 주세요.",
    };
  }

  const remoteCharge = result.data.charge;
  const remoteStatus =
    remoteCharge.status === "PAID" || remoteCharge.status === "DECLINED"
      ? remoteCharge.status
      : remoteCharge.status === "PENDING" || remoteCharge.status === "UNKNOWN"
        ? remoteCharge.status
        : "UNKNOWN";

  const finalized = await prisma.$transaction(async (tx) => {
    await acquireTransactionLock(tx, `order:${prepared.charge.order.id}`);
    await acquireTransactionLock(
      tx,
      `billing-method:${prepared.charge.paymentMethod.id}`,
    );
    await acquireTransactionLock(tx, `billing-charge:${prepared.charge.id}`);
    const [order, charge, paymentMethod] = await Promise.all([
      tx.shopOrder.findUnique({ where: { id: prepared.charge.order.id } }),
      tx.shopBillingCharge.findUnique({ where: { id: prepared.charge.id } }),
      tx.shopBillingPaymentMethod.findUnique({
        where: { id: prepared.charge.paymentMethod.id },
      }),
    ]);
    if (
      !order ||
      !charge ||
      !paymentMethod ||
      order.userId !== user.id ||
      charge.userId !== user.id ||
      paymentMethod.userId !== user.id ||
      charge.orderId !== order.id ||
      charge.paymentMethodId !== paymentMethod.id
    ) {
      return { ok: false as const };
    }
    if (order.status === "PAID" && charge.status === "PAID") {
      return { ok: true as const, status: "PAID" as const };
    }
    if (order.status === "FAILED" && charge.status === "DECLINED") {
      return { ok: true as const, status: "DECLINED" as const };
    }
    if (
      order.status !== "PENDING" ||
      order.approvalNo !== LAONPAY_BILLING_PROCESSING_MARKER ||
      !["REQUESTING", "PENDING", "UNKNOWN"].includes(charge.status)
    ) {
      return { ok: false as const };
    }
    if (
      (charge.laonpayChargeId && charge.laonpayChargeId !== remoteCharge.id) ||
      (charge.providerPaymentId !== null &&
        charge.providerPaymentId !== remoteCharge.paymentId)
    ) {
      await tx.shopBillingCharge.update({
        where: { id: charge.id },
        data: { status: "UNKNOWN", failureCode: "RESULT_ID_MISMATCH" },
      });
      return { ok: true as const, status: "UNKNOWN" as const };
    }

    const sharedChargeData = {
      laonpayChargeId: remoteCharge.id,
      providerPaymentId: remoteCharge.paymentId,
      failureCode: remoteCharge.error?.code?.slice(0, 64) ?? null,
    };
    if (remoteStatus === "PAID") {
      await tx.shopBillingCharge.update({
        where: { id: charge.id },
        data: { ...sharedChargeData, status: "PAID" },
      });
      await tx.shopOrder.update({
        where: { id: order.id },
        data: {
          status: "PAID",
          paidAt: new Date(),
          approvalNo: null,
          pgTrno: null,
          cardName: createLaonpayBillingOrderCardName(paymentMethod.cardName),
        },
      });
      return { ok: true as const, status: "PAID" as const };
    }
    if (remoteStatus === "DECLINED") {
      await tx.shopBillingCharge.update({
        where: { id: charge.id },
        data: { ...sharedChargeData, status: "DECLINED" },
      });
      await tx.shopOrder.update({
        where: { id: order.id },
        data: { status: "FAILED", approvalNo: null },
      });
      return { ok: true as const, status: "DECLINED" as const };
    }
    await tx.shopBillingCharge.update({
      where: { id: charge.id },
      data: { ...sharedChargeData, status: remoteStatus },
    });
    return { ok: true as const, status: remoteStatus };
  }, TX_OPTIONS).catch(() => null);

  if (!finalized?.ok) {
    return { ok: false, error: "결제 상태 저장을 확인하지 못했습니다. 잠시 후 다시 확인해 주세요." };
  }
  revalidatePath(`/order/${parsed.data.orderId}`);
  revalidatePath("/mypage");
  return { ok: true, status: finalized.status };
}

export async function refreshBillingChargeStatusFormAction(
  orderId: string,
  _formData: FormData,
): Promise<void> {
  const result = await refreshBillingChargeStatusAction({ orderId });
  const outcome = result.ok ? result.status.toLowerCase() : "error";
  redirect(`/order/${encodeURIComponent(orderId)}?billingRefresh=${outcome}`);
}

// 브라우저는 주문 ID만 전달한다. 로그인한 주문자의 원장과 서버 간 조회로만 결과를 반영한다.
export async function refreshCardOrderAction(orderId: string): Promise<string> {
  if (!isLaonpayCardOrder(orderId)) redirect("/mypage");
  const user = await requireShopUser(`/order/${orderId}?laonpay=1`);
  const result = await syncCardOrder(orderId, user.id);
  return cardStatusPath(orderId, result);
}

export async function refreshCardOrderFormAction(orderId: string): Promise<never> {
  redirect(await refreshCardOrderAction(orderId));
}

// 시도 ID는 이 화면의 응답으로만 전달한다. URL·로그인 복귀 주소에는 남기지 않는다.
export async function inspectCardOrderAction(orderId: string) {
  if (!isLaonpayCardOrder(orderId)) redirect("/mypage");
  const user = await requireShopUser(`/order/${orderId}?laonpay=1`);
  const result = await inspectCardOrder(orderId, user.id);
  return {
    path: cardStatusPath(orderId, result),
    attemptId: result.attemptId ?? null,
    nextCheckAt: result.nextCheckAt ?? null,
  };
}

export async function resumeCardOrderAction(orderId: string, attemptId: string): Promise<string> {
  if (!isLaonpayCardOrder(orderId)) redirect("/mypage");
  const user = await requireShopUser(`/order/${orderId}?laonpay=1`);
  return resumeCardCheckout(orderId, user.id, attemptId);
}

export async function continueCardOrderAction(orderId: string): Promise<string> {
  if (!isLaonpayCardOrder(orderId)) redirect("/mypage");
  const user = await requireShopUser(`/order/${orderId}?laonpay=1`);
  return cardCheckoutDestination(orderId, user.id, "CONTINUE");
}

export async function continueCardOrderFormAction(orderId: string): Promise<never> {
  redirect(await continueCardOrderAction(orderId));
}

// ── 결제 재개 — 결제창이 닫혔거나 실패한 주문(PENDING/FAILED)을 같은 주문번호로 다시 결제 ──

const retrySchema = z.object({
  orderId: z.string().min(1),
  method: z.enum(["card", "kakaopay", "naverpay", "bank", "oneclick"]),
  billingCardId: z.string().optional(), // 폐기된 oneclick 화면의 재전송 호환용
});

export type RetryPaymentResult =
  | { ok: true; formAction: string; formFields: Record<string, string> }
  | { ok: true; redirect: string }
  | { ok: false; error: string };

export async function retryPaymentAction(input: {
  orderId: string;
  method: "card" | "kakaopay" | "naverpay" | "bank" | "oneclick";
  billingCardId?: string;
}): Promise<RetryPaymentResult> {
  const user = await requireShopUser();
  const parsed = retrySchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "입력값을 확인해 주세요." };
  const { orderId, method } = parsed.data;
  if (isLaonpayCardOrder(orderId)) {
    return { ok: false, error: "기존 카드 주문에서 결제 상태를 확인해 주세요." };
  }
  const disabledBilling = getDisabledBillingResult(method);
  if (disabledBilling) return disabledBilling;

  // 주문 잠금과 상품 행 잠금 안에서 재고를 다시 확인한다. 실패 주문도 같은 주문번호로만
  // 재개하며, 이미 결제된 주문은 어떤 재시도도 상태를 바꾸지 않는다.
  const prepared = await prisma.$transaction(async (tx) => {
    await acquireTransactionLock(tx, `card-checkout-user:${user.id}`);
    if (isBillingIntegrationAccount(user.email)) {
      await acquireTransactionLock(tx, `billing-checkout-user:${user.id}`);
      const unresolvedOtherOrder = await tx.shopOrder.findFirst({
        where: {
          userId: user.id,
          id: { not: orderId },
          status: "PENDING",
          approvalNo: LAONPAY_BILLING_PROCESSING_MARKER,
        },
        select: { id: true },
      });
      if (unresolvedOtherOrder) {
        return {
          ok: false as const,
          error:
            "다른 주문의 등록카드 결제 결과를 확인 중입니다. 새로 결제하지 말고 주문내역에서 상태를 확인해 주세요.",
        };
      }
    }
    await acquireTransactionLock(tx, `order:${orderId}`);
    const order = await tx.shopOrder.findUnique({ where: { id: orderId }, include: { items: true } });
    if (!order || order.userId !== user.id || !["PENDING", "FAILED"].includes(order.status) || order.items.length === 0) {
      return { ok: false as const, error: "결제를 진행할 수 없는 주문입니다." };
    }
    if (isPaymentProcessingMarker(order.approvalNo)) {
      return { ok: false as const, error: "결제 결과를 확인 중입니다. 잠시 후 주문내역을 확인해 주세요." };
    }
    if (await pendingCardForCart(tx, user.id, order.items)) {
      return { ok: false as const, error: "같은 상품의 카드결제가 진행 중입니다. 기존 주문을 확인해 주세요." };
    }
    const inventory = await lockAndValidateInventory(tx, order.items, order.id);
    if (!inventory.ok) {
      if (order.status !== "FAILED") {
        await tx.shopOrder.update({ where: { id: order.id }, data: { status: "FAILED" } });
      }
      return inventory;
    }
    const pendingOrder = await tx.shopOrder.update({
      where: { id: order.id },
      data: { status: "PENDING" },
      include: { items: true },
    });
    return { ok: true as const, order: pendingOrder };
  }, TX_OPTIONS).catch(() => null);

  if (!prepared) return { ok: false, error: "결제 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." };
  if (!prepared.ok) return { ok: false, error: prepared.error };
  const order = prepared.order;
  const base = process.env.SHOP_APP_URL ?? "http://localhost:3003";
  const goodsName =
    order.items.length > 1 ? `${order.items[0].name} 외 ${order.items.length - 1}건` : order.items[0].name;

  // 승인 전 시도는 동일 moid 재사용 가능 — 새 주문을 만들지 않아 주문번호가 유지된다
  const res = await getPgProvider().createAuthOrder({
    paymentId: order.id,
    payMethod: method as "card" | "kakaopay" | "naverpay" | "bank",
    moid: order.moid,
    amount: order.totalAmount,
    goodsName: sanitizePgParam(goodsName),
    ordername: sanitizePgParam(user.name),
    buyerPhone: (order.receiverPhone ?? user.phone ?? "").replace(/\D/g, ""),
    buyerEmail: user.email,
    storeId: "2999199999", // 테스트 MID (실제 sndStoreid는 KSPAY_STORE_ID env 사용)
    returnUrl: `${base}/order/${order.id}`,
    callbackUrl: `${base}/api/pg/kspay/callback`,
    resultToken: createKspayResultToken(order),
  });

  if (res.formAction && res.formFields) {
    return { ok: true, formAction: res.formAction, formFields: res.formFields };
  }
  return { ok: false, error: "결제창을 열 수 없습니다. (PG 설정 확인)" };
}
