require("./env");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const crypto = require("crypto");
const { notifyOrder } = require("./mail");
const store = require("./store");
const { hashPassword, verifyPassword, signToken, readToken, STATUS_FLOW } =
  store;

const PORT = Number(process.env.PORT) || 5050;

const IS_PROD =
  process.env.NODE_ENV === "production" || process.env.RENDER === "true";
const ADMIN_KEY = process.env.ADMIN_KEY || (IS_PROD ? "" : "weartee");
if (IS_PROD && ADMIN_KEY.length < 12) {
  throw new Error("Set ADMIN_KEY (12+ characters) in the environment");
}

function isAdmin(req) {
  const given = Buffer.from(String(req.headers["x-admin-key"] || ""));
  const real = Buffer.from(ADMIN_KEY);
  return given.length === real.length && crypto.timingSafeEqual(given, real);
}

function sameEmail(a, b) {
  const x = String(a || "")
    .trim()
    .toLowerCase();
  const y = String(b || "")
    .trim()
    .toLowerCase();
  return !!x && x === y;
}

// Basic per-IP limit on order lookups (30 per 10 minutes)
const lookupHits = new Map();
function rateLimited(req, limit = 30, windowMs = 10 * 60 * 1000) {
  const ip = String(
    req.headers["x-forwarded-for"] || req.socket.remoteAddress || "",
  )
    .split(",")[0]
    .trim();
  const now = Date.now();
  const rec = lookupHits.get(ip);
  if (!rec || now > rec.reset) {
    lookupHits.set(ip, { count: 1, reset: now + windowMs });
    return false;
  }
  rec.count++;
  return rec.count > limit;
}
setInterval(
  () => {
    const now = Date.now();
    for (const [k, v] of lookupHits) if (now > v.reset) lookupHits.delete(k);
  },
  10 * 60 * 1000,
).unref();

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    address: u.address,
    city: u.city,
    state: u.state,
  };
}

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, x-admin-key, x-cart-id",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  });
  res.end(body);
}

function readBody(req, maxSize = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxSize) {
        reject(httpError(413, "Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(httpError(400, "Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function authUser(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  const payload = readToken(token);
  if (!payload || !payload.uid) return null;
  return store.getUserById(payload.uid);
}

function shippingForState(meta, stateName) {
  const subKey = String(stateName || "").trim();
  const map = meta.shippingByState || {};
  if (subKey && map[subKey] != null) return Number(map[subKey]) || 0;
  return Number(meta.defaultShippingFee || meta.shippingFee || 4000);
}

function pricing(items, meta, stateName) {
  const subtotal = items.reduce((n, i) => n + i.price * i.qty, 0);
  let shippingFee = 0;
  if (subtotal > 0 && subtotal < (meta.freeShippingThreshold || 50000)) {
    shippingFee = shippingForState(meta, stateName);
  }
  return { subtotal, shippingFee, total: subtotal + shippingFee };
}

async function withProductRatings(products) {
  const rows = await store.listReviewRatings();
  const totals = new Map();
  for (const row of rows) {
    const current = totals.get(row.product_id) || { sum: 0, count: 0 };
    current.sum += Number(row.rating) || 0;
    current.count += 1;
    totals.set(row.product_id, current);
  }
  return products.map((product) => {
    const total = totals.get(product.id) || { sum: 0, count: 0 };
    return {
      ...product,
      rating: {
        star: total.count ? Math.round((total.sum / total.count) * 10) / 10 : 0,
        count: total.count,
      },
    };
  });
}

function sanitizeItems(rawItems, products) {
  if (!Array.isArray(rawItems) || !rawItems.length)
    return { error: "Cart is empty" };
  const items = [];
  const requestedByProduct = new Map();
  for (const line of rawItems) {
    const product = products.find((p) => p.id === line.id);
    if (!product) return { error: `Unknown product: ${line.id}` };
    const qty = Math.max(1, Math.min(99, Number(line.qty) || 1));
    const requested = (requestedByProduct.get(product.id) || 0) + qty;
    requestedByProduct.set(product.id, requested);
    if (product.stock != null && requested > Number(product.stock)) {
      return {
        error:
          Number(product.stock) === 0
            ? `${product.name} is out of stock`
            : `Only ${product.stock} of ${product.name} are available`,
      };
    }
    const size = product.sizes.includes(line.size)
      ? line.size
      : product.sizes[0];
    const color = product.colors.includes(line.color)
      ? line.color
      : product.colors[0];
    items.push({
      id: product.id,
      name: product.name,
      image: product.image,
      price: product.price,
      category: product.category,
      size,
      color,
      qty,
    });
  }
  return { items };
}

async function resolveCartKey(req, url) {
  const user = await authUser(req);
  if (user) return "user:" + user.id;
  const fromHeader = String(req.headers["x-cart-id"] || "").trim();
  const fromQuery = String(url.searchParams.get("cartId") || "").trim();
  const id = fromHeader || fromQuery;
  if (id && /^[a-zA-Z0-9_-]{8,64}$/.test(id)) return "guest:" + id;
  return null;
}

function normalizeCartItems(rawItems, products) {
  if (!Array.isArray(rawItems)) return { error: "Items must be an array" };
  const items = [];
  const requestedByProduct = new Map();
  for (const line of rawItems) {
    const product = products.find((p) => p.id === line.id);
    if (!product) continue;
    const qty = Math.max(1, Math.min(99, Number(line.qty) || 1));
    const requested = (requestedByProduct.get(product.id) || 0) + qty;
    requestedByProduct.set(product.id, requested);
    if (product.stock != null && requested > Number(product.stock)) {
      return {
        error:
          Number(product.stock) === 0
            ? `${product.name} is out of stock`
            : `Only ${product.stock} of ${product.name} are available`,
      };
    }
    const size = product.sizes.includes(line.size)
      ? line.size
      : product.sizes[0];
    const color = product.colors.includes(line.color)
      ? line.color
      : product.colors[0];
    const existing = items.find(
      (i) => i.id === product.id && i.size === size && i.color === color,
    );
    if (existing) {
      const nextQty = Math.min(99, existing.qty + qty);
      existing.qty = nextQty;
    } else {
      items.push({
        id: product.id,
        name: product.name,
        image: product.image,
        price: product.price,
        category: product.category,
        size,
        color,
        qty,
      });
    }
  }
  return { items };
}

async function createOrderFromCheckout(req, body, paymentOverride) {
  const user = await authUser(req);
  const shipping = body.shipping || {};
  const name = String(shipping.name || user?.name || "").trim();
  const email = String(shipping.email || user?.email || "")
    .trim()
    .toLowerCase();
  const phone = String(shipping.phone || user?.phone || "").trim();
  const address = String(shipping.address || "").trim();
  const city = String(shipping.city || "").trim();
  const state = String(shipping.state || "").trim();

  if (name.length < 2) throw httpError(400, "Full name required");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw httpError(400, "Valid email required");
  }
  if (phone.length < 7) throw httpError(400, "Phone required");
  if (address.length < 4 || city.length < 2 || !state) {
    throw httpError(400, "Complete shipping address required");
  }

  const payment = paymentOverride || (
    ["Card", "Bank Transfer", "Pay on Delivery"].includes(body.payment)
      ? body.payment
      : "Pay on Delivery"
  );
  const [products, meta] = await Promise.all([
    store.listProducts(),
    store.getMeta(),
  ]);
  const packed = sanitizeItems(body.items, products);
  if (packed.error) throw httpError(400, packed.error);

  const money = pricing(packed.items, meta, state);
  const order = {
    id: "",
    date: new Date().toISOString(),
    status: "Pending",
    userId: user?.id || null,
    items: packed.items,
    shipping: {
      name,
      email,
      phone,
      address,
      city,
      state,
      note: String(shipping.note || "").slice(0, 400),
    },
    payment,
    paymentStatus:
      payment === "Bank Transfer"
        ? "Awaiting Transfer"
        : payment === "Pay on Delivery"
          ? "Due on Delivery"
          : "Pending",
    subtotal: money.subtotal,
    shippingFee: money.shippingFee,
    total: money.total,
  };
  Object.assign(order, await store.createOrder(order));

  if (user) {
    try {
      await store.saveUser({ ...user, name, email, phone, address, city, state });
    } catch (err) {
      console.warn("Could not update profile after order:", err.message);
    }
  }
  return order;
}

function readRawBody(req, maxSize = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxSize) {
        reject(httpError(413, "Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function paystackRequest(method, path, payload) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) throw httpError(503, "Card payments are not configured yet");
  const requestBody = payload ? Buffer.from(JSON.stringify(payload)) : null;
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: "api.paystack.co",
        path,
        method,
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: "application/json",
          ...(requestBody
            ? {
                "Content-Type": "application/json",
                "Content-Length": requestBody.length,
              }
            : {}),
        },
        timeout: 15_000,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          let result;
          try {
            result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            return reject(httpError(502, "Payment provider returned an invalid response"));
          }
          if (response.statusCode < 200 || response.statusCode >= 300 || !result.status) {
            return reject(httpError(502, result.message || "Paystack request failed"));
          }
          resolve(result.data);
        });
      },
    );
    request.on("timeout", () => request.destroy(httpError(504, "Paystack request timed out")));
    request.on("error", (err) => reject(err.status ? err : httpError(502, "Could not reach Paystack")));
    if (requestBody) request.write(requestBody);
    request.end();
  });
}

async function markPaystackPaymentPaid(orderId) {
  return store.markPaystackPaid(orderId);
}

function publicOrigin(req) {
  const host = String(
    req.headers["x-forwarded-host"] || req.headers.host || "",
  )
    .split(",")[0]
    .trim();
  if (!host || /[\s/\\]/.test(host)) throw httpError(400, "Invalid site host");
  const forwarded = String(req.headers["x-forwarded-proto"] || "https")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const protocol = IS_PROD ? "https" : forwarded === "https" ? "https" : "http";
  return `${protocol}://${host}`;
}

function redirect(res, location) {
  res.writeHead(303, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

function paystackSignatureMatches(rawBody, signature) {
  const secret = process.env.PAYSTACK_SECRET_KEY || "";
  if (!secret || !/^[a-f0-9]{128}$/i.test(String(signature || ""))) return false;
  const expected = crypto
    .createHmac("sha512", secret)
    .update(rawBody)
    .digest("hex");
  const expectedBytes = Buffer.from(expected, "hex");
  const suppliedBytes = Buffer.from(String(signature), "hex");
  return (
    expectedBytes.length === suppliedBytes.length &&
    crypto.timingSafeEqual(expectedBytes, suppliedBytes)
  );
}

async function verifyAndApplyPaystackPayment(reference) {
  const order = await store.getOrder(reference);
  if (!order || order.paymentProvider !== "Paystack" || order.paymentReference !== reference) {
    throw httpError(404, "Payment order not found");
  }
  const transaction = await paystackRequest(
    "GET",
    `/transaction/verify/${encodeURIComponent(reference)}`,
  );
  const paidSuccessfully = transaction.status === "success";
  const validPayment =
    paidSuccessfully &&
    transaction.reference === order.paymentReference &&
    transaction.currency === "NGN" &&
    Number(transaction.amount) === Math.round(Number(order.total) * 100) &&
    String(transaction.customer?.email || "").trim().toLowerCase() ===
      String(order.shipping?.email || "").trim().toLowerCase();

  if (validPayment) {
    const updated = await markPaystackPaymentPaid(reference);
    if (
      updated.status === "Cancelled" &&
      updated.paymentStatus === "Refund Required" &&
      order.paymentStatus !== "Refund Required"
    ) {
      await notifyOrder(updated, {
        status: "Cancelled",
        message: "Paystack reported a successful payment after this order was cancelled. Please contact us to arrange a refund.",
      });
      return { order: updated, result: "refund-required" };
    }
    return { order: updated, result: updated.paymentStatus === "Paid" ? "success" : "failed" };
  }

  const cancelled = await store.cancelOrder(reference, {
    expectedPaymentStatus: "Awaiting Payment",
  });
  if (paidSuccessfully) {
    const needsRefund = await markPaystackPaymentPaid(reference);
    if (needsRefund.paymentStatus === "Refund Required") {
      await notifyOrder(needsRefund, {
        status: "Cancelled",
        message: "A successful payment did not match the expected order amount or customer. Please contact us to arrange a refund.",
      });
      return { order: needsRefund, result: "refund-required" };
    }
  }
  if (cancelled.status === "Cancelled" && cancelled.paymentStatus === "Cancelled") {
    cancelled.paymentStatus = "Failed";
    await store.saveOrder(cancelled);
  }
  return { order: cancelled, result: "failed" };
}

async function expireUnpaidPaystackOrders() {
  if (!process.env.PAYSTACK_SECRET_KEY) return;
  const cutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const orders = await store.listAllOrders();
  for (const order of orders) {
    if (
      order.status !== "Pending" ||
      order.paymentProvider !== "Paystack" ||
      order.paymentStatus !== "Awaiting Payment" ||
      !order.paymentStartedAt ||
      Date.parse(order.paymentStartedAt) >= Date.parse(cutoff)
    ) {
      continue;
    }
    const expired = await store.cancelOrder(order.id, {
      expectedPaymentStatus: "Awaiting Payment",
      startedBefore: cutoff,
      expired: true,
    });
    if (expired.status === "Cancelled" && expired.paymentStatus === "Expired") {
      await notifyOrder(expired, {
        status: "Cancelled",
        message: "The card payment session expired without confirmation. Reserved stock has been returned. You can place a new order if you still want these items.",
      });
    }
  }
}

async function resolveProductImage(imageValue, imageUpload) {
  const image = String(imageValue || "").trim();
  if (imageUpload) {
    const typeToExtension = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
    };
    const contentType = String(imageUpload.type || "").toLowerCase();
    const extension = typeToExtension[contentType];
    const encoded = String(imageUpload.data || "");
    if (!extension || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw httpError(400, "Choose a JPEG, PNG, or WebP product image");
    }
    const fileBuffer = Buffer.from(encoded, "base64");
    const isJpeg = contentType === "image/jpeg" && fileBuffer[0] === 0xff && fileBuffer[1] === 0xd8 && fileBuffer[2] === 0xff;
    const isPng = contentType === "image/png" && fileBuffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isWebp = contentType === "image/webp" && fileBuffer.toString("ascii", 0, 4) === "RIFF" && fileBuffer.toString("ascii", 8, 12) === "WEBP";
    if (fileBuffer.length > 5_000_000 || !(isJpeg || isPng || isWebp)) {
      throw httpError(400, "Image must be a valid JPEG, PNG, or WebP under 5 MB");
    }
    return store.uploadProductImage(fileBuffer, contentType, extension);
  }
  if (/^https:\/\//i.test(image)) {
    try {
      const parsed = new URL(image);
      if (parsed.protocol !== "https:") throw new Error("invalid protocol");
      return parsed.href;
    } catch {
      throw httpError(400, "Enter a valid public HTTPS image URL");
    }
  }
  if (/^weartee-images\/[A-Za-z0-9 _().%-]+$/i.test(image)) return image;
  throw httpError(400, "Use a public HTTPS image URL or an image in weartee-images");
}

async function handle(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, x-admin-key, x-cart-id",
      "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    });
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = url.pathname;
  const method = req.method;

  try {
    if (method === "GET" && path === "/api/health") {
      return send(res, 200, {
        ok: true,
        service: "weartee",
        time: new Date().toISOString(),
      });
    }

    if (method === "GET" && path === "/api/shipping") {
      const meta = await store.getMeta();
      const stateName = url.searchParams.get("state") || "";
      const subtotal = Number(url.searchParams.get("subtotal") || 0);
      const fee =
        subtotal <= 0
          ? 0
          : subtotal >= meta.freeShippingThreshold
            ? 0
            : shippingForState(meta, stateName);
      return send(res, 200, {
        state: stateName,
        subtotal,
        shippingFee: fee,
        freeShippingThreshold: meta.freeShippingThreshold,
        shippingByState: meta.shippingByState || {},
      });
    }

    if (method === "GET" && path === "/api/meta") {
      const meta = await store.getMeta();
      return send(res, 200, { ...meta, statusFlow: STATUS_FLOW });
    }

    if (method === "GET" && path === "/api/payment-info") {
      return send(res, 200, {
        bankTransfer: {
          bankName: process.env.TRANSFER_BANK_NAME || "Moniepoint MFB",
          accountName:
            process.env.TRANSFER_ACCOUNT_NAME || "Olowoeyo Fatima Bukola",
          accountNumber: process.env.TRANSFER_ACCOUNT_NUMBER || "6650194873",
          proofWhatsApp: process.env.TRANSFER_PROOF_WHATSAPP || "09012473305",
          proofEmail:
            process.env.TRANSFER_PROOF_EMAIL || "weartee.ng@gmail.com",
        },
      });
    }

    if (method === "POST" && path === "/api/payments/paystack/initialize") {
      if (!process.env.PAYSTACK_SECRET_KEY) {
        return send(res, 503, { error: "Card payments are not configured yet" });
      }
      const body = await readBody(req);
      const order = await createOrderFromCheckout(req, body, "Card");
      order.paymentProvider = "Paystack";
      order.paymentReference = order.id;
      order.paymentStatus = "Awaiting Payment";
      order.paymentStartedAt = new Date().toISOString();
      await store.saveOrder(order);
      try {
        const session = await paystackRequest("POST", "/transaction/initialize", {
          email: order.shipping.email,
          amount: Math.round(order.total * 100),
          currency: "NGN",
          reference: order.paymentReference,
          callback_url: `${publicOrigin(req)}/api/payments/paystack/callback`,
          metadata: { orderId: order.id },
        });
        return send(res, 201, {
          authorizationUrl: session.authorization_url,
          order,
        });
      } catch (err) {
        const cancelled = await store.cancelOrder(order.id, {
          expectedPaymentStatus: "Awaiting Payment",
        });
        if (cancelled.status === "Cancelled" && cancelled.paymentStatus === "Cancelled") {
          cancelled.paymentStatus = "Failed";
          await store.saveOrder(cancelled);
        }
        throw err;
      }
    }

    if (method === "GET" && path === "/api/payments/paystack/callback") {
      const reference =
        url.searchParams.get("reference") || url.searchParams.get("trxref") || "";
      if (!reference) {
        return redirect(res, "/checkout.html?payment=failed");
      }
      let result = "verification-error";
      try {
        const applied = await verifyAndApplyPaystackPayment(reference);
        result = applied.result;
      } catch (err) {
        console.error("Paystack callback verification failed:", err.message);
      }
      return redirect(
        res,
        `/order-details.html?id=${encodeURIComponent(reference)}&placed=1&payment=${encodeURIComponent(result)}`,
      );
    }

    if (method === "POST" && path === "/api/webhooks/paystack") {
      const rawBody = await readRawBody(req);
      if (!paystackSignatureMatches(rawBody, req.headers["x-paystack-signature"])) {
        return send(res, 401, { error: "Invalid Paystack signature" });
      }
      let event;
      try {
        event = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return send(res, 400, { error: "Invalid webhook body" });
      }
      if (event.event === "charge.success" && event.data?.reference) {
        const reference = String(event.data.reference);
        const matchingOrder = await store.getOrder(reference);
        if (matchingOrder?.paymentProvider === "Paystack") {
          await verifyAndApplyPaystackPayment(reference);
        }
      }
      return send(res, 200, { received: true });
    }

    if (method === "GET" && path === "/api/products") {
      let list = await store.listProducts();
      const categories = url.searchParams.getAll("category").filter(Boolean);
      if (categories.length)
        list = list.filter((p) => categories.includes(p.category));
      const search = url.searchParams.get("search");
      if (search) {
        const q = search.toLowerCase();
        list = list.filter(
          (p) => p.name.toLowerCase().includes(q) || p.category.includes(q),
        );
      }
      return send(res, 200, { products: await withProductRatings(list) });
    }

    if (method === "GET" && path.startsWith("/api/products/") && path.endsWith("/reviews")) {
      const id = decodeURIComponent(path.slice("/api/products/".length, -"/reviews".length));
      if (!(await store.getProduct(id))) return send(res, 404, { error: "Product not found" });
      const reviews = await store.listReviews({ productId: id, status: "approved" });
      return send(res, 200, {
        reviews: reviews.map(({ id: reviewId, customer_name, rating, body, created_at }) => ({
          id: reviewId,
          customerName: customer_name,
          rating,
          body,
          createdAt: created_at,
        })),
      });
    }

    if (method === "GET" && path.startsWith("/api/products/")) {
      const id = decodeURIComponent(path.slice("/api/products/".length));
      const product = await store.getProduct(id);
      if (!product) return send(res, 404, { error: "Product not found" });
      const [ratedProduct] = await withProductRatings([product]);
      return send(res, 200, { product: ratedProduct });
    }

    if (method === "POST" && path === "/api/reviews") {
      if (rateLimited(req, 8, 10 * 60 * 1000)) {
        return send(res, 429, { error: "Too many review attempts. Try again later." });
      }
      const body = await readBody(req);
      const orderId = String(body.orderId || "").trim();
      const email = String(body.email || "").trim().toLowerCase();
      const productId = String(body.productId || "").trim();
      const rating = Number(body.rating);
      const reviewBody = String(body.body || "").trim();
      if (!orderId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return send(res, 400, { error: "Enter the order number and checkout email" });
      }
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        return send(res, 400, { error: "Choose a rating from 1 to 5 stars" });
      }
      if (reviewBody.length < 10 || reviewBody.length > 1200) {
        return send(res, 400, { error: "Review must be 10 to 1200 characters" });
      }
      const [order, product] = await Promise.all([
        store.getOrder(orderId),
        store.getProduct(productId),
      ]);
      if (!order || !sameEmail(order.shipping?.email, email)) {
        return send(res, 404, { error: "Order not found for that email" });
      }
      if (order.status !== "Delivered") {
        return send(res, 409, { error: "You can review an item after its order is delivered" });
      }
      if (!product || !order.items?.some((item) => item.id === productId)) {
        return send(res, 400, { error: "That product is not in this order" });
      }
      const review = await store.createReview({
        product_id: productId,
        order_id: orderId,
        email,
        customer_name: String(order.shipping.name || "Weartee customer").slice(0, 100),
        rating,
        body: reviewBody,
        status: "pending",
      });
      return send(res, 201, { review: { id: review.id, status: review.status } });
    }

    if (method === "POST" && path === "/api/auth/register") {
      const body = await readBody(req);
      const cleanEmail = String(body.email || "")
        .trim()
        .toLowerCase();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return send(res, 400, { error: "Valid email required" });
      }
      if (!body.password || String(body.password).length < 6) {
        return send(res, 400, {
          error: "Password must be at least 6 characters",
        });
      }
      if (await store.getUserByEmail(cleanEmail)) {
        return send(res, 409, {
          error: "An account with that email already exists",
        });
      }
      const user = {
        id: crypto.randomUUID(),
        name: String(body.name || "").trim(),
        email: cleanEmail,
        phone: String(body.phone || "").trim(),
        address: String(body.address || "").trim(),
        city: String(body.city || "").trim(),
        state: String(body.state || "").trim(),
        passwordHash: hashPassword(String(body.password)),
        createdAt: new Date().toISOString(),
      };
      await store.createUser(user);
      return send(res, 201, {
        token: signToken({ uid: user.id }),
        user: publicUser(user),
      });
    }

    if (method === "POST" && path === "/api/auth/login") {
      const body = await readBody(req);
      const cleanEmail = String(body.email || "")
        .trim()
        .toLowerCase();
      const password = String(body.password || "");
      const user = await store.getUserByEmail(cleanEmail);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return send(res, 401, { error: "Invalid email or password" });
      }
      return send(res, 200, {
        token: signToken({ uid: user.id }),
        user: publicUser(user),
      });
    }

    if (method === "GET" && path === "/api/me") {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: "Sign in required" });
      return send(res, 200, { user: publicUser(user) });
    }

    if (method === "PUT" && path === "/api/me") {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: "Sign in required" });
      const body = await readBody(req);
      const row = { ...user };
      for (const key of ["name", "phone", "address", "city", "state"]) {
        if (body[key] !== undefined) row[key] = String(body[key] || "").trim();
      }
      if (body.email) {
        const email = String(body.email).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return send(res, 400, { error: "Valid email required" });
        }
        const other = await store.getUserByEmail(email);
        if (other && other.id !== row.id) {
          return send(res, 409, { error: "Email already in use" });
        }
        row.email = email;
      }
      await store.saveUser(row);
      return send(res, 200, { user: publicUser(row) });
    }

    if (method === "POST" && path === "/api/orders") {
      const body = await readBody(req);
      if (body.payment === "Card") {
        return send(res, 400, {
          error: "Card checkout must be started through the secure Paystack flow",
        });
      }
      const order = await createOrderFromCheckout(req, body);
      return send(res, 201, { order });
    }

    if (method === "GET" && path === "/api/orders") {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: "Sign in required" });
      const orders = await store.listOrdersFor({
        email: user.email,
        userId: user.id,
      });
      return send(res, 200, { orders });
    }

    if (method === "POST" && path === "/api/orders/lookup") {
      if (rateLimited(req)) {
        return send(res, 429, {
          error: "Too many requests, try again later",
        });
      }
      const body = await readBody(req);
      const refs = Array.isArray(body.orders) ? body.orders.slice(0, 50) : [];
      const results = await Promise.all(
        refs.map(async (ref) => {
          const order = await store.getOrder(String((ref && ref.id) || ""));
          return order && sameEmail(order.shipping.email, ref.email)
            ? order
            : null;
        }),
      );
      return send(res, 200, { orders: results.filter(Boolean) });
    }

    if (method === "GET" && path.startsWith("/api/orders/")) {
      if (rateLimited(req)) {
        return send(res, 429, {
          error: "Too many requests, try again later",
        });
      }
      const id = decodeURIComponent(path.slice("/api/orders/".length));
      const order = await store.getOrder(id);
      const user = await authUser(req);
      const allowed =
        order &&
        ((user && order.userId === user.id) ||
          sameEmail(order.shipping.email, url.searchParams.get("email")));
      if (!allowed) return send(res, 404, { error: "Order not found" });
      return send(res, 200, { order });
    }

    if (method === "GET" && path.startsWith("/api/orders/")) {
      const id = decodeURIComponent(path.slice("/api/orders/".length));
      const order = await store.getOrder(id);
      if (!order) return send(res, 404, { error: "Order not found" });
      return send(res, 200, { order });
    }

    if (method === "GET" && path === "/api/admin/orders") {
      if (!isAdmin(req)) {
        return send(res, 401, { error: "Admin key required" });
      }
      const orders = await store.listAllOrders();
      return send(res, 200, { orders, statusFlow: STATUS_FLOW });
    }

    if (method === "GET" && path.startsWith("/api/admin/orders/")) {
      if (!isAdmin(req)) {
        return send(res, 401, { error: "Admin key required" });
      }
      const id = decodeURIComponent(path.slice("/api/admin/orders/".length));
      const order = await store.getOrder(id);
      if (!order) return send(res, 404, { error: "Order not found" });
      return send(res, 200, { order });
    }

    if (
      method === "PATCH" &&
      path.startsWith("/api/admin/orders/") &&
      !path.endsWith("/notify")
    ) {
      if (!isAdmin(req)) {
        return send(res, 401, { error: "Admin key required" });
      }
      const id = decodeURIComponent(path.slice("/api/admin/orders/".length));
      const body = await readBody(req);
      const order = await store.getOrder(id);
      if (!order) return send(res, 404, { error: "Order not found" });

      const prevStatus = order.status;
      if (body.status !== undefined) {
        const status = String(body.status || "");
        if (!STATUS_FLOW.includes(status)) {
          return send(res, 400, {
            error: `Status must be one of: ${STATUS_FLOW.join(", ")}`,
          });
        }
        if (order.status === "Cancelled" && status !== "Cancelled") {
          return send(res, 409, { error: "Cancelled orders cannot be reopened" });
        }
        if (status === "Cancelled") {
          const cancelledOrder = await store.cancelOrder(id);
          if (prevStatus === "Cancelled" && body.paymentStatus !== undefined) {
            const allowedRefundStatuses = ["Paid", "Refund Required", "Refunded"];
            const allowedUnpaidStatuses = ["Cancelled", "Failed", "Expired"];
            const allowed = cancelledOrder.paymentStatus === "Paid" ||
              ["Refund Required", "Refunded"].includes(cancelledOrder.paymentStatus)
              ? allowedRefundStatuses
              : allowedUnpaidStatuses;
            if (!allowed.includes(String(body.paymentStatus))) {
              return send(res, 400, {
                error: `Payment status must be one of: ${allowed.join(", ")}`,
              });
            }
            cancelledOrder.paymentStatus = String(body.paymentStatus);
            await store.saveOrder(cancelledOrder);
          }
          let emailResult = null;
          if (prevStatus !== "Cancelled" || body.sendEmail) {
            try {
              emailResult = await notifyOrder(cancelledOrder, {
                status: "Cancelled",
                message: body.emailMessage || "",
              });
            } catch (err) {
              emailResult = { sent: false, error: err.message };
            }
          }
          return send(res, 200, {
            order: cancelledOrder,
            email: emailResult,
            statusChanged: prevStatus !== "Cancelled",
          });
        }
        order.status = status;
      } else if (order.status === "Cancelled") {
        return send(res, 409, { error: "Cancelled orders cannot be edited" });
      }

      if (body.paymentStatus !== undefined) {
        const allowedPaymentStatuses =
          order.payment === "Bank Transfer"
            ? ["Awaiting Transfer", "Paid"]
            : order.payment === "Card"
              ? ["Awaiting Payment", "Pending", ...(order.paymentStatus === "Paid" ? ["Paid"] : [])]
              : ["Due on Delivery", "Paid"];
        const paymentStatus = String(body.paymentStatus || "");
        if (!allowedPaymentStatuses.includes(paymentStatus)) {
          return send(res, 400, {
            error: `Payment status must be one of: ${allowedPaymentStatuses.join(", ")}`,
          });
        }
        order.paymentStatus = paymentStatus;
      }

      if (Array.isArray(body.items)) {
        const nextItems = [];
        for (const line of body.items) {
          const qty = Math.max(0, Math.min(99, Number(line.qty) || 0));
          if (qty <= 0) continue;
          const price = Math.max(0, Number(line.price) || 0);
          nextItems.push({
            id: line.id,
            name: line.name || line.id,
            image: line.image || "",
            price,
            category: line.category || "",
            size: line.size || "",
            color: line.color || "multi",
            qty,
          });
        }
        if (!nextItems.length) {
          return send(res, 400, { error: "Order must keep at least one item" });
        }
        order.items = nextItems;
        const meta = await store.getMeta();
        const money = pricing(order.items, meta);
        if (body.shippingFee !== undefined) {
          order.shippingFee = Math.max(0, Number(body.shippingFee) || 0);
          order.subtotal = money.subtotal;
          order.total = order.subtotal + order.shippingFee;
        } else {
          order.subtotal = money.subtotal;
          order.shippingFee = money.shippingFee;
          order.total = money.total;
        }
      } else if (body.shippingFee !== undefined) {
        order.shippingFee = Math.max(0, Number(body.shippingFee) || 0);
        order.total = (order.subtotal || 0) + order.shippingFee;
      }

      order.updatedAt = new Date().toISOString();
      await store.saveOrder(order);

      let emailResult = null;
      if (body.sendEmail) {
        emailResult = await notifyOrder(order, {
          status: order.status,
          message: body.emailMessage || "",
        });
      }

      return send(res, 200, {
        order,
        email: emailResult,
        statusChanged: prevStatus !== order.status,
      });
    }

    if (
      method === "POST" &&
      path.match(/^\/api\/admin\/orders\/[^/]+\/notify$/)
    ) {
      if (!isAdmin(req)) {
        return send(res, 401, { error: "Admin key required" });
      }
      const id = decodeURIComponent(path.split("/")[4]);
      const body = await readBody(req);
      const order = await store.getOrder(id);
      if (!order) return send(res, 404, { error: "Order not found" });
      if (body.status && STATUS_FLOW.includes(String(body.status))) {
        order.status = String(body.status);
        order.updatedAt = new Date().toISOString();
        await store.saveOrder(order);
      }
      const emailResult = await notifyOrder(order, {
        status: order.status,
        message: body.message || body.emailMessage || "",
      });
      return send(res, 200, { order, email: emailResult });
    }

    if (method === "GET" && path === "/api/admin/products") {
      if (!isAdmin(req)) {
        return send(res, 401, { error: "Admin key required" });
      }
      const products = await store.listProducts();
      return send(res, 200, { products });
    }

    if (method === "GET" && path === "/api/admin/reviews") {
      if (!isAdmin(req)) return send(res, 401, { error: "Admin key required" });
      const status = String(url.searchParams.get("status") || "pending");
      if (!["pending", "approved", "rejected"].includes(status)) {
        return send(res, 400, { error: "Invalid review status" });
      }
      const [reviews, products] = await Promise.all([
        store.listReviews({ status }),
        store.listProducts(),
      ]);
      const names = new Map(products.map((product) => [product.id, product.name]));
      return send(res, 200, {
        reviews: reviews.map((review) => ({
          id: review.id,
          productId: review.product_id,
          productName: names.get(review.product_id) || "Removed product",
          orderId: review.order_id,
          customerName: review.customer_name,
          email: review.email,
          rating: review.rating,
          body: review.body,
          status: review.status,
          createdAt: review.created_at,
        })),
      });
    }

    if (method === "PATCH" && path.startsWith("/api/admin/reviews/")) {
      if (!isAdmin(req)) return send(res, 401, { error: "Admin key required" });
      const id = decodeURIComponent(path.slice("/api/admin/reviews/".length));
      const body = await readBody(req);
      const status = String(body.status || "");
      if (!["approved", "rejected"].includes(status)) {
        return send(res, 400, { error: "Review status must be approved or rejected" });
      }
      const review = await store.updateReviewStatus(id, status);
      if (!review) return send(res, 404, { error: "Review not found" });
      return send(res, 200, { review: { id: review.id, status: review.status } });
    }

    if (method === "POST" && path === "/api/admin/products") {
      if (!isAdmin(req)) {
        return send(res, 401, { error: "Admin key required" });
      }
      const body = await readBody(req, 8_000_000);
      const name = String(body.name || "").trim();
      const category = String(body.category || "").trim();
      const allowedCategories = ["tops", "dresses", "sets", "skirts", "bottoms"];
      if (name.length < 2 || name.length > 120 || /[<>\u0000-\u001f]/.test(name)) {
        return send(res, 400, { error: "Product name must be 2 to 120 characters" });
      }
      if (!allowedCategories.includes(category)) {
        return send(res, 400, { error: "Choose a valid product category" });
      }
      const safeImage = await resolveProductImage(body.image, body.imageUpload);
      if (body.price === undefined || String(body.price).trim() === "") {
        return send(res, 400, { error: "Enter a valid product price" });
      }
      if (body.stock === undefined || String(body.stock).trim() === "") {
        return send(res, 400, { error: "Enter starting stock" });
      }
      const price = Number(body.price);
      const stock = Number(body.stock);
      if (!Number.isFinite(price) || price < 0) {
        return send(res, 400, { error: "Enter a valid product price" });
      }
      if (!Number.isInteger(stock) || stock < 0) {
        return send(res, 400, { error: "Stock must be a whole number 0 or greater" });
      }
      const parseOptions = (value, fallback) => {
        const options = String(value || fallback)
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean);
        return options.length && options.every((part) => /^[A-Za-z0-9 -]{1,24}$/.test(part))
          ? [...new Set(options)]
          : null;
      };
      const sizes = parseOptions(body.sizes, "S,M,L,XL");
      const colors = parseOptions(body.colors, "multi");
      if (!sizes || !colors) {
        return send(res, 400, { error: "Sizes and colors must be comma-separated names" });
      }
      const products = await store.listProducts();
      const product = {
        id: crypto.randomUUID(),
        name,
        image: safeImage,
        rating: { star: 0, count: 0 },
        price,
        category,
        sizes,
        colors,
        stock,
        isNew: false,
        sortIndex: products.reduce((max, item) => Math.max(max, Number(item.sortIndex ?? item._index ?? -1)), -1) + 1,
      };
      await store.saveProduct(product);
      return send(res, 201, { product });
    }

    if (method === "DELETE" && path.startsWith("/api/admin/products/")) {
      if (!isAdmin(req)) {
        return send(res, 401, { error: "Admin key required" });
      }
      const id = decodeURIComponent(path.slice("/api/admin/products/".length));
      const product = await store.getProduct(id);
      if (!product) return send(res, 404, { error: "Product not found" });
      await store.deleteProduct(id, product);
      return send(res, 200, { deleted: true, id });
    }

    if (method === "PATCH" && path.startsWith("/api/admin/products/")) {
      if (!isAdmin(req)) {
        return send(res, 401, { error: "Admin key required" });
      }
      const id = decodeURIComponent(path.slice("/api/admin/products/".length));
      const body = await readBody(req, 8_000_000);
      const product = await store.getProduct(id);
      if (!product) return send(res, 404, { error: "Product not found" });
      const allowedCategories = ["tops", "dresses", "sets", "skirts", "bottoms"];
      if (body.name !== undefined) {
        const name = String(body.name || "").trim();
        if (name.length < 2 || name.length > 120 || /[<>\u0000-\u001f]/.test(name)) {
          return send(res, 400, { error: "Product name must be 2 to 120 characters" });
        }
        product.name = name;
      }
      if (body.category !== undefined) {
        const category = String(body.category || "").trim();
        if (!allowedCategories.includes(category)) {
          return send(res, 400, { error: "Choose a valid product category" });
        }
        product.category = category;
      }
      if (body.price !== undefined) {
        const price = Number(body.price);
        if (!Number.isFinite(price) || price < 0) {
          return send(res, 400, { error: "Enter a valid product price" });
        }
        product.price = price;
      }
      if (body.stock !== undefined) {
        if (body.stock === null || body.stock === "") {
          delete product.stock;
        } else {
          const stock = Number(body.stock);
          if (!Number.isInteger(stock) || stock < 0) {
            return send(res, 400, {
              error: "Stock must be a whole number 0 or greater",
            });
          }
          product.stock = stock;
        }
      }
      const parseOptions = (value) => {
        const options = String(value || "")
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean);
        return options.length && options.every((part) => /^[A-Za-z0-9 -]{1,24}$/.test(part))
          ? [...new Set(options)]
          : null;
      };
      if (body.sizes !== undefined) {
        const sizes = parseOptions(body.sizes);
        if (!sizes) return send(res, 400, { error: "Enter sizes as comma-separated names" });
        product.sizes = sizes;
      }
      if (body.colors !== undefined) {
        const colors = parseOptions(body.colors);
        if (!colors) return send(res, 400, { error: "Enter colors as comma-separated names" });
        product.colors = colors;
      }
      if (body.image !== undefined || body.imageUpload) {
        product.image = await resolveProductImage(body.image ?? product.image, body.imageUpload);
      }
      await store.saveProduct(product);
      return send(res, 200, { product });
    }

    if (method === "GET" && path === "/api/cart") {
      const key = await resolveCartKey(req, url);
      if (!key)
        return send(res, 400, {
          error: "Missing cart id (send x-cart-id header) or sign in",
        });
      const items = await store.getCart(key);
      return send(res, 200, {
        cartId: key.startsWith("guest:") ? key.slice(6) : null,
        items,
      });
    }

    if (method === "PUT" && path === "/api/cart") {
      let key = await resolveCartKey(req, url);
      const body = await readBody(req);
      if (!key) {
        const newId = crypto.randomBytes(12).toString("hex");
        key = "guest:" + newId;
      }
      const products = await store.listProducts();
      const packed = normalizeCartItems(body.items || [], products);
      if (packed.error) return send(res, 400, { error: packed.error });
      await store.saveCart(key, packed.items);
      return send(res, 200, {
        cartId: key.startsWith("guest:") ? key.slice(6) : null,
        items: packed.items,
      });
    }

    if (method === "DELETE" && path === "/api/cart") {
      const key = await resolveCartKey(req, url);
      if (!key) return send(res, 400, { error: "Missing cart id or sign in" });
      await store.saveCart(key, []);
      return send(res, 200, {
        cartId: key.startsWith("guest:") ? key.slice(6) : null,
        items: [],
      });
    }

    // Serve frontend (shop + admin) from weartee-fixed when present
    if (method === "GET" && !path.startsWith("/api")) {
      const fs = require("fs");
      const pathMod = require("path");
      const FRONTEND_DIR =
        process.env.FRONTEND_DIR ||
        pathMod.join(__dirname, "..", "..", "weartee-fixed");

      let rel;
      try {
        rel =
          path === "/"
            ? "index.html"
            : decodeURIComponent(path).replace(/^\/+/, "");
      } catch {
        return send(res, 400, { error: "Invalid path" });
      }
      if (rel.includes("..") || rel.includes("\0")) {
        return send(res, 400, { error: "Invalid path" });
      }

      const full = pathMod.join(FRONTEND_DIR, rel);
      if (!full.startsWith(pathMod.resolve(FRONTEND_DIR))) {
        return send(res, 403, { error: "Forbidden" });
      }
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = pathMod.extname(full).toLowerCase();
        const types = {
          ".html": "text/html; charset=utf-8",
          ".js": "application/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".json": "application/json",
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
          ".svg": "image/svg+xml",
          ".ico": "image/x-icon",
          ".woff2": "font/woff2",
        };
        const data = fs.readFileSync(full);
        res.writeHead(200, {
          "Content-Type": types[ext] || "application/octet-stream",
          "Content-Length": data.length,
          "Access-Control-Allow-Origin": "*",
        });
        res.end(data);
        return;
      }
      // SPA-style fallback for missing asset
      if (!rel.includes(".")) {
        const index = pathMod.join(FRONTEND_DIR, "index.html");
        if (fs.existsSync(index)) {
          const data = fs.readFileSync(index);
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": data.length,
          });
          res.end(data);
          return;
        }
      }
    }

    return send(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    const status = err.status || 500;
    const message =
      status === 500 && IS_PROD
        ? "Server error"
        : err.message || "Server error";
    return send(res, status, { error: message });
  }
}

const server = http.createServer((req, res) => {
  handle(req, res);
});

store
  .ensureSeeded()
  .then(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`WEARTEE API listening on http://localhost:${PORT}`);
      console.log(`Shop:    http://localhost:${PORT}/`);
      console.log(`Admin:   http://localhost:${PORT}/admin.html`);
      console.log(`Health:  http://localhost:${PORT}/api/health`);
    });
    if (process.env.PAYSTACK_SECRET_KEY) {
      expireUnpaidPaystackOrders().catch((err) =>
        console.error("Could not expire abandoned Paystack orders:", err.message),
      );
      setInterval(() => {
        expireUnpaidPaystackOrders().catch((err) =>
          console.error("Could not expire abandoned Paystack orders:", err.message),
        );
      }, 5 * 60 * 1000).unref();
    }
  })
  .catch((err) => {
    console.error("Startup failed:", err.message);
    process.exit(1);
  });
