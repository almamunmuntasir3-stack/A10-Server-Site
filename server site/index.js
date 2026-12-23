import { pathToFileURL } from "node:url";

import express from "express";
import cors from "cors";

import { config } from "./src/config.js";
import { getDb, ensureIndexes, closeDb } from "./src/db.js";
import { errHandler, notFound } from "./src/helpers.js";

import listingsRouter from "./src/routes/listings.js";
import ordersRouter from "./src/routes/orders.js";
import usersRouter from "./src/routes/users.js";
import uploadRouter from "./src/routes/upload.js";
import categoriesRouter from "./src/routes/categories.js";
import reviewsRouter from "./src/routes/reviews.js";
import paymentsRouter, { stripeWebhook } from "./src/routes/payments.js";
import adminRouter from "./src/routes/admin.js";
import aiRouter from "./src/routes/ai.js";
import notificationsRouter from "./src/routes/notifications.js";

const app = express();
app.disable("x-powered-by");

// Behind Vercel / a reverse proxy: makes req.ip reflect X-Forwarded-For
// (the upload route's per-IP rate limit depends on this).
app.set("trust proxy", 1);

// Log failed API requests (4xx/5xx) so routing/CORS/envelope problems are
// visible in the server log without logging successful traffic or bodies.
app.use((req, res, next) => {
  res.on("finish", () => {
    if (req.path.startsWith("/api") && res.statusCode >= 400) {
      console.error(`[api] ${req.method} ${req.originalUrl} -> ${res.statusCode} (origin: ${req.headers.origin || "none"})`);
    }
  });
  next();
});

// Minimal security headers for a JSON API (no extra dependency).
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

/**
 * CORS allowlist (no wildcard — auth uses Bearer tokens, credentials stay off):
 * exact origins from FRONTEND_URL/CLIENT_URL (includes the production
 * frontend origin), http://localhost:3000 always, any other localhost
 * origin outside production, and https://*.vercel.app (Vercel previews).
 * Requests without an Origin header (curl, health checks, Stripe) pass through.
 */
function corsOrigin(origin, callback) {
  if (!origin) return callback(null, true);
  if (config.corsOrigins.includes(origin)) return callback(null, true);
  let hostname = "";
  try {
    hostname = new URL(origin).hostname;
  } catch {
    return callback(null, false);
  }
  const isLocalDev =
    config.nodeEnv !== "production" && (hostname === "localhost" || hostname === "127.0.0.1");
  const isVercelPreview = origin.startsWith("https://") && hostname.endsWith(".vercel.app");
  return callback(null, isLocalDev || isVercelPreview);
}

// CORS first so every route (including / and /api/health) gets CORS headers
// and OPTIONS preflights are answered before route matching.
app.use(
  cors({
    origin: corsOrigin,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: false,
  }),
);

// Root route
app.get("/", (req, res) => {
  res.send("Server is running successfully!");
});

// Health check
app.get("/api/health", async (req, res) => {
  try {
    const db = await getDb();
    await db.command({ ping: 1 });

    res.status(200).json({
      success: true,
      message: "Notunbazar API and MongoDB connected successfully!",
      data: {
        env: config.nodeEnv,
        database: "connected",
      },
    });
  } catch (error) {
    console.error("Health check failed:", error.message);

    res.status(503).json({
      success: false,
      message: "MongoDB connection failed",
    });
  }
});

// Stripe webhook MUST be before express.json()
app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  stripeWebhook,
);

// JSON middleware
app.use(express.json({ limit: "1mb" }));

// Connect to MongoDB (reused process-wide singleton) before handling API
// requests, and fail fast with a clear 503 if the database is unreachable
// instead of letting handlers surface a masked 500. The Stripe webhook
// above keeps its own lazy getDb() (it is registered before express.json()).
app.use("/api", async (req, res, next) => {
  try {
    await getDb();
    next();
  } catch (error) {
    console.error("[db] connection failed:", error.message);
    res.status(503).json({ success: false, message: "Database connection failed" });
  }
});

// API routes
app.use("/api/listings", listingsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/users", usersRouter);
app.use("/api/upload", uploadRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/reviews", reviewsRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/admin", adminRouter);
app.use("/api/ai", aiRouter);
app.use("/api/notifications", notificationsRouter);

// Error handling
app.use(notFound);
app.use(errHandler);

// Start server (guarded: importing this module must never double-listen,
// and on Vercel the exported app is invoked per-request without listen()).
let httpServer = null;
async function start() {
  if (httpServer) return httpServer;
  try {
    console.log("Connecting to MongoDB...");

    // Establish MongoDB connection
    const db = await getDb();

    // Verify database connection
    await db.command({ ping: 1 });

    console.log("MongoDB connected successfully!");

    // Create database indexes
    await ensureIndexes(db);

    console.log("MongoDB indexes checked successfully!");

    // Start Express server
    const server = app.listen(config.port, () => {
      console.log(`Notunbazar Express API listening on port ${config.port}`);
    });
    httpServer = server;
    server.on("error", (err) => {
      console.error("HTTP server error:", err.message);
      process.exit(1);
    });

    // Graceful shutdown
    let shuttingDown = false;

    const shutdown = async (signal) => {
      if (shuttingDown) return;

      shuttingDown = true;

      console.log(`${signal} received — shutting down gracefully`);

      server.close(async () => {
        try {
          await closeDb();
          console.log("MongoDB connection closed successfully!");
          process.exit(0);
        } catch (error) {
          console.error("Shutdown error:", error.message);
          process.exit(1);
        }
      });

      setTimeout(() => {
        console.error("Shutdown timeout!");
        process.exit(1);
      }, 10000).unref();
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  } catch (error) {
    console.error("Failed to start server:", error.message);

    await closeDb();

    process.exit(1);
  }
}

// Only auto-start when run directly (`node index.js` / `npm run dev`).
// On Vercel there is no long-lived process: the platform imports the exported
// app and invokes it per request; every handler awaits getDb() lazily, which
// establishes the singleton MongoDB connection on first use.
const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule && !process.env.VERCEL) {
  start();
}

export default app;
