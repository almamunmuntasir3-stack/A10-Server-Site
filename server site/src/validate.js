import { ObjectId } from "mongodb";

export const isId = (v) => {
  if (!v) return false;
  if (v instanceof ObjectId) return true;
  try {
    return new ObjectId(String(v)).toString() === String(v);
  } catch {
    return false;
  }
};
export const oid = (v) => (isId(v) ? new ObjectId(String(v)) : null);

export function cleanStr(v, max = 300) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}
export function price(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}
export function urlList(v) {
  if (Array.isArray(v)) return v.map((x) => cleanStr(x, 1000)).filter((x) => /^https?:\/\/\S+$/.test(x)).slice(0, 8);
  if (typeof v === "string" && v.trim()) return urlList(v.split(","));
  return [];
}
export function shipAddress(v) {
  if (typeof v === "string") {
    const s = cleanStr(v, 500);
    return s ? { name: "", phone: "", address: s, city: "", postalCode: "", notes: "" } : null;
  }
  if (!v || typeof v !== "object") return null;
  const a = {
    name: cleanStr(v.name, 120),
    phone: cleanStr(v.phone, 40),
    address: cleanStr(v.address, 300),
    city: cleanStr(v.city, 120),
    postalCode: cleanStr(v.postalCode, 20),
    notes: cleanStr(v.notes, 300),
  };
  return a.address ? a : null;
}
export function bad(res, msg) {
  return res.status(400).json({ success: false, message: msg });
}
