import dotenv from "dotenv";
dotenv.config();

function parseOrigins(...values) {
  return values
    .flatMap((v) => String(v || "").split(","))
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

const frontendOrigins = parseOrigins(process.env.FRONTEND_URL, process.env.CLIENT_URL);
const dbName = (process.env.DB_NAME || process.env.MONGODB_DATABASE || "NotunBazar").trim();

const authJwtAlgorithms = (process.env.AUTH_JWT_ALGORITHM || "EdDSA,RS256,ES256")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const authJwksUrls = process.env.AUTH_JWKS_URL?.trim()
  ? [process.env.AUTH_JWKS_URL.trim()]
  : (frontendOrigins.length ? frontendOrigins : ["http://localhost:3000"]).flatMap((o) => [
      `${o}/.well-known/jwks.json`,
      `${o}/api/auth/jwks`,
    ]);

// Accepted JWT audiences. The configured AUTH_AUDIENCE wins; "bechedaw-api" is
// always accepted so deploys that still carry the old PizzaHub env value keep
// working during migration. Set AUTH_AUDIENCE=bechedaw-api in production.
const authAudiences = [...new Set([(process.env.AUTH_AUDIENCE || "").trim(), "bechedaw-api"].filter(Boolean))];

const nodeEnv = process.env.NODE_ENV || "development";
const envPort = Number(process.env.PORT || 8000);
const isLocalOrigin = (o) => { try { const h = new URL(o).hostname; return h === "localhost" || h === "127.0.0.1"; } catch { return false; } };
// In production a stray localhost entry (e.g. CLIENT_URL left over from local
// .env) must never widen the CORS allowlist — drop local origins, except the
// exact http://localhost:3000 dev origin (re-added in corsOrigins below).
const prodCorsOrigins = nodeEnv === "production" ? frontendOrigins.filter((o) => !isLocalOrigin(o) || o === "http://localhost:3000") : frontendOrigins;

export const config = {
  port: Number.isFinite(envPort) && envPort > 0 ? envPort : 8000,
  nodeEnv,
  mongoUri: process.env.MONGODB_URI || "",
  mongoDb: dbName,
  dbName,
  frontendUrl: frontendOrigins[0] || "http://localhost:3000",
  // The exact local-dev origin is always allowed so a locally running
  // frontend can call the deployed API; other origins come from env above.
  corsOrigins: [...new Set([...prodCorsOrigins, "http://localhost:3000"])],
  authIssuer: (process.env.AUTH_ISSUER || "").trim(),
  authAudience: authAudiences[0] || "",
  authAudiences,
  authJwksUrl: authJwksUrls[0] || "",
  authJwksUrls,
  authJwtAlgorithm: authJwtAlgorithms[0],
  authJwtAlgorithms,
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  stripeCurrency: (process.env.STRIPE_CURRENCY || "bdt").trim().toLowerCase(),
  imgbbApiKey: process.env.IMGBB_API_KEY || "",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  geminiModel: (process.env.GEMINI_MODEL || "gemini-2.0-flash").trim(),
};

export const CONDITIONS = ["new", "like-new", "used", "refurbished"];
export const LISTING_STATUSES = ["pending", "approved", "rejected", "sold"];
export const ORDER_STATUSES = ["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"];
export const PAYMENT_STATUSES = ["unpaid", "paid", "failed", "refunded"];

export const DEFAULT_CATEGORIES = [
  { name: "Electronics", description: "Phones, laptops, audio and accessories" },
  { name: "Furniture", description: "Beds, tables, sofas and storage" },
  { name: "Vehicles", description: "Cars, bikes and vehicle accessories" },
  { name: "Books", description: "Textbooks, novels and study material" },
  { name: "Fashion", description: "Clothing, shoes, watches and bags" },
  { name: "Home Appliances", description: "Kitchen and household appliances" },
];
