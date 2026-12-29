"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "@/lib/ui/button";
import { continueCardOrderFormAction, refreshCardOrderAction, refreshCardOrderFormAction } from "../actions";

function CardButtons({
  orderId,
  allowContinue,
  cancelRequested,
  refreshing,
}: {
  orderId: string;
  allowContinue: boolean;
  cancelRequested: boolean;
  refreshing: boolean;
}) {
  const pending = useFormStatus().pending || refreshing;
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        type="submit"
        disabled={pending}
        variant="outline"
        className="min-h-11 flex-1"
      >
        {cancelRequested ? "취소 상태 조회" : "결제 상태 조회"}
      </Button>
      {allowContinue && (
        <Button
          type="submit"
          data-continue-card=""
          formAction={continueCardOrderFormAction.bind(null, orderId)}
          disabled={pending}
          className="min-h-11 flex-1"
        >
          결제창 이어 열기
        </Button>
      )}
      {pending && (
        <p role="status" className="w-full text-center text-step--1 text-fg-muted">
          주문 상태를 확인하고 있습니다.
        </p>
      )}
    </div>
  );
}

export function CardOrderActions({
  orderId,
  autoRefresh,
  allowContinue,
  cancelRequested,
}: {
  orderId: string;
  autoRefresh: boolean;
  allowContinue: boolean;
  cancelRequested: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const checked = useRef(false);
  const checking = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);

  async function checkStatus(event: FormEvent<HTMLFormElement>) {
    // 이어 열기는 사용자가 직접 고른 경우에만 기존 서버 액션에 맡긴다.
    checked.current = true;
    const trigger = (event.nativeEvent as SubmitEvent).submitter;
    if (trigger?.hasAttribute("data-continue-card") && !checking.current) return;
    event.preventDefault();
    if (checking.current) return;
    checking.current = true;
    setRefreshing(true);
    setFailed(false);
    try {
      // 승인 대조 후에는 전환 대기에 의존하지 않고 서버가 반환한 원주문을 GET으로 연다.
      const path = await refreshCardOrderAction(orderId);
      if (!path.startsWith(`/order/${encodeURIComponent(orderId)}?cardRefresh=`)) throw new Error("INVALID_ORDER_PATH");
      window.location.replace(path);
    } catch {
      checking.current = false;
      setRefreshing(false);
      setFailed(true);
    }
  }

  useEffect(() => {
    // 복귀 시 조회만 한다. 결제창은 고객이 직접 선택하고 서버가 주문을 재확인한 뒤에만 열린다.
    if (!autoRefresh || checked.current || !form.current?.requestSubmit) return;
    checked.current = true;
    form.current.requestSubmit();
  }, [autoRefresh]);
  return (
    <form ref={form} action={refreshCardOrderFormAction.bind(null, orderId)} onSubmit={checkStatus}>
      <CardButtons orderId={orderId} allowContinue={allowContinue} cancelRequested={cancelRequested} refreshing={refreshing} />
      {failed && <p role="alert" className="mt-2 text-step--1 text-warning">결제 상태를 확인하지 못했습니다. 잠시 후 다시 조회해 주세요.</p>}
    </form>
  );
}
