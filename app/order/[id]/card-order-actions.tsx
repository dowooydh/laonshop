"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useFormStatus } from "react-dom";
import Link from "next/link";
import { cardCheckoutUrl, isCardAttemptId } from "@/lib/laonpay/card-id";
import { Button } from "@/lib/ui/button";
import {
  continueCardOrderAction,
  continueCardOrderFormAction,
  inspectCardOrderAction,
  refreshCardOrderFormAction,
  resumeCardOrderAction,
} from "../actions";

type Option = { kind: "continue" } | { kind: "resume"; attemptId: string } | { kind: "blocked"; nextCheckAt: string | null };

function CardButtons({
  orderId,
  allowContinue,
  onResume,
  cancelRequested,
  refreshing,
}: {
  orderId: string;
  allowContinue: boolean;
  onResume?: () => void;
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
      {onResume && (
        <Button type="button" onClick={onResume} disabled={pending} className="h-auto min-h-11 whitespace-normal break-keep py-2">
          이전 창 종료 후 다시 결제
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
  const checking = useRef<symbol | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(lookupFailed);
  const [expired, setExpired] = useState(linkExpired);
  const [option, setOption] = useState<Option | null>(null);
  const active = expired || failed ? null : option;
  const allowContinue = active?.kind === "continue";
  const nextCheckAt = option?.kind === "blocked" ? option.nextCheckAt : null;

  useEffect(() => {
    if (linkExpiresAt === null || expired) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, linkExpiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [linkExpiresAt, expired]);

  function checkStatus(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trigger = (event.nativeEvent as SubmitEvent).submitter;
    void run(allowContinue && trigger?.hasAttribute("data-continue-card") ? { kind: "continue" } : null);
  }

  async function run(open: Extract<Option, { kind: "resume" | "continue" }> | null) {
    checked.current = true;
    // React가 버튼을 비활성화하기 전 같은 프레임의 두 번째 제출도 막는다.
    if (checking.current) return;
    const request = Symbol();
    checking.current = request;
    setOption(null);
    setRefreshing(true);
    setFailed(false);
    try {
      const result: { path: string; attemptId?: string | null; nextCheckAt?: string | null } = open?.kind === "resume"
        ? { path: await resumeCardOrderAction(orderId, open.attemptId) }
        : open?.kind === "continue"
          ? { path: await continueCardOrderAction(orderId) }
          : await inspectCardOrderAction(orderId);
      if (checking.current !== request) return;
      const { path } = result;
      if (open && cardCheckoutUrl.test(path) && linkExpiresAt !== null && Date.now() < linkExpiresAt) {
        // 외부 결제창에서 다시 뒤로 가도 이 주문의 조회 화면으로 돌아오게 한다.
        window.location.assign(path);
        return;
      }
      const prefix = `/order/${encodeURIComponent(orderId)}?cardRefresh=`;
      if (!path.startsWith(prefix)) throw new Error("INVALID_ORDER_PATH");
      // 주소창·이전 탭의 상태는 신뢰하지 않는다. 방금 받은 본인 주문 조회 결과만 사용한다.
      if (!open && linkExpiresAt !== null &&
        (path === prefix + "READY" || path === prefix + "NOT_CREATED" || path === prefix + "PENDING")) {
        if (path !== prefix + "PENDING") setOption({ kind: "continue" });
        else if (isCardAttemptId(result.attemptId)) setOption({ kind: "resume", attemptId: result.attemptId });
        else setOption({ kind: "blocked", nextCheckAt: result.nextCheckAt ?? null });
        setRefreshing(false);
        checking.current = null;
        return;
      }
      // 같은 상태로 돌아올 때도 새 문서에서 주문과 버튼 잠금을 갱신한다.
      window.location.replace(path);
    } catch {
      if (checking.current !== request) return;
      checking.current = null;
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
      checking.current = null;
      setOption(null);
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
          {active?.kind === "resume" ? (
            <>
              <p>조회 시점에 이전 결제는 승인되지 않았습니다.</p>
              <p>다시 결제를 누르면 승인 여부를 한 번 더 확인합니다. 승인이 없으면 이전 창에서 결제를 차단하고 같은 주문과 금액으로 결제창을 새로 엽니다.</p>
            </>
          ) : allowContinue ? (
            <p>같은 주문에서 결제를 이어갈 수 있습니다. 결제창을 열기 전에 승인 여부를 다시 확인합니다.</p>
          ) : (
            <>
              <p>
                {expired
                  ? "결제 링크가 만료됐습니다. 이전 창에서 진행한 카드 승인은 늦게 반영될 수 있습니다."
                  : "결제창을 닫거나 뒤로 가도 카드 승인이 진행될 수 있습니다. 결과가 확인될 때까지 결제창을 다시 열 수 없습니다."}
              </p>
              <p>
                새로 주문하지 말고 이 주문에서 결제 상태를 확인해 주세요.{" "}
                {nextCheckAt ? (
                  <>다음 조회 권장 시각은 <time dateTime={nextCheckAt}>{new Date(nextCheckAt).toLocaleString("ko-KR", {
                    timeZone: "Asia/Seoul", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
                  })}</time>(한국 시간)입니다.</>
                ) : "결과가 나오지 않으면 5분 후에 다시 조회해 주세요."}
              </p>
              <p>
                승인 문자를 받았거나 확인이 지연되면 주문번호와 함께{" "}
                <Link href="/support" className="font-medium text-fg underline underline-offset-4">고객센터</Link>에 문의해 주세요.
              </p>
            </>
          )}
        </div>
      )}
      <CardButtons
        orderId={orderId}
        allowContinue={allowContinue}
        onResume={active?.kind === "resume" ? () => void run(active) : undefined}
        cancelRequested={cancelRequested}
        refreshing={refreshing}
      />
    </form>
  );
}
