-- =============================================================================
-- Migration 044: Atomic opening-stock save
-- =============================================================================
-- OpeningStockService.setOpeningStock used to read the opening layers, then
-- adjust on-hand (read-then-write) and delete/insert the layers in separate
-- requests. A double-clicked Save sent two requests a fraction of a second
-- apart: both saw "no opening yet", both inserted an opening layer (duplicate
-- opening entries) and the on-hand writes overwrote each other. On a live
-- tenant 10 saves did this between 2026-09-20 and 2026-10-05.
--
-- set_opening_stock does the whole batch in one transaction. Each item's
-- inventory row is locked first, so a concurrent second save waits, then sees
-- the layer the first save wrote and treats the item as unchanged. A floor
-- violation on any item rolls back the whole batch (no half-saved batches).
--
-- ADDITIVE ONLY: one new function, no existing row changed. Needs 043
-- (stock_movements).
-- =============================================================================

CREATE OR REPLACE FUNCTION set_opening_stock(
    p_tenant_id UUID,
    p_warehouse_id UUID,
    p_as_of_date DATE,
    -- [{ "item_id": uuid, "quantity": number, "unit_cost": number }, ...]
    p_items JSONB
)
RETURNS TABLE (updated INT, value_delta NUMERIC)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    c_eps CONSTANT NUMERIC := 0.0001;
    v_item RECORD;
    v_inv_id UUID;
    v_on_hand NUMERIC;
    v_open_qty NUMERIC;
    v_open_rem NUMERIC;
    v_old_value NUMERIC;
    v_sold NUMERIC;
    v_delta NUMERIC;
    v_updated INT := 0;
    v_value_delta NUMERIC := 0;
BEGIN
    FOR v_item IN
        -- Last entry wins if an item is sent twice; item_id order avoids
        -- deadlocks between concurrent saves.
        SELECT DISTINCT ON ((e->>'item_id')::uuid)
               (e->>'item_id')::uuid AS id,
               (e->>'quantity')::numeric AS qty,
               (e->>'unit_cost')::numeric AS cost
        FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) WITH ORDINALITY AS t(e, n)
        ORDER BY (e->>'item_id')::uuid, n DESC
    LOOP
        INSERT INTO inventory (tenant_id, item_id, warehouse_id, quantity, reserved_quantity)
        VALUES (p_tenant_id, v_item.id, p_warehouse_id, 0, 0)
        ON CONFLICT (item_id, warehouse_id) DO NOTHING;

        -- The lock that serializes concurrent saves (and sales) of this item.
        SELECT inv.id, inv.quantity INTO v_inv_id, v_on_hand
        FROM inventory inv
        WHERE inv.tenant_id = p_tenant_id
          AND inv.item_id = v_item.id
          AND inv.warehouse_id = p_warehouse_id
        FOR UPDATE;

        SELECT COALESCE(SUM(l.qty_in), 0),
               COALESCE(SUM(l.qty_remaining), 0),
               COALESCE(SUM(l.qty_in * l.unit_cost), 0)
        INTO v_open_qty, v_open_rem, v_old_value
        FROM stock_valuation_layers l
        WHERE l.tenant_id = p_tenant_id
          AND l.item_id = v_item.id
          AND l.warehouse_id = p_warehouse_id
          AND l.source_invoice_id IS NULL
          AND l.source_settlement_id IS NULL;

        v_sold := GREATEST(0, v_open_qty - v_open_rem);

        IF v_item.qty < v_sold - c_eps THEN
            RAISE EXCEPTION 'OPENING_BELOW_SOLD:%:%', v_item.id, v_sold;
        END IF;

        -- True no-op: same qty and same cost.
        CONTINUE WHEN abs(v_item.qty - v_open_qty) < c_eps
            AND abs(v_item.cost - CASE WHEN v_open_qty > 0 THEN v_old_value / v_open_qty ELSE v_item.cost END) < c_eps;

        v_delta := v_item.qty - v_open_qty;
        IF abs(v_delta) > c_eps THEN
            IF v_on_hand + v_delta < -c_eps THEN
                RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%:%', v_item.id, v_on_hand, -v_delta;
            END IF;
            UPDATE inventory SET quantity = v_on_hand + v_delta, updated_at = NOW()
            WHERE id = v_inv_id;
            INSERT INTO stock_movements (
                tenant_id, item_id, warehouse_id, quantity_change, quantity_after,
                source_type, source_id
            ) VALUES (
                p_tenant_id, v_item.id, p_warehouse_id, v_delta, v_on_hand + v_delta,
                'opening_stock', NULL
            );
        END IF;

        -- Consolidate into one canonical opening layer.
        DELETE FROM stock_valuation_layers l
        WHERE l.tenant_id = p_tenant_id
          AND l.item_id = v_item.id
          AND l.warehouse_id = p_warehouse_id
          AND l.source_invoice_id IS NULL
          AND l.source_settlement_id IS NULL;

        IF v_item.qty > c_eps THEN
            INSERT INTO stock_valuation_layers (
                tenant_id, item_id, warehouse_id, qty_in, qty_remaining, unit_cost,
                layer_date, source_invoice_id, source_invoice_item_id
            ) VALUES (
                p_tenant_id, v_item.id, p_warehouse_id, v_item.qty, v_item.qty - v_sold,
                v_item.cost, p_as_of_date::timestamptz, NULL, NULL
            );
        END IF;

        v_value_delta := v_value_delta + v_item.qty * v_item.cost - v_old_value;
        v_updated := v_updated + 1;
    END LOOP;

    updated := v_updated;
    value_delta := v_value_delta;
    RETURN NEXT;
END;
$$;
