-- Run once in Supabase SQL Editor before deploying the matching backend.
-- Only verified delivered-order reviews can be submitted; they stay pending
-- until an admin approves them.
CREATE TABLE IF NOT EXISTS public.wt_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id text NOT NULL REFERENCES public.wt_products(id) ON DELETE CASCADE,
  order_id text NOT NULL REFERENCES public.wt_orders(id) ON DELETE CASCADE,
  email text NOT NULL,
  customer_name text NOT NULL,
  rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body text NOT NULL CHECK (char_length(body) BETWEEN 10 AND 1200),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, order_id)
);

CREATE INDEX IF NOT EXISTS wt_reviews_public_product_idx
  ON public.wt_reviews (product_id, created_at DESC)
  WHERE status = 'approved';

ALTER TABLE public.wt_reviews ENABLE ROW LEVEL SECURITY;

-- Existing storefront ratings were placeholders, so clear them. The API will
-- return live aggregates from approved reviews after this migration.
UPDATE public.wt_products
SET data = jsonb_set(
  COALESCE(data, '{}'::jsonb),
  '{rating}',
  '{"star":0,"count":0}'::jsonb,
  true
);
