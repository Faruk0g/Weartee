let product = null;
let selectedSize = "";
let selectedColor = "";
let qty = 1;

function updateQtyDisplay() {
  document.getElementById("qtyNum").textContent = qty;
}

function selectSize(size) {
  selectedSize = size;
  document.querySelectorAll("#pdSizes .size-chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.size === size);
    chip.classList.remove("error");
  });
  document.getElementById("sizeHint").textContent = size ? `— ${size}` : "";
}

function selectColor(color) {
  selectedColor = color;
  document.querySelectorAll("#pdColors .pd-color").forEach((dot) => {
    dot.classList.toggle("active", dot.dataset.color === color);
  });
  document.getElementById("pdColorName").textContent = color ? `— ${color}` : "";
}

function addToCart(buyNow) {
  if (!product) return;
  if (product.stock != null && (product.stock <= 0 || qty > product.stock)) {
    toast(
      product.stock <= 0
        ? `${product.name} is out of stock`
        : `Only ${product.stock} of ${product.name} are available`,
    );
    return;
  }
  const sizeChips = document.querySelectorAll("#pdSizes .size-chip");
  if (sizeChips.length && !selectedSize) {
    sizeChips.forEach((chip) => chip.classList.add("error"));
    document.getElementById("sizeHint").textContent = "— please pick a size";
    toast("Please select a size first");
    return;
  }
  if (buyNow) {
    Cart.setPendingCheckout(
      Cart.productLine(product, selectedSize, selectedColor, qty),
    );
    window.location.href = "checkout.html?buynow=1";
    return;
  }
  if (Cart.add(product.id, selectedSize, selectedColor, qty)) {
    toast(`Added to cart — ${product.name}`);
  }
}

async function loadProductReviews(productId) {
  const list = document.getElementById("reviewsList");
  if (!window.WearteeAPI) {
    list.innerHTML = `<p class="muted">Reviews are unavailable right now.</p>`;
    return;
  }
  try {
    const res = await window.WearteeAPI.api(
      `/api/products/${encodeURIComponent(productId)}/reviews`,
    );
    const reviews = res.reviews || [];
    list.innerHTML = reviews.length
      ? reviews.map((review) => `
          <article class="customer-review">
            <div class="customer-review-head">
              <strong>${escapeHTML(review.customerName)}</strong>
              <span class="review-stars" aria-label="${review.rating} out of 5 stars">${"★".repeat(review.rating)}${"☆".repeat(5 - review.rating)}</span>
            </div>
            <p>${escapeHTML(review.body)}</p>
            <time datetime="${escapeHTML(review.createdAt)}">${formatDate(review.createdAt)}</time>
          </article>`).join("")
      : `<div class="reviews-empty">No reviews yet. If you’ve received this item, you can be the first to share your experience.</div>`;
  } catch (err) {
    console.warn("Could not load customer reviews", err);
    list.innerHTML = `<p class="muted">Couldn’t load reviews. Please refresh to try again.</p>`;
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  if (window.WearteeAPI) await loadCatalogFromServer();
  const id = new URLSearchParams(window.location.search).get("id");
  product = products.find((p) => p.id === id);
  if (!product) {
    window.location.replace("shop.html");
    return;
  }

  document.title = `${product.name} — WEARTEE`;

  const updateInventoryDisplay = () => {
    document.getElementById("pdPrice").textContent = formatPrice(product.price);
    const stockBadge = document.querySelector(".pd-stock");
    const outOfStock = product.stock != null && product.stock <= 0;
    if (stockBadge) {
      stockBadge.textContent =
        product.stock == null
          ? "In Stock"
          : outOfStock
            ? "Out of Stock"
            : `${product.stock} left`;
      stockBadge.classList.toggle("badge-out-stock", outOfStock);
    }
    ["addBtn", "buyBtn"].forEach((id) => {
      const button = document.getElementById(id);
      if (button) button.disabled = outOfStock;
    });
    const plus = document.getElementById("qtyPlus");
    if (plus) {
      plus.disabled =
        outOfStock || (product.stock != null && qty >= product.stock);
    }
    if (product.stock != null && product.stock > 0 && qty > product.stock) {
      qty = product.stock;
      updateQtyDisplay();
    }
  };
  document.addEventListener("products:updated", updateInventoryDisplay);
  updateInventoryDisplay();

  const img = document.getElementById("pdImage");
  img.src =
    product.id === "f81c25e7-8d1a-4f6c-9b9e-2a5d8f1c6bd7"
      ? "weartee-images/saint-meri-leopard-top-card.jpeg"
      : product.image;
  img.alt = product.name;

  document.getElementById("pdName").textContent = product.name;
  document.getElementById("pdPrice").textContent = formatPrice(product.price);
  const reviewCount = Number(product.rating?.count) || 0;
  document.getElementById("pdRating").innerHTML = reviewCount
    ? `${starHTML(product.rating)} <span>${Number(product.rating.star).toFixed(1)} · ${reviewCount} review${reviewCount === 1 ? "" : "s"}</span>`
    : `<span class="pd-no-reviews">No reviews yet</span>`;
  loadProductReviews(product.id);

  const reviewForm = document.getElementById("reviewForm");
  reviewForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const message = document.getElementById("reviewFormMessage");
    const submit = reviewForm.querySelector('button[type="submit"]');
    const values = new FormData(reviewForm);
    submit.disabled = true;
    submit.textContent = "Submitting…";
    message.textContent = "";
    try {
      await window.WearteeAPI.api("/api/reviews", {
        method: "POST",
        body: JSON.stringify({
          productId: product.id,
          orderId: values.get("orderId"),
          email: values.get("email"),
          rating: Number(values.get("rating")),
          body: values.get("body"),
        }),
      });
      reviewForm.reset();
      message.textContent = "Thanks! Your verified-purchase review is waiting for approval.";
    } catch (err) {
      message.textContent = err.message || "Could not submit your review. Please try again.";
    } finally {
      submit.disabled = false;
      submit.textContent = "Submit review";
    }
  });
  document.getElementById("pdCat").textContent = categoryLabel(product.category);
  document.getElementById("pdCat").href = `shop.html?category=${product.category}`;
  document.getElementById("crumbCat").textContent = categoryLabel(product.category);
  document.getElementById("crumbCat").href = `shop.html?category=${product.category}`;
  document.getElementById("crumbName").textContent = product.name;

  // Colors
  const colorWrap = document.getElementById("pdColors");
  selectedColor = product.colors[0] || "";
  if (product.colors.length > 1) {
    colorWrap.innerHTML = product.colors
      .map((c, i) => `<button class="pd-color${i === 0 ? " active" : ""}" data-color="${c}" style="background:${COLOR_SWATCHES[c] || "#ccc"};" title="${c}" aria-label="Color ${c}"></button>`)
      .join("");
    colorWrap.addEventListener("click", (e) => {
      const dot = e.target.closest("[data-color]");
      if (dot) selectColor(dot.dataset.color);
    });
  } else {
    document.getElementById("pdColorOption").style.display = "none";
  }

  // Sizes
  document.getElementById("pdSizes").innerHTML = product.sizes
    .map((s) => `<button class="size-chip pd" data-size="${s}">${s}</button>`)
    .join("");
  document.getElementById("pdSizes").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-size]");
    if (chip) selectSize(chip.dataset.size);
  });

  document.getElementById("qtyMinus").addEventListener("click", () => {
    qty = Math.max(1, qty - 1);
    updateQtyDisplay();
    updateInventoryDisplay();
  });
  document.getElementById("qtyPlus").addEventListener("click", () => {
    const max = product.stock == null ? 99 : Math.min(99, product.stock);
    qty = Math.min(max, qty + 1);
    updateQtyDisplay();
    updateInventoryDisplay();
  });

  document.getElementById("addBtn").addEventListener("click", () => addToCart(false));
  document.getElementById("buyBtn").addEventListener("click", () => addToCart(true));

  // Related products from the same category
  const related = products
    .filter((p) => p.category === product.category && p.id !== product.id)
    .sort((a, b) => b.rating.count - a.rating.count)
    .slice(0, 8);
  const fallback = products.filter((p) => p.id !== product.id).slice(0, 8);
  document.getElementById("relCarousel").innerHTML = (related.length ? related : fallback).map(productCard).join("");

  document.addEventListener("products:updated", () => {
    const updatedRelated = products
      .filter((p) => p.category === product.category && p.id !== product.id)
      .sort((a, b) => b.rating.count - a.rating.count)
      .slice(0, 8);
    const updatedFallback = products.filter((p) => p.id !== product.id).slice(0, 8);
    document.getElementById("relCarousel").innerHTML = (
      updatedRelated.length ? updatedRelated : updatedFallback
    )
      .map(productCard)
      .join("");
    guardImages(document);
  });

  document.querySelectorAll("[data-car]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const el = document.getElementById(btn.dataset.car);
      const step = el.clientWidth * 0.8;
      el.scrollBy({ left: btn.classList.contains("next") ? step : -step, behavior: "smooth" });
    });
  });

  guardImages(document);
});
