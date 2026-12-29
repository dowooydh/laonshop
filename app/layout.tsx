import { Suspense } from "react";
import Loading from "./loading";
import "./globals.css";
import type { Metadata } from "next";
import Link from "next/link";
import { getShopUser } from "@/lib/auth";
import { logoutAction } from "./(auth)/actions";
import { fontDisplay, fontMono } from "./fonts";
import { CartAuthSync } from "@/components/cart-auth-sync";
import { CartBadge } from "@/components/cart-badge";

export const metadata: Metadata = {
  metadataBase: new URL("https://laonshop.com"),
  title: { default: "LAON SHOP — 나다운 일상을 입다", template: "%s · LAON SHOP" },
  description: "LAON SHOP — 일상에 어울리는 남성·여성 의류와 잡화. 상품을 둘러보고 구매후기와 배송 정보를 확인하세요. 전 상품 무료배송.",
  openGraph: {
    siteName: "LAON SHOP",
    locale: "ko_KR",
    type: "website",
  },
  twitter: { card: "summary_large_image" },
};

export default async function ShopLayout({ children }: { children: React.ReactNode }) {
  const user = await getShopUser();

  return (
    <html lang="ko" className={`${fontDisplay.variable} ${fontMono.variable}`}>
      <head>
        {/* Pretendard(globals.css @import) CDN 선연결 — 렌더 블로킹 체인 완화 */}
        <link rel="preconnect" href="https://cdn.jsdelivr.net" crossOrigin="anonymous" />
      </head>
      <body className="flex min-h-dvh flex-col">
        {/* 로그아웃·계정 전환 시 이전 사용자 카트 정리 */}
        <CartAuthSync userId={user?.id ?? null} />
        {/* a11y — 키보드 사용자 본문 바로가기 (포커스 시에만 노출) */}
        <a
          href="#main"
          className="sr-only z-50 focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:rounded-[var(--radius-md)] focus:bg-raised focus:px-4 focus:py-2 focus:text-step--1 focus:text-fg"
        >
          본문 바로가기
        </a>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="no-print z-40 border-b border-line">
            <div className="glass">
              <div className="mx-auto flex min-h-16 max-w-6xl flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 py-1 min-[360px]:px-3 sm:px-6 sm:py-2">
                <div className="flex max-w-full shrink-0 flex-wrap items-center gap-x-6 gap-y-1">
                  <Link
                    href="/"
                    className="flex min-h-11 shrink-0 items-center font-display text-lg font-bold tracking-tight text-fg transition-opacity hover:opacity-70 min-[360px]:text-xl"
                  >
                    LAON<span>SHOP</span>
                  </Link>
                  <nav className="hidden items-center gap-1 text-step--1 sm:flex">
                    <Link
                      href="/shop/men"
                      className="inline-flex min-h-11 min-w-11 items-center justify-center whitespace-nowrap rounded-[var(--radius-sm)] px-3 py-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg"
                    >
                      남성의류
                    </Link>
                    <Link
                      href="/shop/women"
                      className="inline-flex min-h-11 min-w-11 items-center justify-center whitespace-nowrap rounded-[var(--radius-sm)] px-3 py-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg"
                    >
                      여성의류
                    </Link>
                    <Link
                      href="/search"
                      className="inline-flex min-h-11 min-w-11 items-center justify-center whitespace-nowrap rounded-[var(--radius-sm)] px-3 py-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg"
                    >
                      검색
                    </Link>
                  </nav>
                </div>
                <nav className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1 text-step--1 sm:gap-2">
                  <Link
                    href="/cart"
                    className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg sm:gap-1.5 sm:px-3"
                  >
                    <span className="sm:hidden">카트</span><span className="hidden sm:inline">장바구니</span>
                    <CartBadge />
                  </Link>
                  {user ? (
                    <>
                      <Link
                        href={user.role === "ADMIN" ? "/admin" : "/mypage"}
                        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg sm:px-3"
                      >
                        {user.role === "ADMIN" ? (
                          <span>관리</span>
                        ) : (
                          <><span className="sm:hidden">마이</span><span className="hidden sm:inline">마이페이지</span></>
                        )}
                      </Link>
                      <form action={logoutAction} className="shrink-0">
                        <button
                          type="submit"
                          className="min-h-11 whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-fg-subtle transition-colors duration-fast hover:text-fg sm:px-3"
                        >
                          <span className="sm:hidden">나가기</span><span className="hidden sm:inline">로그아웃</span>
                        </button>
                      </form>
                    </>
                  ) : (
                    <>
                      <Link
                        href="/login"
                        className="flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg sm:px-3"
                      >
                        로그인
                      </Link>
                      <Link
                        href="/register"
                        className="flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-[var(--radius-pill)] bg-accent-cyan px-3 font-medium text-void shadow-glow-cyan transition-[filter] duration-fast hover:brightness-110 sm:px-4"
                      >
                        <span className="sm:hidden">가입</span><span className="hidden sm:inline">회원가입</span>
                      </Link>
                    </>
                  )}
                </nav>
              </div>
              <form action="/search" method="get" role="search" className="mx-auto max-w-6xl px-4 pb-3 sm:px-6">
                <label htmlFor="store-search" className="sr-only">상품명 또는 카테고리 검색</label>
                <div className="flex min-w-0 rounded-[var(--radius-sm)] border border-line bg-raised">
                  <input id="store-search" name="q" type="search" maxLength={50} placeholder="오늘 찾는 옷은 무엇인가요?" className="h-11 min-w-0 flex-1 bg-transparent px-3 text-sm text-fg placeholder:text-fg-subtle" />
                  <button type="submit" className="min-h-11 min-w-14 px-3 text-sm font-semibold">검색</button>
                </div>
              </form>
              {/* 모바일 — 젠더 카테고리 진입 경로 (데스크톱 nav가 hidden sm:flex라 뷰포트 절반에서 끊기는 동선 복원) */}
              <nav className="flex min-h-12 flex-wrap items-center justify-evenly gap-1 border-t border-line px-2 py-1 text-step--1 sm:hidden">
                <Link
                  href="/shop/men"
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg"
                >
                  남성의류
                </Link>
                <Link
                  href="/shop/women"
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg"
                >
                  여성의류
                </Link>
                <Link
                  href="/search"
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-fg-muted transition-colors duration-fast hover:bg-raised hover:text-fg"
                >
                  검색
                </Link>
              </nav>
            </div>
          </header>

          <main id="main" tabIndex={-1} className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 focus:outline-none sm:px-6">
            {/* 공통 헤더·푸터와 별도로 라우터의 첫 콘텐츠가 준비될 때까지 본문 경계를 유지한다. */}
            <Suspense fallback={<Loading />}>{children}</Suspense>
          </main>

          {/* 카드사 심사 필수 — 사업자정보 + 정책 링크 */}
          <footer className="no-print border-t border-line bg-base">
            <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
              <div className="flex flex-col gap-8 sm:flex-row sm:items-start sm:justify-between">
                <div className="max-w-sm">
                  <p className="font-display text-lg font-bold text-fg">
                    LAON<span>SHOP</span>
                  </p>
                  <p className="mt-3 text-step--1 leading-relaxed text-fg-muted">
                    매일 입고 싶은 옷을 고르는 곳. ㈜커스텀오더가 운영하는 패션 셀렉트샵입니다.
                  </p>
                </div>
                <div className="flex flex-wrap gap-x-6 gap-y-2 text-step--1">
                  <Link href="/policy/terms" className="inline-flex min-h-11 items-center break-keep text-fg-muted transition-colors hover:text-accent-cyan">
                    이용약관
                  </Link>
                  <Link href="/policy/privacy" className="inline-flex min-h-11 items-center break-keep text-fg-muted transition-colors hover:text-accent-cyan">
                    개인정보처리방침
                  </Link>
                  <Link href="/policy/refund" className="inline-flex min-h-11 items-center break-keep text-fg-muted transition-colors hover:text-accent-cyan">
                    청약철회·교환·환불 안내
                  </Link>
                  <Link href="/policy/shipping" className="inline-flex min-h-11 items-center break-keep text-fg-muted transition-colors hover:text-accent-cyan">
                    배송 안내
                  </Link>
                  <Link href="/support" className="inline-flex min-h-11 items-center break-keep text-fg-muted transition-colors hover:text-accent-cyan">
                    자주 묻는 질문
                  </Link>
                  <a
                    href="https://pf.kakao.com/_UhNxdn/chat"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 items-center break-keep text-fg-muted transition-colors hover:text-accent-cyan"
                  >
                    카카오톡 문의
                  </a>
                </div>
              </div>

              {/* 전자상거래법 제10조 필수 표시 — 값은 ㈜커스텀오더의 사업자 서류와 글자까지 일치 */}
              <div className="mt-10 border-t border-line pt-6 text-step--1 leading-relaxed text-fg-subtle">
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  <span>상호: (주)커스텀오더</span>
                  <span>대표: 유준혁</span>
                  <span>사업자등록번호: 864-88-03054</span>
                  <span>통신판매업신고번호: 2025-성남분당A-0152</span>
                </div>
                <p>사업장 소재지: 경기도 성남시 수정구 청계산로 686, 415호 (판교반도아이비밸리)</p>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  <span className="break-keep">
                    고객센터:{" "}
                    <a
                      href="tel:070-4044-7008"
                      className="inline-flex min-h-11 min-w-11 max-w-full items-center align-middle rounded-[var(--radius-sm)] text-fg-muted hover:text-accent-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-cyan [overflow-wrap:anywhere]"
                    >
                      070-4044-7008
                    </a>
                  </span>
                  <span className="break-keep">평일 09:00–18:00</span>
                  <span className="min-w-0">
                    이메일:{" "}
                    <a
                      href="mailto:custom_sales@customorder.co.kr"
                      className="inline-flex min-h-11 min-w-11 max-w-full items-center align-middle rounded-[var(--radius-sm)] text-fg-muted hover:text-accent-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-cyan [overflow-wrap:anywhere]"
                    >
                      custom_sales@customorder.co.kr
                    </a>
                  </span>
                </div>
                <p className="mt-3">© LAON SHOP · ㈜커스텀오더. 결제는 주문서에 표시된 수단에 따라 LAONPAY(홀빅 인증결제·등록카드) 또는 KSPAY(KSNET)에서 진행됩니다.</p>
              </div>
            </div>
          </footer>
        </div>


      </body>
    </html>
  );
}
