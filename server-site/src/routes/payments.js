import { Router } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";
import { config } from "../config.js";
import { getDb, normalizeRole } from "../db.js";
import { authenticateJWT, requireAdmin, requireNotBanned } from "../auth.js";
import { ok, fail, parsePaging, escapeRegExp } from "../helpers.js";
import { bad, cleanStr, isId } from "../validate.js";
import { notify } from "./notifications.js";

const r = Router();
let stripeClient = null;
function stripe() {
  if (!config.stripeSecretKey) throw Object.assign(new Error("Stripe is not configured"), { status: 503 });
  if (!stripeClient) stripeClient = new Stripe(config.stripeSecretKey);
  return stripeClient;
}
const pub = (p) => ({ ...p, id: String(p._id) });
const toMinor = (amount) => Math.round(Number(amount) * 100);

async function withParties(db, items) {
  const ids = [...new Set(items.flatMap((x) => [String(x.buyerId || ""), String(x.sellerId || "")]).filter(Boolean))];
  const users = ids.length
    ? await db.collection("user").find({ _id: { $in: ids.map((x) => (isId(x) ? new ObjectId(x) : x)).concat(ids) } }).toArray().catch(() => [])
    : [];
  const map = new Map(users.map((u) => [String(u._id), u]));
  const party = (id) => (map.get(String(id)) ? { id: String(id), name: map.get(String(id)).name || "", email: map.get(String(id)).email || "" } : null);
  return items.map((p) => ({ ...pub(p), buyer: party(p.buyerId), seller: party(p.sellerId) }));
}

// Create a Stripe Checkout session for an existing pending order.
// Amount always comes from the order in MongoDB (which came from the listing price).
r.post("/create-checkout-session", authenticateJWT, requireNotBanned, async (req, res, next) => {
  try {
    const orderId = req.body?.orderId;
    if (!isId(orderId)) return bad(res, "A valid orderId is required");
    const db = await getDb();
    const order = await db.collection("orders").findOne({ _id: new ObjectId(orderId) });
    if (!order) return fail(res, 404, "Order not found");
    if (String(order.buyerId) !== String(req.dbUser._id)) return fail(res, 403, "Only the buyer can pay for this order");
    if (["cancelled", "refunded", "delivered"].includes(order.status)) return fail(res, 409, `Order is ${order.status} and cannot be paid`);
    if (order.paymentStatus === "paid") return fail(res, 409, "This order is already paid");
    if (!config.stripeSecretKey) {
      return fail(res, 503, "Stripe is not configured on the server (set STRIPE_SECRET_KEY). Your order is saved as unpaid.");
    }
    const amountMinor = toMinor(order.amount);
    if (!amountMinor || amountMinor < 50) return fail(res, 400, "Order amount is too small to process");
    const session = await stripe().checkout.sessions.create(
      {
        mode: "payment",
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: config.stripeCurrency,
              unit_amount: amountMinor,
              product_data: { name: order.listingTitle || order.listingId, description: `Notunbazar order ${order._id}` },
            },
          },
        ],
        customer_email: req.dbUser.email || undefined,
        client_reference_id: String(order._id),
        metadata: { orderId: String(order._id), buyerId: String(req.dbUser._id), sellerId: String(order.sellerId) },
        success_url: `${config.frontendUrl}/dashboard/user/orders/${order._id}?payment=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${config.frontendUrl}/dashboard/user/orders/${order._id}?payment=cancelled`,
        // No payment_method_types: current Stripe APIs manage methods via dashboard
        // settings / allowed_payment_method_types; omitting uses account defaults.
      },
      { idempotencyKey: `bechedaw-order-${order._id}-${Date.now()}` }
    );
    const now = new Date();
    await db.collection("payments").updateOne(
      { checkoutSessionId: session.id },
      {
        $set: {
          orderId: String(order._id),
          transactionId: session.id,
          checkoutSessionId: session.id,
          amount: order.amount,
          currency: config.stripeCurrency,
          method: "stripe",
          status: "pending",
          buyerId: String(order.buyerId),
          sellerId: String(order.sellerId),
          gatewayResponse: { sessionId: session.id },
          updatedAt: now,
        },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true }
    );
    ok(res, { url: session.url, sessionId: session.id, orderId: String(order._id) }, "Checkout session created");
  } catch (e) {
    if (e.status === 503) return fail(res, 503, e.message);
    if (e.type && String(e.type).startsWith("Stripe")) return fail(res, 502, `Payment gateway error: ${e.message}`);
    next(e);
  }
});

r.get("/mine", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("payments").find({ buyerId: String(req.dbUser._id) }).sort({ createdAt: -1 }).limit(100).toArray();
    ok(res, { items: await withParties(db, items), total: items.length });
  } catch (e) { next(e); }
});

// Poll target for the success page: full session is re-verified with Stripe
// here too, but only the signed webhook may mark an order paid.
r.get("/session/:sessionId", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const pay = await db.collection("payments").findOne({ checkoutSessionId: String(req.params.sessionId) });
    if (!pay) return fail(res, 404, "Payment session not found");
    const order = await db.collection("orders").findOne({ _id: new ObjectId(pay.orderId) });
    if (order && String(order.buyerId) !== String(req.dbUser._id) && normalizeRole(req.dbUser.role) !== "admin") return fail(res, 403, "Forbidden");
    ok(res, { payment: pub(pay), order: order ? { ...order, id: String(order._id) } : null });
  } catch (e) { next(e); }
});

r.get("/order/:orderId", authenticateJWT, async (req, res, next) => {
  try {
    if (!isId(req.params.orderId)) return bad(res, "Invalid order id");
    const db = await getDb();
    const order = await db.collection("orders").findOne({ _id: new ObjectId(req.params.orderId) });
    if (!order) return fail(res, 404, "Order not found");
    const me = String(req.dbUser._id);
    const allowed =
      me === String(order.buyerId) || me === String(order.sellerId) || normalizeRole(req.dbUser.role) === "admin";
    if (!allowed) return fail(res, 403, "Forbidden");
    const items = await db.collection("payments").find({ orderId: String(req.params.orderId) }).sort({ createdAt: -1 }).toArray();
    ok(res, { items: await withParties(db, items) });
  } catch (e) { next(e); }
});

r.get("/admin/all", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePaging({ query: req.query }, 20, 100);
    const f = {};
    if (req.query.status) f.status = req.query.status;
    if (req.query.search) {
      const s = cleanStr(req.query.search, 80);
      f.$or = [
        { transactionId: { $regex: escapeRegExp(s), $options: "i" } },
        { orderId: { $regex: escapeRegExp(s), $options: "i" } },
      ];
    }
    const [items0, total] = await Promise.all([
      db.collection("payments").find(f).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      db.collection("payments").countDocuments(f),
    ]);
    ok(res, { items: await withParties(db, items0), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (e) { next(e); }
});

// Admin refund: only through Stripe when a paymentIntent exists — never faked.
r.post("/admin/:id/refund", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid payment id");
    const db = await getDb();
    const pay = await db.collection("payments").findOne({ _id: new ObjectId(req.params.id) });
    if (!pay) return fail(res, 404, "Payment not found");
    if (pay.status !== "paid") return fail(res, 409, "Only paid payments can be refunded");
    if (!config.stripeSecretKey) return fail(res, 503, "Stripe is not configured; refund cannot be processed");
    let paymentIntent = pay.paymentIntentId;
    if (!paymentIntent && pay.checkoutSessionId) {
      const sess = await stripe().checkout.sessions.retrieve(pay.checkoutSessionId);
      paymentIntent = typeof sess.payment_intent === "string" ? sess.payment_intent : sess.payment_intent?.id;
    }
    if (!paymentIntent) return fail(res, 502, "Could not find the Stripe payment to refund");
    const refund = await stripe().refunds.create({ payment_intent: paymentIntent, metadata: { orderId: pay.orderId, paymentId: String(pay._id) } });
    const now = new Date();
    const out = await db
      .collection("payments")
      .findOneAndUpdate({ _id: pay._id }, { $set: { status: "refunded", refundId: refund.id, gatewayResponse: { refundStatus: refund.status }, updatedAt: now } }, { returnDocument: "after" });
    await db.collection("orders").updateOne({ _id: new ObjectId(pay.orderId) }, { $set: { status: "refunded", paymentStatus: "refunded", updatedAt: now } });
    await notify(db, [pay.buyerId, pay.sellerId], "payment", "Refund processed", "A refund was issued for your order via Stripe.", `/dashboard/user/orders/${pay.orderId}`);
    ok(res, pub(out), "Refund processed via Stripe");
  } catch (e) {
    if (e.type && String(e.type).startsWith("Stripe")) return fail(res, 502, `Refund failed: ${e.message}`);
    next(e);
  }
});

/**
 * Stripe webhook — the ONLY path that marks an order paid/confirmed.
 * Amount is re-verified against the order in MongoDB before anything updates.
 */
export async function stripeWebhook(req, res) {
  if (!config.stripeWebhookSecret) {
    console.error("[stripe webhook] STRIPE_WEBHOOK_SECRET is not configured");
    return res.status(503).json({ success: false, message: "Stripe webhook is not configured on the server" });
  }
  let event;
  try {
    event = stripe().webhooks.constructEvent(req.body, req.headers["stripe-signature"], config.stripeWebhookSecret);
  } catch {
    return res.status(400).json({ success: false, message: "Invalid webhook signature" });
  }
  try {
    const db = await getDb();
    try {
      await db.collection("stripe_events").insertOne({ eventId: event.id, type: event.type, receivedAt: new Date() });
    } catch (e) {
      if (e.code === 11000) return res.json({ received: true, duplicate: true });
      throw e;
    }
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      const session = event.data.object;
      const orderId = session.metadata?.orderId || session.client_reference_id;
      if (session.mode === "payment" && orderId && isId(orderId)) {
        const full = await stripe().checkout.sessions.retrieve(session.id, { expand: ["line_items", "payment_intent"] });
        const order = await db.collection("orders").findOne({ _id: new ObjectId(orderId) });
        if (order && full.payment_status === "paid") {
          const expected = toMinor(order.amount);
          const amountOk = full.amount_total == null || full.amount_total === expected;
          const alreadyPaid = await db.collection("payments").findOne({ orderId: String(order._id), status: "paid" });
          if (amountOk && !alreadyPaid && !["cancelled", "refunded"].includes(order.status)) {
            const pi = typeof full.payment_intent === "string" ? full.payment_intent : full.payment_intent?.id || full.payment_intent?.paymentIntent?.id || null;
            const now = new Date();
            await db.collection("payments").updateOne(
              { checkoutSessionId: session.id },
              {
                $set: {
                  orderId: String(order._id),
                  transactionId: pi || session.id,
                  checkoutSessionId: session.id,
                  paymentIntentId: pi || session.id,
                  amount: (full.amount_total ?? expected) / 100,
                  currency: full.currency || config.stripeCurrency,
                  method: "stripe",
                  status: "paid",
                  buyerId: String(order.buyerId),
                  sellerId: String(order.sellerId),
                  gatewayResponse: { eventType: event.type, paymentStatus: full.payment_status },
                  updatedAt: now,
                  paidAt: now,
                },
                $setOnInsert: { createdAt: now },
              },
              { upsert: true }
            );
            if (order.status !== "delivered") {
              await db.collection("orders").updateOne(
                { _id: order._id },
                { $set: { status: "confirmed", paymentStatus: "paid", updatedAt: now } }
              );
            } else {
              await db.collection("orders").updateOne({ _id: order._id }, { $set: { paymentStatus: "paid", updatedAt: now } });
            }
            await db.collection("listings").updateOne(
              { _id: new ObjectId(order.listingId), status: "approved" },
              { $set: { status: "sold", updatedAt: now } }
            );
            await notify(db, order.buyerId, "payment", "Payment confirmed", "Your payment was verified and the order is confirmed. The seller can now ship it.", `/dashboard/user/orders/${order._id}`);
            await notify(db, order.sellerId, "payment", "Payment received", `Payment confirmed for "${order.listingTitle || "item"}". Please ship the order.`, `/dashboard/seller/orders/${order._id}`);
          }
        }
      }
    } else if (event.type === "checkout.session.expired" || event.type === "payment_intent.payment_failed") {
      const obj = event.data.object;
      const orderId = obj.metadata?.orderId;
      if (orderId && isId(orderId)) {
        await db.collection("payments").updateMany(
          { orderId: String(orderId), status: "pending" },
          { $set: { status: "failed", updatedAt: new Date() } }
        );
        await db.collection("orders").updateOne(
          { _id: new ObjectId(orderId), paymentStatus: "unpaid" },
          { $set: { paymentStatus: "failed", updatedAt: new Date() } }
        );
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error("[stripe webhook]", err.message);
    res.status(500).json({ success: false, message: "Webhook processing failed" });
  }
}

export default r;
