import { Router } from "express";
import { getDb } from "../db.js";
import { authenticateJWT, requireAdmin } from "../auth.js";
import { ok } from "../helpers.js";

const r = Router();

// All admin analytics run as MongoDB aggregation pipelines.
r.get("/stats", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const since = new Date();
    since.setMonth(since.getMonth() - 11);
    since.setDate(1);
    const monthKey = { $dateToString: { format: "%Y-%m", date: "$createdAt" } };
    const [
      totalUsers, totalSellers, pendingSellers, sellerStatusDist,
      listingStatusDist, totalListings, totalOrders, revenueAgg,
      monthlyRevenue, monthlyOrders, popularCategories, sellerApprovalTrend,
    ] = await Promise.all([
      db.collection("user").countDocuments({}),
      db.collection("user").countDocuments({ role: { $in: ["seller", "vendor"] } }),
      db.collection("user").countDocuments({ sellerStatus: "pending" }),
      db.collection("user").aggregate([
        { $match: { role: { $in: ["seller", "vendor"] } } },
        { $group: { _id: "$sellerStatus", count: { $sum: 1 } } },
      ]).toArray(),
      db.collection("listings").aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
      db.collection("listings").countDocuments({}),
      db.collection("orders").countDocuments({}),
      db.collection("payments").aggregate([
        { $match: { status: "paid" } },
        { $group: { _id: null, revenue: { $sum: "$amount" } } },
      ]).toArray(),
      db.collection("payments").aggregate([
        { $match: { status: "paid", createdAt: { $gte: since } } },
        { $group: { _id: monthKey, revenue: { $sum: "$amount" }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]).toArray(),
      db.collection("orders").aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: monthKey, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]).toArray(),
      db.collection("listings").aggregate([
        { $group: { _id: "$categoryId", count: { $sum: 1 }, views: { $sum: "$views" } } },
        { $sort: { count: -1 } },
        { $limit: 6 },
        { $lookup: { from: "categories", localField: "_id", foreignField: "_id", as: "cat" } },
      ]).toArray(),
      db.collection("sellerApplications").aggregate([
        { $match: { reviewedAt: { $ne: null } } },
        { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$reviewedAt" } }, approved: { $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] } }, rejected: { $sum: { $cond: [{ $eq: ["$status", "rejected"] }, 1, 0] } } } },
        { $sort: { _id: 1 } },
      ]).toArray(),
    ]);
    // categoryId is stored as string while categories._id is ObjectId — resolve names in a second pass.
    const cats = await db.collection("categories").find({}).toArray();
    const catMap = new Map(cats.map((c) => [String(c._id), c.name]));
    const listingCounts = Object.fromEntries(listingStatusDist.map((x) => [x._id, x.count]));
    ok(res, {
      totals: {
        users: totalUsers,
        sellers: totalSellers,
        pendingSellers,
        approvedSellers: sellerStatusDist.filter((x) => x._id === "approved").reduce((a, x) => a + x.count, 0),
        rejectedSellers: sellerStatusDist.filter((x) => x._id === "rejected").reduce((a, x) => a + x.count, 0),
        listings: totalListings,
        activeListings: listingCounts.approved || 0,
        pendingListings: listingCounts.pending || 0,
        soldListings: listingCounts.sold || 0,
        rejectedListings: listingCounts.rejected || 0,
        orders: totalOrders,
        revenue: revenueAgg[0]?.revenue || 0,
      },
      listingStatusDistribution: listingStatusDist,
      monthlyRevenue: monthlyRevenue.map((x) => ({ month: x._id, revenue: x.revenue, payments: x.count })),
      monthlyOrders: monthlyOrders.map((x) => ({ month: x._id, orders: x.count })),
      popularCategories: popularCategories.map((x) => ({ categoryId: String(x._id), name: catMap.get(String(x._id)) || "Unknown", listings: x.count, views: x.views || 0 })),
      sellerApprovalTrend: sellerApprovalTrend.map((x) => ({ month: x._id, approved: x.approved, rejected: x.rejected })),
    });
  } catch (e) { next(e); }
});

export default r;
