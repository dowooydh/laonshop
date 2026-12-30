// Independent browser/HTTP QA. Requires a production build served only on loopback.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { createBrowserHarness, requestDisposition, verifySelfHostedFonts } from "./browser-qa-support.mjs";
const require = createRequire(import.meta.url);
const state = JSON.parse(readFileSync(process.env.QA_STATE_FILE, "utf8"));
assert.equal(new URL(state.databaseUrl).hostname, "127.0.0.1");
const { PrismaClient } = require("@prisma/client");
const db = new PrismaClient({ datasources: { db: { url: state.databaseUrl } } });
const output = process.env.QA_OUTPUT_DIR || `${process.cwd()}/tests/reports/2026-11-04-shop-upgrade`;
const harness = createBrowserHarness({ suite: "commerce", output });
const { chromium } = await import(process.env.QA_PLAYWRIGHT_MODULE);
const browser = harness.wrap(await harness.operation("setup", () => chromium.launch({ executablePath: process.env.QA_CHROME_EXECUTABLE, headless: true, timeout: 15000, args: ["--no-sandbox"] })));
const base = `http://localhost:${state.appPort}`;
const f = state.fixtures;
const checks = [], consoleErrors = [], pageErrors = [], externalWrites = [], overlaps = [];
let externalRequests = 0, selfHostedFontsLoaded = false;
const deniedProviders = [], contexts = new Set();
const check = (name, fn) => harness.check(name, async () => {
  await fn();
  // Keep the exact first failing step in commerce-progress as well as the final assertion.
  assert.deepEqual(pageErrors, []);
}, checks);
async function context(role) {
  const ctx = await harness.configure(await browser.newContext({ viewport: { width: 1280, height: 960 }, reducedMotion: "reduce" }));
  contexts.add(ctx);
  if (role) await ctx.addCookies([{ name: "laonshop_session", value: f.cookies[role], url: base, httpOnly: true, sameSite: "Lax" }]);
  await ctx.route("**/*", route => {
    const request = route.request(), disposition = requestDisposition(request.url(), request.method());
    if (!disposition.local) {
      externalRequests += 1;
      if (disposition.provider) deniedProviders.push("provider");
      if (disposition.externalWrite) externalWrites.push("external-write");
      return route.abort();
    }
    return route.continue();
  });
  return ctx;
}
// Record only resource classes. A failed catalog image must not hide a failed order action.
const failedResources = { remoteImageProxy: 0, localImageProxy: 0, cardOrder: 0, other: 0 };
const networkFailures = { external: 0, cardOrder: 0, other: 0 };
// Chromium may emit multiple console events for a single failed request.
// Attribute the events by browser location as well as the request listener.
// Only category counts are retained, never query strings, URLs or order IDs.
const browserSources = { console: {}, failed: {}, http: {}, cardConsole: {}, cardFailed: {}, cardHttp: {} };
function sourceKind(raw) {
  if (!URL.canParse(raw)) return "unknown";
  const url = new URL(raw);
  if (url.hostname === "cdn.jsdelivr.net" && url.pathname.endsWith("/pretendardvariable-dynamic-subset.min.css")) return "fontCSS";
  if (url.hostname === "pay.laonpay.com" && url.pathname === "/favicon.ico") return "fixtureIcon";
  if (url.origin !== base) return requestDisposition(raw).provider ? "provider" : "external";
  if (url.pathname === "/_next/image" && url.searchParams.get("url")?.startsWith("https://")) return "remoteImage";
  if (/^\/(?:checkout|order|api\/pg|api\/partner)(?:\/|$)/.test(url.pathname)) return "payment";
  if (url.pathname.startsWith("/_next/static/")) return "static";
  return "otherLocal";
}
function collect(page, card = false) {
  const count = (kind, raw) => {
    const source = sourceKind(raw);
    const add = bucket => { bucket[source] = (bucket[source] ?? 0) + 1; };
    add(browserSources[kind]);
    if (card) add(browserSources["card" + kind[0].toUpperCase() + kind.slice(1)]);
  };
  page.on("pageerror", e => pageErrors.push(e.message));
  page.on("console", m => {
    if (m.type() !== "error") return;
    consoleErrors.push(m.text());
    count("console", m.location().url);
  });
  page.on("requestfailed", request => {
    if (request.failure()?.errorText !== "net::ERR_FAILED") return;
    count("failed", request.url());
    if (!requestDisposition(request.url(), request.method()).local) networkFailures.external++;
    else if (new URL(request.url()).pathname.startsWith("/order/lh")) networkFailures.cardOrder++;
    else networkFailures.other++;
  });
  page.on("response", response => {
    if (response.status() < 500) return;
    count("http", response.url());
    const url = new URL(response.url());
    if (url.pathname === "/_next/image") {
      const source = url.searchParams.get("url") ?? "";
      if (source.startsWith("https://")) failedResources.remoteImageProxy++;
      else failedResources.localImageProxy++;
    } else if (url.pathname.startsWith("/order/lh")) {
      failedResources.cardOrder++;
    } else {
      failedResources.other++;
    }
  });
}
async function go(page, path) { const response = await page.goto(`${base}${path}`, { waitUntil: "networkidle" }); assert.ok(response && response.status() < 400, `${path}: ${response?.status()}`); await harness.fontsReady(page); }
async function replay(ctx, captured) {
  return ctx.request.post(captured.url, { headers: { "Next-Action": captured.action, "Content-Type": captured.contentType, Origin: base }, data: captured.body });
}
try {
  const guest = await context();
  const page = await guest.newPage(); collect(page);
  const fontResponses = [];
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin === base && /^\/_next\/static\/media\/[^/]+\.woff2$/.test(url.pathname)) fontResponses.push({ url: url.href, status: response.status() });
  });
  await check("self-hosted display and mono fonts are loaded", async () => {
    await go(page, "/");
    selfHostedFontsLoaded = await verifySelfHostedFonts(page, harness, fontResponses, base);
  });
  const routes = ["/", "/shop/men", "/shop/women", "/search?q=%EB%8B%88%ED%8A%B8", `/product/${f.productId}`, "/support"];
  if (!process.env.QA_SKIP_PUBLIC) for (const width of [320, 390, 1280]) for (const scale of [1, 2]) for (const path of routes) {
    await check(`public ${width}px ${scale * 100}% ${path.split("?")[0]}`, async () => {
      await page.setViewportSize({ width, height: 960 }); await go(page, path);
      await page.evaluate(scale => { document.documentElement.style.fontSize = `${16 * scale}px`; }, scale);
      await page.waitForTimeout(100);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert.ok(overflow <= 1, `overflow ${overflow}px at ${width}/${scale}/${path}`);
      assert.equal(await page.locator("main").count(), 1);
      if (path.startsWith("/product/")) {
        const link = page.locator('a[href="#reviews"]').first();
        if (await link.count()) {
          await link.click(); await page.waitForTimeout(150);
          const boxes = await page.evaluate(() => {
            const h = document.querySelector("header")?.getBoundingClientRect();
            const title = document.querySelector("#reviews-title")?.getBoundingClientRect();
            return { headerBottom: h?.bottom, targetTop: title?.top };
          });
          if (boxes.targetTop !== undefined && boxes.headerBottom !== undefined && boxes.targetTop < boxes.headerBottom - 1) overlaps.push({ width, scale, ...boxes });
        }
      }
      if (scale === 1 && path === "/" && [390, 1280].includes(width)) await page.screenshot({ path: `${output}/home-${width}.png`, fullPage: true });
      if (scale === 1 && width === 390 && path.startsWith("/product/")) { await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(400); await page.screenshot({ path: `${output}/product-390.png`, fullPage: true }); }
    });
  }
  await check("search and category filters work", async () => {
    await page.setViewportSize({ width: 390, height: 900 }); await go(page, "/shop/men");
    const category = page.getByRole("button", { name: "상의", exact: true });
    if (await category.count()) { await category.click(); assert.ok(await page.locator('a[href^="/product/"]').count() > 0); }
    await go(page, "/search?q=qa-no-such-product-20261104"); assert.ok(await page.getByText(/검색 결과가 없습니다/).count());
  });
  await check("product quantity and add-to-cart retain selected option", async () => {
    await go(page, `/product/${f.productId}`);
    await page.getByRole("button", { name: "수량 증가" }).click();
    await page.getByRole("button", { name: "장바구니 담기", exact: true }).click();
    await go(page, "/cart"); assert.ok(await page.getByText(f.productName, { exact: false }).count());
    assert.ok(await page.locator('input, button').count() > 0);
  });
  await check("anonymous protected routes redirect without private data", async () => {
    await page.goto(`${base}/order/${f.orders.delivered.id}/statement`, { waitUntil: "networkidle" });
    assert.equal(new URL(page.url()).pathname, "/login"); assert.equal(await page.getByText(f.orders.delivered.moid).count(), 0);
    await page.goto(`${base}/admin/orders`, { waitUntil: "networkidle" }); assert.equal(new URL(page.url()).pathname, "/login");
    const target = "/order/lh00000000-0000-4000-a000-000000000001?laonpay=1";
    await page.goto(base + target, { waitUntil: "networkidle" });
    assert.equal(new URL(page.url()).pathname, "/login");
    assert.equal(await page.locator('input[name="next"]').getAttribute("value"), target);
    assert.equal(await page.locator('input[type="password"]').count(), 1);
    assert.equal(await page.getByText(f.orders.delivered.moid).count(), 0);
  });
  await guest.close();

  const buyer = await context("buyer"), other = await context("other"), admin = await context("admin");
  const buyerPage = await buyer.newPage(); collect(buyerPage);
  await check("customer statement ownership and print title", async () => {
    await go(buyerPage, `/order/${f.orders.delivered.id}/statement`);
    assert.ok(await buyerPage.getByRole("heading", { name: "주문·배송 내역", exact: true }).count());
    await buyerPage.emulateMedia({ media: "print" });
    assert.equal(await buyerPage.getByRole("heading", { name: "주문·배송 내역", exact: true }).isVisible(), true);
    assert.equal(await buyerPage.locator("body > header").count(), 0);
    await buyerPage.screenshot({ path: `${output}/statement-print.png`, fullPage: true });
    await buyerPage.emulateMedia({ media: "screen" });
    const foreign = await other.request.get(`${base}/order/${f.orders.delivered.id}/statement`); const foreignBody = await foreign.text();
    assert.ok(foreign.status() === 404 || foreignBody.includes("NEXT_HTTP_ERROR_FALLBACK;404")); assert.equal(foreignBody.includes(f.orders.delivered.moid), false);
    const deniedAdmin = await buyer.request.get(`${base}/admin/orders`); const deniedBody = await deniedAdmin.text(); assert.ok(deniedAdmin.status() === 404 || deniedBody.includes("NEXT_HTTP_ERROR_FALLBACK;404"));
    // In preview no partner transport is configured. A return should check this order once,
    // keep the reservation and present no second payment path, including on a small screen.
    const cardId = "lh00000000-0000-4000-a000-000000000001";
    const cardPath = `/order/${cardId}`;
    const card = await db.shopOrder.create({ data: {
      id: cardId, userId: f.users.buyer, moid: "QACARDRETURN001", totalAmount: 11000,
      status: "PENDING", approvalNo: "__LAONPAY_CARD_PROCESSING__",
      items: { create: { productId: f.productId, name: "격리 카드 주문", price: 11000, qty: 1, size: "M" } },
    } });
    const forbidden = await other.request.get(base + cardPath + "?laonpay=1");
    const forbiddenBody = await forbidden.text();
    assert.ok(forbidden.status() === 404 || forbiddenBody.includes("NEXT_HTTP_ERROR_FALLBACK;404"));
    assert.equal(forbiddenBody.includes(card.moid), false);
    let checksSent = 0;
    const cardResponses = [];
    const cardPage = await buyer.newPage(); collect(cardPage, true);
    await cardPage.setViewportSize({ width: 320, height: 800 });
    cardPage.on("request", req => {
      if (req.method() === "POST" && new URL(req.url()).pathname === cardPath) checksSent++;
    });
    cardPage.on("response", response => {
      if (new URL(response.url()).pathname === cardPath && response.request().method() === "POST") {
        cardResponses.push(response.status());
      }
    });
    await cardPage.goto(base + cardPath + "?laonpay=1", { waitUntil: "domcontentloaded" });
    await cardPage.waitForURL(base + cardPath + "?cardRefresh=UNKNOWN", { waitUntil: "networkidle" });
    // URL이 먼저 바뀌어도 최종 응답과 조회 버튼이 실제로 표시되어야 한다.
    await cardPage.getByRole("alert").filter({ hasText: "최신 상태를 확인하지 못했습니다" }).waitFor({ state: "visible" });
    await cardPage.getByRole("button", { name: "결제 상태 조회" }).waitFor({ state: "visible" });
    assert.ok(await cardPage.getByRole("button", { name: "결제 상태 조회" }).isEnabled());
    assert.equal(checksSent, 1);
    assert.equal(await cardPage.getByRole("heading", { name: "카드 결제 상태를 확인해 주세요" }).count(), 1);
    assert.equal(await cardPage.getByRole("button", { name: "결제 상태 조회" }).count(), 1);
    assert.equal(await cardPage.getByRole("button", { name: /이어 열기|다시 결제/ }).count(), 0);
    const notice = cardPage.locator("main form").filter({ hasText: "결제 상태 조회" });
    assert.match(await notice.innerText(), /뒤로 가도 카드 승인이 진행될 수 있습니다/);
    assert.match(await notice.innerText(), /5분 후/);
    assert.equal(await notice.getByRole("link", { name: "고객센터" }).getAttribute("href"), "/support");
    assert.ok(await cardPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

    // A restored page must do a single status check, even with another submit
    // in the same turn. The preview has no credentials to issue a checkout URL.
    async function expectUnknownAfter(submit) {
      const previous = await cardPage.evaluate(() => performance.timeOrigin);
      const nextDocument = cardPage.waitForResponse(response =>
        response.request().isNavigationRequest() && response.request().method() === "GET" &&
        response.url() === base + cardPath + "?cardRefresh=UNKNOWN");
      await notice.evaluate(submit);
      assert.equal((await nextDocument).status(), 200);
      const loaded = await cardPage.waitForFunction(origin => performance.timeOrigin !== origin, previous);
      await loaded.dispose();
      await cardPage.waitForLoadState("networkidle");
      assert.ok(await notice.getByRole("button", { name: "결제 상태 조회" }).isEnabled());
      assert.equal(await notice.getByRole("button", { name: /이어 열기|다시 결제/ }).count(), 0);
    }
    await expectUnknownAfter(form => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      form.requestSubmit();
    });
    assert.equal(checksSent, 2);
    await cardPage.goto(base + cardPath + "?cardRefresh=READY", { waitUntil: "domcontentloaded" });
    await cardPage.waitForURL(base + cardPath + "?cardRefresh=UNKNOWN", { waitUntil: "networkidle" });
    assert.equal(checksSent, 3);
    assert.equal(await cardPage.getByRole("button", { name: /이어 열기|다시 결제/ }).count(), 0);

    // Only simulate the browser's prior READY lookup. The click goes to the
    // real preview action, which must reject continuation and release the UI.
    const attemptId = "ab123456-0000-4000-8000-000000000001";
    const nextCheckAt = new Date(Date.now() + 120000).toISOString();
    let lookup = { status: "READY", attemptId: null, nextCheckAt: null };
    const simulatedLookup = async route => {
      const request = route.request();
      if (request.method() !== "POST") return route.fallback();
      const response = await route.fetch({ maxRedirects: 0 });
      const body = await response.text();
      const pendingPath = cardPath + "?cardRefresh=UNKNOWN";
      assert.ok(body.includes(pendingPath));
      assert.ok(body.includes('"attemptId":null') && body.includes('"nextCheckAt":null'));
      await route.fulfill({ response, body: body.replace(pendingPath, cardPath + "?cardRefresh=" + lookup.status)
        .replace('"attemptId":null', '"attemptId":' + JSON.stringify(lookup.attemptId))
        .replace('"nextCheckAt":null', '"nextCheckAt":' + JSON.stringify(lookup.nextCheckAt)) });
    };
    const lookupUrl = base + cardPath + "?cardRefresh=UNKNOWN";
    await cardPage.route(lookupUrl, simulatedLookup);
    await notice.getByRole("button", { name: "결제 상태 조회" }).click();
    await notice.getByRole("button", { name: "결제창 이어 열기" }).waitFor({ state: "visible" });
    await cardPage.unroute(lookupUrl);
    assert.equal(checksSent, 4);
    await expectUnknownAfter(form => {
      const button = form.querySelector("[data-continue-card]");
      button.click();
      button.click();
    });
    assert.equal(checksSent, 5);
    // A pending decision is not a checkout link. Only an explicit click carries
    // the displayed attempt. Restoring a cached tab must drop that attempt.
    const retry = notice.getByRole("button", { name: "이전 창 종료 후 다시 결제" });
    const check = notice.getByRole("button", { name: "결제 상태 조회" });
    const submitsWithAttempt = [];
    cardPage.on("request", req => {
      if (req.method() === "POST" && req.postData()?.includes(attemptId)) submitsWithAttempt.push(req.url());
    });
    lookup = { status: "PENDING", attemptId: null, nextCheckAt };
    await cardPage.route(lookupUrl, simulatedLookup);
    await check.click();
    await notice.locator("time").waitFor({ state: "visible" });
    assert.equal(await notice.locator("time").getAttribute("datetime"), nextCheckAt);
    assert.equal(await retry.count(), 0);
    lookup = { status: "PENDING", attemptId, nextCheckAt: null };
    await check.click();
    await retry.waitFor({ state: "visible" });
    assert.equal(await retry.getAttribute("type"), "button");
    assert.ok(await cardPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.equal(cardPage.url(), lookupUrl);
    assert.equal(checksSent, 7);
    await cardPage.unroute(lookupUrl);
    await expectUnknownAfter(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    assert.equal(checksSent, 8);
    assert.deepEqual(submitsWithAttempt, []);
    await cardPage.route(lookupUrl, simulatedLookup);
    await check.click();
    await retry.waitFor({ state: "visible" });
    await cardPage.unroute(lookupUrl);
    await expectUnknownAfter(form => {
      const button = form.querySelector('button[type="button"]');
      button.click();
      button.click();
    });
    assert.equal(checksSent, 10);
    assert.deepEqual(submitsWithAttempt, [lookupUrl]);

    // A second explicit attempt navigates to a static browser fixture. This
    // exact synthetic URL is fulfilled locally without fetch or DNS. Other
    // external URLs remain denied by the context and the networkless VM.
    const secondId = "ab123456-0000-4000-8000-000000000002";
    const syntheticWindow = "https://pay.laonpay.com/pay/ab123456-0000-4000-8000-000000000003";
    const returnUrl = base + cardPath + "?laonpay=1";
    let opens = 0;
    await cardPage.route(syntheticWindow, route => {
      assert.equal(route.request().method(), "GET");
      opens++;
      return route.fulfill({ contentType: "text/html", body: "<main>Isolated checkout</main>" });
    });
    lookup = { status: "PENDING", attemptId: secondId, nextCheckAt: null };
    await cardPage.route(returnUrl, simulatedLookup);
    await cardPage.goto(returnUrl, { waitUntil: "domcontentloaded" });
    await retry.waitFor({ state: "visible" });
    assert.equal(opens, 0);
    await cardPage.unroute(returnUrl);
    await cardPage.route(returnUrl, async route => {
      if (route.request().method() !== "POST") return route.fallback();
      assert.ok(route.request().postData().includes(secondId));
      const response = await route.fetch({ maxRedirects: 0 });
      const body = await response.text();
      const pendingPath = cardPath + "?cardRefresh=UNKNOWN";
      assert.ok(body.includes(pendingPath));
      await route.fulfill({ response, body: body.replace(pendingPath, syntheticWindow) });
    });
    await retry.click();
    await cardPage.waitForURL(syntheticWindow);
    assert.equal(opens, 1);
    assert.equal(checksSent, 12);
    await cardPage.unroute(returnUrl);
    await cardPage.goBack({ waitUntil: "commit" });
    await cardPage.waitForURL(lookupUrl, { waitUntil: "networkidle" });
    await check.waitFor({ state: "visible" });
    assert.equal(await retry.count(), 0);
    assert.equal(opens, 1);
    assert.equal(checksSent, 13);
    assert.deepEqual(submitsWithAttempt, [lookupUrl]);
    const retained = await db.shopOrder.findUniqueOrThrow({ where: { id: card.id } });
    assert.equal(retained.status, "PENDING");
    assert.equal(retained.approvalNo, card.approvalNo);
    assert.equal(retained.paidAt, null);
    assert.equal(retained.pgTrno, null);
    await db.shopOrder.update({ where: { id: card.id }, data: { createdAt: new Date(Date.now() - 31 * 60_000) } });
    await go(cardPage, cardPath + "?cardRefresh=PENDING");
    assert.match(await notice.innerText(), /결제 링크가 만료됐습니다/);
    assert.equal(await cardPage.getByRole("button", { name: /이어 열기|다시 결제/ }).count(), 0);
    assert.equal(checksSent, 13);
    assert.equal((await db.shopOrder.findUniqueOrThrow({ where: { id: card.id } })).approvalNo, card.approvalNo);
    assert.deepEqual(cardResponses, Array(13).fill(200));
    assert.equal(failedResources.cardOrder, 0);
    assert.equal(networkFailures.cardOrder, 0);
    await cardPage.close();
  });
  for (const [key, delivered] of [["browserReview", true], ["browserShipping", false]]) {
    const id = `qa-browser-${key}-${Date.now()}`;
    const product = await db.product.findUnique({ where: { id: f.productId } });
    const order = await db.shopOrder.create({ data: { id, userId: f.users.buyer, status: "PAID", totalAmount: product.price, moid: id.toUpperCase(), approvalNo: "QA-SYNTHETIC", paidAt: new Date(), cardName: "QA카드", receiverName: "QA수령인", address: "서울특별시 테스트구 테스트로 1", items: { create: { id: `${id}-item`, productId: f.productId, name: product.name, price: product.price, qty: 1, size: "M" } } } });
    await db.shopShipment.create({ data: { orderId: id, userId: f.users.buyer, carrier: "CJ", trackingNumber: "111122223333", status: delivered ? "DELIVERED" : "SHIPPED", shippedAt: new Date(Date.now()-86400000), deliveredAt: delivered ? new Date() : null, events: { create: { actorUserId: f.users.admin, action: delivered ? "DELIVERED" : "SHIPPED", carrier: "CJ", trackingNumber: "111122223333", note: "브라우저 QA 합성 배송" } } } });
    f.orders[key] = { id, itemId: `${id}-item`, moid: order.moid };
  }
  let reviewRequest;
  await check("verified buyer submits review through real Server Action", async () => {
    await go(buyerPage, `/product/${f.productId}`);
    const form = buyerPage.locator("form").filter({ has: buyerPage.locator('[name="orderItemId"]') });
    await form.locator('[name="orderItemId"]').selectOption(f.orders.browserReview.itemId);
    const reviewContent = `상품 사이즈를 실제로 받아보니 편안합니다. ${f.orders.browserReview.moid} <img src=x onerror="window.qaInjected=true">`;
    await form.locator('[name="content"]').fill(reviewContent);
    buyerPage.on("request", req => { const h = req.headers(); if (req.method() === "POST" && h["next-action"]) reviewRequest = { url: req.url(), action: h["next-action"], contentType: h["content-type"], body: req.postDataBuffer() }; });
    const reviewDocumentOrigin = await buyerPage.evaluate(() => performance.timeOrigin);
    const reviewNavigation = buyerPage.waitForResponse(response => response.request().isNavigationRequest() && response.request().method() === "GET" && new URL(response.url()).pathname === `/product/${f.productId}`);
    const reviewResponse = buyerPage.waitForResponse(response => response.request().method() === "POST" && Boolean(response.request().headers()["next-action"]));
    await form.getByRole("button", { name: "후기 등록", exact: true }).click();
    const submitted = await reviewResponse;
    assert.equal(submitted.status(), 200);
    // Confirm the application's fresh GET before inspecting the new document.
    const automaticReviewGet = await reviewNavigation;
    assert.equal(automaticReviewGet.status(), 200);
    assert.equal(automaticReviewGet.request().method(), "GET");
    const refreshedReviewDocument = await buyerPage.waitForFunction(previous => performance.timeOrigin !== previous, reviewDocumentOrigin, { timeout: 15000 });
    await refreshedReviewDocument.dispose();
    await buyerPage.waitForLoadState("networkidle", { timeout: 15000 });
    assert.notEqual(await buyerPage.evaluate(() => performance.timeOrigin), reviewDocumentOrigin);
    // A revalidated RSC response may replace the transient action message.
    // Assert the durable customer-visible result and the independently saved row.
    await buyerPage.locator("#reviews article").filter({ hasText: reviewContent }).waitFor();
    assert.equal(await db.shopProductReview.count({ where: { orderItemId: f.orders.browserReview.itemId } }), 1);
    const savedReview = await db.shopProductReview.findUnique({ where: { orderItemId: f.orders.browserReview.itemId }, select: { content: true, productId: true, userId: true, orderId: true, orderItemId: true } });
    assert.deepEqual(savedReview, { content: reviewContent, productId: f.productId, userId: f.users.buyer, orderId: f.orders.browserReview.id, orderItemId: f.orders.browserReview.itemId });
    // Prove the action updates the current page before a reload can reset it.
    assert.equal(await buyerPage.locator(`[name="orderItemId"] option[value="${f.orders.browserReview.itemId}"]`).count(), 0);
    const reviewReady = await buyerPage.waitForFunction(() => {
      const select = document.querySelector('#reviews [name="orderItemId"]');
      if (!select) return true; // No reviewable items removes the completed form.
      const button = [...select.form.querySelectorAll("button")].find(node => node.textContent.trim() === "후기 등록");
      return Boolean(button && !button.disabled && button.getAttribute("aria-busy") !== "true");
    }, undefined, { timeout: 15000 });
    await reviewReady.dispose();
    // Escaping and removed options are verified after the automatic GET above.
    assert.equal(await buyerPage.evaluate(() => window.qaInjected === true), false);
    assert.equal(await buyerPage.locator(`[name="orderItemId"] option[value="${f.orders.browserReview.itemId}"]`).count(), 0);
    assert.ok(await buyerPage.getByText(/상품 사이즈를 실제로 받아보니/).count()); assert.ok(reviewRequest);
  });
  await check("real review action refuses another customer and anonymous replay", async () => {
    const before = await db.shopProductReview.count();
    const response = await replay(other, reviewRequest); assert.ok((await response.text()).includes("배송 완료된 본인"));
    const anonymous = await context(); const r = await replay(anonymous, reviewRequest); assert.ok(r.status() < 500); await anonymous.close();
    assert.equal(await db.shopProductReview.count(), before);
  });
  const adminPage = await admin.newPage(); collect(adminPage);
  let shippingRequest;
  await check("admin corrects tracking through real Server Action", async () => {
    await go(adminPage, "/admin/orders");
    const article = adminPage.locator("article").filter({ hasText: f.orders.browserShipping.moid });
    const form = article.locator("form").filter({ has: adminPage.locator('[name="trackingNumber"]') });
    const shipmentBeforeCorrection = await db.shopShipment.findUnique({ where: { orderId: f.orders.browserShipping.id }, include: { events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } } });
    assert.ok(shipmentBeforeCorrection);
    assert.equal(shipmentBeforeCorrection.trackingNumber, "111122223333");
    await form.locator('[name="trackingNumber"]').fill("222233334444");
    await form.locator('[name="note"]').fill("격리 QA 송장 오입력 정정 확인");
    adminPage.on("request", req => { const h = req.headers(); if (req.method() === "POST" && h["next-action"]) shippingRequest = { url: req.url(), action: h["next-action"], contentType: h["content-type"], body: req.postDataBuffer() }; });
    const shippingDocumentOrigin = await adminPage.evaluate(() => performance.timeOrigin);
    const shippingNavigation = adminPage.waitForResponse(response => response.request().isNavigationRequest() && response.request().method() === "GET" && new URL(response.url()).pathname === "/admin/orders");
    const shippingResponse = adminPage.waitForResponse(response => response.request().method() === "POST" && Boolean(response.request().headers()["next-action"]));
    await form.getByRole("button", { name: "송장 수정", exact: true }).click();
    const submittedShipping = await shippingResponse;
    assert.equal(submittedShipping.status(), 200);
    assert.equal(Boolean(submittedShipping.request().headers()["next-action"]), true);
    // Pending must clear on this action page before reload can reset client state.
    const shippingReady = await adminPage.waitForFunction(moid => {
      const order = [...document.querySelectorAll("article")].find(node => node.textContent.includes(moid));
      const button = order && [...order.querySelectorAll("button")].find(node => node.textContent.trim() === "송장 수정");
      return Boolean(button && !button.disabled && button.getAttribute("aria-busy") !== "true");
    }, f.orders.browserShipping.moid, { timeout: 15000 });
    await shippingReady.dispose();
    assert.equal(await form.getByRole("button", { name: "송장 수정", exact: true }).isEnabled(), true);
    assert.notEqual(await form.getByRole("button", { name: "송장 수정", exact: true }).getAttribute("aria-busy"), "true");
    const shipmentAfterCorrection = await db.shopShipment.findUnique({ where: { orderId: f.orders.browserShipping.id }, include: { events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } } });
    assert.ok(shipmentAfterCorrection);
    assert.equal(shipmentAfterCorrection.events.length, shipmentBeforeCorrection.events.length + 1);
    for (const previous of shipmentBeforeCorrection.events) assert.deepEqual(shipmentAfterCorrection.events.find(event => event.id === previous.id), previous);
    const newEvents = shipmentAfterCorrection.events.filter(event => !shipmentBeforeCorrection.events.some(previous => previous.id === event.id));
    assert.equal(newEvents.length, 1);
    const corrected = newEvents[0];
    assert.equal(corrected.actorUserId, f.users.admin);
    assert.equal(corrected.action, "TRACKING_CORRECTED");
    assert.equal(corrected.carrier, shipmentBeforeCorrection.carrier);
    assert.equal(corrected.trackingNumber, "222233334444");
    assert.equal(corrected.note, "격리 QA 송장 오입력 정정 확인");
    const automaticShippingGet = await shippingNavigation;
    assert.equal(automaticShippingGet.status(), 200);
    assert.equal(automaticShippingGet.request().method(), "GET");
    const refreshedShippingDocument = await adminPage.waitForFunction(previous => performance.timeOrigin !== previous, shippingDocumentOrigin, { timeout: 15000 });
    await refreshedShippingDocument.dispose();
    await adminPage.waitForLoadState("networkidle", { timeout: 15000 });
    assert.notEqual(await adminPage.evaluate(() => performance.timeOrigin), shippingDocumentOrigin);
    assert.equal(await adminPage.locator("article").filter({ hasText: f.orders.browserShipping.moid }).locator('[name="trackingNumber"]').inputValue(), "222233334444");
    assert.equal((await db.shopShipment.findUnique({ where: { orderId: f.orders.browserShipping.id } })).trackingNumber, "222233334444");
    assert.ok(shippingRequest);
  });
  await check("real shipping action refuses customer and demoted admin", async () => {
    const before = await db.shopShipmentEvent.count();
    const customerReplay = await replay(buyer, shippingRequest); const customerBody = await customerReplay.text(); assert.ok(customerReplay.status() === 404 || customerBody.includes("NEXT_HTTP_ERROR_FALLBACK;404"));
    await db.shopUser.update({ where: { id: f.users.admin }, data: { role: "CUSTOMER" } });
    try { const demoted = await replay(admin, shippingRequest); const demotedBody = await demoted.text(); assert.ok(demoted.status() === 404 || demotedBody.includes("NEXT_HTTP_ERROR_FALLBACK;404")); }
    finally { await db.shopUser.update({ where: { id: f.users.admin }, data: { role: "ADMIN" } }); }
    assert.equal(await db.shopShipmentEvent.count(), before);
  });
  await check("admin delivery completion and order evidence show recorded result", async () => {
    await go(adminPage, "/admin/orders");
    const article = adminPage.locator("article").filter({ hasText: f.orders.browserShipping.moid });
    const form = article.locator("form").filter({ has: adminPage.getByRole("button", { name: "배송완료 처리", exact: true }) });
    await form.locator('[name="note"]').fill("택배사 배송완료 조회와 수령 확인");
    await form.getByRole("button", { name: "배송완료 처리", exact: true }).click();
    await article.getByText(/배송완료 ·/).waitFor();
    assert.equal((await db.shopShipment.findUnique({ where: { orderId: f.orders.browserShipping.id } })).status, "DELIVERED");
    await go(buyerPage, `/order/${f.orders.browserShipping.id}/statement`);
    assert.ok(await buyerPage.getByText("222233334444", { exact: true }).count());
    assert.ok(await buyerPage.getByText(/배송완료 확인/).count());
  });
  await check("schema protection absent keeps product/order readable and writes unavailable", async () => {
    await db.$executeRawUnsafe('ALTER TABLE "ShopShipmentEvent" DISABLE TRIGGER laonshop_shipment_event_immutable');
    try {
      await go(buyerPage, `/product/${f.productId}`); assert.ok(await buyerPage.getByText(/지금은 구매후기를 이용할 수 없습니다/).count());
      await go(buyerPage, `/order/${f.orders.delivered.id}`); assert.ok(await buyerPage.getByRole("heading", { name: "결제가 완료되었습니다", exact: true }).count());
      await go(adminPage, "/admin/orders"); assert.equal(await adminPage.locator('[name="trackingNumber"]').count(), 0);
    } finally { await db.$executeRawUnsafe('ALTER TABLE "ShopShipmentEvent" ENABLE TRIGGER laonshop_shipment_event_immutable'); }
  });
  await buyer.close(); await other.close(); await admin.close();
  assert.deepEqual(externalWrites, []);
  assert.deepEqual(deniedProviders, []);
  for (const events of Object.values(browserSources)) {
    assert.equal(events.payment ?? 0, 0);
    assert.equal(events.provider ?? 0, 0);
  }
  assert.equal(selfHostedFontsLoaded, true);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(overlaps, [], `review anchor hidden: ${JSON.stringify(overlaps)}`);
  const report = {
    status: "PASS", count: checks.length, checks, pageErrors, consoleErrors, failedResources, networkFailures,
    browserSources, externalWrites, deniedProviders, externalRequests, selfHostedFontsLoaded, anchorOverlaps: overlaps,
  };
  writeFileSync(`${output}/${process.env.QA_SKIP_PUBLIC ? "browser-auth-results" : "browser-results"}.json`, JSON.stringify(report, null, 2));
  harness.progress("finish");
  console.log(JSON.stringify({ status: "PASS", count: checks.length, consoleErrors: consoleErrors.length, selfHostedFontsLoaded }));
} catch (error) {
  harness.progress("failed");
  writeFileSync(`${output}/browser-partial.json`, JSON.stringify({ status: "FAIL", checks, error: String(error), pageErrors, consoleErrors, browserSources, externalWrites, anchorOverlaps: overlaps }, null, 2));
  throw error;
} finally {
  const closed = await Promise.allSettled([...contexts].map(ctx => ctx.close()));
  const remaining = await Promise.allSettled([browser.close(), harness.operation("close", () => db.$disconnect())]);
  assert.ok([...closed, ...remaining].every(result => result.status === "fulfilled"), "QA_OWNED_RESOURCE_CLOSE_FAILED");
}
