import { oid } from "./validate.js";

/** Batch-enrich listings with category name + public seller info + rating. */
export async function enrichListings(db, listings) {
  if (!listings.length) return listings;
  const catIds = [...new Set(listings.map((l) => String(l.categoryId)).filter(Boolean))];
  const sellerIds = [...new Set(listings.map((l) => String(l.sellerId)).filter(Boolean))];
  const [cats, sellers, ratings] = await Promise.all([
    db
      .collection("categories")
      .find({ _id: { $in: catIds.map((x) => oid(x) || x).concat(catIds) } })
      .toArray()
      .catch(() => []),
    db
      .collection("user")
      .find({ _id: { $in: sellerIds.map((x) => oid(x) || x).concat(sellerIds) } })
      .toArray()
      .catch(() => []),
    db
      .collection("reviews")
      .aggregate([
        pickSellerRatings(sellerIds),
        { $group: { _id: "$sellerId", avg: { $avg: "$rating" }, count: { $sum: 1 } } },
      ])
      .toArray()
      .catch(() => []),
  ]);
  const catMap = new Map(cats.map((c) => [String(c._id), c]));
  const sellerMap = new Map(sellers.map((s) => [String(s._id), s]));
  const ratingMap = new Map(ratings.map((r) => [String(r._id), r]));
  return listings.map((l) => {
    const cat = catMap.get(String(l.categoryId));
    const seller = sellerMap.get(String(l.sellerId));
    const rating = ratingMap.get(String(l.sellerId));
    return {
      ...l,
      id: String(l._id),
      categoryId: String(l.categoryId || ""),
      sellerId: String(l.sellerId || ""),
      categoryName: cat?.name || "Uncategorized",
      category: cat ? { id: String(cat._id), name: cat.name, image: cat.image || "" } : null,
      seller: seller
        ? {
            id: String(seller._id),
            name: seller.name || "Seller",
            image: seller.image || seller.profileImage || null,
            location: seller.address || "",
          }
        : null,
      sellerRating: rating ? Math.round(rating.avg * 10) / 10 : null,
      sellerReviewCount: rating?.count || 0,
    };
  });
}

function pickSellerRatings(sellerIds) {
  const ids = sellerIds.map((x) => oid(x) || x).concat(sellerIds);
  return { $match: { sellerId: { $in: ids.map(String) } } };
}

export async function enrichOrders(db, orders) {
  if (!orders.length) return orders;
  const buyerIds = [...new Set(orders.map((o) => String(o.buyerId)).filter(Boolean))];
  const sellerIds = [...new Set(orders.map((o) => String(o.sellerId)).filter(Boolean))];
  const userIds = [...new Set([...buyerIds, ...sellerIds])];
  const [users, reviewed] = await Promise.all([
    db
      .collection("user")
      .find({ _id: { $in: userIds.map((x) => oid(x) || x).concat(userIds) } })
      .toArray()
      .catch(() => []),
    db
      .collection("reviews")
      .find({ orderId: { $in: orders.map((o) => String(o._id)) } })
      .toArray()
      .catch(() => []),
  ]);
  const userMap = new Map(users.map((u) => [String(u._id), u]));
  const reviewedSet = new Set(reviewed.map((r) => String(r.orderId)));
  const pub = (u) =>
    u ? { id: String(u._id), name: u.name || "", email: u.email || "", phone: u.phone || "", image: u.image || u.profileImage || null, address: u.address || "" } : null;
  return orders.map((o) => ({
    ...o,
    id: String(o._id),
    buyerId: String(o.buyerId),
    sellerId: String(o.sellerId),
    listingId: String(o.listingId),
    buyer: pub(userMap.get(String(o.buyerId))),
    seller: pub(userMap.get(String(o.sellerId))),
    hasReview: reviewedSet.has(String(o._id)),
  }));
}

