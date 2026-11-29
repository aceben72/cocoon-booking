// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { buildShopOrderEmail, shopOrderSubject, type ShopOrder } from "./notifications.ts";
import {
  handleSquareWebhook,
  toShopOrder,
  verifySquareSignature,
  type ShopWebhookDeps,
  type SquareCustomerLike,
  type SquareOrderLike,
} from "./square-shop-webhook.ts";

// ── Fixtures (shaped like Square SDK orders from the theme's payment links) ──

const shippingOrder: SquareOrderLike = {
  id: "ORDER_SHIP_1",
  referenceId: "shop",
  lineItems: [
    { name: "Bioline Essential C Cream", variationName: "Regular", quantity: "1", totalMoney: { amount: 8900n } },
  ],
  serviceCharges: [{ totalMoney: { amount: 1100n } }],
  fulfillments: [{
    type: "SHIPMENT",
    shipmentDetails: {
      recipient: {
        displayName: "Jane Citizen",
        emailAddress: "jane@example.com",
        phoneNumber: "+61400000000",
        address: {
          addressLine1: "12 Example St",
          addressLine2: "Unit 3",
          locality: "Gainsborough",
          administrativeDistrictLevel1: "QLD",
          postalCode: "4000",
          country: "AU",
        },
      },
    },
  }],
  totalMoney: { amount: 10000n },
  createdAt: "2026-11-14T02:10:00Z",
};

const pickupOrder: SquareOrderLike = {
  id: "ORDER_PICK_1",
  referenceId: "shop",
  lineItems: [{ name: "LED Face Mask", quantity: "1", totalMoney: { amount: 29900n } }],
  serviceCharges: [],
  totalMoney: { amount: 29900n },
};

const payment = (over: Record<string, unknown> = {}) => ({
  id: "PAY_1",
  status: "COMPLETED",
  order_id: "ORDER_SHIP_1",
  buyer_email_address: "buyer@example.com",
  created_at: "2026-11-14T02:11:00Z",
  updated_at: "2026-11-14T02:11:05Z",
  ...over,
});

// ── Email builder ──────────────────────────────────────────────────────────

test("shipping order: subject, lines, shipping, total, full address, reply details", () => {
  const o = toShopOrder(shippingOrder, payment());
  assert.equal(o.fulfilment, "SHIPMENT");
  assert.equal(o.shippingCents, 1100);
  assert.equal(o.customer.email, "jane@example.com"); // recipient beats buyer_email_address
  const { subject, html } = buildShopOrderEmail(o);
  assert.equal(subject, "🛍️ New shop order: $100.00 (1 item), Ship");
  assert.match(html, /Bioline Essential C Cream/);
  assert.doesNotMatch(html, /\(Regular\)/);
  assert.match(html, /\$89\.00/);
  assert.match(html, /Shipping<\/td>[\s\S]*?\$11\.00/);
  assert.match(html, /\$100\.00/);
  assert.match(html, /12 Example St<br>Unit 3<br>Gainsborough QLD 4000/);
  assert.match(html, /Jane Citizen/);
  assert.match(html, /\+61400000000/);
  assert.match(html, /ORDER_SHIP_1/);
  // Paid at 02:11 UTC = 12:11 pm Brisbane, Saturday 14 November
  assert.match(html, /Saturday 14 November 2026, 12:11 pm/);
});

test("pickup order: 'Pickup', no shipping row, email falls back to buyer_email_address", () => {
  const o = toShopOrder(pickupOrder, payment({ order_id: "ORDER_PICK_1" }));
  assert.equal(o.fulfilment, "PICKUP");
  assert.equal(o.address, null);
  assert.equal(o.customer.email, "buyer@example.com");
  assert.equal(o.customer.name, "");
  const { subject, html } = buildShopOrderEmail(o);
  assert.equal(subject, "🛍️ New shop order: $299.00 (1 item), Pickup");
  assert.match(html, /Fulfilment<\/td>\s*<td[^>]*>Pickup<\/td>/);
  assert.doesNotMatch(html, /Shipping/);
});

test("DIGITAL fulfilment (payment-link pickup orders) shows Pickup in subject and body", () => {
  const digitalOrder: SquareOrderLike = {
    ...pickupOrder,
    id: "ORDER_DIGITAL_1",
    fulfillments: [{ type: "DIGITAL" }],
  };
  const o = toShopOrder(digitalOrder, payment({ order_id: "ORDER_DIGITAL_1" }));
  assert.equal(o.fulfilment, "PICKUP");
  assert.equal(o.address, null);
  assert.equal(o.customer.email, "buyer@example.com");
  const { subject, html } = buildShopOrderEmail(o);
  assert.equal(subject, "🛍️ New shop order: $299.00 (1 item), Pickup");
  assert.match(html, /Fulfilment<\/td>\s*<td[^>]*>Pickup<\/td>/);
  assert.doesNotMatch(html, /Ship to|Shipping/);
});

test("multi-item order: item count sums quantities, total includes shipping", () => {
  const o: ShopOrder = {
    orderId: "ORDER_MULTI",
    paidAtISO: "2026-11-20T23:30:00Z",
    lines: [
      { name: "Cleanser", quantity: 2, totalCents: 9000 },
      { name: "Serum", quantity: 1, totalCents: 6500 },
    ],
    shippingCents: 1100,
    totalCents: 16600,
    fulfilment: "SHIPMENT",
    address: { line1: "1 A St", locality: "Brisbane", state: "QLD", postcode: "4000", country: "AU" },
    customer: { name: "A B", email: "", phone: "" },
  };
  assert.equal(shopOrderSubject(o), "🛍️ New shop order: $166.00 (3 items), Ship");
  const { html } = buildShopOrderEmail(o);
  assert.match(html, /Cleanser[\s\S]*×2[\s\S]*\$90\.00/);
  assert.match(html, /Serum[\s\S]*×1[\s\S]*\$65\.00/);
  assert.match(html, /\$166\.00/);
});

test("missing fields stay blank and customer text is escaped", () => {
  const o = toShopOrder(
    { id: "X", referenceId: "shop", fulfillments: [{ type: "SHIPMENT", shipmentDetails: { recipient: { displayName: "<b>Eve</b>" } } }] },
    { order_id: "X", status: "COMPLETED" },
  );
  assert.equal(o.totalCents, 0);
  assert.equal(o.customer.email, "");
  const { html } = buildShopOrderEmail(o);
  assert.match(html, /&lt;b&gt;Eve&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>Eve/);
});

// ── Webhook handler with signed events and fake deps ───────────────────────

const KEY = "test-signature-key";
const URL_ = "https://booking.example.test/api/webhooks/square";
const sign = (body: string, url = URL_) =>
  createHmac("sha256", KEY).update(url + body).digest("base64");

function fakeDeps(
  orders: Record<string, SquareOrderLike>,
  sendImpl?: () => Promise<void>,
  customers: Record<string, SquareCustomerLike> = {},
) {
  const rows = new Map<string, { notified: boolean }>();
  const sent: ShopOrder[] = [];
  const customerLookups: string[] = [];
  const deps: ShopWebhookDeps = {
    signatureKey: KEY,
    notificationUrl: URL_,
    fetchOrder: async (id) => orders[id] ?? null,
    fetchCustomer: async (id) => { customerLookups.push(id); return customers[id] ?? null; },
    claim: async (id) => {
      if (rows.has(id)) return false;
      rows.set(id, { notified: false });
      return true;
    },
    markNotified: async (id) => { rows.get(id)!.notified = true; },
    release: async (id) => { if (!rows.get(id)?.notified) rows.delete(id); },
    send: async (o) => { if (sendImpl) await sendImpl(); sent.push(o); },
    log: { info: () => {}, error: () => {} },
  };
  return { deps, rows, sent, customerLookups };
}

const event = (type: string, p: Record<string, unknown>) =>
  JSON.stringify({ merchant_id: "M", type, event_id: crypto.randomUUID(), data: { type: "payment", id: p.id, object: { payment: p } } });

test("signature: valid passes; tampered body, wrong URL or missing header → 403", async () => {
  const body = event("payment.updated", payment());
  assert.equal(verifySquareSignature({ rawBody: body, signatureHeader: sign(body), signatureKey: KEY, notificationUrl: URL_ }), true);
  const { deps, sent } = fakeDeps({ ORDER_SHIP_1: shippingOrder });
  assert.equal((await handleSquareWebhook(body + " ", sign(body), deps)).status, 403);
  assert.equal((await handleSquareWebhook(body, sign(body, "https://other.vercel.app/api/webhooks/square"), deps)).status, 403);
  assert.equal((await handleSquareWebhook(body, null, deps)).status, 403);
  assert.equal(sent.length, 0);
});

test("COMPLETED shop payment sends once; duplicate + created/updated overlap don't resend", async () => {
  const { deps, sent, rows } = fakeDeps({ ORDER_SHIP_1: shippingOrder });
  const created = event("payment.created", payment());
  const updated = event("payment.updated", payment());
  assert.deepEqual(await handleSquareWebhook(created, sign(created), deps), { status: 200, body: "notified" });
  assert.deepEqual(await handleSquareWebhook(created, sign(created), deps), { status: 200, body: "ignored: already notified" });
  assert.deepEqual(await handleSquareWebhook(updated, sign(updated), deps), { status: 200, body: "ignored: already notified" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].orderId, "ORDER_SHIP_1");
  assert.equal(rows.get("ORDER_SHIP_1")?.notified, true);
});

test("unpaid / DRAFT checkout, non-shop order, other event types → 200, nothing sent", async () => {
  const draftOrder: SquareOrderLike = { ...pickupOrder, id: "ORDER_DRAFT" };
  const bookingOrder: SquareOrderLike = { id: "ORDER_BOOKING", referenceId: null, totalMoney: { amount: 15000n } };
  const { deps, sent, rows } = fakeDeps({ ORDER_DRAFT: draftOrder, ORDER_BOOKING: bookingOrder });
  const cases = [
    event("payment.created", payment({ status: "APPROVED", order_id: "ORDER_DRAFT" })),
    event("payment.updated", payment({ status: "PENDING", order_id: "ORDER_DRAFT" })),
    event("payment.updated", payment({ status: "FAILED", order_id: "ORDER_DRAFT" })),
    event("payment.updated", payment({ status: "CANCELED", order_id: "ORDER_DRAFT" })),
    event("payment.updated", payment({ order_id: "ORDER_BOOKING" })),
    event("payment.updated", payment({ order_id: "ORDER_UNKNOWN" })),
    event("payment.updated", payment({ order_id: undefined })),
    event("order.updated", payment({ order_id: "ORDER_DRAFT" })),
    event("refund.created", payment({ order_id: "ORDER_DRAFT" })),
  ];
  for (const body of cases) {
    const r = await handleSquareWebhook(body, sign(body), deps);
    assert.equal(r.status, 200, r.body);
    assert.match(r.body, /^ignored/);
  }
  assert.equal(sent.length, 0);
  assert.equal(rows.size, 0);
});

test("email failure → 500 and claim released, so Square's retry sends", async () => {
  let fail = true;
  const { deps, sent, rows } = fakeDeps({ ORDER_SHIP_1: shippingOrder }, async () => {
    if (fail) throw new Error("Resend 503");
  });
  const body = event("payment.updated", payment());
  assert.deepEqual(await handleSquareWebhook(body, sign(body), deps), { status: 500, body: "email failed" });
  assert.equal(rows.has("ORDER_SHIP_1"), false);
  fail = false;
  assert.deepEqual(await handleSquareWebhook(body, sign(body), deps), { status: 200, body: "notified" });
  assert.equal(sent.length, 1);
});

test("Square order fetch failure → 500 (retry), nothing claimed", async () => {
  const { deps, rows } = fakeDeps({});
  deps.fetchOrder = async () => { throw new Error("Square 503"); };
  const body = event("payment.updated", payment());
  assert.equal((await handleSquareWebhook(body, sign(body), deps)).status, 500);
  assert.equal(rows.size, 0);
});

// ── Customer name/phone fallbacks (DIGITAL pickup orders have no recipient) ──

const digitalOrder = (over: Partial<SquareOrderLike> = {}): SquareOrderLike => ({
  ...pickupOrder,
  id: "ORDER_DIGITAL_2",
  fulfillments: [{ type: "DIGITAL" }],
  ...over,
});
const cust: SquareCustomerLike = { givenName: "Pat", familyName: "Example", phoneNumber: "+61411111111" };

test("fallback 1: payment.customer_id → Square customer record name + phone", async () => {
  const { deps, sent, customerLookups } = fakeDeps({ ORDER_DIGITAL_2: digitalOrder() }, undefined, { CUST_1: cust });
  const body = event("payment.updated", payment({
    order_id: "ORDER_DIGITAL_2",
    customer_id: "CUST_1",
    billing_address: { first_name: "Billing", last_name: "Name" },
  }));
  assert.equal((await handleSquareWebhook(body, sign(body), deps)).body, "notified");
  assert.deepEqual(customerLookups, ["CUST_1"]);
  assert.deepEqual(sent[0].customer, { name: "Pat Example", email: "buyer@example.com", phone: "+61411111111" });
  assert.match(buildShopOrderEmail(sent[0]).html, /Pat Example[\s\S]*\+61411111111/);
});

test("fallback 1b: order.customerId is used when the payment has none", async () => {
  const { deps, sent, customerLookups } = fakeDeps(
    { ORDER_DIGITAL_2: digitalOrder({ customerId: "CUST_2" }) }, undefined, { CUST_2: cust });
  const body = event("payment.updated", payment({ order_id: "ORDER_DIGITAL_2" }));
  await handleSquareWebhook(body, sign(body), deps);
  assert.deepEqual(customerLookups, ["CUST_2"]);
  assert.equal(sent[0].customer.name, "Pat Example");
  assert.equal(sent[0].customer.phone, "+61411111111");
});

test("fallback 2: no customer_id → payment.billing_address name, phone blank, no lookup", async () => {
  const { deps, sent, customerLookups } = fakeDeps({ ORDER_DIGITAL_2: digitalOrder() });
  const body = event("payment.updated", payment({
    order_id: "ORDER_DIGITAL_2",
    billing_address: { first_name: "Billie", last_name: "Address" },
  }));
  await handleSquareWebhook(body, sign(body), deps);
  assert.deepEqual(customerLookups, []);
  assert.deepEqual(sent[0].customer, { name: "Billie Address", email: "buyer@example.com", phone: "" });
});

test("customer lookup error → email still sent, name from billing_address", async () => {
  const { deps, sent } = fakeDeps({ ORDER_DIGITAL_2: digitalOrder() });
  deps.fetchCustomer = async () => { throw new Error("Square 500"); };
  const body = event("payment.updated", payment({
    order_id: "ORDER_DIGITAL_2",
    customer_id: "CUST_X",
    billing_address: { first_name: "Billie", last_name: "Address" },
  }));
  assert.deepEqual(await handleSquareWebhook(body, sign(body), deps), { status: 200, body: "notified" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].customer.name, "Billie Address");
  assert.equal(sent[0].customer.phone, "");
});

test("no source has them → name and phone blank; shipping recipient wins and skips lookup", async () => {
  const { deps, sent, customerLookups } = fakeDeps(
    { ORDER_DIGITAL_2: digitalOrder(), ORDER_SHIP_1: shippingOrder }, undefined, { CUST_1: cust });
  const bare = event("payment.updated", payment({ order_id: "ORDER_DIGITAL_2", buyer_email_address: undefined }));
  await handleSquareWebhook(bare, sign(bare), deps);
  assert.deepEqual(sent[0].customer, { name: "", email: "", phone: "" });

  const ship = event("payment.updated", payment({ customer_id: "CUST_1" }));
  await handleSquareWebhook(ship, sign(ship), deps);
  assert.deepEqual(customerLookups, []); // recipient already had name + phone
  assert.equal(sent[1].customer.name, "Jane Citizen");
  assert.equal(sent[1].customer.phone, "+61400000000");
});
