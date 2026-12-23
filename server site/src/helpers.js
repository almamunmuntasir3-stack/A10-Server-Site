export const ok = (res, data = {}, message = "Request completed successfully", status = 200) =>
  res.status(status).json({ success: true, message, data });

export const fail = (res, status, message, data) =>
  res.status(status).json({ success: false, message, ...(data ? { data } : {}) });

export function parsePaging(req, defLimit = 20, max = 100) {
  const page = Math.max(1, parseInt(req.query.page || "1", 10) || 1);
  const limit = Math.min(max, Math.max(1, parseInt(req.query.limit || String(defLimit), 10) || defLimit));
  return { page, limit, skip: (page - 1) * limit };
}

/** Escape user input before using it in a MongoDB $regex (prevents invalid-regex 500s). */
export const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function errHandler(err, req, res, next) {
  if (err && err.name === "MongoServerError" && err.code === 11000) {
    return res.status(409).json({ success: false, message: "Duplicate record" });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, message: "Invalid JSON in request body" });
  }
  const status = err.status || 500;
  if (status >= 500) console.error("[error]", err.message);
  res.status(status).json({
    success: false,
    message: status >= 500 ? "Internal server error" : err.message,
  });
}

export function notFound(req, res) {
  res.status(404).json({ success: false, message: "Route not found" });
}
