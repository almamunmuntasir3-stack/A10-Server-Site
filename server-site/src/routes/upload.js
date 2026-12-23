import { Router } from "express";
import multer from "multer";
import { config } from "../config.js";
import { ok, fail } from "../helpers.js";

const r = Router();
const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const upload = multer({
  storage: multer.memoryStorage(),
  // Vercel Functions reject request bodies over 4.5MB before the app runs,
  // so cap the file at 4MB (plus multipart overhead stays under the limit).
  limits: { fileSize: 4 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED.has(file.mimetype)) return cb(Object.assign(new Error("Invalid image type. Use JPG, PNG, WEBP or GIF"), { status: 400 }));
    cb(null, true);
  },
});

// Simple in-memory per-IP rate limit (protects the pre-signup upload endpoint)
const hits = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const windowMs = 60_000, max = 20;
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) return fail(res, 429, "Too many uploads. Please try again shortly.");
  arr.push(now);
  if (hits.size > 10000) hits.clear(); // bound memory on long-lived instances
  hits.set(ip, arr);
  next();
}

async function handleUpload(req, res, next) {
  try {
    if (!req.file) return fail(res, 400, "No image file provided");
    if (!config.imgbbApiKey) {
      console.error("[upload] IMGBB_API_KEY is not configured on the server");
      return fail(res, 500, "Image upload is not configured");
    }
    const form = new FormData();
    form.append("image", new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname || "image.jpg");
    let resp;
    try {
      resp = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(config.imgbbApiKey)}`, {
        method: "POST", body: form, signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      console.error("[upload] ImgBB request failed:", e.name, e.cause?.code || e.message);
      return fail(res, 502, "Image upload service unavailable");
    }
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json?.data?.url) {
      const upstream = typeof json?.error?.message === "string" ? json.error.message : "";
      const detail = upstream
        ? upstream.split(config.imgbbApiKey).join("[redacted]").slice(0, 200)
        : "";
      console.error("[upload] ImgBB rejected upload, status:", resp.status, detail || "(no detail)");
      return fail(res, 502, detail ? `Image upload failed: ${detail}` : "Image upload failed", detail ? { detail } : undefined);
    }
    ok(res, { url: json.data.url, displayUrl: json.data.display_url || json.data.url }, "Image uploaded");
  } catch (e) { next(e); }
}

r.post("/image", rateLimit, (req, res, next) => {
  upload.single("image")(req, res, (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE" ? "Image must be under 4MB" : err.message;
      return fail(res, err.status || 400, msg);
    }
    handleUpload(req, res, next);
  });
});

export default r;
