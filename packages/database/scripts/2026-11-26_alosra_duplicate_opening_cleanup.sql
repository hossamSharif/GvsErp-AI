-- =============================================================================
-- One-off data repair: alosra@gmail.com — duplicate opening-stock entries
-- =============================================================================
-- Tenant 0af3973f-5f13-4dc2-b5be-f4710a4ed33b, warehouse صيدلية الأسرة only.
-- Cause: double-submitted opening-stock saves (2026-09-20 … 2026-10-05) wrote
-- two identical opening layers per item and posted the opening JE twice.
-- Fixed going forward by migration 044.
--
-- What this does (one transaction, all or nothing):
--   1. For each item with exactly two identical opening layers: keep the
--      earlier layer, delete the later one. The kept layer's qty_remaining
--      becomes what is really unsold from ONE opening entry:
--          remaining = max(0, r1 + r2 - qty_in)
--      If sales drew more than one opening entry, the excess is charged to
--      the item's next FIFO layers (purchases/settlements), as FIFO should
--      have done.
--   2. Reverse the 4 duplicate opening journal entries with mirrored lines,
--      dated on the original entry date.
--
-- It does NOT change inventory.quantity (on-hand). On-hand is corrected by a
-- stock settlement to the shelf count afterwards.
--
-- Guard: aborts if the duplicate layers or JEs are not exactly as reviewed.
-- =============================================================================

BEGIN;

DO $$
DECLARE
    c_tenant CONSTANT UUID := '0af3973f-5f13-4dc2-b5be-f4710a4ed33b';
    c_wh     CONSTANT UUID := '2ad066fd-c0f1-4ead-995d-e3ea93a49385';
    v_pair RECORD;
    v_layer RECORD;
    v_excess NUMERIC;
    v_take NUMERIC;
    v_je RECORD;
    v_new_je UUID;
    v_pairs INT := 0;
    v_jes INT := 0;
BEGIN
    -- ---- 1. duplicate opening layers ------------------------------------
    FOR v_pair IN
        SELECT l.item_id,
               (array_agg(l.id ORDER BY l.created_at))[1] AS keep_id,
               (array_agg(l.id ORDER BY l.created_at))[2] AS drop_id,
               max(l.qty_in) AS qty_in,
               sum(l.qty_remaining) AS rem_sum
        FROM stock_valuation_layers l
        WHERE l.tenant_id = c_tenant
          AND l.warehouse_id = c_wh
          AND l.source_invoice_id IS NULL
          AND l.source_settlement_id IS NULL
        GROUP BY l.item_id
        HAVING count(*) = 2
           AND count(DISTINCT l.qty_in) = 1
           AND count(DISTINCT l.layer_date) = 1
           AND max(l.created_at) - min(l.created_at) < interval '5 seconds'
    LOOP
        v_pairs := v_pairs + 1;

        UPDATE layer_consumptions SET layer_id = v_pair.keep_id
        WHERE layer_id = v_pair.drop_id AND tenant_id = c_tenant;

        UPDATE stock_valuation_layers
        SET qty_remaining = GREATEST(0, v_pair.rem_sum - v_pair.qty_in)
        WHERE id = v_pair.keep_id;

        DELETE FROM stock_valuation_layers WHERE id = v_pair.drop_id;

        -- Sales that drew past one opening entry: charge the excess to the
        -- next FIFO layers.
        v_excess := GREATEST(0, v_pair.qty_in - v_pair.rem_sum);
        FOR v_layer IN
            SELECT l.id, l.qty_remaining
            FROM stock_valuation_layers l
            WHERE l.tenant_id = c_tenant
              AND l.warehouse_id = c_wh
              AND l.item_id = v_pair.item_id
              AND l.id <> v_pair.keep_id
              AND l.qty_remaining > 0
            ORDER BY l.layer_date, l.created_at
            FOR UPDATE
        LOOP
            EXIT WHEN v_excess <= 0.0001;
            v_take := LEAST(v_excess, v_layer.qty_remaining);
            UPDATE stock_valuation_layers SET qty_remaining = qty_remaining - v_take
            WHERE id = v_layer.id;
            v_excess := v_excess - v_take;
        END LOOP;
    END LOOP;

    IF v_pairs <> 11 THEN
        RAISE EXCEPTION 'ABORT: expected 11 duplicate pairs, found %', v_pairs;
    END IF;

    -- ---- 2. reverse duplicate opening JEs -------------------------------
    FOR v_je IN
        SELECT je.*
        FROM journal_entries je
        WHERE je.tenant_id = c_tenant
          AND je.entry_number IN ('JNL-202609-0060', 'JNL-202609-0089',
                                  'JNL-202610-0011', 'JNL-202610-0020')
    LOOP
        IF EXISTS (SELECT 1 FROM journal_entries r
                   WHERE r.tenant_id = c_tenant AND r.source_id = v_je.id
                     AND r.voucher_type = 'reversal') THEN
            RAISE EXCEPTION 'ABORT: % already reversed', v_je.entry_number;
        END IF;

        INSERT INTO journal_entries (
            tenant_id, entry_date, description, source_type, source_id,
            is_posted, created_by, voucher_type, narration
        ) VALUES (
            c_tenant, v_je.entry_date,
            'Reversal of ' || v_je.entry_number || ': duplicate opening-stock save',
            'opening_stock-reversal', v_je.id,
            false, v_je.created_by, 'reversal',
            'Reversal of ' || v_je.entry_number || ': duplicate opening-stock save'
        ) RETURNING id INTO v_new_je;

        INSERT INTO journal_lines (journal_entry_id, tenant_id, account_id, debit, credit, description)
        SELECT v_new_je, c_tenant, jl.account_id, jl.credit, jl.debit,
               'Reversal: duplicate opening-stock save'
        FROM journal_lines jl
        WHERE jl.journal_entry_id = v_je.id;

        -- Post after the lines exist (balance checks run on posting).
        UPDATE journal_entries SET is_posted = true WHERE id = v_new_je;
        v_jes := v_jes + 1;
    END LOOP;

    IF v_jes <> 4 THEN
        RAISE EXCEPTION 'ABORT: expected 4 duplicate JEs, found %', v_jes;
    END IF;
END $$;

COMMIT;
