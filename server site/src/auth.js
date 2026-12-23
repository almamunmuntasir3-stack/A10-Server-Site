import { createRemoteJWKSet, jwtVerify } from "jose";
import { config } from "./config.js";
import { getDb, userIdFilter, safeUser, normalizeRole } from "./db.js";

/**
 * JWT verification for Better Auth tokens issued by the Next.js app.
 * Express contains NO Better Auth code — it only verifies signatures via JWKS.
 * The remote JWKS resolver is created ONCE at module scope so `jose` caches keys.
 */
let remoteJwksSets = null;
let workingJwksIndex = -1; // index of the endpoint that last verified successfully
function getRemoteJwksSets() {
  if (!remoteJwksSets) {
    remoteJwksSets = config.authJwksUrls
      .map((u) => {
        try {
          return createRemoteJWKSet(new URL(u));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
  return remoteJwksSets;
}

/** Endpoint/network problems mean "try the next JWKS candidate"; anything else
 * (bad signature, expired, wrong iss/aud/alg) is definitive for the token. */
function isEndpointProblem(err) {
  const msg = err?.message || "";
  const causeText = `${err?.cause?.code || ""} ${err?.cause?.message || ""}`;
  return (
    err?.code === "ERR_JWKS_NO_MATCHING_KEY" ||
    err?.code === "ERR_JWKS_TIMEOUT" ||
    /Expected 200 OK from the JSON Web Key Set/i.test(msg) ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out/i.test(msg) ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out/i.test(causeText)
  );
}

export async function verifyToken(token) {
  const sets = getRemoteJwksSets();
  if (!sets.length) {
    const err = new Error("No JWKS endpoint configured");
    err.code = "AUTH_NOT_CONFIGURED";
    throw err;
  }
  const opts = { algorithms: config.authJwtAlgorithms };
  if (config.authIssuer) opts.issuer = config.authIssuer;
  if (config.authAudiences?.length) opts.audience = config.authAudiences;

  const order = sets.map((_, i) => i);
  if (workingJwksIndex >= 0) {
    order.splice(order.indexOf(workingJwksIndex), 1);
    order.unshift(workingJwksIndex);
  }
  let lastEndpointErr = null;
  let fetchedJwksOk = false; // at least one endpoint served a JWKS document
  for (const i of order) {
    try {
      const { payload } = await jwtVerify(token, sets[i], opts);
      workingJwksIndex = i;
      return payload;
    } catch (err) {
      if (err?.code === "ERR_JWKS_NO_MATCHING_KEY") {
        // The endpoint responded with a JWKS, just not this token's key.
        // Try remaining candidates; if none has the key, the token is invalid.
        fetchedJwksOk = true;
        lastEndpointErr = err;
        continue;
      }
      if (!isEndpointProblem(err)) throw err; // definitive token failure
      lastEndpointErr = err;
    }
  }
  if (fetchedJwksOk) throw lastEndpointErr; // definitive: unknown signing key -> 401
  const err = new Error("All JWKS endpoints unreachable");
  err.code = "AUTH_JWKS_UNREACHABLE";
  err.cause = lastEndpointErr;
  throw err;
}

export async function loadDbUser(userId) {
  const db = await getDb();
  // Better Auth mongo adapter: _id is ObjectId. Fall back to string _id.
  let user = await db.collection("user").findOne(userIdFilter(userId));
  if (!user) user = await db.collection("user").findOne({ _id: String(userId) });
  return user;
}

/** Verify Bearer JWT, attach req.auth {userId,payload} and req.dbUser (trusted MongoDB record). */
export async function authenticateJWT(req, res, next) {
  try {
    const match = /^Bearer\s+(.+)$/i.exec((req.headers.authorization || "").trim());
    if (!match) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }
    const token = match[1].trim();
    if (!token) return res.status(401).json({ success: false, message: "Invalid token" });
    let payload;
    try {
      payload = await verifyToken(token);
    } catch (err) {
      // Fail closed, but do not mask server misconfiguration as a bad token:
      // missing/unreachable JWKS is a deployment problem (500/503), while a
      // genuinely invalid/expired token stays 401. Reasons are logged without
      // ever logging the token itself.
      if (err.code === "AUTH_NOT_CONFIGURED") {
        console.error("[auth] JWKS not configured: set AUTH_JWKS_URL or FRONTEND_URL");
        return res.status(500).json({ success: false, message: "Authentication is not configured on the server" });
      }
      if (err.code === "AUTH_JWKS_UNREACHABLE") {
        console.error("[auth] JWKS unreachable:", err.cause?.code || err.cause?.message || "unknown");
        return res.status(503).json({ success: false, message: "Authentication service unavailable" });
      }
      console.error("[auth] token verification failed:", err.code || err.name, err.message);
      return res.status(401).json({ success: false, message: "Invalid or expired authentication token" });
    }
    if (!payload.sub) return res.status(401).json({ success: false, message: "Invalid authentication token" });
    const dbUser = await loadDbUser(payload.sub);
    if (!dbUser) return res.status(401).json({ success: false, message: "User not found" });
    req.auth = { userId: String(payload.sub), payload };
    req.dbUser = dbUser;
    req.user = safeUser(dbUser);
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...roles) {
  const wanted = roles.map(normalizeRole);
  return (req, res, next) => {
    if (!req.dbUser) return res.status(401).json({ success: false, message: "Authentication required" });
    const role = normalizeRole(req.dbUser.role);
    if (!wanted.includes(role)) {
      return res.status(403).json({ success: false, message: "Forbidden: insufficient role" });
    }
    next();
  };
}

export const requireAdmin = requireRole("admin");

/** Approved sellers only (pending/rejected sellers and buyers are rejected). Admins pass. */
export function requireApprovedSeller(req, res, next) {
  if (!req.dbUser) return res.status(401).json({ success: false, message: "Authentication required" });
  const role = normalizeRole(req.dbUser.role);
  if (role === "admin") return next();
  if (role !== "seller") return res.status(403).json({ success: false, message: "Seller account required" });
  const status = req.dbUser.sellerStatus || "approved"; // legacy vendor rows have no sellerStatus
  if (status !== "approved") {
    return res.status(403).json({ success: false, message: `Seller account is ${status}. Wait for admin approval before selling.` });
  }
  next();
}
export const requireSeller = requireApprovedSeller;

/** Banned users may still read their profile, but cannot buy, sell, pay, review or wishlist. */
export function requireNotBanned(req, res, next) {
  if (req.dbUser?.isBanned === true) {
    return res.status(403).json({ success: false, message: "Your account is banned. Contact support." });
  }
  next();
}

/**
 * Optional auth: attaches req.dbUser when a valid Bearer token is present,
 * never rejects. Used for public pages that personalise (wishlist state,
 * own-listing visibility) without blocking guests.
 */
export async function optionalAuth(req, res, next) {
  try {
    const match = /^Bearer\s+(.+)$/i.exec((req.headers.authorization || "").trim());
    if (!match) return next();
    const payload = await verifyToken(match[1].trim());
    if (!payload.sub) return next();
    const dbUser = await loadDbUser(payload.sub);
    if (dbUser) {
      req.auth = { userId: String(payload.sub), payload };
      req.dbUser = dbUser;
      req.user = safeUser(dbUser);
    }
  } catch {
    /* guest view */
  }
  next();
}
