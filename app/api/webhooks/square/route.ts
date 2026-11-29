import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { sendShopOrderNotification } from "@/lib/notifications";
import { handleSquareWebhook, type SquareOrderLike } from "@/lib/square-shop-webhook";

// Square webhook: payment.created + payment.updated.
// Emails Amanda once per paid online-shop order (order.reference_id = "shop").
// Everything else gets a quick 200. Returns 5xx only when Square should retry
// (email failed, Square/Supabase unavailable). See lib/square-shop-webhook.ts.
//
// Needs: SQUARE_WEBHOOK_SIGNATURE_KEY, and SQUARE_WEBHOOK_URL set to the exact
// notification URL registered in Square (signatures are computed over it, and
// the host Vercel sees can differ from it). Table: shop_order_notifications
// (supabase/migrations/shop_order_notifications_2026_11.sql).

// An unsent claim older than this is treated as abandoned (e.g. the function
// timed out mid-send), so a later retry may take it over.
const STALE_CLAIM_MS = 10 * 60 * 1000;

function supabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

const TABLE = "shop_order_notifications";

async function squareClient() {
  const { SquareClient, SquareEnvironment } = await import("square");
  return new SquareClient({
    token: process.env.SQUARE_ACCESS_TOKEN,
    environment: process.env.SQUARE_ENVIRONMENT === "production"
      ? SquareEnvironment.Production
      : SquareEnvironment.Sandbox,
  });
}

export async function POST(request: NextRequest) {
  const signatureKey = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  const notificationUrl = process.env.SQUARE_WEBHOOK_URL;
  if (!signatureKey || !notificationUrl) {
    console.error("[shop-webhook] SQUARE_WEBHOOK_SIGNATURE_KEY / SQUARE_WEBHOOK_URL not set");
    return new NextResponse("webhook not configured", { status: 500 });
  }

  // Raw body, exactly as sent: the signature is over these bytes.
  const rawBody = await request.text();
  const signature = request.headers.get("x-square-hmacsha256-signature");

  const result = await handleSquareWebhook(rawBody, signature, {
    signatureKey,
    notificationUrl,

    fetchOrder: async (orderId) => {
      const client = await squareClient();
      try {
        const { order } = await client.orders.get({ orderId });
        return (order ?? null) as SquareOrderLike | null;
      } catch (err) {
        // Unknown order (e.g. another app's) → not ours. Other errors → retry.
        if ((err as { statusCode?: number }).statusCode === 404) return null;
        throw err;
      }
    },

    // Read-only lookup to fill a blank name/phone (DIGITAL pickup orders have
    // no fulfilment recipient). The handler ignores errors from this.
    fetchCustomer: async (customerId) => {
      const client = await squareClient();
      const { customer } = await client.customers.get({ customerId });
      return customer ?? null;
    },

    claim: async (orderId, paymentId) => {
      const db = supabase();
      const { error } = await db
        .from(TABLE)
        .insert({ square_order_id: orderId, square_payment_id: paymentId || null });
      if (!error) return true;
      if (error.code !== "23505") throw error; // anything but "already exists"

      // Row exists. Take it over only if it was never sent and the claim is stale.
      const cutoff = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
      const { data, error: takeoverError } = await db
        .from(TABLE)
        .update({ claimed_at: new Date().toISOString() })
        .eq("square_order_id", orderId)
        .is("notified_at", null)
        .lt("claimed_at", cutoff)
        .select("square_order_id");
      if (takeoverError) throw takeoverError;
      return (data ?? []).length > 0;
    },

    markNotified: async (orderId) => {
      const { error } = await supabase()
        .from(TABLE)
        .update({ notified_at: new Date().toISOString() })
        .eq("square_order_id", orderId);
      if (error) throw error;
    },

    release: async (orderId) => {
      const { error } = await supabase()
        .from(TABLE)
        .delete()
        .eq("square_order_id", orderId)
        .is("notified_at", null);
      if (error) throw error;
    },

    send: sendShopOrderNotification,
  });

  return new NextResponse(result.body, { status: result.status });
}
