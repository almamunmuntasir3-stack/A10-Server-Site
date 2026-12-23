import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, normalizeRole } from "../db.js";
import { authenticateJWT, optionalAuth, requireAdmin, requireApprovedSeller, requireNotBanned } from "../auth.js";
import { ok, fail, parsePaging, escapeRegExp } from "../helpers.js";
import { bad, cleanStr, isId, price, urlList } from "../validate.js";
import { CONDITIONS, LISTING_STATUSES } from "../config.js";
import { enrichListings } from "../market.js";
import { notify } from "./notifications.js";

const r = Router();
const SORTS = {
  "price-asc": { price: 1 },
  "price-desc": { price: -1 },
  newest: { createdAt: -1 },
  popularity: { views: -1, createdAt: -1 },
  "price_asc": { price: 1 },
  "price_desc": { price: -1 },
};

function buildPublicFilter(q) {
  const f = { status: "approved" };
  const search = cleanStr(q.search || q.q, 120);
  if (search) {
    const re = { $regex: escapeRegExp(search), $options: "i" };
    f.$or = [{ title: re }, { description: re }, { location: re }];
  }
  const cat = q.categoryId || q.category;
  if (cat && isId(cat)) f.categoryId = String(cat);
  else if (cat) {
    // category name accepted too (resolved by caller via categoryNames)
    f.__catName = cleanStr(cat, 80);
  }
  const min = Number(q.minPrice);
  const max = Number(q.maxPrice);
  if (Number.isFinite(min) && q.minPrice !== undefined && q.minPrice !== "") f.price = { ...(f.price || {}), $gte: min };
  if (Number.isFinite(max) && q.maxPrice !== undefined && q.maxPrice !== "") f.price = { ...(f.price || {}), $lte: max };
  if (q.condition && CONDITIONS.includes(q.condition)) f.condition = q.condition;
  if (q.location) f.location = { $regex: escapeRegExp(cleanStr(q.location, 120)), $options: "i" };
  return f;
}

async function runList(db, filter, q) {
  const { page, limit, skip } = parsePaging({ query: q }, 12, 60);
  const catName = filter.__catName;
  delete filter.__catName;
  if (catName) {
    const cat = await db.collection("categories").findOne({ name: { $regex: new RegExp(`^${escapeRegExp(catName)}$`, "i") } });
    filter.categoryId = cat ? String(cat._id) : "__none__";
  }
  const sort = SORTS[q.sort] || SORTS.newest;
  const [items, total] = await Promise.all([
    db.collection("listings").find(filter).sort(sort).skip(skip).limit(limit).toArray(),
    db.collection("listings").countDocuments(filter),
  ]);
  return { items: await enrichListings(db, items), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) };
}

function validateListing(body, partial = false) {
  const out = {};
  const has = (k) => body?.[k] !== undefined;
  if (!partial || has("title")) {
    out.title = cleanStr(body?.title, 150);
    if (!out.title) return { error: "Title is required" };
  }
  if (!partial || has("description")) {
    out.description = cleanStr(body?.description, 3000);
    if (!out.description) return { error: "Description is required" };
  }
  if (!partial || has("price")) {
    out.price = price(body?.price);
    if (!out.price) return { error: "A valid price greater than 0 is required" };
  }
  if (!partial || has("categoryId")) {
    if (!isId(body?.categoryId)) return { error: "A valid category is required" };
    out.categoryId = String(body.categoryId);
  }
  if (!partial || has("condition")) {
    if (!CONDITIONS.includes(body?.condition)) return { error: `Condition must be one of: ${CONDITIONS.join(", ")}` };
    out.condition = body.condition;
  }
  if (!partial || has("location")) {
    out.location = cleanStr(body?.location, 150);
    if (!out.location) return { error: "Location is required" };
  }
  if (has("images")) out.images = urlList(body.images);
  return { value: out };
}

// Public browse — search/filter/sort/pagination all run in MongoDB.
r.get("/", async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = buildPublicFilter(req.query);
    if (req.query.featured === "true") filter.isFeatured = true;
    ok(res, await runList(db, filter, req.query));
  } catch (e) { next(e); }
});

// Public counters for home/about (approved listings + active categories).
r.get("/stats", async (req, res, next) => {
  try {
    const db = await getDb();
    const [listings, categories, sellers] = await Promise.all([
      db.collection("listings").countDocuments({ status: "approved" }),
      db.collection("categories").countDocuments({ isActive: { $ne: false } }),
      db.collection("user").countDocuments({
        role: { $in: ["seller", "vendor"] },
        $or: [{ sellerStatus: "approved" }, { sellerStatus: { $exists: false } }, { sellerStatus: { $in: [null, ""] } }],
        isBanned: { $ne: true },
      }),
    ]);
    ok(res, { listings, categories, sellers });
  } catch (e) { next(e); }
});

// Seller: my listings (all statuses). Declared before /:id.
r.get("/mine", authenticateJWT, requireApprovedSeller, async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePaging({ query: req.query }, 20, 100);
    const f = { sellerId: String(req.dbUser._id) };
    if (req.query.status) f.status = req.query.status === "active" ? "approved" : req.query.status;
    if (req.query.search) {
      const re = { $regex: escapeRegExp(cleanStr(req.query.search, 120)), $options: "i" };
      f.$or = [{ title: re }, { description: re }];
    }
    const [items0, total] = await Promise.all([
      db.collection("listings").find(f).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      db.collection("listings").countDocuments(f),
    ]);
    ok(res, { items: await enrichListings(db, items0), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (e) { next(e); }
});

// Seller: create. Price/seller/status are server-controlled; new listings are pending.
r.post("/", authenticateJWT, requireApprovedSeller, requireNotBanned, async (req, res, next) => {
  try {
    const { value, error } = validateListing(req.body);
    if (error) return bad(res, error);
    const db = await getDb();
    const cat = await db.collection("categories").findOne({ _id: new ObjectId(value.categoryId) });
    if (!cat || cat.isActive === false) return bad(res, "Selected category is not available");
    const now = new Date();
    const doc = {
      ...value,
      images: urlList(req.body?.images),
      sellerId: String(req.dbUser._id),
      status: "pending",
      isFeatured: false,
      views: 0,
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await db.collection("listings").insertOne(doc);
    const [created] = await enrichListings(db, [{ ...doc, _id: insertedId }]);
    ok(res, created, "Listing created and submitted for approval", 201);
  } catch (e) { next(e); }
});

// Admin: all listings.
r.get("/admin/all", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const f = {};
    if (req.query.status) f.status = req.query.status === "active" ? "approved" : req.query.status;
    if (req.query.categoryId && isId(req.query.categoryId)) f.categoryId = String(req.query.categoryId);
    if (req.query.sellerId && isId(req.query.sellerId)) f.sellerId = String(req.query.sellerId);
    if (req.query.search) {
      const re = { $regex: escapeRegExp(cleanStr(req.query.search, 120)), $options: "i" };
      f.$or = [{ title: re }, { description: re }, { location: re }];
    }
    ok(res, await runList(db, f, req.query));
  } catch (e) { next(e); }
});

// Detail — public sees approved (+sold for buyers who purchased); owner/admin see any status.
r.get("/:id", optionalAuth, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid listing id");
    const db = await getDb();
    const doc = await db.collection("listings").findOne({ _id: new ObjectId(req.params.id) });
    if (!doc) return fail(res, 404, "Listing not found");
    const myId = req.dbUser ? String(req.dbUser._id) : null;
    const isOwner = myId && String(doc.sellerId) === myId;
    const isAdmin = req.dbUser && normalizeRole(req.dbUser.role) === "admin";
    if (!isOwner && !isAdmin && doc.status !== "approved" && doc.status !== "sold") {
      return fail(res, 404, "Listing not found");
    }
    // Sold listings stay visible only to their order participants (buyer/seller), owner and admin.
    if (!isOwner && !isAdmin && doc.status === "sold") {
      const participant = myId
        ? await db.collection("orders").findOne({
            listingId: String(doc._id),
            $or: [{ buyerId: myId }, { sellerId: myId }],
          })
        : null;
      if (!participant) return fail(res, 404, "Listing not found");
    }
    if (doc.status === "approved" && !isOwner && !isAdmin) {
      await db.collection("listings").updateOne({ _id: doc._id }, { $inc: { views: 1 } });
      doc.views = (doc.views || 0) + 1;
    }
    const [item] = await enrichListings(db, [doc]);
    const related = await db
      .collection("listings")
      .find({ status: "approved", categoryId: String(doc.categoryId), _id: { $ne: doc._id } })
      .sort({ views: -1, createdAt: -1 })
      .limit(4)
      .toArray();
    ok(res, { ...item, related: await enrichListings(db, related) });
  } catch (e) { next(e); }
});

// Edit — owner seller or admin. Approved listings with changes return to pending (re-moderation).
r.put("/:id", authenticateJWT, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid listing id");
    const db = await getDb();
    const doc = await db.collection("listings").findOne({ _id: new ObjectId(req.params.id) });
    if (!doc) return fail(res, 404, "Listing not found");
    const role = normalizeRole(req.dbUser.role);
    const isAdmin = role === "admin";
    if (!isAdmin && String(doc.sellerId) !== String(req.dbUser._id)) return fail(res, 403, "You can only edit your own listings");
    if (req.dbUser.isBanned && !isAdmin) return fail(res, 403, "Your account is banned");
    const { value, error } = validateListing(req.body, true);
    if (error) return bad(res, error);
    if (value.categoryId) {
      const cat = await db.collection("categories").findOne({ _id: new ObjectId(value.categoryId) });
      if (!cat || cat.isActive === false) return bad(res, "Selected category is not available");
    }
    const changed = Object.keys(value).some((k) => JSON.stringify(value[k]) !== JSON.stringify(doc[k]));
    const set = { ...value, updatedAt: new Date() };
    if (changed && doc.status === "approved" && !isAdmin) set.status = "pending";
    if (isAdmin && req.body?.status && LISTING_STATUSES.includes(req.body.status)) set.status = req.body.status;
    const out = await db
      .collection("listings")
      .findOneAndUpdate({ _id: doc._id }, { $set: set }, { returnDocument: "after" });
    const [item] = await enrichListings(db, [out]);
    ok(res, item, set.status === "pending" && changed ? "Listing updated and resubmitted for approval" : "Listing updated");
  } catch (e) { next(e); }
});

// Delete — listing row only; orders keep their snapshot so history survives.
r.delete("/:id", authenticateJWT, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid listing id");
    const db = await getDb();
    const doc = await db.collection("listings").findOne({ _id: new ObjectId(req.params.id) });
    if (!doc) return fail(res, 404, "Listing not found");
    const isAdmin = normalizeRole(req.dbUser.role) === "admin";
    if (!isAdmin && String(doc.sellerId) !== String(req.dbUser._id)) return fail(res, 403, "You can only delete your own listings");
    await db.collection("listings").deleteOne({ _id: doc._id });
    ok(res, { id: String(doc._id) }, "Listing deleted. Past orders are preserved.");
  } catch (e) { next(e); }
});

// Admin moderation.
r.patch("/admin/:id/status", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid listing id");
    const status = req.body?.status === "active" ? "approved" : req.body?.status;
    if (!LISTING_STATUSES.includes(status)) return bad(res, `Status must be one of: ${LISTING_STATUSES.join(", ")}`);
    const db = await getDb();
    const out = await db
      .collection("listings")
      .findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: { status, updatedAt: new Date() } }, { returnDocument: "after" });
    if (!out) return fail(res, 404, "Listing not found");
    if (["approved", "rejected"].includes(status)) {
      await notify(db, out.sellerId, "listing_status", `Listing ${status}`, `Your listing "${out.title}" was ${status} by an admin.`, "/dashboard/seller/listings");
    }
    const [item] = await enrichListings(db, [out]);
    ok(res, item, `Listing ${status}`);
  } catch (e) { next(e); }
});

r.patch("/admin/:id/feature", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid listing id");
    const db = await getDb();
    const out = await db
      .collection("listings")
      .findOneAndUpdate(
        { _id: new ObjectId(req.params.id) },
        { $set: { isFeatured: req.body?.isFeatured === true, updatedAt: new Date() } },
        { returnDocument: "after" }
      );
    if (!out) return fail(res, 404, "Listing not found");
    const [item] = await enrichListings(db, [out]);
    ok(res, item, "Featured flag updated");
  } catch (e) { next(e); }
});

export default r;
