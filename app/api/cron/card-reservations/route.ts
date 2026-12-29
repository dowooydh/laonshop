import { timingSafeEqual } from "node:crypto";
import { isLaonpayCardConfigured } from "@/lib/laonpay/card-client";
import { reconcileExpiredReservations } from "@/lib/laonpay/card-order";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

function authorized(request: Request) {
  const key = process.env.CRON_SECRET;
  if (!key || key.length < 32 || key !== key.trim()) return false;
  const expected = Buffer.from("Bearer " + key);
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  if (request.method !== "GET" || !authorized(request)) {
    return new Response(null, { status: 401, headers });
  }
  if (!isLaonpayCardConfigured()) return new Response(null, { status: 503, headers });
  try {
    return Response.json(await reconcileExpiredReservations(), { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
