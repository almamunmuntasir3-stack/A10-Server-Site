import { Router } from "express";
import { config } from "../config.js";
import { getDb } from "../db.js";
import { optionalAuth } from "../auth.js";
import { ok, fail, escapeRegExp } from "../helpers.js";
import { bad, cleanStr } from "../validate.js";
import { enrichListings } from "../market.js";

const r = Router();
const hits = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  if (arr.length >= 20) return fail(res, 429, "The assistant is rate-limited. Please wait a moment.");
  arr.push(now);
  if (hits.size > 10000) hits.clear(); // bound memory on long-lived instances
  hits.set(ip, arr);
  next();
}

const STOP = new Set("i me my a an the need want looking for under below within budget price please show find get buy sell selling how what is are can you tell about in of to and or my Dhaka Bangladesh".split(" "));
const CONDITIONS_TEXT = {
  new: `"new" means brand new in sealed/original condition.`,
  "like-new": `"like-new" means barely used, in excellent cosmetic and working condition.`,
  used: `"used" means pre-owned and fully working, but may show normal signs of use — check photos and ask the seller.`,
  refurbished: `"refurbished" means professionally restored/renewed to working condition.`,
};

function extractBudget(text) {
  const m = text.match(/(?:under|below|max|less than|within|budget[^0-9]{0,12}|bdt|tk|৳|taka)\s*[₹\d,]*\s*(\d[\d,]*)/i) || text.match(/(\d[\d,]*)\s*(?:bdt|tk|taka|৳)/i);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}
function extractCondition(text) {
  const t = text.toLowerCase();
  if (t.includes("like new") || t.includes("like-new")) return "like-new";
  if (t.includes("refurbish")) return "refurbished";
  if (t.includes("brand new") || /\bnew\b/.test(t)) return "new";
  if (t.includes("used") || t.includes("second hand") || t.includes("second-hand") || t.includes("pre-owned") || t.includes("preowned")) return "used";
  return null;
}
function keywords(text) {
  return text
    .replace(/[^\w\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w.toLowerCase()))
    .slice(0, 8);
}

async function findListings(db, message) {
  const budget = extractBudget(message);
  const condition = extractCondition(message);
  const kws = keywords(message);
  const cats = await db.collection("categories").find({ isActive: { $ne: false } }).toArray();
  const matchedCats = cats.filter((c) => kws.some((k) => c.name.toLowerCase().includes(k.toLowerCase())) || message.toLowerCase().includes(c.name.toLowerCase()));
  const f = { status: "approved" };
  if (budget) f.price = { $lte: budget };
  if (condition) f.condition = condition;
  if (matchedCats.length && !kws.length) f.categoryId = { $in: matchedCats.map((c) => String(c._id)) };
  if (kws.length) {
    f.$or = kws.flatMap((k) => {
      const re = { $regex: escapeRegExp(k), $options: "i" };
      return [{ title: re }, { description: re }, { location: re }];
    });
    if (matchedCats.length) f.$or.push({ categoryId: { $in: matchedCats.map((c) => String(c._id)) } });
  }
  let docs = await db.collection("listings").find(f).sort({ views: -1, createdAt: -1 }).limit(50).toArray();
  // Rank by keyword hits in title/description (candidates come from MongoDB; nothing is invented).
  const score = (d) => kws.reduce((a, k) => a + (d.title.toLowerCase().includes(k.toLowerCase()) ? 2 : 0) + (d.description.toLowerCase().includes(k.toLowerCase()) ? 1 : 0), 0);
  docs = docs.sort((a, b) => score(b) - score(a)).slice(0, 5);
  return { listings: await enrichListings(db, docs), budget, condition, categories: matchedCats.map((c) => ({ id: String(c._id), name: c.name })) };
}

function localReply(message, found) {
  const t = message.toLowerCase();
  const { listings, budget, categories } = found;
  const parts = [];
  if (t.includes("how") && (t.includes("sell") || t.includes("list"))) {
    parts.push("To sell on Notunbazar: create an account choosing \"I want to Sell\", submit a seller application (business name, description, NID/document) from your dashboard, wait for admin approval, then add your listing under Seller Dashboard → My Listings → Create Listing. New listings stay pending until an admin approves them.");
  } else if (t.includes("how") && (t.includes("buy") || t.includes("order"))) {
    parts.push("To buy: open a listing, press Buy Now, confirm your shipping details, and pay through the secure payment gateway. Your order appears under Dashboard → My Orders, and you can mark it delivered when it arrives, then leave a review.");
  } else if (t.includes("pay") || t.includes("payment")) {
    parts.push("Payments are processed by our payment gateway. Never pay outside the platform. An order only becomes confirmed after the payment is verified server-side; you can track payment status on \"My Orders\" and sellers ship paid, confirmed orders.");
  } else if (t.includes("review")) {
    parts.push("You can review a product once your order is marked delivered — one review per order, rated 1–5, from Dashboard → My Reviews or the order page.");
  } else if (t.includes("verif") || t.includes("seller") && t.includes("approve")) {
    parts.push("Sellers are verified by an admin: after applying with a business name, description and NID/document, an admin approves or rejects the application. Only approved sellers can publish listings, and listings are also moderated before going public.");
  } else if (t.includes("condition")) {
    parts.push(Object.entries(CONDITIONS_TEXT).map(([, v]) => v).join(" "));
  }
  if (listings.length) {
    const lead = budget ? `Here are approved listings within ${budget.toLocaleString()} BDT:` : "Here are matching approved listings right now:";
    const lines = listings.map((l, i) => `${i + 1}. ${l.title} — ৳${Number(l.price).toLocaleString()} (${l.condition}, ${l.location || "location on listing"}) [${l.categoryName}]`);
    parts.push(`${lead}\n${lines.join("\n")}`);
  } else if (!parts.length) {
    parts.push("I couldn't find approved listings matching that at the moment — recommendations must come from real listings, so I won't invent any. Try different keywords, a wider budget, or browse the categories.");
  }
  if (categories.length) parts.push(`Related categories: ${categories.map((c) => c.name).join(", ")}.`);
  if (listings.length) parts.push("Tap a product below to view it. Availability is live from the marketplace.");
  return parts.join("\n\n");
}

async function geminiReply(message, found) {
  const system = [
    "You are the Notunbazar Assistant for Notunbazar, a community marketplace for pre-owned goods.",
    "Rules: NEVER invent products, prices, sellers or availability. Only recommend listings from the APPROVED_LISTINGS JSON provided. If none match, say so plainly.",
    "You may explain listing conditions (new, like-new, used, refurbished), how buying/selling works, payments via the secure gateway, reviews after delivery, and seller verification by admin approval.",
    "Keep answers concise, friendly and practical. Use BDT (৳) for prices exactly as given. Do not claim a product is in stock unless it is in APPROVED_LISTINGS.",
  ].join("\n");
  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `${system}\n\nAPPROVED_LISTINGS=${JSON.stringify(found.listings.map((l) => ({ id: l.id, title: l.title, price: l.price, condition: l.condition, location: l.location, category: l.categoryName })))}\n\nUser: ${message}`,
          },
        ],
      },
    ],
    generationConfig: { temperature: 0.3, maxOutputTokens: 500 },
  };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`Gemini ${resp.status}`);
  const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
  if (!text) throw new Error("Gemini returned no text");
  return text;
}

r.post("/chat", rateLimit, optionalAuth, async (req, res, next) => {
  try {
    const message = cleanStr(req.body?.message, 800);
    if (!message) return bad(res, "Message is required");
    const db = await getDb();
    const found = await findListings(db, message);
    let reply;
    let source = "local-search";
    if (config.geminiApiKey) {
      try {
        reply = await geminiReply(message, found);
        source = "gemini";
      } catch (e) {
        console.error("[ai] Gemini failed, falling back:", e.message);
        reply = localReply(message, found);
      }
    } else {
      reply = localReply(message, found);
    }
    ok(res, {
      reply,
      source,
      listings: found.listings.map((l) => ({ id: l.id, title: l.title, price: l.price, images: l.images, condition: l.condition, location: l.location, categoryName: l.categoryName })),
      categories: found.categories,
    }, "Assistant reply");
  } catch (e) { next(e); }
});

export default r;
