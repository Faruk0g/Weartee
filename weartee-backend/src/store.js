require("./env");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const IS_PROD =
  process.env.NODE_ENV === "production" || process.env.RENDER === "true";
const SECRET =
  process.env.TOKEN_SECRET || (IS_PROD ? "" : "weartee-dev-secret");
if (IS_PROD && SECRET.length < 32) {
  throw new Error("Set TOKEN_SECRET (32+ characters) in the environment");
}

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
  throw new Error(
    "Set SUPABASE_URL and SUPABASE_SERVICE_KEY in the environment",
  );
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

const SEED_PATH = path.join(__dirname, "..", "data", "products.seed.json");
const STATUS_FLOW = ["Pending", "Confirmed", "Shipped", "Out for Delivery", "Delivered", "Cancelled"];
const PRODUCT_IMAGE_BUCKET = "wt-product-images";

function check(error, what) {
  if (error) throw new Error(`${what} failed: ${error.message}`);
}

/* ---------- Seeding (first run only) ---------- */

async function ensureSeeded() {
  const { error: bucketError } = await supabase.storage.createBucket(
    PRODUCT_IMAGE_BUCKET,
    {
      public: true,
      fileSizeLimit: "5MB",
      allowedMimeTypes: ["image/jpeg", "image/png", "image/webp"],
    },
  );
  if (bucketError && !/already exists|duplicate/i.test(bucketError.message)) {
    check(bucketError, "Create product image bucket");
  }

  const { data, error } = await supabase
    .from("wt_meta")
    .select("key")
    .eq("key", "meta")
    .maybeSingle();
  check(error, "Seed check");
  if (data) return;

  const seed = JSON.parse(fs.readFileSync(SEED_PATH, "utf8"));
  const meta = {
    categories: seed.categories,
    colorSwatches: seed.colorSwatches,
    shippingFee: seed.shippingFee,
    freeShippingThreshold: seed.freeShippingThreshold,
    shippingByState: seed.shippingByState || {},
    defaultShippingFee: seed.shippingFee || 4000,
  };

  const { error: pErr } = await supabase
    .from("wt_products")
    .upsert(
      seed.products.map((p, i) => ({ id: p.id, data: { ...p, sortIndex: i } })),
    );
  check(pErr, "Seed products");

  // meta goes last, so a failed seed retries on the next start
  const { error: mErr } = await supabase
    .from("wt_meta")
    .upsert({ key: "meta", value: meta });
  check(mErr, "Seed meta");
  console.log(`Seeded ${seed.products.length} products into Supabase`);
}

/* ---------- Meta ---------- */

async function getMeta() {
  const { data, error } = await supabase
    .from("wt_meta")
    .select("value")
    .eq("key", "meta")
    .maybeSingle();
  check(error, "Load meta");
  const meta = (data && data.value) || {};
  meta.shippingByState = meta.shippingByState || {};
  meta.defaultShippingFee = meta.defaultShippingFee || meta.shippingFee || 4000;
  meta.freeShippingThreshold = meta.freeShippingThreshold || 50000;
  return meta;
}

/* ---------- Products ---------- */

async function listProducts() {
  const { data, error } = await supabase.from("wt_products").select("data");
  check(error, "Load products");
  return (data || [])
    .map((r) => r.data)
    .sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
}

async function listReviewRatings() {
  const { data, error } = await supabase
    .from("wt_reviews")
    .select("product_id,rating")
    .eq("status", "approved");
  check(error, "Load review ratings");
  return data || [];
}

async function listReviews({ productId, status } = {}) {
  let query = supabase.from("wt_reviews").select("*").order("created_at", { ascending: false });
  if (productId) query = query.eq("product_id", productId);
  if (status) query = query.eq("status", status);
  const { data, error } = await query;
  check(error, "Load product reviews");
  return data || [];
}

async function createReview(review) {
  const { data, error } = await supabase
    .from("wt_reviews")
    .insert(review)
    .select("*")
    .single();
  if (error?.code === "23505") {
    const err = new Error("You have already reviewed this product for that order");
    err.status = 409;
    throw err;
  }
  check(error, "Submit product review");
  return data;
}

async function updateReviewStatus(id, status) {
  const { data, error } = await supabase
    .from("wt_reviews")
    .update({ status })
    .eq("id", id)
    .select("*")
    .maybeSingle();
  check(error, "Update product review");
  return data;
}

async function getProduct(id) {
  const { data, error } = await supabase
    .from("wt_products")
    .select("data")
    .eq("id", id)
    .maybeSingle();
  check(error, "Load product");
  return data ? data.data : null;
}

async function saveProduct(product) {
  const { error } = await supabase
    .from("wt_products")
    .upsert({ id: product.id, data: product });
  check(error, "Save product");
}

async function uploadProductImage(fileBuffer, contentType, extension) {
  const filePath = `products/${crypto.randomUUID()}.${extension}`;
  const { error } = await supabase.storage
    .from(PRODUCT_IMAGE_BUCKET)
    .upload(filePath, fileBuffer, { contentType, upsert: false });
  check(error, "Upload product image");
  return supabase.storage.from(PRODUCT_IMAGE_BUCKET).getPublicUrl(filePath)
    .data.publicUrl;
}

async function deleteProductImage(imageValue) {
  const image = String(imageValue || "");
  const bucketPath = `/storage/v1/object/public/${PRODUCT_IMAGE_BUCKET}/`;
  if (image.includes(bucketPath)) {
    const objectPath = decodeURIComponent(image.split(bucketPath)[1]);
    const { error } = await supabase.storage
      .from(PRODUCT_IMAGE_BUCKET)
      .remove([objectPath]);
    check(error, "Delete product image");
  }
}

async function deleteProduct(id, product) {
  await deleteProductImage(product?.image);
  const { error } = await supabase.from("wt_products").delete().eq("id", id);
  check(error, "Delete product");
}

/* ---------- Users ---------- */

function emailTaken() {
  const err = new Error("An account with that email already exists");
  err.status = 409;
  return err;
}

async function getUserById(id) {
  const { data, error } = await supabase
    .from("wt_users")
    .select("data")
    .eq("id", id)
    .maybeSingle();
  check(error, "Load user");
  return data ? data.data : null;
}

async function getUserByEmail(email) {
  const { data, error } = await supabase
    .from("wt_users")
    .select("data")
    .eq("email", email)
    .maybeSingle();
  check(error, "Load user");
  return data ? data.data : null;
}

async function createUser(user) {
  const { error } = await supabase
    .from("wt_users")
    .insert({ id: user.id, email: user.email, data: user });
  if (error && error.code === "23505") throw emailTaken();
  check(error, "Create user");
}

async function saveUser(user) {
  const { error } = await supabase
    .from("wt_users")
    .update({ email: user.email, data: user })
    .eq("id", user.id);
  if (error && error.code === "23505") throw emailTaken();
  check(error, "Save user");
}

/* ---------- Orders ---------- */

async function createOrder(order) {
  for (let i = 0; i < 5; i++) {
    order.id = "WT" + String(Math.floor(10000 + Math.random() * 89999));
    const { data, error } = await supabase.rpc("wt_create_order_with_stock", {
      p_order: order,
    });
    if (!error) return data && typeof data === "object" ? data : order;
    if (error.code === "23505") continue;
    const stockError = String(error.message || "").match(
      /^INSUFFICIENT_STOCK\|([^|]+)\|(\d+)\|(\d+)$/,
    );
    if (stockError) {
      const item = order.items.find((line) => line.id === stockError[1]);
      const err = new Error(
        Number(stockError[2]) === 0
          ? `${item?.name || "This product"} is out of stock`
          : `Only ${stockError[2]} of ${item?.name || "this product"} are available`,
      );
      err.status = 409;
      throw err;
    }
    if (String(error.message || "").startsWith("PRODUCT_NOT_FOUND|")) {
      const err = new Error("A product changed while you were checking out. Please refresh your cart and try again.");
      err.status = 409;
      throw err;
    }
    check(error, "Create order");
  }
  throw new Error("Could not allocate an order id, please try again");
}

async function cancelOrder(id, options = {}) {
  const { data, error } = await supabase.rpc("wt_cancel_order", {
    p_order_id: id,
    p_expected_payment_status: options.expectedPaymentStatus || null,
    p_started_before: options.startedBefore || null,
    p_expired: !!options.expired,
  });
  if (error) {
    if (error.message === "ORDER_ALREADY_SHIPPED") {
      const err = new Error("This order has shipped. Contact the customer to arrange a return instead.");
      err.status = 409;
      throw err;
    }
    if (error.message === "ORDER_NOT_FOUND") {
      const err = new Error("Order not found");
      err.status = 404;
      throw err;
    }
    if (error.message === "PAYMENT_REFERENCE_MISMATCH") {
      const err = new Error("Payment reference does not match this order");
      err.status = 409;
      throw err;
    }
    check(error, "Cancel order");
  }
  return data;
}

async function markPaystackPaid(id) {
  const { data, error } = await supabase.rpc("wt_mark_paystack_paid", {
    p_order_id: id,
  });
  check(error, "Update Paystack payment status");
  return data;
}

async function getOrder(id) {
  const { data, error } = await supabase
    .from("wt_orders")
    .select("data")
    .eq("id", id)
    .maybeSingle();
  check(error, "Load order");
  return data ? data.data : null;
}

async function saveOrder(order) {
  const { error } = await supabase
    .from("wt_orders")
    .update({ email: order.shipping.email, data: order })
    .eq("id", order.id);
  check(error, "Save order");
}

async function listAllOrders() {
  const { data, error } = await supabase
    .from("wt_orders")
    .select("data")
    .order("created_at", { ascending: false });
  check(error, "Load orders");
  return (data || []).map((r) => r.data);
}

async function listOrdersFor({ email, userId }) {
  const found = new Map();
  if (email) {
    const { data, error } = await supabase
      .from("wt_orders")
      .select("data")
      .eq("email", email);
    check(error, "Load orders");
    (data || []).forEach((r) => found.set(r.data.id, r.data));
  }
  if (userId) {
    const { data, error } = await supabase
      .from("wt_orders")
      .select("data")
      .eq("user_id", userId);
    check(error, "Load orders");
    (data || []).forEach((r) => found.set(r.data.id, r.data));
  }
  return [...found.values()].sort(
    (a, b) => new Date(b.date) - new Date(a.date),
  );
}

/* ---------- Carts ---------- */

async function getCart(key) {
  const { data, error } = await supabase
    .from("wt_carts")
    .select("data")
    .eq("key", key)
    .maybeSingle();
  check(error, "Load cart");
  return (data && data.data && data.data.items) || [];
}

async function saveCart(key, items) {
  const { error } = await supabase.from("wt_carts").upsert({
    key,
    updated_at: new Date().toISOString(),
    data: { items },
  });
  check(error, "Save cart");
}

/* ---------- Passwords and tokens ---------- */

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  const next = crypto.scryptSync(password, salt, 32).toString("hex");
  return crypto.timingSafeEqual(
    Buffer.from(hash, "hex"),
    Buffer.from(next, "hex"),
  );
}

function signToken(payload) {
  const body = Buffer.from(
    JSON.stringify({ ...payload, exp: Date.now() + 1000 * 60 * 60 * 24 * 14 }),
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", SECRET)
    .update(body)
    .digest("base64url");
  return `${body}.${sig}`;
}

function readToken(token) {
  if (!token) return null;
  const [body, sig] = String(token).split(".");
  if (!body || !sig) return null;
  const expected = crypto
    .createHmac("sha256", SECRET)
    .update(body)
    .digest("base64url");
  if (expected !== sig) return null;
  try {
    const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

module.exports = {
  ensureSeeded,
  getMeta,
  listProducts,
  listReviewRatings,
  listReviews,
  createReview,
  updateReviewStatus,
  getProduct,
  saveProduct,
  uploadProductImage,
  deleteProductImage,
  deleteProduct,
  getUserById,
  getUserByEmail,
  createUser,
  saveUser,
  createOrder,
  cancelOrder,
  markPaystackPaid,
  getOrder,
  saveOrder,
  listAllOrders,
  listOrdersFor,
  getCart,
  saveCart,
  hashPassword,
  verifyPassword,
  signToken,
  readToken,
  STATUS_FLOW,
};
