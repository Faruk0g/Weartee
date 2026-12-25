const STATUS_FLOW = ["Pending", "Confirmed", "Shipped", "Out for Delivery", "Delivered", "Cancelled"];

const state = {
  apiBase:
    localStorage.getItem("wt_admin_api") ||
    (location.protocol.startsWith("http") &&
    !["localhost", "127.0.0.1"].includes(location.hostname)
      ? location.origin
      : "http://localhost:5050"),
  key: sessionStorage.getItem("wt_admin_key") || "",
  orders: [],
  products: [],
  reviews: [],
  editingProduct: null,
  current: null,
};

function $(id) {
  return document.getElementById(id);
}

function money(n) {
  return "₦" + Number(n || 0).toLocaleString("en-NG");
}

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 2800);
}

function badgeClass(status) {
  return "badge " + String(status || "").replace(/\s+/g, "");
}

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}

async function adminApi(path, options = {}) {
  const headers = Object.assign(
    { "Content-Type": "application/json", "x-admin-key": state.key },
    options.headers || {},
  );
  const res = await fetch(state.apiBase.replace(/\/$/, "") + path, {
    ...options,
    headers,
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new Error((body && body.error) || res.statusText || "Request failed");
  }
  return body;
}

function showView(name) {
  $("viewOverview").classList.toggle("hidden", name !== "overview");
  $("viewOrders").classList.toggle("hidden", name !== "orders");
  $("viewDetail").classList.toggle("hidden", name !== "detail");
  $("viewProducts").classList.toggle("hidden", name !== "products");
  $("viewReviews").classList.toggle("hidden", name !== "reviews");
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === name);
  });
}

function localDateKey(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function whatsappNumber(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `234${digits.slice(1)}`;
  return digits;
}

function renderDetailHeaderMeta(order) {
  $("detailHeaderMeta").innerHTML = `
    <span class="${badgeClass(order.status)}">${escapeHTML(order.status)}</span>
    <span>Placed ${order.date ? new Date(order.date).toLocaleString("en-NG") : "—"}</span>`;
  const itemCount = (order.items || []).reduce((count, item) => count + (Number(item.qty) || 0), 0);
  $("detailItemCount").textContent = `· ${itemCount} item${itemCount === 1 ? "" : "s"}`;
}

function renderOverview() {
  const pending = state.orders.filter((order) => order.status === "Pending").length;
  const awaitingPayment = state.orders.filter((order) =>
    ["Awaiting Payment", "Awaiting Transfer"].includes(order.paymentStatus),
  ).length;
  const paidOrders = state.orders.filter(
    (order) => order.paymentStatus === "Paid" && order.status !== "Cancelled",
  );
  const paidRevenue = paidOrders.reduce((total, order) => total + (Number(order.total) || 0), 0);
  const outOfStock = state.products.filter((product) => product.stock != null && Number(product.stock) <= 0).length;
  const lowStock = state.products.filter((product) =>
    product.stock != null && Number(product.stock) > 0 && Number(product.stock) <= 5,
  ).length;

  $("dashboardStats").innerHTML = `
    <div class="stat"><b>${state.orders.length}</b><span>Total orders</span></div>
    <div class="stat warning"><b>${pending}</b><span>Awaiting confirmation</span></div>
    <div class="stat warning"><b>${awaitingPayment}</b><span>Awaiting payment</span></div>
    <div class="stat"><b>${paidOrders.length}</b><span>Paid orders</span></div>
    <div class="stat revenue"><b>${money(paidRevenue)}</b><span>Revenue from paid orders</span></div>
    <div class="stat ${outOfStock ? "alert" : "warning"}"><b>${outOfStock}</b><span>Out of stock</span></div>
    <div class="stat ${lowStock ? "warning" : ""}"><b>${lowStock}</b><span>Low stock (1–5 units)</span></div>`;

  const recent = [...state.orders]
    .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
    .slice(0, 6);
  $("recentOrdersTable").innerHTML = recent.length
    ? `<table>
        <thead><tr><th>Order</th><th>Customer</th><th>Date</th><th>Status</th><th>Payment</th><th>Total</th><th></th></tr></thead>
        <tbody>${recent.map((order) => `
          <tr>
            <td><b>#${escapeHTML(order.id)}</b></td>
            <td>${escapeHTML(order.shipping?.name || "—")}</td>
            <td>${order.date ? new Date(order.date).toLocaleDateString("en-NG") : "—"}</td>
            <td><span class="${badgeClass(order.status)}">${escapeHTML(order.status)}</span></td>
            <td>${escapeHTML(order.paymentStatus || "—")}</td>
            <td><b>${money(order.total)}</b></td>
            <td><button type="button" class="btn btn-secondary btn-sm" data-overview-order="${escapeHTML(order.id)}">Open</button></td>
          </tr>`).join("")}</tbody>
      </table>`
    : `<div class="empty">No orders yet.</div>`;
  $("recentOrdersTable").querySelectorAll("[data-overview-order]").forEach((button) => {
    button.addEventListener("click", () => openOrder(button.dataset.overviewOrder));
  });
}

async function loadOverview() {
  $("dashboardStats").innerHTML = `<div class="empty">Loading overview…</div>`;
  await Promise.all([loadOrders(), loadProducts()]);
  renderOverview();
}

function renderStats() {
  const counts = { all: state.orders.length };
  STATUS_FLOW.forEach((s) => (counts[s] = 0));
  state.orders.forEach((o) => {
    if (counts[o.status] !== undefined) counts[o.status] += 1;
  });
  $("orderStats").innerHTML = `
    <div class="stat"><b>${counts.all}</b><span>Total orders</span></div>
    ${STATUS_FLOW.map((s) => `<div class="stat"><b>${counts[s] || 0}</b><span>${s}</span></div>`).join("")}
  `;
}

function filteredOrders() {
  const q = ($("orderSearch").value || "").trim().toLowerCase();
  const st = $("statusFilter").value;
  const from = $("orderDateFrom").value;
  const to = $("orderDateTo").value;
  const minTotal = $("orderMinTotal").value === "" ? null : Number($("orderMinTotal").value);
  const maxTotal = $("orderMaxTotal").value === "" ? null : Number($("orderMaxTotal").value);
  return state.orders.filter((o) => {
    if (st && o.status !== st) return false;
    const date = localDateKey(o.date);
    if (from && (!date || date < from)) return false;
    if (to && (!date || date > to)) return false;
    const total = Number(o.total) || 0;
    if (minTotal !== null && total < minTotal) return false;
    if (maxTotal !== null && total > maxTotal) return false;
    if (!q) return true;
    const blob = [
      o.id,
      o.shipping?.name,
      o.shipping?.email,
      o.shipping?.phone,
      o.status,
      o.payment,
      o.paymentStatus,
    ]
      .join(" ")
      .toLowerCase();
    return blob.includes(q);
  });
}

function renderOrdersTable() {
  const list = filteredOrders();
  $("orderFilterSummary").textContent = `Showing ${list.length} of ${state.orders.length} orders`;
  if (!list.length) {
    $("ordersTableWrap").innerHTML =
      `<div class="empty">No orders match your filters.</div>`;
    return;
  }
  $("ordersTableWrap").innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Order</th>
          <th>Customer</th>
          <th>Date</th>
          <th>Status</th>
          <th>Total</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>
        ${list
          .map((o) => {
            const d = o.date ? new Date(o.date).toLocaleString("en-NG") : "—";
            return `
            <tr data-id="${escapeHTML(o.id)}">
              <td><b>#${escapeHTML(o.id)}</b><div class="item-meta">${(o.items || []).length} line(s)</div></td>
              <td>${escapeHTML(o.shipping?.name || "—")}<div class="item-meta">${escapeHTML(o.shipping?.email || "")}</div></td>
              <td>${d}</td>
              <td><span class="${badgeClass(o.status)}">${escapeHTML(o.status)}</span></td>
              <td><b>${money(o.total)}</b></td>
              <td><button type="button" class="btn btn-secondary btn-sm" data-open-order="${escapeHTML(o.id)}">View details</button></td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>`;
  $("ordersTableWrap")
    .querySelectorAll("tr[data-id]")
    .forEach((row) => {
      row.addEventListener("click", () => openOrder(row.dataset.id));
    });
  $("ordersTableWrap")
    .querySelectorAll("[data-open-order]")
    .forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        openOrder(button.dataset.openOrder);
      });
    });
}

async function loadOrders() {
  $("ordersTableWrap").innerHTML = `<div class="empty">Loading orders…</div>`;
  const res = await adminApi("/api/admin/orders");
  state.orders = res.orders || [];
  const flow = res.statusFlow || STATUS_FLOW;
  state.statusFlow = flow;
  $("statusFilter").innerHTML =
    `<option value="">All statuses</option>` +
    flow.map((s) => `<option value="${s}">${s}</option>`).join("");
  $("detailStatus").innerHTML = flow
    .map((s) => `<option value="${s}">${s}</option>`)
    .join("");
  renderStats();
  renderOrdersTable();
}

function clearOrderFilters() {
  ["orderSearch", "orderDateFrom", "orderDateTo", "orderMinTotal", "orderMaxTotal"].forEach((id) => {
    $(id).value = "";
  });
  $("statusFilter").value = "";
  renderOrdersTable();
}

function openOrder(id) {
  const order = state.orders.find((o) => o.id === id);
  if (!order) return;
  state.current = JSON.parse(JSON.stringify(order));
  $("navDetail").disabled = false;
  $("detailTitle").textContent = `Order #${order.id}`;
  renderDetailHeaderMeta(order);
  const editableStatuses =
    order.status === "Cancelled"
      ? ["Cancelled"]
      : ["Shipped", "Out for Delivery", "Delivered"].includes(order.status)
        ? (state.statusFlow || STATUS_FLOW).filter((status) => status !== "Cancelled")
        : state.statusFlow || STATUS_FLOW;
  $("detailStatus").innerHTML = editableStatuses
    .map((status) => `<option value="${status}">${status}</option>`)
    .join("");
  $("detailStatus").value = order.status;
  $("detailStatus").disabled = order.status === "Cancelled";
  $("saveStatusBtn").disabled = false;
  $("saveItemsBtn").disabled = order.status === "Cancelled";
  const paymentStatuses =
    order.status === "Cancelled"
      ? ["Paid", "Refund Required", "Refunded"].includes(order.paymentStatus)
        ? ["Paid", "Refund Required", "Refunded"]
        : [...new Set(["Cancelled", ...(["Failed", "Expired"].includes(order.paymentStatus) ? [order.paymentStatus] : [])])]
      : order.payment === "Bank Transfer"
      ? ["Awaiting Transfer", "Paid"]
      : order.payment === "Pay on Delivery"
        ? ["Due on Delivery", "Paid"]
        : ["Awaiting Payment", "Pending", ...(order.paymentStatus === "Paid" ? ["Paid"] : [])];
  $("detailPaymentStatus").innerHTML = paymentStatuses
    .map((status) => `<option value="${status}">${status}</option>`)
    .join("");
  $("detailPaymentStatus").value =
    order.paymentStatus || paymentStatuses[0];
  $("detailShipping").value = order.shippingFee ?? 0;
  $("emailMessage").value = "";
  $("detailPaymentMethod").innerHTML = `<span>Payment method</span><strong>${escapeHTML(order.payment || "—")}</strong>`;
  $("detailCustomer").innerHTML = `
    <div class="customer-facts">
      <div><span>Name</span><strong>${escapeHTML(order.shipping?.name || "—")}</strong></div>
      <div><span>Email</span><strong>${escapeHTML(order.shipping?.email || "—")}</strong></div>
      <div><span>Phone</span><strong>${escapeHTML(order.shipping?.phone || "—")}</strong></div>
      <div class="customer-address"><span>Delivery address</span><strong>${escapeHTML([order.shipping?.address, order.shipping?.city, order.shipping?.state].filter(Boolean).join(", ") || "—")}</strong></div>
      ${order.shipping?.note ? `<div class="customer-address"><span>Delivery note</span><strong>${escapeHTML(order.shipping.note)}</strong></div>` : ""}
    </div>
    <div class="customer-actions">
      ${order.shipping?.email ? `<a class="btn btn-secondary btn-sm" href="mailto:${encodeURIComponent(order.shipping.email)}?subject=${encodeURIComponent(`Weartee order ${order.id}`)}">Email customer</a>` : ""}
      ${whatsappNumber(order.shipping?.phone) ? `<a class="btn btn-secondary btn-sm" href="https://wa.me/${whatsappNumber(order.shipping.phone)}?text=${encodeURIComponent(`Hello ${order.shipping?.name || ""}, I’m contacting you about Weartee order ${order.id}.`)}" target="_blank" rel="noopener noreferrer">WhatsApp customer</a>` : ""}
      ${order.shipping?.phone ? `<a class="btn btn-secondary btn-sm" href="tel:${String(order.shipping.phone).replace(/[^+\d]/g, "")}">Call customer</a>` : ""}
    </div>
  `;
  renderDetailItems();
  renderDetailTotals();
  showView("detail");
}

function renderDetailItems() {
  const order = state.current;
  if (!order) return;
  renderDetailHeaderMeta(order);
  $("detailItems").innerHTML = (order.items || [])
    .map((item, idx) => {
      return `
      <div class="item-row" data-idx="${idx}">
        <img class="item-thumb" src="${escapeHTML(item.image || "")}" alt="${escapeHTML(item.name || "Ordered product")}" />
        <div>
          <div class="item-name">${escapeHTML(item.name || "Product")}</div>
          <div class="item-meta">${escapeHTML(item.size || "-")} · ${escapeHTML(item.color || "-")}</div>
          <div class="item-meta">Line total: <b data-line-total>${money((Number(item.price) || 0) * (Number(item.qty) || 0))}</b></div>
        </div>
        <label class="detail-input-label detail-qty">Qty<input type="number" min="1" max="99" data-field="qty" value="${Number(item.qty) || 1}" title="Quantity" /></label>
        <label class="detail-input-label detail-price">Unit price<input type="number" min="0" step="100" data-field="price" value="${Number(item.price) || 0}" title="Unit price" /></label>
        <button class="btn btn-danger" data-remove="${idx}" title="Remove line" type="button">×</button>
      </div>`;
    })
    .join("");

  $("detailItems")
    .querySelectorAll("input")
    .forEach((input) => {
      input.addEventListener("change", () => {
        const row = input.closest(".item-row");
        const idx = Number(row.dataset.idx);
        const field = input.dataset.field;
        let val = Number(input.value);
        if (field === "qty") val = Math.max(1, Math.min(99, val || 1));
        if (field === "price") val = Math.max(0, val || 0);
        state.current.items[idx][field] = val;
        input.value = val;
        row.querySelector("[data-line-total]").textContent = money(
          (Number(state.current.items[idx].price) || 0) * (Number(state.current.items[idx].qty) || 0),
        );
        renderDetailHeaderMeta(state.current);
        renderDetailTotals();
      });
    });
  $("detailItems")
    .querySelectorAll("[data-remove]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.remove);
        if (state.current.items.length <= 1) {
          toast("Keep at least one item");
          return;
        }
        state.current.items.splice(idx, 1);
        renderDetailItems();
        renderDetailTotals();
      });
    });
}

function renderDetailTotals() {
  const order = state.current;
  if (!order) return;
  const subtotal = (order.items || []).reduce((n, i) => n + i.price * i.qty, 0);
  const shipping = Number($("detailShipping").value || 0);
  $("detailTotals").innerHTML = `
    <div class="detail-total-row"><span>Subtotal</span><b>${money(subtotal)}</b></div>
    <div class="detail-total-row"><span>Delivery</span><b>${money(shipping)}</b></div>
    <div class="detail-total-row detail-grand-total"><span>Total</span><b>${money(subtotal + shipping)}</b></div>
  `;
}

async function saveItems() {
  if (!state.current) return;
  const btn = $("saveItemsBtn");
  btn.disabled = true;
  try {
    const body = {
      items: state.current.items,
      shippingFee: Number($("detailShipping").value || 0),
    };
    const res = await adminApi(
      `/api/admin/orders/${encodeURIComponent(state.current.id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    );
    upsertOrder(res.order);
    state.current = JSON.parse(JSON.stringify(res.order));
    $("detailShipping").value = res.order.shippingFee ?? 0;
    renderDetailHeaderMeta(res.order);
    renderDetailItems();
    renderDetailTotals();
    toast("Order items saved");
  } catch (err) {
    toast(err.message || "Save failed");
  } finally {
    btn.disabled = state.current?.status === "Cancelled" && btn.id !== "emailCustomerBtn";
  }
}

async function saveStatus(sendEmail) {
  if (!state.current) return;
  const previousStatus = state.current.status;
  const previousPaymentStatus = state.current.paymentStatus;
  if (
    $("detailStatus").value === "Cancelled" &&
    state.current.status !== "Cancelled" &&
    !window.confirm("Cancel this order? Reserved stock will be returned and the customer will be notified. If it was paid, arrange the refund separately.")
  ) {
    return;
  }
  const btn = sendEmail ? $("emailCustomerBtn") : $("saveStatusBtn");
  btn.disabled = true;
  try {
    const body = {
      status: $("detailStatus").value,
      paymentStatus: $("detailPaymentStatus").value,
      shippingFee: Number($("detailShipping").value || 0),
      items: state.current.items,
      sendEmail: !!sendEmail,
      emailMessage: $("emailMessage").value.trim(),
    };
    const res = await adminApi(
      `/api/admin/orders/${encodeURIComponent(state.current.id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    );
    upsertOrder(res.order);
    state.current = JSON.parse(JSON.stringify(res.order));
    renderDetailHeaderMeta(res.order);
    if (res.order.status === "Cancelled") {
      $("detailStatus").disabled = true;
      $("saveItemsBtn").disabled = true;
      const refundStatuses = ["Paid", "Refund Required", "Refunded"].includes(
        res.order.paymentStatus,
      )
        ? ["Paid", "Refund Required", "Refunded"]
        : ["Cancelled"];
      $("detailPaymentStatus").innerHTML = refundStatuses
        .map((status) => `<option value="${status}">${status}</option>`)
        .join("");
      $("detailPaymentStatus").value = res.order.paymentStatus;
    }
    if (sendEmail) {
      const mode = res.email?.mode || "outbox";
      toast(
        res.email?.mail
          ? `Email prepared for ${res.email.mail.to} (${mode})`
          : "Status saved; email result unknown",
      );
    } else {
      toast(
        previousStatus !== "Cancelled" && res.order.status === "Cancelled"
          ? "Order cancelled and reserved stock returned"
          : previousPaymentStatus !== res.order.paymentStatus
            ? "Payment status updated"
            : "Status saved",
      );
    }
    renderDetailTotals();
    renderStats();
  } catch (err) {
    toast(err.message || "Update failed");
  } finally {
    btn.disabled = false;
  }
}

function upsertOrder(order) {
  const i = state.orders.findIndex((o) => o.id === order.id);
  if (i >= 0) state.orders[i] = order;
  else state.orders.unshift(order);
  renderOrdersTable();
}

async function loadProducts() {
  const res = await adminApi("/api/admin/products");
  state.products = res.products || [];
  renderProducts();
}

async function loadReviews() {
  const status = $("reviewStatusFilter").value;
  const res = await adminApi(`/api/admin/reviews?status=${encodeURIComponent(status)}`);
  state.reviews = res.reviews || [];
  renderReviews();
}

function renderReviews() {
  if (!state.reviews.length) {
    const label = $("reviewStatusFilter").selectedOptions[0].textContent.toLowerCase();
    $("reviewsList").innerHTML = `<div class="empty">No ${escapeHTML(label)} reviews.</div>`;
    return;
  }
  $("reviewsList").innerHTML = state.reviews.map((review) => `
    <article class="review-admin-card">
      <div class="review-admin-head">
        <div><strong>${escapeHTML(review.productName)}</strong><div class="muted">${escapeHTML(review.customerName)} · ${escapeHTML(review.email)}</div></div>
        <span class="review-admin-stars" aria-label="${review.rating} out of 5 stars">${"★".repeat(review.rating)}${"☆".repeat(5 - review.rating)}</span>
      </div>
      <p>${escapeHTML(review.body)}</p>
      <div class="review-admin-foot"><span class="muted">Order #${escapeHTML(review.orderId)} · ${new Date(review.createdAt).toLocaleDateString("en-NG")}</span>
        <div class="actions">
          ${review.status !== "approved" ? `<button class="btn btn-primary" data-review-status="approved" data-review-id="${escapeHTML(review.id)}">Approve</button>` : ""}
          ${review.status !== "rejected" ? `<button class="btn btn-secondary" data-review-status="rejected" data-review-id="${escapeHTML(review.id)}">Reject</button>` : ""}
        </div>
      </div>
    </article>`).join("");
  $("reviewsList").querySelectorAll("[data-review-status]").forEach((button) => {
    button.addEventListener("click", async () => {
      button.disabled = true;
      const nextStatus = button.dataset.reviewStatus;
      try {
        await adminApi(`/api/admin/reviews/${encodeURIComponent(button.dataset.reviewId)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: nextStatus }),
        });
        await loadReviews();
        toast(nextStatus === "approved" ? "Review approved and published" : "Review rejected");
      } catch (err) {
        toast(err.message || "Review update failed");
        button.disabled = false;
      }
    });
  });
}

function renderProducts() {
  const q = ($("productSearch").value || "").trim().toLowerCase();
  const list = state.products.filter(
    (p) => !q || p.name.toLowerCase().includes(q) || p.category.includes(q),
  );
  if (!list.length) {
    $("productsGrid").innerHTML = `<div class="empty">No products found.</div>`;
    return;
  }
  $("productsGrid").innerHTML = list
    .map((p) => {
      return `
      <div class="prod-row" data-id="${p.id}">
        <div>
          <div class="item-name">${escapeHTML(p.name)}</div>
          <div class="item-meta">${escapeHTML(p.category)} · ${p.stock == null ? "Stock untracked" : `${p.stock} left`}</div>
        </div>
        <input type="number" min="0" step="100" data-price value="${p.price}" aria-label="${escapeHTML(p.name)} price" placeholder="Price" />
        <input type="number" min="0" step="1" data-stock value="${p.stock ?? ""}" aria-label="${escapeHTML(p.name)} stock left" placeholder="Stock left" />
        <button class="btn btn-primary" data-save>Save</button>
        <button class="btn btn-secondary" data-edit>Edit</button>
        <button class="btn btn-danger" data-delete>Remove</button>
      </div>`;
    })
    .join("");

  $("productsGrid")
    .querySelectorAll("[data-save]")
    .forEach((btn) => {
      btn.addEventListener("click", async () => {
        const row = btn.closest(".prod-row");
        const id = row.dataset.id;
        const price = Number(row.querySelector("[data-price]").value || 0);
        const stockInput = row.querySelector("[data-stock]").value.trim();
        const stock = stockInput === "" ? null : Number(stockInput);
        if (stock !== null && (!Number.isInteger(stock) || stock < 0)) {
          toast("Stock must be a whole number 0 or greater");
          return;
        }
        btn.disabled = true;
        try {
          const res = await adminApi(
            `/api/admin/products/${encodeURIComponent(id)}`,
            {
              method: "PATCH",
              body: JSON.stringify({ price, stock }),
            },
          );
          const idx = state.products.findIndex((p) => p.id === id);
          if (idx >= 0) state.products[idx] = res.product;
          renderProducts();
          toast("Price and stock updated");
        } catch (err) {
          toast(err.message || "Update failed");
        } finally {
          btn.disabled = false;
        }
      });
    });

  $("productsGrid")
    .querySelectorAll("[data-edit]")
    .forEach((btn) => {
      btn.addEventListener("click", () => openProductEdit(btn.closest(".prod-row").dataset.id));
    });

  $("productsGrid")
    .querySelectorAll("[data-delete]")
    .forEach((btn) => {
      btn.addEventListener("click", async () => {
        const row = btn.closest(".prod-row");
        const product = state.products.find((item) => item.id === row.dataset.id);
        if (!product || !window.confirm(`Remove ${product.name} from the website?`)) return;
        btn.disabled = true;
        try {
          await adminApi(`/api/admin/products/${encodeURIComponent(product.id)}`, {
            method: "DELETE",
          });
          state.products = state.products.filter((item) => item.id !== product.id);
          renderProducts();
          toast("Product removed from the website");
        } catch (err) {
          toast(err.message || "Could not remove product");
        } finally {
          btn.disabled = false;
        }
      });
    });
}

function openProductEdit(id) {
  const product = state.products.find((item) => item.id === id);
  if (!product) return;
  state.editingProduct = product;
  $("editProductName").value = product.name || "";
  $("editProductCategory").value = product.category || "tops";
  $("editProductPrice").value = Number(product.price) || 0;
  $("editProductStock").value = product.stock == null ? "" : product.stock;
  $("editProductSizes").value = (product.sizes || []).join(", ");
  $("editProductColors").value = (product.colors || []).join(", ");
  $("editProductImage").value = product.image || "";
  $("editProductImageFile").value = "";
  $("editProductPreview").src = product.image || "";
  $("productEditDialog").showModal();
  $("editProductName").focus();
}

async function imageUploadFromFile(imageFile) {
  if (!imageFile) return undefined;
  if (imageFile.size > 5_000_000) {
    throw new Error("Product photos must be 5 MB or smaller");
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read that image"));
    reader.readAsDataURL(imageFile);
  });
  return {
    type: imageFile.type,
    data: String(dataUrl).split(",")[1] || "",
  };
}

async function saveProductEdit(event) {
  event.preventDefault();
  const product = state.editingProduct;
  if (!product) return;
  const button = $("saveProductEdit");
  button.disabled = true;
  try {
    const imageFile = $("editProductImageFile").files[0];
    const imageUpload = await imageUploadFromFile(imageFile);
    const stockValue = $("editProductStock").value.trim();
    const body = {
      name: $("editProductName").value.trim(),
      category: $("editProductCategory").value,
      price: Number($("editProductPrice").value),
      stock: stockValue === "" ? null : Number(stockValue),
      sizes: $("editProductSizes").value,
      colors: $("editProductColors").value,
      image: $("editProductImage").value.trim(),
      imageUpload,
    };
    const res = await adminApi(`/api/admin/products/${encodeURIComponent(product.id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    const index = state.products.findIndex((item) => item.id === product.id);
    if (index >= 0) state.products[index] = res.product;
    $("productEditDialog").close();
    state.editingProduct = null;
    renderProducts();
    toast("Product details updated on the website");
  } catch (err) {
    toast(err.message || "Could not update product");
  } finally {
    button.disabled = false;
  }
}

async function createProduct(event) {
  event.preventDefault();
  const button = $("createProductBtn");
  button.disabled = true;
  try {
    const imageFile = $("newProductImageFile").files[0];
    const imageUrl = $("newProductImage").value.trim();
    if (!imageFile && !imageUrl) {
      throw new Error("Add a public image URL or upload a product photo");
    }
    const imageUpload = await imageUploadFromFile(imageFile);
    const res = await adminApi("/api/admin/products", {
      method: "POST",
      body: JSON.stringify({
        name: $("newProductName").value.trim(),
        category: $("newProductCategory").value,
        price: Number($("newProductPrice").value),
        image: imageUrl,
        imageUpload,
        stock: Number($("newProductStock").value),
        sizes: $("newProductSizes").value,
        colors: $("newProductColors").value,
      }),
    });
    state.products.push(res.product);
    $("productCreateForm").reset();
    $("newProductStock").value = "1";
    $("newProductSizes").value = "S, M, L, XL";
    $("newProductColors").value = "multi";
    renderProducts();
    toast("Product added to the website");
  } catch (err) {
    toast(err.message || "Could not add product");
  } finally {
    button.disabled = false;
  }
}

async function tryLogin() {
  state.apiBase = $("apiBase").value.trim() || "http://localhost:5050";
  state.key = $("adminKey").value.trim();
  $("loginError").textContent = "";
  if (!state.key) {
    $("loginError").textContent = "Enter the admin key";
    return;
  }
  try {
    await adminApi("/api/admin/orders");
    sessionStorage.setItem("wt_admin_key", state.key);
    localStorage.setItem("wt_admin_api", state.apiBase);
    $("loginView").classList.add("hidden");
    $("appView").classList.remove("hidden");
    showView("overview");
    await loadOverview();
  } catch (err) {
    $("loginError").textContent = err.message || "Login failed";
  }
}

function wire() {
  $("apiBase").value = state.apiBase;
  if (state.key) $("adminKey").value = state.key;

  $("loginBtn").addEventListener("click", tryLogin);
  $("adminKey").addEventListener("keydown", (e) => {
    if (e.key === "Enter") tryLogin();
  });
  $("logoutBtn").addEventListener("click", () => {
    sessionStorage.removeItem("wt_admin_key");
    state.key = "";
    location.reload();
  });

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      if (btn.dataset.view === "products") {
        showView("products");
        loadProducts().catch((e) => toast(e.message));
      } else if (btn.dataset.view === "reviews") {
        showView("reviews");
        loadReviews().catch((e) => toast(e.message));
      } else if (btn.dataset.view === "overview") {
        showView("overview");
        loadOverview().catch((e) => toast(e.message));
      } else if (btn.dataset.view === "detail" && state.current) {
        showView("detail");
      } else {
        showView("orders");
      }
    });
  });

  $("refreshOrders").addEventListener("click", () =>
    loadOrders().catch((e) => toast(e.message)),
  );
  $("orderSearch").addEventListener("input", renderOrdersTable);
  $("statusFilter").addEventListener("change", renderOrdersTable);
  ["orderDateFrom", "orderDateTo", "orderMinTotal", "orderMaxTotal"].forEach((id) => {
    $(id).addEventListener("input", renderOrdersTable);
    $(id).addEventListener("change", renderOrdersTable);
  });
  $("clearOrderFilters").addEventListener("click", clearOrderFilters);
  $("refreshOverview").addEventListener("click", () =>
    loadOverview().catch((e) => toast(e.message)),
  );
  $("overviewAllOrders").addEventListener("click", () => showView("orders"));
  $("backToOrders").addEventListener("click", () => showView("orders"));
  $("saveItemsBtn").addEventListener("click", saveItems);
  $("saveStatusBtn").addEventListener("click", () => saveStatus(false));
  $("emailCustomerBtn").addEventListener("click", () => saveStatus(true));
  $("detailShipping").addEventListener("input", renderDetailTotals);
  $("refreshProducts").addEventListener("click", () =>
    loadProducts().catch((e) => toast(e.message)),
  );
  $("productSearch").addEventListener("input", renderProducts);
  $("refreshReviews").addEventListener("click", () =>
    loadReviews().catch((e) => toast(e.message)),
  );
  $("reviewStatusFilter").addEventListener("change", () =>
    loadReviews().catch((e) => toast(e.message)),
  );
  $("productCreateForm").addEventListener("submit", createProduct);
  $("productEditForm").addEventListener("submit", saveProductEdit);
  $("cancelProductEdit").addEventListener("click", () => {
    $("productEditDialog").close();
    state.editingProduct = null;
  });
  $("productEditDialog").addEventListener("close", () => {
    state.editingProduct = null;
  });
  $("editProductImageFile").addEventListener("change", () => {
    const file = $("editProductImageFile").files[0];
    if (!file) {
      $("editProductPreview").src = state.editingProduct?.image || "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      $("editProductPreview").src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
  });

  if (state.key) {
    tryLogin();
  }
}

document.addEventListener("DOMContentLoaded", wire);
