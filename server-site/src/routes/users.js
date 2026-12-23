import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, safeUser, userIdFilter, normalizeRole } from "../db.js";
import { authenticateJWT, requireAdmin } from "../auth.js";
import { ok, fail, parsePaging, escapeRegExp } from "../helpers.js";
import { bad, cleanStr, isId } from "../validate.js";
import { enrichListings } from "../market.js";
import { notify } from "./notifications.js";

const r = Router();
const pub = (u) => safeUser(u);

r.get("/me", authenticateJWT, async (req, res) => ok(res, pub(req.dbUser)));

// Whitelisted self-service updates only — role/sellerStatus/wishlist are never client-set here.
const PROFILE_FIELDS = ["name", "phone", "address", "businessName", "businessDescription"];
r.patch("/me/profile", authenticateJWT, async (req, res, next) => {
  try {
    const set = { updatedAt: new Date() };
    for (const f of PROFILE_FIELDS) {
      if (req.body?.[f] !== undefined) set[f] = cleanStr(req.body[f], f === "businessDescription" ? 1000 : 300);
    }
    const img = cleanStr(req.body?.image || req.body?.profileImage, 1000);
    if (img) {
      if (!/^https?:\/\//.test(img)) return bad(res, "Profile image must be an http(s) URL");
      set.image = img;
      set.profileImage = img;
    }
    if (req.body?.name !== undefined && !set.name) return bad(res, "Name cannot be empty");
    const db = await getDb();
    const out = await db
      .collection("user")
      .findOneAndUpdate(userIdFilter(req.dbUser._id), { $set: set }, { returnDocument: "after" });
    ok(res, pub(out), "Profile updated");
  } catch (e) { next(e); }
});

// Role-aware dashboard statistics via MongoDB aggregation (never frontend math over raw dumps).
r.get("/me/dashboard", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const me = String(req.dbUser._id);
    const role = normalizeRole(req.dbUser.role);
    const [ordersAgg, wishlistCount] = await Promise.all([
      db.collection("orders").aggregate([
        { $match: { buyerId: me } },
        { $group: { _id: null, total: { $sum: 1 }, spent: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] } } } },
      ]).toArray(),
      Promise.resolve((req.dbUser.wishlist || []).length),
    ]);
    const recentOrders = await db.collection("orders").find({ buyerId: me }).sort({ createdAt: -1 }).limit(5).toArray();
    const recentReviews = await db.collection("reviews").find({ reviewerId: me }).sort({ createdAt: -1 }).limit(5).toArray();
    const data = {
      user: pub(req.dbUser),
      buyer: { totalOrders: ordersAgg[0]?.total || 0, totalSpent: ordersAgg[0]?.spent || 0, wishlistCount },
      recentOrders: recentOrders.map((o) => ({ ...o, id: String(o._id) })),
      recentReviews: recentReviews.map((x) => ({ ...x, id: String(x._id) })),
    };
    if (role === "seller" || role === "admin") {
      const [byStatus, salesAgg, pendingShipments, incoming] = await Promise.all([
        db.collection("listings").aggregate([
          { $match: { sellerId: me } },
          { $group: { _id: "$status", count: { $sum: 1 } } },
        ]).toArray(),
        db.collection("orders").aggregate([
          { $match: { sellerId: me, paymentStatus: "paid" } },
          { $group: { _id: null, revenue: { $sum: "$amount" }, orders: { $sum: 1 } } },
        ]).toArray(),
        db.collection("orders").countDocuments({ sellerId: me, status: "confirmed", paymentStatus: "paid" }),
        db.collection("orders").countDocuments({ sellerId: me }),
      ]);
      const counts = Object.fromEntries(byStatus.map((x) => [x._id, x.count]));
      data.seller = {
        totalListings: byStatus.reduce((a, x) => a + x.count, 0),
        activeListings: counts.approved || 0,
        pendingListings: counts.pending || 0,
        rejectedListings: counts.rejected || 0,
        soldListings: counts.sold || 0,
        totalOrders: incoming,
        revenue: salesAgg[0]?.revenue || 0,
        paidOrders: salesAgg[0]?.orders || 0,
        pendingShipments,
      };
    }
    ok(res, data);
  } catch (e) { next(e); }
});

// Wishlist (stored on the user doc; listing must exist).
r.get("/me/wishlist", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const ids = (req.dbUser.wishlist || []).map(String);
    const docs = ids.length
      ? await db.collection("listings").find({ _id: { $in: ids.map((x) => (isId(x) ? new ObjectId(x) : x)) } }).toArray()
      : [];
    const byId = new Map(docs.map((d) => [String(d._id), d]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
    ok(res, { items: await enrichListings(db, ordered), total: ordered.length });
  } catch (e) { next(e); }
});

r.post("/me/wishlist", authenticateJWT, async (req, res, next) => {
  try {
    if (req.dbUser.isBanned) return fail(res, 403, "Your account is banned");
    const listingId = req.body?.listingId;
    if (!isId(listingId)) return bad(res, "A valid listingId is required");
    const db = await getDb();
    const listing = await db.collection("listings").findOne({ _id: new ObjectId(listingId) });
    if (!listing) return fail(res, 404, "Listing not found");
    await db.collection("user").updateOne(userIdFilter(req.dbUser._id), {
      $addToSet: { wishlist: String(listingId) },
      $set: { updatedAt: new Date() },
    });
    ok(res, { wishlist: [...new Set([...(req.dbUser.wishlist || []).map(String), String(listingId)])] }, "Added to wishlist");
  } catch (e) { next(e); }
});

r.delete("/me/wishlist/:listingId", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    await db.collection("user").updateOne(userIdFilter(req.dbUser._id), {
      $pull: { wishlist: String(req.params.listingId) },
      $set: { updatedAt: new Date() },
    });
    ok(res, { listingId: String(req.params.listingId) }, "Removed from wishlist");
  } catch (e) { next(e); }
});

// Become a seller: one pending application at a time; admin decides.
r.post("/me/become-seller", authenticateJWT, async (req, res, next) => {
  try {
    if (req.dbUser.isBanned) return fail(res, 403, "Your account is banned");
    const role = normalizeRole(req.dbUser.role);
    if (role === "seller" && (req.dbUser.sellerStatus || "approved") === "approved") return fail(res, 409, "You already have an approved seller account");
    if (role === "admin") return fail(res, 409, "Admins do not need a seller application");
    const businessName = cleanStr(req.body?.businessName, 150);
    const businessDescription = cleanStr(req.body?.businessDescription, 1500);
    if (!businessName) return bad(res, "Business name is required");
    const db = await getDb();
    const pending = await db.collection("sellerApplications").findOne({ userId: String(req.dbUser._id), status: "pending" });
    if (pending) return fail(res, 409, "You already have a pending seller application");
    const now = new Date();
    const doc = {
      userId: String(req.dbUser._id),
      businessName,
      businessDescription,
      nidOrDocument: cleanStr(req.body?.nidOrDocument, 1000),
      status: "pending",
      reviewedBy: null,
      reviewedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await db.collection("sellerApplications").insertOne(doc);
    await db.collection("user").updateOne(userIdFilter(req.dbUser._id), {
      $set: { sellerStatus: "pending", businessName, businessDescription, updatedAt: now },
    });
    const admins = await db.collection("user").find({ role: "admin" }).project({ _id: 1 }).toArray();
    await notify(db, admins.map((a) => String(a._id)), "seller_application", "New seller application", `${req.dbUser.name || req.dbUser.email} applied to sell as "${businessName}".`, "/dashboard/admin/sellers");
    ok(res, { ...doc, _id: insertedId, id: String(insertedId) }, "Seller application submitted for admin review", 201);
  } catch (e) { next(e); }
});

r.get("/me/seller-application", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const app = await db.collection("sellerApplications").find({ userId: String(req.dbUser._id) }).sort({ createdAt: -1 }).limit(1).toArray();
    ok(res, app[0] ? { ...app[0], id: String(app[0]._id) } : null);
  } catch (e) { next(e); }
});

// ---- Admin: users ----
async function adminUserList(req, res, next) {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePaging({ query: req.query }, 20, 100);
    const f = {};
    if (req.query.search) {
      const re = { $regex: escapeRegExp(cleanStr(req.query.search, 120)), $options: "i" };
      f.$or = [{ name: re }, { email: re }];
    }
    if (req.query.role) f.role = req.query.role === "seller" ? { $in: ["seller", "vendor"] } : req.query.role;
    if (req.query.sellerStatus) f.sellerStatus = req.query.sellerStatus;
    const [items0, total] = await Promise.all([
      db.collection("user").find(f).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      db.collection("user").countDocuments(f),
    ]);
    ok(res, { items: items0.map(pub), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (e) { next(e); }
}
r.get("/admin/all", authenticateJWT, requireAdmin, adminUserList);
r.get("/admin", authenticateJWT, requireAdmin, adminUserList);

r.get("/admin/sellers", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const f = { role: { $in: ["seller", "vendor"] } };
    if (req.query.status) f.sellerStatus = req.query.status;
    const sellers = await db.collection("user").find(f).sort({ createdAt: -1 }).limit(200).toArray();
    const ids = sellers.map((s) => String(s._id));
    const [listingCounts, orderCounts] = await Promise.all([
      db.collection("listings").aggregate([{ $match: { sellerId: { $in: ids } } }, { $group: { _id: "$sellerId", n: { $sum: 1 } } }]).toArray(),
      db.collection("orders").aggregate([{ $match: { sellerId: { $in: ids } } }, { $group: { _id: "$sellerId", n: { $sum: 1 }, revenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] } } } }]).toArray(),
    ]);
    const lc = new Map(listingCounts.map((x) => [String(x._id), x.n]));
    const oc = new Map(orderCounts.map((x) => [String(x._id), x]));
    ok(res, {
      items: sellers.map((s) => ({ ...pub(s), listingCount: lc.get(String(s._id)) || 0, orderCount: oc.get(String(s._id))?.n || 0, revenue: oc.get(String(s._id))?.revenue || 0 })),
      total: sellers.length,
    });
  } catch (e) { next(e); }
});

r.get("/admin/seller-applications", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const f = {};
    if (req.query.status) f.status = req.query.status;
    const apps = await db.collection("sellerApplications").find(f).sort({ createdAt: -1 }).limit(200).toArray();
    const ids = apps.map((a) => a.userId);
    const users = await db.collection("user").find({ _id: { $in: ids.map((x) => (isId(x) ? new ObjectId(x) : x)).concat(ids) } }).toArray().catch(() => []);
    const map = new Map(users.map((u) => [String(u._id), u]));
    ok(res, {
      items: apps.map((a) => ({ ...a, id: String(a._id), user: map.get(String(a.userId)) ? pub(map.get(String(a.userId))) : null })),
      total: apps.length,
    });
  } catch (e) { next(e); }
});

r.patch("/admin/seller-applications/:id", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid application id");
    const status = req.body?.status;
    if (!["approved", "rejected"].includes(status)) return bad(res, "Status must be approved or rejected");
    const db = await getDb();
    const app = await db.collection("sellerApplications").findOne({ _id: new ObjectId(req.params.id) });
    if (!app) return fail(res, 404, "Application not found");
    if (app.status !== "pending") return fail(res, 409, "This application has already been reviewed");
    const now = new Date();
    const out = await db
      .collection("sellerApplications")
      .findOneAndUpdate({ _id: app._id }, { $set: { status, reviewedBy: String(req.dbUser._id), reviewedAt: now, updatedAt: now } }, { returnDocument: "after" });
    await db.collection("user").updateOne(userIdFilter(app.userId), {
      $set: {
        sellerStatus: status,
        businessName: app.businessName,
        businessDescription: app.businessDescription,
        ...(status === "approved" ? { role: "seller" } : {}),
        updatedAt: now,
      },
    });
    await notify(db, app.userId, "seller_application", `Seller application ${status}`, status === "approved" ? "Your seller account is approved. You can now create listings." : "Your seller application was rejected. See Become a Seller for details.", "/dashboard/seller");
    ok(res, { ...out, id: String(out._id) }, `Seller application ${status}`);
  } catch (e) { next(e); }
});

r.get("/admin/:id", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid user id");
    const db = await getDb();
    const u = await db.collection("user").findOne(userIdFilter(req.params.id));
    if (!u) return fail(res, 404, "User not found");
    const id = String(u._id);
    const [listings, orders, reviews] = await Promise.all([
      db.collection("listings").countDocuments({ sellerId: id }),
      db.collection("orders").countDocuments({ $or: [{ buyerId: id }, { sellerId: id }] }),
      db.collection("reviews").countDocuments({ $or: [{ reviewerId: id }, { sellerId: id }] }),
    ]);
    ok(res, { ...pub(u), stats: { listings, orders, reviews } });
  } catch (e) { next(e); }
});

r.patch("/admin/:id/ban", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid user id");
    if (String(req.dbUser._id) === String(req.params.id)) return bad(res, "You cannot ban your own account");
    const isBanned = req.body?.isBanned !== false;
    const db = await getDb();
    const out = await db.collection("user").findOneAndUpdate(userIdFilter(req.params.id), { $set: { isBanned, updatedAt: new Date() } }, { returnDocument: "after" });
    if (!out) return fail(res, 404, "User not found");
    ok(res, pub(out), isBanned ? "User banned" : "User unbanned");
  } catch (e) { next(e); }
});

r.patch("/admin/:id/role", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid user id");
    const role = normalizeRole(req.body?.role);
    if (!["user", "seller"].includes(role)) return bad(res, "Role must be user or seller. Admins are created manually in MongoDB.");
    const db = await getDb();
    const target = await db.collection("user").findOne(userIdFilter(req.params.id));
    if (!target) return fail(res, 404, "User not found");
    if (normalizeRole(target.role) === "admin") return fail(res, 409, "Admin accounts cannot be changed here");
    const set = { role, updatedAt: new Date() };
    if (role === "seller") set.sellerStatus = "approved";
    if (role === "user") set.sellerStatus = null;
    const out = await db.collection("user").findOneAndUpdate(userIdFilter(req.params.id), { $set: set }, { returnDocument: "after" });
    ok(res, pub(out), `User is now a ${role}`);
  } catch (e) { next(e); }
});

export default r;
