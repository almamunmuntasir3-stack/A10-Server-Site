import { MongoClient, ObjectId } from "mongodb";
import { config, DEFAULT_CATEGORIES } from "./config.js";

/**
 * Process-local MongoClient singleton for the Express runtime.
 * Never closed per-request (historical MongoTopologyClosedError root cause);
 * a failed connect clears its own cached promise so retries stay clean.
 */
let clientPromise = null;
let clientInstance = null;

export function getClient() {
  if (!config.mongoUri) throw new Error("MONGODB_URI is not configured");
  if (!clientPromise) {
    const client = new MongoClient(config.mongoUri, {
      maxPoolSize: 10,
      minPoolSize: 0,
      maxConnecting: 2,
      serverSelectionTimeoutMS: 10000,
    });
    clientInstance = client;
    clientPromise = client.connect().catch((err) => {
      const failed = clientPromise;
      if (clientPromise === failed) {
        clientPromise = null;
        clientInstance = null;
      }
      client.close().catch(() => {});
      throw err;
    });
  }
  return clientPromise;
}

let indexesPromise = null;

export async function getDb() {
  const client = await getClient();
  const db = client.db(config.mongoDb);
  // Serverless (Vercel) never runs start(), so indexes/category seed would
  // never be created there. Ensure them lazily, once per warm instance,
  // before serving traffic. Failures are logged by ensureIndexes itself and
  // must not break requests, so this never rejects getDb().
  if (!indexesPromise) {
    indexesPromise = ensureIndexes(db).catch((e) => {
      console.error("[ensureIndexes]", e?.message);
      indexesPromise = null; // allow retry on a later request
    });
  }
  await indexesPromise;
  return db;
}

export async function closeDb() {
  if (clientInstance) {
    const c = clientInstance;
    clientInstance = null;
    clientPromise = null;
    await c.close().catch(() => {});
  }
}

export { ObjectId };

export function toId(val) {
  if (!val) return val;
  if (val instanceof ObjectId) return val;
  try {
    return new ObjectId(String(val));
  } catch {
    return val;
  }
}

/** Better Auth (mongodbAdapter) stores user _id as ObjectId; sub claim is its string form. */
export function userIdFilter(id) {
  const oid = toId(id);
  return oid && String(oid) === String(id) ? { _id: oid } : { _id: String(id) };
}

export async function ensureIndexes(db) {
  const jobs = [
    db.collection("listings").createIndex({ status: 1, categoryId: 1, createdAt: -1 }),
    db.collection("listings").createIndex({ sellerId: 1, createdAt: -1 }),
    db.collection("listings").createIndex({ title: "text", description: "text" }),
    db.collection("listings").createIndex({ price: 1 }),
    db.collection("categories").createIndex({ name: 1 }, { unique: true }),
    db.collection("orders").createIndex({ buyerId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ sellerId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ status: 1, paymentStatus: 1 }),
    db.collection("orders").createIndex({ listingId: 1, buyerId: 1 }),
    db.collection("payments").createIndex({ transactionId: 1 }, { unique: true }),
    db.collection("payments").createIndex({ checkoutSessionId: 1 }, { unique: true, sparse: true }),
    db.collection("payments").createIndex({ orderId: 1, createdAt: -1 }),
    db.collection("reviews").createIndex({ orderId: 1 }, { unique: true }),
    db.collection("reviews").createIndex({ sellerId: 1, createdAt: -1 }),
    db.collection("reviews").createIndex({ reviewerId: 1, createdAt: -1 }),
    db.collection("notifications").createIndex({ userId: 1, isRead: 1, createdAt: -1 }),
    db.collection("sellerApplications").createIndex({ userId: 1, createdAt: -1 }),
    db.collection("sellerApplications").createIndex({ status: 1, createdAt: -1 }),
    db.collection("stripe_events").createIndex({ eventId: 1 }, { unique: true }),
    db.collection("user").createIndex({ email: 1 }, { unique: true, sparse: true }),
  ];
  const results = await Promise.allSettled(jobs);
  for (const r of results) {
    if (r.status === "rejected") console.error("[ensureIndexes]", r.reason?.message);
  }
  // Seed the six starter categories once (idempotent; admin can edit/remove later).
  try {
    const count = await db.collection("categories").countDocuments({});
    if (count === 0) {
      const now = new Date();
      await db
        .collection("categories")
        .insertMany(DEFAULT_CATEGORIES.map((c) => ({ ...c, image: "", isActive: true, createdAt: now, updatedAt: now })));
    }
  } catch (e) {
    console.error("[seedCategories]", e.message);
  }
  return results;
}

/** Legacy PizzaHub role `vendor` maps to marketplace `seller`. */
export function normalizeRole(role) {
  if (role === "vendor") return "seller";
  return role || "user";
}

export function safeUser(u) {
  if (!u) return null;
  const role = normalizeRole(u.role);
  return {
    id: String(u._id),
    name: u.name || "",
    email: u.email || "",
    image: u.image || u.profileImage || null,
    profileImage: u.profileImage || u.image || null,
    role,
    phone: u.phone || "",
    address: u.address || "",
    sellerStatus: u.sellerStatus || (role === "seller" ? "approved" : null),
    businessName: u.businessName || "",
    businessDescription: u.businessDescription || "",
    isBanned: u.isBanned === true,
    wishlist: Array.isArray(u.wishlist) ? u.wishlist.map(String) : [],
    emailVerified: u.emailVerified === true,
    createdAt: u.createdAt || null,
    updatedAt: u.updatedAt || null,
  };
}
