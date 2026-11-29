// Square webhook → "New shop order" email to Amanda.
//
// Pure logic with injected dependencies, so it can be tested in plain Node
// without Square, Supabase or Resend. The route (app/api/webhooks/square)
// wires in the real ones.
//
// Shop orders are Square Payment Links created by the WordPress theme with
// order.reference_id = "shop". Bookings, classes and gift cards use
// payments.create in this app and never carry that tag, so they're ignored.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { ShopOrder, ShopOrderAddress } from "./notifications";

export const SHOP_REFERENCE_ID = "shop";
const HANDLED_TYPES = new Set(["payment.created", "payment.updated"]);

/** Square's scheme: base64(HMAC-SHA256(signatureKey, notificationUrl + rawBody)). */
export function verifySquareSignature(p: {
  rawBody: string;
  signatureHeader: string | null;
  signatureKey: string;
  notificationUrl: string;
}): boolean {
  if (!p.signatureHeader || !p.signatureKey || !p.notificationUrl) return false;
  const expected = createHmac("sha256", p.signatureKey)
    .update(p.notificationUrl + p.rawBody)
    .digest();
  let given: Buffer;
  try {
    given = Buffer.from(p.signatureHeader, "base64");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ── Minimal shapes of what we read (Square SDK, camelCase) ───────────────

type MoneyLike = { amount?: bigint | number | null } | null | undefined;

interface RecipientLike {
  displayName?: string | null;
  emailAddress?: string | null;
  phoneNumber?: string | null;
  address?: {
    addressLine1?: string | null;
    addressLine2?: string | null;
    locality?: string | null;
    administrativeDistrictLevel1?: string | null;
    postalCode?: string | null;
    country?: string | null;
  } | null;
}

export interface SquareOrderLike {
  id?: string;
  referenceId?: string | null;
  lineItems?: Array<{
    name?: string | null;
    variationName?: string | null;
    quantity?: string;
    totalMoney?: MoneyLike;
  }> | null;
  serviceCharges?: Array<{ totalMoney?: MoneyLike; appliedMoney?: MoneyLike }> | null;
  fulfillments?: Array<{
    type?: string;
    shipmentDetails?: { recipient?: RecipientLike | null } | null;
    pickupDetails?: { recipient?: RecipientLike | null } | null;
  }> | null;
  totalMoney?: MoneyLike;
  createdAt?: string;
}

/** payment object from the webhook body (snake_case, as Square sends it). */
export interface WebhookPayment {
  id?: string;
  status?: string;
  order_id?: string;
  buyer_email_address?: string;
  created_at?: string;
  updated_at?: string;
}

const cents = (m: MoneyLike) => Number(m?.amount ?? 0);
const str = (v: string | null | undefined) => (v ?? "").trim();

export function toShopOrder(order: SquareOrderLike, payment: WebhookPayment): ShopOrder {
  // Only SHIPMENT means "ship it". Everything else is Pickup: PICKUP, no
  // fulfilment at all, and DIGITAL, which Square's payment links put on
  // the theme's pickup orders.
  const shipment = (order.fulfillments ?? []).find((f) => f.type === "SHIPMENT");
  const recipient: RecipientLike | null | undefined =
    shipment?.shipmentDetails?.recipient ??
    (order.fulfillments ?? []).find((f) => f.pickupDetails?.recipient)?.pickupDetails?.recipient;

  let address: ShopOrderAddress | null = null;
  const a = shipment?.shipmentDetails?.recipient?.address;
  if (shipment && a) {
    address = {
      line1: str(a.addressLine1),
      line2: str(a.addressLine2),
      locality: str(a.locality),
      state: str(a.administrativeDistrictLevel1),
      postcode: str(a.postalCode),
      country: str(a.country),
    };
  }

  const lines = (order.lineItems ?? []).map((li) => {
    const name = str(li.name) || "Item";
    const variation = str(li.variationName);
    return {
      name: variation && variation.toLowerCase() !== "regular" ? `${name} (${variation})` : name,
      quantity: Number(li.quantity ?? "1") || 1,
      totalCents: cents(li.totalMoney),
    };
  });

  return {
    orderId: order.id ?? payment.order_id ?? "",
    paidAtISO: payment.updated_at ?? payment.created_at ?? order.createdAt ?? new Date().toISOString(),
    lines,
    shippingCents: (order.serviceCharges ?? []).reduce(
      (sum, sc) => sum + cents(sc.totalMoney ?? sc.appliedMoney),
      0,
    ),
    totalCents: cents(order.totalMoney),
    fulfilment: shipment ? "SHIPMENT" : "PICKUP",
    address,
    customer: {
      name: str(recipient?.displayName),
      email: str(recipient?.emailAddress) || str(payment.buyer_email_address),
      phone: str(recipient?.phoneNumber),
    },
  };
}

// ── Handler ───────────────────────────────────────────────────────────────

export interface ShopWebhookDeps {
  signatureKey: string;
  notificationUrl: string;
  fetchOrder: (orderId: string) => Promise<SquareOrderLike | null>;
  /** true if this call claimed the order (no row yet, or a stale unsent claim). */
  claim: (orderId: string, paymentId: string) => Promise<boolean>;
  markNotified: (orderId: string) => Promise<void>;
  release: (orderId: string) => Promise<void>;
  send: (order: ShopOrder) => Promise<void>;
  log?: Pick<Console, "info" | "error">;
}

export interface WebhookResult {
  status: number;
  body: string;
}

export async function handleSquareWebhook(
  rawBody: string,
  signatureHeader: string | null,
  deps: ShopWebhookDeps,
): Promise<WebhookResult> {
  const log = deps.log ?? console;

  if (!verifySquareSignature({
    rawBody,
    signatureHeader,
    signatureKey: deps.signatureKey,
    notificationUrl: deps.notificationUrl,
  })) {
    return { status: 403, body: "invalid signature" };
  }

  let event: { type?: string; data?: { object?: { payment?: WebhookPayment } } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { status: 200, body: "ignored: bad json" };
  }

  if (!event.type || !HANDLED_TYPES.has(event.type)) {
    return { status: 200, body: `ignored: ${event.type ?? "no type"}` };
  }
  const payment = event.data?.object?.payment;
  if (!payment || payment.status !== "COMPLETED") {
    return { status: 200, body: `ignored: payment ${payment?.status ?? "missing"}` };
  }
  if (!payment.order_id) {
    return { status: 200, body: "ignored: no order_id" };
  }
  const orderId = payment.order_id;

  // Square API trouble → 500 so Square retries later.
  let order: SquareOrderLike | null;
  try {
    order = await deps.fetchOrder(orderId);
  } catch (err) {
    log.error(`[shop-webhook] order ${orderId}: fetch failed`, err);
    return { status: 500, body: "order fetch failed" };
  }
  if (!order || order.referenceId !== SHOP_REFERENCE_ID) {
    return { status: 200, body: "ignored: not a shop order" };
  }

  let claimed: boolean;
  try {
    claimed = await deps.claim(orderId, payment.id ?? "");
  } catch (err) {
    log.error(`[shop-webhook] order ${orderId}: claim failed`, err);
    return { status: 500, body: "claim failed" };
  }
  if (!claimed) {
    return { status: 200, body: "ignored: already notified" };
  }

  try {
    await deps.send(toShopOrder(order, payment));
  } catch (err) {
    log.error(`[shop-webhook] order ${orderId}: email failed`, err);
    try {
      await deps.release(orderId);
    } catch (releaseErr) {
      log.error(`[shop-webhook] order ${orderId}: release failed`, releaseErr);
    }
    return { status: 500, body: "email failed" };
  }

  try {
    await deps.markNotified(orderId);
  } catch (err) {
    // Email went out. The row stays claimed (notified_at null), so retries are
    // skipped unless one arrives after the stale-claim window in the route.
    log.error(`[shop-webhook] order ${orderId}: markNotified failed (email was sent)`, err);
  }
  log.info(`[shop-webhook] order ${orderId}: notified`);
  return { status: 200, body: "notified" };
}
