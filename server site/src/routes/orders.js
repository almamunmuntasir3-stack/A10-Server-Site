import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, normalizeRole } from "../db.js";
import { authenticateJWT, requireAdmin, requireApprovedSeller, requireNotBanned } from "../auth.js";
import { ok, fail, parsePaging, escapeRegExp } from "../helpers.js";
import { bad, cleanStr, isId, shipAddress } from "../validate.js";
import { enrichOrders } from "../market.js";
import { notify } from "./notifications.js";

const r = Router();
const pub = (o) => ({ ...o, id: String(o._id) });

async function listOrders(db, filter, q, sort = { createdAt: -1 }) {
  const { page, limit, skip } = parsePaging({ query: q }, 20, 100);
  const [items0, total] = await Promise.all([
    db.collection("orders").find(filter).sort(sort).skip(skip).limit(limit).toArray(),
    db.collection("orders").countDocuments(filter),
  ]);
  return { items: await enrichOrders(db, items0), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) };
}

// Create: price and seller ALWAYS come from the listing in MongoDB, never the client.
r.post("/", authenticateJWT, requireNotBanned, async (req, res, next) => {
  try {
    const listingId = req.body?.listingId;
    if (!isId(listingId)) return bad(res, "A valid listingId is required");
    const addr = shipAddress(req.body?.shippingAddress ?? req.body?.address);
    if (!addr) return bad(res, "Shipping address is required");
    const db = await getDb();
    const listing = await db.collection("listings").findOne({ _id: new ObjectId(listingId) });
    if (!listing || listing.status !== "approved") return fail(res, 404, "Listing is not available for purchase");
    const buyerId = String(req.dbUser._id);
    if (String(listing.sellerId) === buyerId) return fail(res, 400, "You cannot buy your own listing");
    const dup = await db.collection("orders").findOne({
      listingId: String(listing._id),
      buyerId,
      status: { $in: ["pending", "confirmed"] },
      paymentStatus: { $in: ["unpaid", "failed"] },
    });
    if (dup) return fail(res, 409, "You already have an unpaid pending order for this item. Complete or cancel it first.", { orderId: String(dup._id) });
    const reserved = await db.collection("orders").findOne({
      listingId: String(listing._id),
      status: { $in: ["pending", "confirmed"] },
      paymentStatus: "paid",
    });
    if (reserved) return fail(res, 409, "This item has just been sold and is awaiting shipment");
    const now = new Date();
    const doc = {
      buyerId,
      sellerId: String(listing.sellerId),
      listingId: String(listing._id),
      listingTitle: listing.title,
      listingImage: listing.images?.[0] || "",
      amount: listing.price,
      status: "pending",
      paymentStatus: "unpaid",
      shippingAddress: addr,
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await db.collection("orders").insertOne(doc);
    await notify(db, listing.sellerId, "new_order", "New order received", `A buyer placed an order for "${listing.title}". Complete payment tracking is on the order page.`, `/dashboard/seller/orders/${insertedId}`);
    const [created] = await enrichOrders(db, [{ ...doc, _id: insertedId }]);
    ok(res, pub(created), "Order created. Proceed to payment to confirm it.", 201);
  } catch (e) { next(e); }
});

r.get("/mine", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const f = { buyerId: String(req.dbUser._id) };
    if (req.query.status) f.status = req.query.status;
    if (req.query.paymentStatus) f.paymentStatus = req.query.paymentStatus;
    ok(res, await listOrders(db, f, req.query));
  } catch (e) { next(e); }
});

r.get("/incoming", authenticateJWT, requireApprovedSeller, async (req, res, next) => {
  try {
    const db = await getDb();
    const f = { sellerId: String(req.dbUser._id) };
    if (req.query.status) f.status = req.query.status;
    ok(res, await listOrders(db, f, req.query));
  } catch (e) { next(e); }
});

r.get("/admin/all", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const f = {};
    if (req.query.status) f.status = req.query.status;
    if (req.query.paymentStatus) f.paymentStatus = req.query.paymentStatus;
    if (req.query.search) {
      const s = cleanStr(req.query.search, 80);
      f.$or = [
        { _id: isId(s) ? new ObjectId(s) : "__none__" },
        { listingTitle: { $regex: escapeRegExp(s), $options: "i" } },
      ];
    }
    ok(res, await listOrders(db, f, req.query));
  } catch (e) { next(e); }
});

async function loadOrder(db, id) {
  return db.collection("orders").findOne({ _id: new ObjectId(id) });
}
function canSee(req, order) {
  const me = String(req.dbUser._id);
  return me === String(order.buyerId) || me === String(order.sellerId) || normalizeRole(req.dbUser.role) === "admin";
}

r.get("/:id", authenticateJWT, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid order id");
    const db = await getDb();
    const order = await loadOrder(db, req.params.id);
    if (!order) return fail(res, 404, "Order not found");
    if (!canSee(req, order)) return fail(res, 403, "Forbidden");
    const pay = await db.collection("payments").find({ orderId: String(order._id) }).sort({ createdAt: -1 }).limit(5).toArray();
    const [item] = await enrichOrders(db, [order]);
    ok(res, { ...pub(item), payments: pay.map((p) => ({ ...p, id: String(p._id) })) });
  } catch (e) { next(e); }
});

const TRANSITIONS = {
  shipped: { from: ["confirmed"], who: ["seller", "admin"] },
  delivered: { from: ["shipped", "confirmed"], who: ["buyer", "seller", "admin"] },
  cancelled: { from: ["pending", "confirmed"], who: ["buyer", "seller", "admin"], unpaidOnly: true },
};

r.patch("/:id/status", authenticateJWT, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid order id");
    const to = req.body?.status;
    const rule = TRANSITIONS[to];
    if (!rule) return bad(res, "Use status shipped, delivered or cancelled. Confirmation happens after verified payment.");
    const db = await getDb();
    const order = await loadOrder(db, req.params.id);
    if (!order) return fail(res, 404, "Order not found");
    const me = String(req.dbUser._id);
    const who =
      me === String(order.buyerId) ? "buyer" : me === String(order.sellerId) ? "seller" : normalizeRole(req.dbUser.role) === "admin" ? "admin" : null;
    if (!who) return fail(res, 403, "Forbidden");
    if (!rule.who.includes(who)) return fail(res, 403, `Only the ${rule.who.join("/")} can mark an order ${to}`);
    if (!rule.from.includes(order.status)) return fail(res, 409, `Order cannot move from ${order.status} to ${to}`);
    if (to === "shipped" && order.paymentStatus !== "paid") return fail(res, 409, "Order must be paid before shipping");
    if (rule.unpaidOnly && order.paymentStatus === "paid" && who !== "admin") {
      return fail(res, 409, "Paid orders cannot be cancelled here — ask an admin for a refund");
    }
    const out = await db
      .collection("orders")
      .findOneAndUpdate({ _id: order._id }, { $set: { status: to, updatedAt: new Date() } }, { returnDocument: "after" });
    if (to === "shipped") {
      await notify(db, order.buyerId, "order_status", "Order shipped", `Your order for "${order.listingTitle || "item"}" has shipped.`, `/dashboard/user/orders/${order._id}`);
    } else if (to === "delivered") {
      await notify(db, order.sellerId, "order_status", "Order delivered", `Order for "${order.listingTitle || "item"}" was marked delivered.`, `/dashboard/seller/orders/${order._id}`);
    } else if (to === "cancelled") {
      const other = who === "buyer" ? order.sellerId : order.buyerId;
      const link = who === "buyer" ? `/dashboard/seller/orders/${order._id}` : `/dashboard/user/orders/${order._id}`;
      await notify(db, other, "order_status", "Order cancelled", `Order for "${order.listingTitle || "item"}" was cancelled.`, link);
    }
    const [item] = await enrichOrders(db, [out]);
    ok(res, pub(item), `Order marked ${to}`);
  } catch (e) { next(e); }
});

r.patch("/:id/cancel", authenticateJWT, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid order id");
    const db = await getDb();
    const order = await loadOrder(db, req.params.id);
    if (!order) return fail(res, 404, "Order not found");
    if (String(order.buyerId) !== String(req.dbUser._id) && normalizeRole(req.dbUser.role) !== "admin") return fail(res, 403, "Forbidden");
    if (!["pending", "confirmed"].includes(order.status)) return fail(res, 409, "This order can no longer be cancelled");
    if (order.paymentStatus === "paid" && normalizeRole(req.dbUser.role) !== "admin") {
      return fail(res, 409, "Paid orders need an admin refund first");
    }
    const out = await db
      .collection("orders")
      .findOneAndUpdate({ _id: order._id }, { $set: { status: "cancelled", updatedAt: new Date() } }, { returnDocument: "after" });
    await notify(db, order.sellerId, "order_status", "Order cancelled", `Order for "${order.listingTitle || "item"}" was cancelled by the buyer.`, `/dashboard/seller/orders/${order._id}`);
    const [item] = await enrichOrders(db, [out]);
    ok(res, pub(item), "Order cancelled");
  } catch (e) { next(e); }
});

export default r;
