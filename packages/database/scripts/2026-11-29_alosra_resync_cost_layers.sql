-- =============================================================================
-- One-off data repair: alosra@gmail.com — resync FIFO cost layers to on-hand
-- =============================================================================
-- After the switch to stock-from-records (migration 045), on-hand is right but
-- the cost layers' unsold quantity (qty_remaining) still carries the old drift:
-- 158 items differ, 139 of them with fewer layer units than on-hand. A sale or
-- a settlement decrease would then be costed against missing layers.
--
-- For each mismatched item, qty_remaining is reset so the layers hold exactly
-- the on-hand quantity. Under FIFO, the units still on hand are the most
-- recent ones, so the newest layers are filled first. qty_in, unit costs,
-- invoices, on-hand and journal entries are not changed.
-- Dry run (rolled back) on 2026-11-29: 158 items fixed, 0 units left without
-- a layer, 0 mismatches after.
-- =============================================================================

DO $$
DECLARE
    c_tenant CONSTANT UUID := '0af3973f-5f13-4dc2-b5be-f4710a4ed33b';
    v_item RECORD;
    v_layer RECORD;
    v_left NUMERIC;
BEGIN
    FOR v_item IN
        SELECT i.item_id, i.warehouse_id, i.quantity
        FROM inventory i
        WHERE i.tenant_id = c_tenant
          AND abs(i.quantity - COALESCE((
                SELECT SUM(l.qty_remaining) FROM stock_valuation_layers l
                WHERE l.item_id = i.item_id AND l.warehouse_id = i.warehouse_id), 0)) > 0.001
    LOOP
        v_left := v_item.quantity;
        FOR v_layer IN
            SELECT l.id, l.qty_in
            FROM stock_valuation_layers l
            WHERE l.tenant_id = c_tenant
              AND l.item_id = v_item.item_id
              AND l.warehouse_id = v_item.warehouse_id
            ORDER BY l.layer_date DESC, l.created_at DESC
            FOR UPDATE
        LOOP
            UPDATE stock_valuation_layers
            SET qty_remaining = LEAST(qty_in, GREATEST(v_left, 0))
            WHERE id = v_layer.id;
            v_left := v_left - LEAST(v_layer.qty_in, GREATEST(v_left, 0));
        END LOOP;
    END LOOP;
END $$;
