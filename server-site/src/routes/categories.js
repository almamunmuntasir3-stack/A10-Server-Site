import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, normalizeRole } from "../db.js";
import { authenticateJWT, optionalAuth, requireAdmin } from "../auth.js";
import { ok, fail } from "../helpers.js";
import { bad, cleanStr, isId } from "../validate.js";

const r = Router();
const pub = (c) => ({ ...c, id: String(c._id) });

// ?all=true (inactive categories included) is admin-only; the public sees active ones.
r.get("/", optionalAuth, async (req, res, next) => {
  try {
    const db = await getDb();
    const all = req.query.all === "true" && req.dbUser && normalizeRole(req.dbUser.role) === "admin";
    const items = await db
      .collection("categories")
      .find(all ? {} : { isActive: { $ne: false } })
      .sort({ name: 1 })
      .toArray();
    ok(res, { items: items.map(pub), total: items.length });
  } catch (e) { next(e); }
});

r.get("/:id", async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid category id");
    const db = await getDb();
    const c = await db.collection("categories").findOne({ _id: new ObjectId(req.params.id) });
    if (!c) return fail(res, 404, "Category not found");
    ok(res, pub(c));
  } catch (e) { next(e); }
});

r.post("/", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const name = cleanStr(req.body?.name, 80);
    if (!name) return bad(res, "Category name is required");
    const db = await getDb();
    const now = new Date();
    const doc = {
      name,
      description: cleanStr(req.body?.description, 300),
      image: cleanStr(req.body?.image, 1000),
      isActive: req.body?.isActive !== false,
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await db.collection("categories").insertOne(doc);
    ok(res, pub({ ...doc, _id: insertedId }), "Category created", 201);
  } catch (e) {
    if (e.code === 11000) return fail(res, 409, "A category with this name already exists");
    next(e);
  }
});

r.patch("/:id", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid category id");
    const set = { updatedAt: new Date() };
    if (req.body?.name !== undefined) {
      const name = cleanStr(req.body.name, 80);
      if (!name) return bad(res, "Category name is required");
      set.name = name;
    }
    if (req.body?.description !== undefined) set.description = cleanStr(req.body.description, 300);
    if (req.body?.image !== undefined) set.image = cleanStr(req.body.image, 1000);
    if (req.body?.isActive !== undefined) set.isActive = req.body.isActive === true;
    const db = await getDb();
    const out = await db
      .collection("categories")
      .findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: set }, { returnDocument: "after" });
    if (!out) return fail(res, 404, "Category not found");
    ok(res, pub(out), "Category updated");
  } catch (e) {
    if (e.code === 11000) return fail(res, 409, "A category with this name already exists");
    next(e);
  }
});

r.delete("/:id", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return bad(res, "Invalid category id");
    const db = await getDb();
    const attached = await db.collection("listings").countDocuments({ categoryId: String(req.params.id) });
    if (attached > 0) return fail(res, 409, `Cannot delete: ${attached} listing(s) still use this category. Move or delete them first.`);
    const out = await db.collection("categories").findOneAndDelete({ _id: new ObjectId(req.params.id) });
    if (!out) return fail(res, 404, "Category not found");
    ok(res, { id: String(req.params.id) }, "Category deleted");
  } catch (e) { next(e); }
});

export default r;
