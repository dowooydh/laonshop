// Exercise the actual cron handler, signed transport and PostgreSQL inventory lock.
// Only the partner response is stubbed. Never fall through to a network transport.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { networkInterfaces } from "node:os";

export async function checkCardReservations(db, userId) {
  assert.equal(process.cwd(), "/scratch/source");
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
  assert.equal(process.env.DATABASE_URL, "postgresql://qa_owner@127.0.0.1:55432/laonshop_qa");
  assert.equal(process.env.VERCEL_ENV, "preview");
  for (const key of ["LAONPAY_PARTNER_KEY_ID", "LAONPAY_PARTNER_PRIVATE_KEY", "CRON_SECRET", "LAONPAY_CARD_ENABLED"]) {
    assert.equal(process.env[key], undefined);
  }

  const guard = await import("../../lib/order-guard.ts");
  const {
    cardCheckoutDestination, inspectCardOrder, pendingCardForCart, resumeCardCheckout, syncCardOrder,
  } = await import("../../lib/laonpay/card-order.ts");
  const { NextRequest } = await import("next/server.js");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const bearer = randomBytes(32).toString("hex");
  const buyer = await db.shopUser.findUniqueOrThrow({ where: { id: userId } });
  assert.equal(buyer.role, "CUSTOMER");
  const sizes = ["XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL"];
  const product = await db.product.create({ data: { name: "격리 예약 상품", price: 1000, stock: 10, sizes: sizes.join(",") } });
  const ids = new Map(), calls = [], badCalls = [];
  const selection = { userId, id: { in: [] } };
  const old = (minutes) => new Date(Date.now() - minutes * 60_000);
  const original = globalThis.fetch;
  const marker = guard.LAONPAY_CARD_PROCESSING_MARKER;
  const snapshot = () => db.shopOrder.findMany({ where: selection, orderBy: { id: "asc" } });
  const available = async qty => (await db.$transaction(tx =>
    guard.lockAndValidateInventory(tx, [{ productId: product.id, qty, size: "XS" }]))).ok;
  const blockedBy = size => db.$transaction(async tx => {
    await guard.acquireTransactionLock(tx, "card-checkout-user:" + userId);
    return pendingCardForCart(tx, userId, [{ productId: product.id, qty: 1, size }]);
  });
  const error = (status, code) => Response.json({ error: { code, message: "격리 응답" } }, { status });
  let recentReply = () => ({ status: "PENDING" });
  let resumePartner;

  try {
    const fixtures = [
      ["failed"], ["paid"], ["waiting"], ["wrongAmount"], ["missing", 31], ["unavailable"],
      ["recent", 5], ["legacy", 120, guard.PAYMENT_PROCESSING_MARKER],
      ["billing", 120, guard.LAONPAY_BILLING_PROCESSING_MARKER],
    ];
    for (const [index, [key, minutes = 120, approvalNo = marker]] of fixtures.entries()) {
      const createdAt = old(minutes);
      const order = await db.shopOrder.create({ data: {
        ...(approvalNo === marker ? { id: "lh" + randomUUID() } : {}),
        status: "PENDING", userId, approvalNo, createdAt, updatedAt: createdAt,
        totalAmount: product.price, moid: guard.createIdempotentMoid(userId, randomBytes(32).toString("hex")),
        receiverName: "격리", receiverPhone: "01000000000", address: "테스트 배송지",
        items: { create: { productId: product.id, name: product.name, price: product.price, qty: 1, size: sizes[index] } },
      } });
      ids.set(key, order.id);
      selection.id.in.push(order.id);
    }
    const before = await snapshot();
    assert.equal(await blockedBy("XS"), ids.get("failed"));
    assert.equal(await available(1), true);
    assert.equal(await available(2), false);

    // Assertion failures within fetch would be converted to UNKNOWN by the client.
    // Keep an explicit counter and verify every attempted request outside that boundary.
    globalThis.fetch = async (input, init) => {
      try {
        const url = new URL(input);
        const headers = new Headers(init.headers);
        const body = init.body ?? "";
        const key = headers.get("idempotency-key") ?? "";
        const message = ["v1", init.method, url.pathname, headers.get("x-laonpay-timestamp"),
          headers.get("x-laonpay-nonce"), key, createHash("sha256").update(body).digest("hex")].join("\n");
        assert.ok(verify(null, Buffer.from(message), publicKey, Buffer.from(headers.get("x-laonpay-signature"), "base64url")));
        assert.equal(headers.get("x-laonpay-partner-id"), "laonshop");
        assert.equal(headers.get("x-laonpay-key-id"), "qa");
        assert.equal(init.redirect, "error");
        const base = "https://pay.laonpay.com/api/partner/v1/card-orders";
        if (url.href === `${base}/${ids.get("recent")}/resume`) {
          calls.push(`resume:${init.method}`);
          return await resumePartner(init.method, headers, init.body);
        }
        if (init.method === "POST") {
          const orderId = ids.get("unavailable");
          const createdAt = before.find(row => row.id === orderId).createdAt;
          assert.equal(url.href, base);
          assert.equal(key, orderId.slice(2));
          assert.deepEqual(JSON.parse(body), { orderId, amount: product.price, goodsName: product.name,
            expiresAt: new Date(createdAt.getTime() + 30 * 60_000).toISOString() });
          calls.push("expired-proof");
          return error(503, "CARD_ORDER_UNAVAILABLE");
        }
        assert.equal(init.method, "GET");
        assert.equal(key, "");
        assert.equal(body, "");
        const orderId = url.pathname.split("/").at(-1);
        assert.equal(url.href, base + "/" + orderId);
        const [which] = [...ids].find(([, id]) => id === orderId);
        calls.push(which);
        if (which === "missing" || which === "unavailable") return error(404, "CARD_ORDER_NOT_FOUND");
        const result = { orderId, amount: product.price, status: "FAILED", checkoutUrl: null,
          paymentId: null, approvalNo: null, cardName: null, paidAt: null };
        if (which === "recent") Object.assign(result, await recentReply());
        if (which === "waiting") result.status = "PENDING";
        if (which === "wrongAmount") result.amount += 1;
        if (which === "paid") Object.assign(result, {
          status: "PAID", paymentId: "qa_card_ref", approvalNo: "12345678", paidAt: old(115).toISOString(), cardName: "격리 카드",
        });
        return Response.json(result);
      } catch (e) {
        badCalls.push(e.name);
        throw e;
      }
    };
    Object.assign(process.env, {
      VERCEL_ENV: "production", LAONPAY_CARD_ENABLED: "1", LAONPAY_PARTNER_KEY_ID: "qa",
      LAONPAY_PARTNER_PRIVATE_KEY: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    });
    const { GET } = await import("../../app/api/cron/card-reservations/route.ts");
    const run = token => GET(new NextRequest("https://laonshop.com/api/cron/card-reservations", {
      headers: token ? { authorization: "Bearer " + token } : {},
    }));
    assert.ok([401, 503].includes((await run("undefined")).status));
    process.env.CRON_SECRET = bearer;
    assert.equal((await run()).status, 401);
    assert.equal((await run(randomBytes(32).toString("hex"))).status, 401);
    process.env.LAONPAY_CARD_ENABLED = "0";
    assert.equal((await run(bearer)).status, 503);
    process.env.LAONPAY_CARD_ENABLED = "1";
    assert.deepEqual(calls, []);
    assert.deepEqual(await snapshot(), before);

    const response = await run(bearer);
    assert.equal(response.status, 200);
    const summary = await response.json();
    assert.deepEqual([summary.checked, summary.failed, summary.paid, summary.held], [6, 1, 1, 4]);
    assert.ok(before.every(row => !JSON.stringify(summary).includes(row.id)));
    assert.deepEqual(badCalls, []);
    assert.deepEqual(calls.sort(), ["expired-proof", "failed", "missing", "paid", "unavailable", "waiting", "wrongAmount"]);
    const after = await snapshot();
    const get = (rows, key) => rows.find(row => row.id === ids.get(key));
    const failed = get(after, "failed");
    assert.deepEqual(failed, { ...get(before, "failed"), status: "FAILED", approvalNo: null, updatedAt: failed.updatedAt });
    const paid = get(after, "paid");
    assert.ok(paid.paidAt instanceof Date);
    assert.deepEqual(paid, { ...get(before, "paid"), status: "PAID", approvalNo: "12345678", pgTrno: "qa_card_ref",
      cardName: "격리 카드", paidAt: paid.paidAt, updatedAt: paid.updatedAt });
    for (const key of ["waiting", "wrongAmount", "missing", "unavailable", "recent", "legacy", "billing"]) {
      assert.deepEqual(get(after, key), get(before, key));
    }
    assert.equal(await available(2), true);
    assert.equal(await available(3), false);
    assert.equal(await blockedBy("XS"), undefined);
    assert.equal(await blockedBy("M"), ids.get("waiting"));

    calls.length = 0;
    const replay = await run(bearer);
    assert.equal(replay.status, 200);
    assert.ok(!calls.includes("paid") && !calls.includes("failed"));
    assert.deepEqual(badCalls, []);
    assert.deepEqual(await snapshot(), after);

    // The fresh order was excluded from both cron runs. Two clicks and a return
    // from the old window must only read its status and retain its reservation.
    calls.length = 0;
    const recent = get(after, "recent");
    const resume = () => cardCheckoutDestination(recent.id, userId, "CONTINUE");
    const refresh = () => syncCardOrder(recent.id, userId);
    const [first, second, returned] = await Promise.all([resume(), resume(), refresh()]);
    assert.equal(first, `/order/${recent.id}?cardRefresh=PENDING`);
    assert.equal(second, first);
    assert.deepEqual(returned, { status: "PENDING" });
    assert.deepEqual(calls, ["recent", "recent", "recent"]);
    assert.deepEqual(badCalls, []);
    assert.deepEqual(await snapshot(), after);
    assert.equal(await blockedBy("3XL"), recent.id);
    assert.equal(await available(2), true);
    assert.equal(await available(3), false);

    const orderId = recent.id;
    const amount = recent.totalAmount;
    const expiresAt = new Date(recent.createdAt.getTime() + 30 * 60_000).toISOString();
    const nextCheckAt = new Date(Date.now() + 120_000).toISOString();
    const inspect = () => inspectCardOrder(orderId, userId);
    const reopen = requestedAttempt => resumeCardCheckout(orderId, userId, requestedAttempt);
    const onOrder = destination => destination.startsWith(`/order/${orderId}?`) &&
      /\?cardRefresh=[A-Z_]+(?:&receipt=1)?$/.test(destination);
    const checkoutUrl = "https://pay.laonpay.com/pay/" + randomUUID();
    let attemptId = null;
    let beforeReady;
    const posts = [];
    resumePartner = async (method, headers, body) => {
      if (method === "GET") {
        assert.equal(headers.has("idempotency-key"), false);
        assert.equal(body, undefined);
        return Response.json({
          orderId, amount, expiresAt, status: attemptId ? "RESUMABLE" : "BLOCKED", attemptId,
          nextCheckAt: attemptId ? null : nextCheckAt,
        });
      }
      assert.equal(method, "POST");
      assert.ok(attemptId);
      assert.equal(headers.get("idempotency-key"), attemptId);
      assert.deepEqual(JSON.parse(body), { orderId, amount, goodsName: product.name, expiresAt, attemptId });
      posts.push(body);
      if (beforeReady) await beforeReady();
      return Response.json({
        orderId, amount, status: "READY", checkoutUrl,
        paymentId: null, approvalNo: null, cardName: null, paidAt: null,
      });
    };

    calls.length = 0;
    const blocked = await inspect();
    assert.equal(blocked.status, "PENDING");
    assert.equal(blocked.attemptId, undefined);
    assert.equal(blocked.nextCheckAt, nextCheckAt);
    assert.deepEqual(calls, ["recent", "resume:GET"]);
    assert.ok(onOrder(await reopen(randomUUID())));
    assert.deepEqual(calls, ["recent", "resume:GET", "recent", "resume:GET"]);
    assert.deepEqual(await snapshot(), after);
    calls.length = 0;
    attemptId = randomUUID();
    const offered = await inspect();
    assert.equal(offered.status, "PENDING");
    assert.equal(offered.attemptId, attemptId);
    assert.deepEqual(calls, ["recent", "resume:GET"]);
    assert.equal(posts.length, 0);

    // Duplicate requests use the same attempt and must never make a second order.
    calls.length = 0;
    const destinations = await Promise.all([reopen(offered.attemptId), reopen(offered.attemptId)]);
    assert.ok(destinations.includes(checkoutUrl));
    assert.ok(destinations.every(value => value === checkoutUrl || onOrder(value)));
    assert.ok(posts.length >= 1 && posts.length <= 2);
    assert.equal(new Set(posts).size, 1);
    assert.equal(calls.filter(call => call === "recent").length, 2);
    assert.equal(calls.filter(call => call === "resume:GET").length, 2);
    assert.equal(calls.length, 4 + posts.length);
    assert.deepEqual(badCalls, []);
    assert.deepEqual(await snapshot(), after);
    assert.equal(await blockedBy("3XL"), recent.id);
    assert.equal(await available(2), true);
    assert.equal(await available(3), false);

    // Another tab is still displaying the prior attempt. It cannot rotate the new one.
    attemptId = randomUUID();
    calls.length = 0;
    assert.ok(onOrder(await reopen(offered.attemptId)));
    assert.deepEqual(calls, ["recent", "resume:GET"]);
    assert.deepEqual(badCalls, []);
    assert.deepEqual(await snapshot(), after);

    const approval = {
      paymentId: "qa_return_ref", approvalNo: "12345679", paidAt: old(2).toISOString(), cardName: "격리 카드",
    };
    const settleBeforeOldLookup = async status => {
      // While an old GET is in flight, finish a newer signed lookup and commit
      // its result before delivering the stale reply. No timing sleeps required.
      const start = calls.length;
      let committed;
      recentReply = async () => {
        recentReply = () => ({ status, ...approval });
        assert.equal((await refresh()).status, status);
        committed = await snapshot();
        return { status: "PENDING" };
      };
      const late = await refresh();
      assert.deepEqual(calls.slice(start), ["recent", "recent"]);
      assert.deepEqual(badCalls, []);
      assert.ok(late.status === "UNKNOWN" || late.status === status);
      const current = get(committed, "recent");
      assert.deepEqual(current, {
        ...recent, status, pgTrno: approval.paymentId, approvalNo: approval.approvalNo,
        paidAt: new Date(approval.paidAt), cardName: approval.cardName, updatedAt: current.updatedAt,
      });
      assert.deepEqual(await snapshot(), committed);
      assert.equal(await blockedBy("3XL"), undefined);
      const remaining = status === "PAID" ? 2 : 3;
      assert.equal(await available(remaining), true);
      assert.equal(await available(remaining + 1), false);
      return committed;
    };

    // A delayed READY is unusable when a different window has already confirmed payment.
    let paidSnapshot;
    beforeReady = async () => { paidSnapshot = await settleBeforeOldLookup("PAID"); };
    calls.length = 0;
    assert.ok(onOrder(await reopen(attemptId)));
    assert.deepEqual(calls.slice(0, 3), ["recent", "resume:GET", "resume:POST"]);
    assert.deepEqual(badCalls, []);
    assert.deepEqual(await snapshot(), paidSnapshot);
    await settleBeforeOldLookup("CANCELED");
    calls.length = 0;
    assert.ok(onOrder(await reopen(attemptId)));
    assert.deepEqual(calls, []);
    assert.deepEqual(badCalls, []);
    assert.equal(await db.shopOrderItem.count({ where: { productId: product.id } }), fixtures.length);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: product.id } })).stock, product.stock);
  } finally {
    globalThis.fetch = original;
    process.env.VERCEL_ENV = "preview";
    delete process.env.LAONPAY_CARD_ENABLED;
    delete process.env.LAONPAY_PARTNER_KEY_ID;
    delete process.env.LAONPAY_PARTNER_PRIVATE_KEY;
    delete process.env.CRON_SECRET;
    await db.shopOrderItem.deleteMany({ where: { productId: product.id, orderId: selection.id } });
    await db.shopOrder.deleteMany({ where: selection });
    await db.product.delete({ where: { id: product.id } });
  }
}
