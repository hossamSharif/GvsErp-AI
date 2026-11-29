/**
 * Opening Stock Service
 *
 * Handles first-time / corrective inventory setup:
 *   - Applies only the change to on-hand (set/replace, never overwrites)
 *   - Seeds a FIFO cost layer (always, even when COGS flag is off)
 *   - Posts a JE (Dr Inventory Asset / Cr Opening Balance Equity) when
 *     the accounting module is active
 */

import { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@erp/database';
import { ItemRepository } from '../repositories/item.repository';
import { WarehouseRepository } from '../repositories/warehouse.repository';
import { AccountingService } from './accounting.service';
import type {
  OpeningStockRow,
  OpeningStockResult,
  SetOpeningStockInput,
} from '@erp/shared';

export class OpeningStockError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'OpeningStockError';
  }
}

export class OpeningStockService {
  private readonly supabase: SupabaseClient<Database>;
  private readonly itemRepo: ItemRepository;
  private readonly warehouseRepo: WarehouseRepository;
  private readonly accountingService: AccountingService;
  private readonly tenantId: string;

  constructor(supabase: SupabaseClient<Database>, tenantId: string) {
    this.supabase = supabase;
    this.itemRepo = new ItemRepository(supabase);
    this.warehouseRepo = new WarehouseRepository(supabase);
    this.accountingService = new AccountingService(supabase);
    this.tenantId = tenantId;
  }

  // ===========================================================================
  // READ
  // ===========================================================================

  /**
   * Return a row per active item in the tenant, joined with:
   *   - current on-hand quantity in this warehouse
   *   - suggested unit cost from the item's 'cost' price tier
   *   - whether an opening-stock layer (source_invoice_id IS NULL) already exists
   */
  async getOpeningStockRows(warehouseId: string): Promise<OpeningStockRow[]> {
    const warehouse = await this.warehouseRepo.getById(this.tenantId, warehouseId);
    if (!warehouse) {
      throw new OpeningStockError('Warehouse not found', 'WAREHOUSE_NOT_FOUND', 404);
    }

    // Fetch all active items with their cost price, paginating to bypass the
    // PostgREST 1000-row default cap.
    const PAGE_SIZE = 500;
    let page = 1;
    let allItems: typeof firstPage.data = [];
    const firstPage = await this.itemRepo.findAllWithFilters({
      tenantId: this.tenantId,
      page: 1,
      limit: PAGE_SIZE,
      sort_by: 'name',
      sort_order: 'asc',
      includeInactive: false,
    });
    allItems = firstPage.data;
    const totalPages = firstPage.meta.total_pages;
    for (page = 2; page <= totalPages; page++) {
      const pageResult = await this.itemRepo.findAllWithFilters({
        tenantId: this.tenantId,
        page,
        limit: PAGE_SIZE,
        sort_by: 'name',
        sort_order: 'asc',
        includeInactive: false,
      });
      allItems = allItems.concat(pageResult.data);
    }

    const itemsResult = { data: allItems };

    if (itemsResult.data.length === 0) return [];

    const activeItemIds = new Set(itemsResult.data.map((i) => i.id));

    // Fetch current inventory quantities for this warehouse — no item_id filter
    // to avoid URL-length limits when there are thousands of items.
    const { data: invRows, error: invErr } = await this.supabase
      .from('inventory')
      .select('item_id, quantity')
      .eq('tenant_id', this.tenantId)
      .eq('warehouse_id', warehouseId);
    if (invErr) throw invErr;

    const quantityMap = new Map<string, number>(
      ((invRows ?? []) as { item_id: string; quantity: number }[])
        .filter((r) => activeItemIds.has(r.item_id))
        .map((r) => [r.item_id, Number(r.quantity)])
    );

    // Fetch the opening-stock layers (source_invoice_id IS NULL) — same
    // approach, no item_id IN clause; aggregate per item in-memory into the
    // opening quantity, unsold remaining, already-sold floor and weighted cost.
    const { data: layerRows, error: layerErr } = await this.supabase
      .from('stock_valuation_layers' as any)
      .select('item_id, qty_in, qty_remaining, unit_cost')
      .eq('tenant_id', this.tenantId)
      .eq('warehouse_id', warehouseId)
      .is('source_invoice_id', null)
      // Exclude settlement overages — they have no source invoice either, but
      // they are adjustments rather than opening stock.
      .is('source_settlement_id', null);
    if (layerErr) throw layerErr;

    interface OpeningAgg {
      qtyIn: number;
      qtyRemaining: number;
      valueIn: number; // Σ qty_in * unit_cost
    }
    const openingMap = new Map<string, OpeningAgg>();
    for (const raw of (layerRows ?? []) as unknown as {
      item_id: string;
      qty_in: number;
      qty_remaining: number;
      unit_cost: number;
    }[]) {
      const agg = openingMap.get(raw.item_id) ?? { qtyIn: 0, qtyRemaining: 0, valueIn: 0 };
      agg.qtyIn += Number(raw.qty_in);
      agg.qtyRemaining += Number(raw.qty_remaining);
      agg.valueIn += Number(raw.qty_in) * Number(raw.unit_cost);
      openingMap.set(raw.item_id, agg);
    }

    const floors = await getOpeningFloors(this.supabase, this.tenantId, warehouseId);

    return itemsResult.data.map((item) => {
      const costPrice =
        item.prices?.find((p) => p.priceTier === 'cost')?.price ?? 0;
      const agg = openingMap.get(item.id);
      const openingQuantity = agg ? agg.qtyIn : 0;
      const openingRemaining = agg ? agg.qtyRemaining : 0;
      const openingUnitCost =
        agg && agg.qtyIn > 0 ? agg.valueIn / agg.qtyIn : 0;
      return {
        itemId: item.id,
        itemName: item.name,
        sku: item.sku ?? null,
        barcode: item.barcode ?? null,
        unitOfMeasure: item.unitOfMeasure,
        currentQuantity: quantityMap.get(item.id) ?? 0,
        suggestedUnitCost: costPrice,
        hasOpeningEntry: !!agg,
        openingQuantity,
        openingRemaining,
        // Lowest allowed opening, from the records (see opening_floors).
        openingSoldQuantity: floors.get(item.id) ?? 0,
        openingUnitCost,
      };
    });
  }

  // ===========================================================================
  // WRITE
  // ===========================================================================

  /**
   * Set opening stock for a batch of items in a warehouse (set/replace).
   *
   * Each submitted item's quantity/cost is treated as the value the opening
   * stock should now BE — not an amount to add. Per item we:
   *   1. Read the existing opening layers to derive the current opening qty,
   *      unsold remaining and already-sold floor.
   *   2. Reject any edit that drops below the already-sold quantity.
   *   3. Apply only the delta to on-hand (`inventory.quantity`).
   *   4. Consolidate the opening layers into a single canonical layer.
   *   5. Accumulate the accounting value delta.
   * A single adjusting JE for the net value delta is posted afterwards
   * (Dr/Cr direction depends on the sign) when accounting is active.
   */
  async setOpeningStock(
    warehouseId: string,
    input: SetOpeningStockInput,
    userId?: string
  ): Promise<OpeningStockResult> {
    const warehouse = await this.warehouseRepo.getById(this.tenantId, warehouseId);
    if (!warehouse) {
      throw new OpeningStockError('Warehouse not found', 'WAREHOUSE_NOT_FOUND', 404);
    }

    const { asOfDate, items } = input;
    const EPS = 0.0001;

    // One locked transaction in the DB (migration 044): each item's inventory
    // row is locked before its opening layers are read, so a double-submitted
    // save waits for the first, then sees its layer and changes nothing. That
    // race used to write duplicate opening layers and lose on-hand updates.
    const { data, error } = await this.supabase.rpc('set_opening_stock' as any, {
      p_tenant_id: this.tenantId,
      p_warehouse_id: warehouseId,
      p_as_of_date: asOfDate,
      p_items: items.map((item) => ({
        item_id: item.itemId,
        quantity: Number(item.quantity),
        unit_cost: Number(item.unitCost),
      })),
    });
    if (error) throw this.mapSaveError(error);

    const row = ((data ?? []) as Array<{ updated: number; value_delta: number | string }>)[0];
    const updated = Number(row?.updated ?? 0);
    // Net change in booked opening value, across all items.
    const valueDelta = Number(row?.value_delta ?? 0);

    // Post a single adjusting JE for the net value change (when accounting on).
    let journalEntryId: string | null = null;

    const accountingEnabled = await this.accountingService.isEnabled(this.tenantId);
    if (accountingEnabled && Math.abs(valueDelta) > EPS) {
      const defaults = await this.accountingService.getDefaultAccountIds(this.tenantId);
      const inventoryAccountId = defaults.inventory_asset;

      if (inventoryAccountId) {
        const equityAccountId =
          await this.accountingService.getOrCreateOpeningBalanceEquityAccount(
            this.tenantId
          );

        const amount = Math.abs(valueDelta);
        // valueDelta > 0: inventory increased  → Dr Inventory / Cr Opening Equity
        // valueDelta < 0: inventory decreased  → Dr Opening Equity / Cr Inventory
        const lines =
          valueDelta > 0
            ? [
                { account_id: inventoryAccountId, debit: amount, credit: 0 },
                { account_id: equityAccountId, debit: 0, credit: amount },
              ]
            : [
                { account_id: equityAccountId, debit: amount, credit: 0 },
                { account_id: inventoryAccountId, debit: 0, credit: amount },
              ];

        const je = await this.accountingService.createJournalEntry(
          this.tenantId,
          userId ?? 'system',
          {
            entry_date: asOfDate,
            description: `Opening stock — ${warehouse.name} (${asOfDate})`,
            lines,
          }
        );

        await this.accountingService.postJournalEntry(this.tenantId, je.id);
        journalEntryId = je.id;
      } else {
        console.warn(
          `[opening-stock] Accounting active but inventory_asset unmapped for tenant ${this.tenantId} — JE skipped`
        );
      }
    }

    return { updated, journalEntryId };
  }

  /** Translate set_opening_stock's RAISE codes into OpeningStockErrors. */
  private mapSaveError(error: { message?: string }): Error {
    const message = error.message ?? '';
    if (message.startsWith('OPENING_BELOW_SOLD:')) {
      const sold = Number(message.split(':')[2]);
      return new OpeningStockError(
        `Cannot set opening stock below the ${sold} unit(s) already sold for this item`,
        'OPENING_BELOW_SOLD',
        400
      );
    }
    if (message.startsWith('INSUFFICIENT_STOCK:')) {
      const [, , available, requested] = message.split(':');
      return new OpeningStockError(
        `Cannot lower opening stock by ${Number(requested)}: only ${Number(available)} on hand`,
        'INSUFFICIENT_STOCK',
        400
      );
    }
    return error instanceof Error ? error : new Error(message);
  }
}

/**
 * Lowest opening each item in a warehouse may be set to: stock must never go
 * below zero at any point in the item's history (migration 045). Items with
 * no limit are left out.
 */
export async function getOpeningFloors(
  supabase: SupabaseClient,
  tenantId: string,
  warehouseId: string
): Promise<Map<string, number>> {
  const { data, error } = await supabase.rpc('opening_floors' as any, {
    p_tenant_id: tenantId,
    p_warehouse_id: warehouseId,
  });
  if (error) throw error;
  return new Map(
    ((data ?? []) as Array<{ item_id: string; floor_quantity: number | string }>).map((r) => [
      r.item_id,
      Number(r.floor_quantity),
    ])
  );
}
