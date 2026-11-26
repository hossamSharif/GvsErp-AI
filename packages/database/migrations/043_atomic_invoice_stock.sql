-- =============================================================================
-- Migration 043: Atomic invoice stock movements + movement ledger
-- =============================================================================
-- Invoice stock paths used to read inventory.quantity, compute a new absolute
-- value in Node and write it back, one line at a time, with no transaction:
--   * a double-submitted finalize deducted stock twice (both requests saw
--     status = 'draft');
--   * a line failing part-way (CHECK quantity >= 0) left earlier lines
--     deducted on a still-draft invoice, and the retry deducted them again;
--   * two concurrent sales of one item lost an update.
-- Deleting a sale also never handed its consumed quantity back to the FIFO
-- layers, so "sold from opening" kept growing past the real sales.
-- On live tenants this left on-hand below opening + purchases - sales with no
-- record of where the units went.
--
-- This migration is ADDITIVE ONLY: two new tables and new functions. No
-- existing row is changed. The API switches to these functions when deployed.
--
-- All functions are SECURITY INVOKER (default): they run with the caller's JWT
-- so the tenant_isolation policies on every touched table still apply;
-- p_tenant_id is an explicit belt-and-braces filter.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- stock_movements: append-only ledger of every on-hand change made through
-- these functions. Lets future drift be traced to the exact event.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock_movements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
    quantity_change DECIMAL(15,3) NOT NULL,
    quantity_after DECIMAL(15,3) NOT NULL,
    -- e.g. invoice_finalize, invoice_revert, invoice_edit, invoice_return
    source_type TEXT NOT NULL,
    -- Not a FK: the source invoice may be deleted later; the ledger must stay.
    source_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_movements_item
    ON stock_movements(tenant_id, item_id, warehouse_id, created_at);
CREATE INDEX IF NOT EXISTS idx_stock_movements_source
    ON stock_movements(source_id) WHERE source_id IS NOT NULL;

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;

CREATE POLICY stock_movements_tenant_isolation ON stock_movements
    FOR ALL
    USING (tenant_id = ((auth.jwt() -> 'user_metadata') ->> 'tenant_id')::uuid)
    WITH CHECK (tenant_id = ((auth.jwt() -> 'user_metadata') ->> 'tenant_id')::uuid);

CREATE POLICY stock_movements_service_role_bypass ON stock_movements
    FOR ALL
    TO service_role
    USING (true);

-- -----------------------------------------------------------------------------
-- layer_consumptions: which FIFO layer each sale line drew from, and how much.
-- Needed to hand the quantity back when the sale is deleted or edited.
-- Only sales costed after this migration have rows; older sales cannot be
-- restored and keep the previous behaviour.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS layer_consumptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    invoice_item_id UUID NOT NULL REFERENCES invoice_items(id) ON DELETE CASCADE,
    layer_id UUID NOT NULL REFERENCES stock_valuation_layers(id) ON DELETE CASCADE,
    quantity DECIMAL(15,3) NOT NULL CHECK (quantity > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_layer_consumptions_invoice
    ON layer_consumptions(invoice_id);
CREATE INDEX IF NOT EXISTS idx_layer_consumptions_layer
    ON layer_consumptions(layer_id);

ALTER TABLE layer_consumptions ENABLE ROW LEVEL SECURITY;

CREATE POLICY layer_consumptions_tenant_isolation ON layer_consumptions
    FOR ALL
    USING (tenant_id = ((auth.jwt() -> 'user_metadata') ->> 'tenant_id')::uuid)
    WITH CHECK (tenant_id = ((auth.jwt() -> 'user_metadata') ->> 'tenant_id')::uuid);

CREATE POLICY layer_consumptions_service_role_bypass ON layer_consumptions
    FOR ALL
    TO service_role
    USING (true);

-- -----------------------------------------------------------------------------
-- apply_stock_lines: apply signed quantity changes to one warehouse in a
-- single transaction.
--   p_lines: [{ "item_id": uuid, "quantity_change": number }, ...]
-- Lines for the same item are summed first (two lines of one item used to pass
-- the per-line availability check and then fail half-way). Rows are locked in
-- item_id order so concurrent calls cannot deadlock. Changes are relative
-- (quantity = quantity + delta) under the row lock, so no update is lost.
-- Raises INSUFFICIENT_STOCK:<item_id>:<available>:<requested> and rolls back
-- every line when any item would go negative.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION apply_stock_lines(
    p_tenant_id UUID,
    p_warehouse_id UUID,
    p_lines JSONB,
    p_source_type TEXT,
    p_source_id UUID DEFAULT NULL
)
RETURNS TABLE (
    item_id UUID,
    previous_quantity NUMERIC,
    new_quantity NUMERIC,
    quantity_change NUMERIC
)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    c_eps CONSTANT NUMERIC := 0.0001;
    v_line RECORD;
    v_inv_id UUID;
    v_current NUMERIC;
    v_new NUMERIC;
BEGIN
    FOR v_line IN
        SELECT (l->>'item_id')::uuid AS line_item_id,
               SUM((l->>'quantity_change')::numeric) AS delta
        FROM jsonb_array_elements(COALESCE(p_lines, '[]'::jsonb)) AS l
        GROUP BY 1
        ORDER BY 1
    LOOP
        CONTINUE WHEN abs(v_line.delta) < c_eps;

        INSERT INTO inventory (tenant_id, item_id, warehouse_id, quantity, reserved_quantity)
        VALUES (p_tenant_id, v_line.line_item_id, p_warehouse_id, 0, 0)
        ON CONFLICT (item_id, warehouse_id) DO NOTHING;

        SELECT inv.id, inv.quantity INTO v_inv_id, v_current
        FROM inventory inv
        WHERE inv.tenant_id = p_tenant_id
          AND inv.item_id = v_line.line_item_id
          AND inv.warehouse_id = p_warehouse_id
        FOR UPDATE;

        v_new := v_current + v_line.delta;
        IF v_new < -c_eps THEN
            RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%:%',
                v_line.line_item_id, v_current, -v_line.delta;
        END IF;

        UPDATE inventory
        SET quantity = v_new, updated_at = NOW()
        WHERE id = v_inv_id;

        INSERT INTO stock_movements (
            tenant_id, item_id, warehouse_id, quantity_change, quantity_after,
            source_type, source_id
        ) VALUES (
            p_tenant_id, v_line.line_item_id, p_warehouse_id, v_line.delta, v_new,
            p_source_type, p_source_id
        );

        item_id := v_line.line_item_id;
        previous_quantity := v_current;
        new_quantity := v_new;
        quantity_change := v_line.delta;
        RETURN NEXT;
    END LOOP;
END;
$$;

-- Signed stock lines an invoice's items represent when finalized:
-- sale = out (negative), purchase = in (positive).
CREATE OR REPLACE FUNCTION invoice_stock_lines(p_invoice_id UUID, p_tenant_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'item_id', ii.item_id,
        'quantity_change',
            CASE WHEN i.type = 'sale' THEN -ii.quantity ELSE ii.quantity END
    )), '[]'::jsonb)
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    WHERE ii.invoice_id = p_invoice_id
      AND ii.tenant_id = p_tenant_id
      AND i.tenant_id = p_tenant_id;
$$;

-- Negate every quantity_change in a lines array.
CREATE OR REPLACE FUNCTION negate_stock_lines(p_lines JSONB)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'item_id', l->>'item_id',
        'quantity_change', -((l->>'quantity_change')::numeric)
    )), '[]'::jsonb)
    FROM jsonb_array_elements(COALESCE(p_lines, '[]'::jsonb)) AS l;
$$;

-- -----------------------------------------------------------------------------
-- finalize_invoice_stock: lock the invoice, require draft, apply its stock and
-- flip it to final, all in one transaction. A second concurrent call blocks on
-- the row lock and then fails with INVOICE_NOT_DRAFT instead of deducting
-- again. The existing invoice triggers (finalized_at, party balance) fire on
-- the status update exactly as before.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION finalize_invoice_stock(
    p_invoice_id UUID,
    p_tenant_id UUID
)
RETURNS TABLE (
    item_id UUID,
    previous_quantity NUMERIC,
    new_quantity NUMERIC,
    quantity_change NUMERIC
)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_invoice RECORD;
BEGIN
    SELECT id, status, warehouse_id INTO v_invoice
    FROM invoices
    WHERE id = p_invoice_id AND tenant_id = p_tenant_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND';
    END IF;
    IF v_invoice.status <> 'draft' THEN
        RAISE EXCEPTION 'INVOICE_NOT_DRAFT';
    END IF;

    RETURN QUERY
    SELECT * FROM apply_stock_lines(
        p_tenant_id,
        v_invoice.warehouse_id,
        invoice_stock_lines(p_invoice_id, p_tenant_id),
        'invoice_finalize',
        p_invoice_id
    );

    UPDATE invoices SET status = 'final'
    WHERE id = p_invoice_id AND tenant_id = p_tenant_id;
END;
$$;

-- -----------------------------------------------------------------------------
-- swap_invoice_stock: for an edit of a final invoice. Reverses the OLD lines at
-- the OLD warehouse and applies the invoice's CURRENT lines at its current
-- warehouse in one transaction, so stock is never left half-swapped. The
-- caller persists the new lines first and restores the old ones if this
-- raises.
--   p_old_lines: signed lines as they were applied at finalize
--   (invoice_stock_lines format).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION swap_invoice_stock(
    p_invoice_id UUID,
    p_tenant_id UUID,
    p_old_warehouse_id UUID,
    p_old_lines JSONB
)
RETURNS TABLE (
    item_id UUID,
    previous_quantity NUMERIC,
    new_quantity NUMERIC,
    quantity_change NUMERIC
)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_invoice RECORD;
    v_new_lines JSONB;
BEGIN
    SELECT id, status, warehouse_id INTO v_invoice
    FROM invoices
    WHERE id = p_invoice_id AND tenant_id = p_tenant_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND';
    END IF;
    IF v_invoice.status <> 'final' THEN
        RAISE EXCEPTION 'INVOICE_NOT_FINAL';
    END IF;

    v_new_lines := invoice_stock_lines(p_invoice_id, p_tenant_id);

    IF p_old_warehouse_id = v_invoice.warehouse_id THEN
        -- Same warehouse: net old and new so an edit that only shrinks a line
        -- never needs the full old quantity to be available first.
        RETURN QUERY
        SELECT * FROM apply_stock_lines(
            p_tenant_id,
            v_invoice.warehouse_id,
            negate_stock_lines(p_old_lines) || v_new_lines,
            'invoice_edit',
            p_invoice_id
        );
    ELSE
        RETURN QUERY
        SELECT * FROM apply_stock_lines(
            p_tenant_id, p_old_warehouse_id, negate_stock_lines(p_old_lines),
            'invoice_edit', p_invoice_id
        );
        RETURN QUERY
        SELECT * FROM apply_stock_lines(
            p_tenant_id, v_invoice.warehouse_id, v_new_lines,
            'invoice_edit', p_invoice_id
        );
    END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- consume_sale_layers: FIFO-cost every un-costed line of a final sale in one
-- transaction. Each line is locked, so a concurrent second call sees the
-- stamped cogs_amount and skips it instead of consuming the layers again.
-- Records every draw in layer_consumptions so it can be restored later.
-- Short stock (no layer left) costs the residual at 0, as before.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION consume_sale_layers(
    p_invoice_id UUID,
    p_tenant_id UUID
)
RETURNS TABLE (
    invoice_item_id UUID,
    item_id UUID,
    qty_requested NUMERIC,
    qty_satisfied NUMERIC,
    cogs NUMERIC
)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    c_eps CONSTANT NUMERIC := 0.0001;
    v_invoice RECORD;
    v_line RECORD;
    v_layer RECORD;
    v_outstanding NUMERIC;
    v_take NUMERIC;
    v_cogs NUMERIC;
BEGIN
    SELECT id, warehouse_id INTO v_invoice
    FROM invoices
    WHERE id = p_invoice_id AND tenant_id = p_tenant_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND';
    END IF;

    FOR v_line IN
        SELECT ii.id, ii.item_id, ii.quantity, ii.cogs_amount
        FROM invoice_items ii
        WHERE ii.invoice_id = p_invoice_id AND ii.tenant_id = p_tenant_id
        ORDER BY ii.id
        FOR UPDATE
    LOOP
        -- Idempotent: an already-costed line is reported, not re-consumed.
        IF v_line.cogs_amount IS NOT NULL THEN
            invoice_item_id := v_line.id;
            item_id := v_line.item_id;
            qty_requested := v_line.quantity;
            qty_satisfied := v_line.quantity;
            cogs := v_line.cogs_amount;
            RETURN NEXT;
            CONTINUE;
        END IF;

        v_outstanding := v_line.quantity;
        v_cogs := 0;

        FOR v_layer IN
            SELECT l.id, l.qty_remaining, l.unit_cost
            FROM stock_valuation_layers l
            WHERE l.tenant_id = p_tenant_id
              AND l.item_id = v_line.item_id
              AND l.warehouse_id = v_invoice.warehouse_id
              AND l.qty_remaining > 0
            ORDER BY l.layer_date ASC, l.created_at ASC
            FOR UPDATE
        LOOP
            EXIT WHEN v_outstanding <= c_eps;
            v_take := LEAST(v_outstanding, v_layer.qty_remaining);

            UPDATE stock_valuation_layers
            SET qty_remaining = qty_remaining - v_take
            WHERE id = v_layer.id;

            INSERT INTO layer_consumptions (
                tenant_id, invoice_id, invoice_item_id, layer_id, quantity
            ) VALUES (
                p_tenant_id, p_invoice_id, v_line.id, v_layer.id, v_take
            );

            v_cogs := v_cogs + v_take * v_layer.unit_cost;
            v_outstanding := v_outstanding - v_take;
        END LOOP;

        v_cogs := round(v_cogs, 2);
        UPDATE invoice_items SET cogs_amount = v_cogs WHERE id = v_line.id;

        invoice_item_id := v_line.id;
        item_id := v_line.item_id;
        qty_requested := v_line.quantity;
        qty_satisfied := v_line.quantity - GREATEST(v_outstanding, 0);
        cogs := v_cogs;
        RETURN NEXT;
    END LOOP;
END;
$$;

-- -----------------------------------------------------------------------------
-- restore_sale_layers: hand a sale's recorded FIFO draws back to their layers
-- (on delete, or before re-costing an edited sale) and clear the lines' COGS
-- stamp. Sales costed before migration 043 have no recorded draws: nothing is
-- restored for them and restored_lines reports 0.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restore_sale_layers(
    p_invoice_id UUID,
    p_tenant_id UUID
)
RETURNS INT
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    v_restored INT := 0;
    v_row RECORD;
BEGIN
    FOR v_row IN
        SELECT lc.id, lc.layer_id, lc.quantity
        FROM layer_consumptions lc
        WHERE lc.invoice_id = p_invoice_id AND lc.tenant_id = p_tenant_id
        ORDER BY lc.layer_id
        FOR UPDATE
    LOOP
        UPDATE stock_valuation_layers
        SET qty_remaining = LEAST(qty_in, qty_remaining + v_row.quantity)
        WHERE id = v_row.layer_id AND tenant_id = p_tenant_id;

        DELETE FROM layer_consumptions WHERE id = v_row.id;
        v_restored := v_restored + 1;
    END LOOP;

    IF v_restored > 0 THEN
        UPDATE invoice_items SET cogs_amount = NULL
        WHERE invoice_id = p_invoice_id AND tenant_id = p_tenant_id;
    END IF;

    RETURN v_restored;
END;
$$;

COMMENT ON TABLE stock_movements IS
  'Append-only ledger of on-hand changes made by apply_stock_lines (migration 043).';
COMMENT ON TABLE layer_consumptions IS
  'FIFO draws per sale line, so deleted/edited sales can restore their layers (migration 043).';
