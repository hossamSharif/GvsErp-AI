-- =============================================================================
-- Migration 045: Stock is calculated from the records
-- =============================================================================
-- One rule everywhere:
--   on-hand = opening + purchases − sales + sale returns − purchase returns
--             ± posted settlements ± completed transfers
-- inventory.quantity stays as a cached copy that recompute_inventory() sets
-- from the records, so it can no longer drift from the invoices.
--
-- Opening stock is the stock at the very start, whatever date it was keyed.
-- It may be edited any time, as long as the stock never goes below zero at any
-- point in the item's history (opening_floor = the minimum allowed opening).
-- This replaces the FIFO "sold from opening" floor, which drifted.
--
-- ADDITIVE: new functions; set_opening_stock (044) is replaced in place.
--
-- Rolled out per tenant: only tenants listed in stock_records_tenants use the
-- records-based floor and recompute. Every other tenant keeps the 044
-- behaviour (FIFO "sold from opening" floor, on-hand changed by the delta)
-- until it is switched over.
-- =============================================================================

CREATE TABLE IF NOT EXISTS stock_records_tenants (
    tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    enabled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE stock_records_tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY stock_records_tenants_read ON stock_records_tenants
    FOR SELECT
    USING (tenant_id = ((auth.jwt() -> 'user_metadata') ->> 'tenant_id')::uuid);
CREATE POLICY stock_records_tenants_service_role_bypass ON stock_records_tenants
    FOR ALL TO service_role USING (true);

CREATE OR REPLACE FUNCTION uses_stock_records(p_tenant_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM stock_records_tenants WHERE tenant_id = p_tenant_id);
$$;

-- Every stock movement in a warehouse except opening stock, as signed deltas.
CREATE OR REPLACE FUNCTION stock_record_events(p_tenant_id UUID, p_warehouse_id UUID)
RETURNS TABLE (item_id UUID, event_date DATE, delta NUMERIC)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    -- Invoices: a sale (or a purchase return) sends stock out; a purchase
    -- (or a sale return) brings it in. A returned original stays counted and
    -- its return invoice counts the other way, so they net out.
    SELECT ii.item_id, i.invoice_date,
           CASE WHEN (i.type = 'purchase') = (i.returned_from_id IS NULL)
                THEN ii.quantity ELSE -ii.quantity END
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    WHERE i.tenant_id = p_tenant_id
      AND i.warehouse_id = p_warehouse_id
      AND i.status IN ('final', 'returned')
    UNION ALL
    SELECT si.item_id, s.settlement_date, si.difference_quantity
    FROM settlement_items si
    JOIN settlements s ON s.id = si.settlement_id
    WHERE s.tenant_id = p_tenant_id
      AND s.warehouse_id = p_warehouse_id
      AND s.status = 'posted'
      AND si.difference_quantity IS NOT NULL
    UNION ALL
    SELECT ti.item_id, t.completed_at::date,
           CASE WHEN t.to_warehouse_id = p_warehouse_id THEN ti.quantity ELSE -ti.quantity END
    FROM transfer_items ti
    JOIN transfers t ON t.id = ti.transfer_id
    WHERE t.tenant_id = p_tenant_id
      AND t.status = 'completed'
      AND p_warehouse_id IN (t.from_warehouse_id, t.to_warehouse_id);
$$;

-- Per item: opening stock, net of all other records, the stock that results,
-- and the minimum opening that keeps every point in history at or above zero
-- (events replayed in date order, stock coming in before going out on a day).
CREATE OR REPLACE FUNCTION stock_from_records(p_tenant_id UUID, p_warehouse_id UUID)
RETURNS TABLE (
    item_id UUID,
    opening_quantity NUMERIC,
    net_movements NUMERIC,
    calculated_quantity NUMERIC,
    min_opening NUMERIC
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    WITH ev AS (
        SELECT e.item_id,
               SUM(e.delta) OVER (
                   PARTITION BY e.item_id
                   ORDER BY e.event_date, e.delta DESC
                   ROWS UNBOUNDED PRECEDING
               ) AS running
        FROM stock_record_events(p_tenant_id, p_warehouse_id) e
    ),
    mv AS (
        SELECT ev.item_id,
               -- the last running value is the net; the lowest one sets the floor
               MIN(ev.running) AS low
        FROM ev GROUP BY ev.item_id
    ),
    net AS (
        SELECT e.item_id, SUM(e.delta) AS net
        FROM stock_record_events(p_tenant_id, p_warehouse_id) e
        GROUP BY e.item_id
    ),
    op AS (
        SELECT l.item_id, SUM(l.qty_in) AS qty
        FROM stock_valuation_layers l
        WHERE l.tenant_id = p_tenant_id
          AND l.warehouse_id = p_warehouse_id
          AND l.source_invoice_id IS NULL
          AND l.source_settlement_id IS NULL
        GROUP BY l.item_id
    ),
    ids AS (
        SELECT item_id FROM op UNION SELECT item_id FROM net
    )
    SELECT ids.item_id,
           COALESCE(op.qty, 0),
           COALESCE(net.net, 0),
           COALESCE(op.qty, 0) + COALESCE(net.net, 0),
           GREATEST(0, -LEAST(0, COALESCE(mv.low, 0)))
    FROM ids
    LEFT JOIN op ON op.item_id = ids.item_id
    LEFT JOIN net ON net.item_id = ids.item_id
    LEFT JOIN mv ON mv.item_id = ids.item_id;
$$;

-- Set inventory.quantity from the records for a warehouse (optionally only the
-- given items). Each change is logged to stock_movements as 'recompute'.
-- Items whose records add up below zero (opening too low for what was sold)
-- are NOT changed and are returned with applied = false for review.
CREATE OR REPLACE FUNCTION recompute_inventory(
    p_tenant_id UUID,
    p_warehouse_id UUID,
    p_item_ids UUID[] DEFAULT NULL
)
RETURNS TABLE (
    item_id UUID,
    stored_quantity NUMERIC,
    calculated_quantity NUMERIC,
    applied BOOLEAN
)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    c_eps CONSTANT NUMERIC := 0.0001;
    v_row RECORD;
    v_inv_id UUID;
    v_stored NUMERIC;
BEGIN
    FOR v_row IN
        SELECT r.item_id, r.calculated_quantity
        FROM stock_from_records(p_tenant_id, p_warehouse_id) r
        WHERE p_item_ids IS NULL OR r.item_id = ANY(p_item_ids)
        ORDER BY r.item_id
    LOOP
        INSERT INTO inventory (tenant_id, item_id, warehouse_id, quantity, reserved_quantity)
        VALUES (p_tenant_id, v_row.item_id, p_warehouse_id, 0, 0)
        ON CONFLICT (item_id, warehouse_id) DO NOTHING;

        SELECT inv.id, inv.quantity INTO v_inv_id, v_stored
        FROM inventory inv
        WHERE inv.tenant_id = p_tenant_id
          AND inv.item_id = v_row.item_id
          AND inv.warehouse_id = p_warehouse_id
        FOR UPDATE;

        CONTINUE WHEN abs(v_stored - v_row.calculated_quantity) < c_eps;

        item_id := v_row.item_id;
        stored_quantity := v_stored;
        calculated_quantity := v_row.calculated_quantity;
        applied := v_row.calculated_quantity >= -c_eps;

        IF applied THEN
            UPDATE inventory
            SET quantity = GREATEST(0, v_row.calculated_quantity), updated_at = NOW()
            WHERE id = v_inv_id;
            INSERT INTO stock_movements (
                tenant_id, item_id, warehouse_id, quantity_change, quantity_after,
                source_type, source_id
            ) VALUES (
                p_tenant_id, v_row.item_id, p_warehouse_id,
                GREATEST(0, v_row.calculated_quantity) - v_stored,
                GREATEST(0, v_row.calculated_quantity), 'recompute', NULL
            );
        END IF;
        RETURN NEXT;
    END LOOP;
END;
$$;

-- -----------------------------------------------------------------------------
-- set_opening_stock (replaces 044): same locking, but
--   * the floor is the minimum opening from the records (opening_floor), not
--     the FIFO "sold from opening" figure;
--   * on-hand is set from the records after the opening changes.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_opening_stock(
    p_tenant_id UUID,
    p_warehouse_id UUID,
    p_as_of_date DATE,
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
    v_open_qty NUMERIC;
    v_open_rem NUMERIC;
    v_old_value NUMERIC;
    v_sold NUMERIC;
    v_floor NUMERIC;
    v_floors JSONB;
    v_changed UUID[] := '{}';
    v_updated INT := 0;
    v_value_delta NUMERIC := 0;
    v_records BOOLEAN := uses_stock_records(p_tenant_id);
    v_on_hand NUMERIC;
    v_delta NUMERIC;
BEGIN
    -- Floors for the whole warehouse in one pass (not once per item).
    IF v_records THEN
        SELECT COALESCE(jsonb_object_agg(r.item_id, r.min_opening), '{}'::jsonb) INTO v_floors
        FROM stock_from_records(p_tenant_id, p_warehouse_id) r;
    END IF;

    FOR v_item IN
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

        IF v_records THEN
            v_floor := COALESCE((v_floors->>v_item.id::text)::numeric, 0);
            -- Only a decrease is checked: history that already dipped below
            -- zero (a sale dated before its purchase) must not block saving
            -- as-is.
            IF v_item.qty < v_floor - c_eps AND v_item.qty < v_open_qty - c_eps THEN
                RAISE EXCEPTION 'OPENING_BELOW_SOLD:%:%', v_item.id, v_floor;
            END IF;
        ELSE
            -- 044 behaviour: floor = units FIFO drew from the opening.
            v_floor := GREATEST(0, v_open_qty - v_open_rem);
            IF v_item.qty < v_floor - c_eps THEN
                RAISE EXCEPTION 'OPENING_BELOW_SOLD:%:%', v_item.id, v_floor;
            END IF;
        END IF;

        CONTINUE WHEN abs(v_item.qty - v_open_qty) < c_eps
            AND abs(v_item.cost - CASE WHEN v_open_qty > 0 THEN v_old_value / v_open_qty ELSE v_item.cost END) < c_eps;

        -- Units of the old opening already drawn by FIFO stay drawn (their
        -- sales keep the cost they were stamped with).
        v_sold := LEAST(v_item.qty, GREATEST(0, v_open_qty - v_open_rem));

        IF NOT v_records THEN
            -- 044 behaviour: move on-hand by the change in opening.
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
        END IF;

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

        v_changed := v_changed || v_item.id;
        v_value_delta := v_value_delta + v_item.qty * v_item.cost - v_old_value;
        v_updated := v_updated + 1;
    END LOOP;

    IF v_records AND array_length(v_changed, 1) > 0 THEN
        PERFORM recompute_inventory(p_tenant_id, p_warehouse_id, v_changed);
    END IF;

    updated := v_updated;
    value_delta := v_value_delta;
    RETURN NEXT;
END;
$$;

-- The lowest opening each item may be set to (what the opening-stock page and
-- the bulk-edit grid check before saving). Matches set_opening_stock: for a
-- switched-over tenant only a decrease is limited, so the floor never exceeds
-- the current opening; otherwise it is the FIFO "sold from opening" figure.
CREATE OR REPLACE FUNCTION opening_floors(p_tenant_id UUID, p_warehouse_id UUID)
RETURNS TABLE (item_id UUID, floor_quantity NUMERIC)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT r.item_id, LEAST(r.min_opening, r.opening_quantity)
    FROM stock_from_records(p_tenant_id, p_warehouse_id) r
    WHERE uses_stock_records(p_tenant_id) AND r.min_opening > 0
    UNION ALL
    SELECT l.item_id, GREATEST(0, SUM(l.qty_in) - SUM(l.qty_remaining))
    FROM stock_valuation_layers l
    WHERE NOT uses_stock_records(p_tenant_id)
      AND l.tenant_id = p_tenant_id
      AND l.warehouse_id = p_warehouse_id
      AND l.source_invoice_id IS NULL
      AND l.source_settlement_id IS NULL
    GROUP BY l.item_id
    HAVING SUM(l.qty_in) - SUM(l.qty_remaining) > 0;
$$;
