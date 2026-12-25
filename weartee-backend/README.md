# WEARTEE backend

Pure Node.js API (no `npm install` required).

## Run

```bash
cd weartee-backend
node src/server.js
```

Or:

```bash
npm start
```

API: **http://localhost:5050**

Test it:

```bash
curl http://localhost:5050/api/health
```

You should see:

```json
{"ok":true,"service":"weartee","time":"..."}
```

## If localhost does not respond

1. Make sure the server is running in a terminal and you see:
   `WEARTEE API listening on http://localhost:5050`
2. Keep that terminal open.
3. Open `http://localhost:5050/api/health` in the browser.
4. Serve the frontend with a local static server (not `file://`):
   ```bash
   npx --yes serve weartee-fixed -p 5500
   ```
5. Frontend points to `http://localhost:5050` via `window.WEARTEE_API`.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | public |
| GET | `/api/meta` | shipping + categories |
| GET | `/api/products` | public |
| GET | `/api/products/:id` | public |
| POST | `/api/auth/register` | `{ name, email, phone, password }` |
| POST | `/api/auth/login` | `{ email, password }` |
| GET/PUT | `/api/me` | Bearer token |
| POST | `/api/orders` | guest checkout OK |
| GET | `/api/orders` | token or `?email=` |
| GET | `/api/orders/:id` | public by id |
| GET | `/api/admin/orders` | header `x-admin-key` |
| PATCH | `/api/admin/orders/:id` | `{ "status": "Shipped" }` |

Default admin key: `change-me-admin`

Data file: `data/db.json` (auto-created on first start).

# Bank transfer setup

## Inventory reservation

Before deploying a backend version that uses automatic stock reservation, run
`migrations/20261224_atomic_order_inventory.sql` once in Supabase SQL Editor.
Each checkout then reserves tracked stock and creates the Pending order in one
database transaction, preventing two checkouts from buying the same last item.
Products without a numeric `stock` value remain untracked.

To enable cancellation restocking, run
`migrations/20261224_cancel_order_restock.sql` in Supabase SQL Editor before
deploying. Admin cancellation is available before shipment, restores each
reserved quantity in the same transaction, and sends a cancellation email. If
payment was already marked Paid, the admin needs to arrange the refund through
the payment provider and can mark it Refunded in the order detail.

## Paystack card payments

Before deploying Paystack changes, run
`migrations/20261224_paystack_payment_verification.sql` in Supabase SQL Editor.
Set `PAYSTACK_SECRET_KEY` in Render. Use a Paystack test secret first, then
replace it with the live secret when the Paystack account is ready. Configure
the Paystack webhook URL as `https://YOUR-RENDER-DOMAIN/api/webhooks/paystack`.
The server initializes and verifies payments, checks amount, currency, email,
and reference, and expires unpaid checkout reservations after 30 minutes.

## Verified product reviews

Before deploying customer reviews, run
`migrations/20261225_product_reviews.sql` in Supabase SQL Editor. This clears
the old placeholder ratings and creates the reviews table. Customers can submit
one review per product on a delivered order by entering the order number and
checkout email on the product page. Reviews remain pending until an admin opens
**Product reviews** and approves them; only approved reviews appear publicly
and contribute to product rating totals.

## Admin product catalog

In `admin.html`, open **Products / stock** to add a product with an uploaded
photo or public image URL, category, price, sizes, colors, and starting stock,
edit all of those details later, replace its photo, or remove an existing
product. Uploaded photos go to the public
`wt-product-images` Supabase Storage bucket. The storefront loads the catalog
from Supabase, so changes appear on storefront visits without editing frontend
product files.

Set these environment variables in the backend deployment to show the bank
account and proof-of-payment contact on transfer orders:

```env
TRANSFER_BANK_NAME=
TRANSFER_ACCOUNT_NAME=
TRANSFER_ACCOUNT_NUMBER=
TRANSFER_PROOF_WHATSAPP=
TRANSFER_PROOF_EMAIL=weartee.ng@gmail.com
```

Customers place the order first, then see the amount, account details, and
order-number reference on the confirmation page. In Admin, change the order's
payment status to **Paid** after verifying the transfer.
