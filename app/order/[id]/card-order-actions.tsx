"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useFormStatus } from "react-dom";
import Link from "next/link";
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
    <div className="flex flex-col gap-2 min-[420px]:flex-row min-[420px]:flex-wrap">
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
  linkExpiresAt,
  linkExpired,
  lookupFailed,
  cancelRequested,
}: {
  orderId: string;
  autoRefresh: boolean;
  linkExpiresAt: number | null;
  linkExpired: boolean;
  lookupFailed: boolean;
  cancelRequested: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const checked = useRef(false);
  const checking = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(lookupFailed);
  const [expired, setExpired] = useState(linkExpired);
  const [ready, setReady] = useState(false);
  const allowContinue = ready && !expired && !failed;

  useEffect(() => {
    if (linkExpiresAt === null || expired) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, linkExpiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [linkExpiresAt, expired]);

  async function checkStatus(event: FormEvent<HTMLFormElement>) {
    checked.current = true;
    const trigger = (event.nativeEvent as SubmitEvent).submitter;
    if (checking.current) {
      event.preventDefault();
      return;
    }
    // React가 버튼을 비활성화하기 전 같은 프레임의 두 번째 제출도 막는다.
    checking.current = true;
    if (allowContinue && trigger?.hasAttribute("data-continue-card")) return;
    event.preventDefault();
    setReady(false);
    setRefreshing(true);
    setFailed(false);
    try {
      // 승인 대조 후에는 전환 대기에 의존하지 않고 서버가 반환한 원주문을 GET으로 연다.
      const path = await refreshCardOrderAction(orderId);
      const prefix = `/order/${encodeURIComponent(orderId)}?cardRefresh=`;
      if (!path.startsWith(prefix)) throw new Error("INVALID_ORDER_PATH");
      // 주소창·이전 탭의 상태는 신뢰하지 않는다. 방금 받은 본인 주문 조회 결과만 사용한다.
      if (linkExpiresAt !== null && (path === prefix + "READY" || path === prefix + "NOT_CREATED")) {
        setReady(true);
        setRefreshing(false);
        checking.current = false;
        return;
      }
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
  useEffect(() => {
    // 뒤로가기로 복원된 화면은 예전 버튼과 제출 잠금까지 복원할 수 있다.
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      checking.current = false;
      setReady(false);
      form.current?.requestSubmit();
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);
  return (
    <form ref={form} className="space-y-3" action={refreshCardOrderFormAction.bind(null, orderId)} onSubmit={checkStatus}>
      {failed && (
        <p role="alert" className="break-keep text-step--1 text-warning">
          최신 상태를 확인하지 못했습니다. 잠시 후 다시 조회해 주세요.
        </p>
      )}
      {linkExpiresAt !== null && (
        <div role="status" className="space-y-2 break-keep text-step--1 leading-relaxed text-fg-muted">
          {allowContinue ? (
            <p>같은 주문에서 결제를 이어갈 수 있습니다. 결제창을 열기 전에 승인 여부를 다시 확인합니다.</p>
          ) : (
            <>
              <p>
                {expired
                  ? "결제 링크가 만료됐습니다. 이전 창에서 진행한 카드 승인은 늦게 반영될 수 있습니다."
                  : "결제창을 닫거나 뒤로 가도 카드 승인이 진행될 수 있습니다. 결과가 확인될 때까지 결제창을 다시 열 수 없습니다."}
              </p>
              <p>
                새로 주문하지 말고 아래에서 결제 상태를 조회해 주세요. 계속 확인 중이면 5분 후에 다시 조회해 주세요.
              </p>
              <p>
                승인 문자를 받았거나 확인이 지연되면 주문번호와 함께{" "}
                <Link href="/support" className="font-medium text-fg underline underline-offset-4">고객센터</Link>에 문의해 주세요.
              </p>
            </>
          )}
        </div>
      )}
      <CardButtons orderId={orderId} allowContinue={allowContinue} cancelRequested={cancelRequested} refreshing={refreshing} />
    </form>
  );
}
