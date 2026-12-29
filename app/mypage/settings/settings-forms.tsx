"use client";
// 설정 폼 3종 — 내 정보 / 비밀번호 변경 / 회원 탈퇴 (마이페이지 톤: 모노 아이브로 + 섹션 분리)
import { Button, FieldError, FieldHint, Input, Label } from "@/lib/ui";
import { AddressInput } from "@/components/address-input";
import { useActionState, useRef, useState, type FormEvent } from "react";
import {
  changePasswordAction,
  deleteAccountAction,
  updateProfileAction,
  type SettingsState,
} from "../actions";

function SavedMark({ show }: { show: boolean }) {
  if (!show) return null;
  return <span className="font-mono text-step--1 text-success">저장되었습니다 ✓</span>;
}

export function ProfileForm({
  initial,
}: {
  initial: { name: string; phone: string; zipcode: string; address: string; addressDetail: string };
}) {
  const [state, action, pending] = useActionState<SettingsState, FormData>(updateProfileAction, {});
  return (
    <form action={action} className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="s-name">이름</Label>
        <Input id="s-name" name="name" defaultValue={initial.name} required />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="s-phone">휴대폰</Label>
        <Input id="s-phone" name="phone" inputMode="numeric" placeholder="010-0000-0000" defaultValue={initial.phone} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="s-zipcode">기본 배송지</Label>
        <AddressInput
          idPrefix="s"
          initial={{ zipcode: initial.zipcode, address: initial.address, addressDetail: initial.addressDetail }}
        />
        <FieldHint>주문서 배송지에 자동으로 채워집니다.</FieldHint>
      </div>
      <FieldError>{state.error}</FieldError>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="secondary" size="md" className="min-h-[44px]" loading={pending}>
          저장
        </Button>
        <SavedMark show={!!state.ok && !pending} />
      </div>
    </form>
  );
}

export function PasswordForm({ minimumLength = 8 }: { minimumLength?: number }) {
  // 세션 쿠키가 교체되면 라우터도 다시 렌더한다. 표시와 중복 제출 방지는
  // 페이지 전환 대신 비밀번호 변경 응답을 기준으로 처리한다.
  const [initial, action] = useActionState<SettingsState, FormData>(changePasswordAction, {});
  const [state, setState] = useState<SettingsState | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending.current) return;
    const form = event.currentTarget;
    sending.current = true;
    setPending(true);
    setState({});
    try {
      const result = await changePasswordAction({}, new FormData(form));
      setState(result);
    } catch {
      setState({ error: "비밀번호 변경 결과를 확인하지 못했습니다. 다시 로그인해 확인해 주세요." });
    } finally {
      form.reset();
      sending.current = false;
      setPending(false);
    }
  }

  return (
    <form action={action} onSubmit={submit} className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="s-cur">현재 비밀번호</Label>
        <Input id="s-cur" name="current" readOnly={pending} type="password" autoComplete="current-password" required />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="s-next">새 비밀번호</Label>
        <Input id="s-next" name="next" readOnly={pending} type="password" autoComplete="new-password" minLength={minimumLength} required />
        <FieldHint>{minimumLength}자 이상 입력해 주세요.</FieldHint>
      </div>
      <FieldError>{(state ?? initial).error}</FieldError>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          variant="secondary"
          size="md"
          className="min-h-[44px] break-keep px-[12px] py-[10px] !h-auto !whitespace-normal"
          loading={pending}
        >
          비밀번호 변경
        </Button>
        <SavedMark show={!!(state ?? initial).ok && !pending} />
      </div>
    </form>
  );
}

export function DeleteAccountForm() {
  const [state, action, pending] = useActionState<SettingsState, FormData>(deleteAccountAction, {});
  const [open, setOpen] = useState(false);

  if (!open) {
    return (
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <p className="break-keep text-step--1 text-fg-subtle">
          탈퇴 시 개인정보는 파기되며, 주문·결제 기록은 법정 보존기간 동안만 보관됩니다.
        </p>
        <Button type="button" variant="ghost" size="sm" className="min-h-11 shrink-0 text-danger hover:text-danger" onClick={() => setOpen(true)}>
          회원 탈퇴
        </Button>
      </div>
    );
  }

  return (
    <form action={action} className="space-y-4">
      <p className="text-step--1 leading-relaxed text-fg-muted">
        탈퇴하면 되돌릴 수 없습니다. 계속하려면 비밀번호를 입력해 주세요.
      </p>
      <div className="space-y-1.5">
        <Label htmlFor="s-del">비밀번호 확인</Label>
        <Input id="s-del" name="password" type="password" autoComplete="current-password" required />
      </div>
      <FieldError>{state.error}</FieldError>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="ghost"
          size="md"
          className="min-h-[44px] min-w-[min(100%,6rem)] px-[12px] py-[10px] !h-auto !whitespace-normal"
          onClick={() => setOpen(false)}
        >
          취소
        </Button>
        <Button
          type="submit"
          variant="danger"
          size="md"
          className="min-h-[44px] min-w-[min(100%,6rem)] break-keep px-[12px] py-[10px] !h-auto !whitespace-normal"
          loading={pending}
        >
          탈퇴하기
        </Button>
      </div>
    </form>
  );
}
