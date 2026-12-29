"use client";

import { useEffect, useRef } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "@/lib/ui/button";
import { continueCardOrderFormAction, refreshCardOrderFormAction } from "../actions";

function CardButtons({
  orderId,
  allowContinue,
  cancelRequested,
}: {
  orderId: string;
  allowContinue: boolean;
  cancelRequested: boolean;
}) {
  const { pending } = useFormStatus();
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
  useEffect(() => {
    // 복귀 시 조회만 한다. 결제창은 고객이 직접 선택하고 서버가 주문을 재확인한 뒤에만 열린다.
    if (!autoRefresh || checked.current || !form.current?.requestSubmit) return;
    checked.current = true;
    form.current.requestSubmit();
  }, [autoRefresh]);
  return (
    <form ref={form} action={refreshCardOrderFormAction.bind(null, orderId)}>
      <CardButtons orderId={orderId} allowContinue={allowContinue} cancelRequested={cancelRequested} />
    </form>
  );
}
