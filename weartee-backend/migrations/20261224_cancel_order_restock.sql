-- Run in Supabase SQL Editor before deploying the cancellation workflow.
-- Backfill reservations for pending orders created by the previous inventory
-- migration, then keep exact product quantities for future cancellations.
UPDATE public.wt_orders AS orders
SET data = jsonb_set(
  jsonb_set(
    orders.data,
    '{stockReservations}',
    COALESCE((
      SELECT jsonb_object_agg(reserved.product_id, reserved.quantity)
      FROM (
        SELECT items.item->>'id' AS product_id,
               SUM((items.item->>'qty')::integer)::integer AS quantity
        FROM jsonb_array_elements(COALESCE(orders.data->'items', '[]'::jsonb)) AS items(item)
        JOIN public.wt_products AS products ON products.id = items.item->>'id'
        WHERE products.data ? 'stock'
          AND jsonb_typeof(products.data->'stock') <> 'null'
        GROUP BY items.item->>'id'
      ) AS reserved
    ), '{}'::jsonb),
    true
  ),
  '{inventoryReserved}',
  'true'::jsonb,
  true
)
WHERE orders.data->>'status' = 'Pending'
  AND NOT (orders.data ? 'inventoryReserved');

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
  reservations jsonb := '{}'::jsonb;
  order_data jsonb;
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
      reservations := reservations || jsonb_build_object(line.product_id, line.requested_qty);
    END IF;
  END LOOP;

  order_data := jsonb_set(p_order, '{stockReservations}', reservations, true);
  order_data := jsonb_set(order_data, '{inventoryReserved}', 'true'::jsonb, true);

  INSERT INTO wt_orders (id, email, user_id, created_at, data)
  VALUES (
    order_data->>'id',
    order_data->'shipping'->>'email',
    NULLIF(order_data->>'userId', '')::uuid,
    (order_data->>'date')::timestamptz,
    order_data
  );

  RETURN order_data;
END;
$$;

DROP FUNCTION IF EXISTS public.wt_cancel_order(text);
DROP FUNCTION IF EXISTS public.wt_cancel_order(text, text, timestamptz, boolean);

CREATE FUNCTION public.wt_cancel_order(
  p_order_id text,
  p_expected_payment_status text DEFAULT NULL,
  p_started_before timestamptz DEFAULT NULL,
  p_expired boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  order_data jsonb;
  reservation record;
  product_data jsonb;
  current_stock integer;
BEGIN
  SELECT data INTO order_data
  FROM wt_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORDER_NOT_FOUND';
  END IF;
  IF p_expected_payment_status IS NOT NULL
     AND order_data->>'paymentStatus' IS DISTINCT FROM p_expected_payment_status THEN
    RETURN order_data;
  END IF;
  IF p_started_before IS NOT NULL
     AND (order_data->>'paymentStartedAt')::timestamptz >= p_started_before THEN
    RETURN order_data;
  END IF;
  IF order_data->>'status' = 'Cancelled' THEN
    RETURN order_data;
  END IF;
  IF order_data->>'status' IN ('Shipped', 'Out for Delivery', 'Delivered') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORDER_ALREADY_SHIPPED';
  END IF;

  IF order_data->>'inventoryReserved' = 'true' THEN
    FOR reservation IN
      SELECT key AS product_id, value::integer AS quantity
      FROM jsonb_each_text(COALESCE(order_data->'stockReservations', '{}'::jsonb))
      ORDER BY key
    LOOP
      SELECT data INTO product_data
      FROM wt_products
      WHERE id = reservation.product_id
      FOR UPDATE;

      IF FOUND
         AND product_data ? 'stock'
         AND jsonb_typeof(product_data->'stock') <> 'null' THEN
        current_stock := (product_data->>'stock')::integer;
        UPDATE wt_products
        SET data = jsonb_set(
          product_data,
          '{stock}',
          to_jsonb(current_stock + reservation.quantity),
          true
        )
        WHERE id = reservation.product_id;
      END IF;
    END LOOP;
  END IF;

  order_data := jsonb_set(order_data, '{status}', '"Cancelled"'::jsonb, true);
  order_data := jsonb_set(order_data, '{inventoryReserved}', 'false'::jsonb, true);
  order_data := jsonb_set(order_data, '{cancelledAt}', to_jsonb(now()::text), true);
  order_data := jsonb_set(order_data, '{updatedAt}', to_jsonb(now()::text), true);
  IF order_data->>'paymentStatus' IS DISTINCT FROM 'Paid' THEN
    order_data := jsonb_set(
      order_data,
      '{paymentStatus}',
      to_jsonb(CASE WHEN p_expired THEN 'Expired' ELSE 'Cancelled' END),
      true
    );
  END IF;

  UPDATE wt_orders SET data = order_data WHERE id = p_order_id;
  RETURN order_data;
END;
$$;

CREATE OR REPLACE FUNCTION public.wt_mark_paystack_paid(p_order_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  order_data jsonb;
BEGIN
  SELECT data INTO order_data
  FROM wt_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ORDER_NOT_FOUND';
  END IF;
  IF order_data->>'paymentProvider' IS DISTINCT FROM 'Paystack'
     OR order_data->>'paymentReference' IS DISTINCT FROM p_order_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'PAYMENT_REFERENCE_MISMATCH';
  END IF;

  IF order_data->>'status' = 'Cancelled' THEN
    IF order_data->>'paymentStatus' IS DISTINCT FROM 'Refund Required' THEN
      order_data := jsonb_set(order_data, '{paymentStatus}', '"Refund Required"'::jsonb, true);
      order_data := jsonb_set(order_data, '{updatedAt}', to_jsonb(now()::text), true);
      UPDATE wt_orders SET data = order_data WHERE id = p_order_id;
    END IF;
    RETURN order_data;
  END IF;

  IF order_data->>'paymentStatus' = 'Paid' THEN
    RETURN order_data;
  END IF;
  IF order_data->>'paymentStatus' IS DISTINCT FROM 'Awaiting Payment' THEN
    RETURN order_data;
  END IF;

  order_data := jsonb_set(order_data, '{paymentStatus}', '"Paid"'::jsonb, true);
  order_data := jsonb_set(order_data, '{paymentVerifiedAt}', to_jsonb(now()::text), true);
  order_data := jsonb_set(order_data, '{updatedAt}', to_jsonb(now()::text), true);
  UPDATE wt_orders SET data = order_data WHERE id = p_order_id;
  RETURN order_data;
END;
$$;
