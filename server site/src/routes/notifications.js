import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { authenticateJWT } from "../auth.js";
import { ok, fail } from "../helpers.js";
import { bad, isId } from "../validate.js";

const r = Router();

/** Insert notifications for one or more users. Best-effort: never breaks the calling flow. */
export async function notify(db, userIds, type, title, message, link = "") {
  const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean).map(String))];
  if (!ids.length) return;
  const now = new Date();
  try {
    await db.collection("notifications").insertMany(
      ids.map((userId) => ({ userId, type, title, message, link, isRead: false, createdAt: now }))
    );
  } catch (e) {
    console.error("[notify]", e.message);
  }
}

r.get("/mine", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const items = await db
      .collection("notifications")
      .find({ userId: String(req.dbUser._id) })
      .sort({ createdAt: -1 })
      .limit(30)
      .toArray();
    ok(res, {
      items: items.map((n) => ({ ...n, id: String(n._id) })),
      unread: items.filter((n) => !n.isRead).length,
    });
  } catch (e) { next(e); }
});

r.patch("/read-all", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    await db.collection("notifications").updateMany(
      { userId: String(req.dbUser._id), isRead: false },
      { $set: { isRead: true } }
    );
    ok(res, { unread: 0 }, "All notifications marked read");
  } catch (e) { next(e); }
});

r.patch("/:id/read", authenticateJWT, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid notification id");
    const db = await getDb();
    const out = await db.collection("notifications").findOneAndUpdate(
      { _id: new ObjectId(req.params.id), userId: String(req.dbUser._id) },
      { $set: { isRead: true } },
      { returnDocument: "after" }
    );
    if (!out) return fail(res, 404, "Notification not found");
    ok(res, { ...out, id: String(out._id) }, "Marked read");
  } catch (e) { next(e); }
});

export default r;
