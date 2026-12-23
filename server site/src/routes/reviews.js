import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { authenticateJWT, requireAdmin, requireNotBanned } from "../auth.js";
import { ok, fail, parsePaging, escapeRegExp } from "../helpers.js";
import { bad, cleanStr, isId } from "../validate.js";

const r = Router();
const pub = (x) => ({ ...x, id: String(x._id) });

async function withNames(db, items) {
  const ids = [...new Set(items.flatMap((x) => [String(x.reviewerId), String(x.sellerId)]))];
  const users = await db
    .collection("user")
    .find({ _id: { $in: ids.map((x) => (isId(x) ? new ObjectId(x) : x)).concat(ids) } })
    .toArray()
    .catch(() => []);
  const map = new Map(users.map((u) => [String(u._id), u]));
  return items.map((x) => ({
    ...pub(x),
    reviewer: map.get(String(x.reviewerId)) ? { id: String(x.reviewerId), name: map.get(String(x.reviewerId)).name || "", image: map.get(String(x.reviewerId)).image || null } : null,
    seller: map.get(String(x.sellerId)) ? { id: String(x.sellerId), name: map.get(String(x.sellerId)).name || "" } : null,
  }));
}

// Public: top genuine reviews for the homepage testimonial strip (hidden when empty).
r.get("/top", async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("reviews").find({ rating: { $gte: 4 }, comment: { $exists: true, $ne: "" } }).sort({ createdAt: -1 }).limit(6).toArray();
    ok(res, { items: await withNames(db, items) });
  } catch (e) { next(e); }
});

r.get("/mine", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("reviews").find({ reviewerId: String(req.dbUser._id) }).sort({ createdAt: -1 }).toArray();
    ok(res, { items: await withNames(db, items), total: items.length });
  } catch (e) { next(e); }
});

// Seller: reviews received. Declared before /seller/:id.
r.get("/seller/me", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("reviews").find({ sellerId: String(req.dbUser._id) }).sort({ createdAt: -1 }).toArray();
    const avg = items.length ? Math.round((items.reduce((a, x) => a + x.rating, 0) / items.length) * 10) / 10 : null;
    ok(res, { items: await withNames(db, items), average: avg, total: items.length });
  } catch (e) { next(e); }
});

r.get("/seller/:sellerId", async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("reviews").find({ sellerId: String(req.params.sellerId) }).sort({ createdAt: -1 }).limit(50).toArray();
    const avg = items.length ? Math.round((items.reduce((a, x) => a + x.rating, 0) / items.length) * 10) / 10 : null;
    ok(res, { items: await withNames(db, items), average: avg, total: items.length });
  } catch (e) { next(e); }
});

r.get("/listing/:listingId", async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db.collection("reviews").find({ listingId: String(req.params.listingId) }).sort({ createdAt: -1 }).limit(20).toArray();
    ok(res, { items: await withNames(db, items) });
  } catch (e) { next(e); }
});

// Create: delivered orders only, one review per order (unique index + pre-check).
r.post("/", authenticateJWT, requireNotBanned, async (req, res, next) => {
  try {
    const orderId = req.body?.orderId;
    if (!isId(orderId)) return bad(res, "A valid orderId is required");
    const rating = Number(req.body?.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return bad(res, "Rating must be a whole number between 1 and 5");
    const db = await getDb();
    const order = await db.collection("orders").findOne({ _id: new ObjectId(orderId) });
    if (!order) return fail(res, 404, "Order not found");
    if (String(order.buyerId) !== String(req.dbUser._id)) return fail(res, 403, "Only the buyer can review this order");
    if (order.status !== "delivered") return fail(res, 409, "Only delivered orders can be reviewed");
    const existing = await db.collection("reviews").findOne({ orderId: String(order._id) });
    if (existing) return fail(res, 409, "This order has already been reviewed");
    const doc = {
      orderId: String(order._id),
      reviewerId: String(req.dbUser._id),
      sellerId: String(order.sellerId),
      listingId: String(order.listingId),
      rating,
      comment: cleanStr(req.body?.comment, 1000),
      createdAt: new Date(),
    };
    const { insertedId } = await db.collection("reviews").insertOne(doc);
    ok(res, pub({ ...doc, _id: insertedId }), "Review submitted", 201);
  } catch (e) {
    if (e.code === 11000) return fail(res, 409, "This order has already been reviewed");
    next(e);
  }
});

r.get("/admin/all", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePaging({ query: req.query }, 20, 100);
    const f = {};
    if (req.query.search) f.comment = { $regex: escapeRegExp(cleanStr(req.query.search, 80)), $options: "i" };
    const [items0, total] = await Promise.all([
      db.collection("reviews").find(f).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      db.collection("reviews").countDocuments(f),
    ]);
    ok(res, { items: await withNames(db, items0), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (e) { next(e); }
});

r.delete("/admin/:id", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid review id");
    const db = await getDb();
    const out = await db.collection("reviews").findOneAndDelete({ _id: new ObjectId(req.params.id) });
    if (!out) return fail(res, 404, "Review not found");
    ok(res, { id: String(req.params.id) }, "Review removed");
  } catch (e) { next(e); }
});

export default r;
