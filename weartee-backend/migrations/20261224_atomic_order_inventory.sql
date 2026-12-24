-- Run once in Supabase SQL Editor before deploying the matching backend code.
-- This reserves tracked stock and inserts the pending order in one transaction.
CREATE OR REPLACE FUNCTION public.wt_create_order_with_stock(p_order jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  line record;
  product_data jsonb;
  stock_value integer;
BEGIN
  FOR line IN
    SELECT item->>'id' AS product_id, SUM((item->>'qty')::integer)::integer AS requested_qty
    FROM jsonb_array_elements(COALESCE(p_order->'items', '[]'::jsonb)) AS items(item)
    GROUP BY item->>'id'
    ORDER BY item->>'id'
  LOOP
    SELECT data INTO product_data
    FROM wt_products
    WHERE id = line.product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = 'PRODUCT_NOT_FOUND|' || line.product_id;
    END IF;

    IF product_data ? 'stock' AND jsonb_typeof(product_data->'stock') <> 'null' THEN
      stock_value := (product_data->>'stock')::integer;
      IF stock_value < line.requested_qty THEN
        RAISE EXCEPTION USING
          ERRCODE = 'P0001',
          MESSAGE = format(
            'INSUFFICIENT_STOCK|%s|%s|%s',
            line.product_id,
            stock_value,
            line.requested_qty
          );
      END IF;

      UPDATE wt_products
      SET data = jsonb_set(
        product_data,
        '{stock}',
        to_jsonb(stock_value - line.requested_qty),
        true
      )
      WHERE id = line.product_id;
    END IF;
  END LOOP;

  INSERT INTO wt_orders (id, email, user_id, created_at, data)
  VALUES (
    p_order->>'id',
    p_order->'shipping'->>'email',
    NULLIF(p_order->>'userId', '')::uuid,
    (p_order->>'date')::timestamptz,
    p_order
  );

  RETURN p_order;
END;
$$;
