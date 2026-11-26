'use client';

/**
 * Opening Stock Page
 *
 * Lets users set the initial inventory for a warehouse:
 *  - Select warehouse + as-of date
 *  - Search / filter items by name or SKU
 *  - Quick-create a new item without leaving the page
 *  - Enter quantity + unit cost per item
 *  - Additive submit (warns when a prior opening entry exists for an item)
 */

import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { PackagePlus, AlertCircle, Loader2, Search, X, Plus, Save } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useToast } from '@/hooks/use-toast';
import { ItemQuickModal } from '@/components/forms/item-quick-modal';

import { useActiveWarehouses } from '@/hooks/use-warehouses';
import { useOpeningStockRows, useSetOpeningStock, openingStockKeys } from '@/hooks/use-opening-stock';
import type { ItemWithRelations, OpeningStockItemInput, OpeningStockRow } from '@erp/shared';

export default function OpeningStockPage() {
  const t = useTranslations('openingStock');
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const today = new Date().toISOString().slice(0, 10);

  const [warehouseId, setWarehouseId] = useState<string>('');
  const [asOfDate, setAsOfDate] = useState<string>(today);
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [costs, setCosts] = useState<Record<string, string>>({});
  const [showConfirm, setShowConfirm] = useState(false);
  const [search, setSearch] = useState('');
  const [costZeroOnly, setCostZeroOnly] = useState(false);
  const [qtyNotEnteredOnly, setQtyNotEnteredOnly] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [isDraftDirty, setIsDraftDirty] = useState(false);
  // Opening qty each restored draft entry was based on. A draft restored after
  // the opening changed elsewhere (bulk edit, another device) must not be
  // re-submitted: it would silently reset the opening — and on-hand — back to
  // the stale value.
  const restoredBaselines = useRef<Record<string, number> | null>(null);

  const warehousesQuery = useActiveWarehouses();
  const rowsQuery = useOpeningStockRows(warehouseId || undefined);
  const mutation = useSetOpeningStock(warehouseId || undefined);

  const rows = rowsQuery.data ?? [];

  // Draft key scoped per warehouse
  const draftKey = warehouseId ? `erp:opening-stock-draft:${warehouseId}` : null;

  // Client-side filter — instant, preserves unsaved qty/cost state across searches
  const filteredRows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (term) {
        const matches =
          r.itemName.toLowerCase().includes(term) ||
          (r.sku && r.sku.toLowerCase().includes(term)) ||
          (r.barcode && r.barcode.toLowerCase().includes(term));
        if (!matches) return false;
      }
      if (costZeroOnly && r.suggestedUnitCost !== 0) return false;
      if (qtyNotEnteredOnly) {
        const qty = parseFloat(quantities[r.itemId] || '0');
        if (qty > 0) return false;
      }
      return true;
    });
  }, [rows, search, costZeroOnly, qtyNotEnteredOnly, quantities]);

  const handleWarehouseChange = useCallback((id: string) => {
    setWarehouseId(id);
    setSearch('');
    // Attempt to restore a previously saved draft for this warehouse
    try {
      const raw = localStorage.getItem(`erp:opening-stock-draft:${id}`);
      if (raw) {
        const draft = JSON.parse(raw) as {
          quantities: Record<string, string>;
          costs: Record<string, string>;
          asOfDate: string;
          baselines?: Record<string, number>;
        };
        // Drafts written before baselines existed hold the whole pre-filled
        // table and cannot be checked for staleness — drop them.
        if (!draft.baselines) {
          localStorage.removeItem(`erp:opening-stock-draft:${id}`);
          throw new Error('legacy draft');
        }
        restoredBaselines.current = draft.baselines;
        setQuantities(draft.quantities ?? {});
        setCosts(draft.costs ?? {});
        if (draft.asOfDate) setAsOfDate(draft.asOfDate);
        setIsDraftDirty(true);
        return;
      }
    } catch {
      // ignore corrupted or legacy draft
    }
    setQuantities({});
    setCosts({});
    setIsDraftDirty(false);
  }, []);

  // Pre-fill the qty + cost boxes when rows (re)load, without clobbering
  // anything the user already typed (or a restored draft). For items that
  // already have opening stock we seed the current opening quantity/cost so the
  // boxes show the value to EDIT (set/replace semantics); otherwise we seed the
  // suggested cost only.
  //
  // IMPORTANT: this effect depends ONLY on `rows`, and the "already set?" guard
  // runs inside the functional updater so it always reads the CURRENT state.
  // If it also depended on `quantities`/`costs`, then clearing local state after
  // a save would re-run it against the still-stale `rows` (refetch is async),
  // re-seed the OLD values, and then block the fresh values from ever applying.
  useEffect(() => {
    if (rows.length === 0) return;
    // Discard restored draft entries whose opening has moved since the draft
    // was saved, so they re-seed from the fresh value below.
    const baselines = restoredBaselines.current;
    restoredBaselines.current = null;
    const stale = new Set(
      baselines
        ? rows
            .filter(
              (row) =>
                baselines[row.itemId] !== undefined &&
                Math.abs(baselines[row.itemId] - row.openingQuantity) > 1e-6
            )
            .map((row) => row.itemId)
        : []
    );
    setQuantities((prev) => {
      let changed = false;
      const next = { ...prev };
      stale.forEach((id) => {
        delete next[id];
        changed = true;
      });
      rows.forEach((row) => {
        if (next[row.itemId] === undefined && row.hasOpeningEntry && row.openingQuantity > 0) {
          next[row.itemId] = String(row.openingQuantity);
          changed = true;
        }
      });
      return changed ? next : prev;
    });
    setCosts((prev) => {
      let changed = false;
      const next = { ...prev };
      stale.forEach((id) => {
        delete next[id];
        changed = true;
      });
      rows.forEach((row) => {
        if (next[row.itemId] === undefined) {
          const seedCost =
            row.hasOpeningEntry && row.openingUnitCost > 0
              ? row.openingUnitCost
              : row.suggestedUnitCost;
          if (seedCost > 0) {
            next[row.itemId] = String(seedCost);
            changed = true;
          }
        }
      });
      return changed ? next : prev;
    });
  }, [rows]);

  // Persist quantities/costs to localStorage with 800ms debounce — but only
  // when the entered values actually differ from the recorded opening stock.
  // Pre-filled baselines (which equal the persisted values) must not look like
  // unsaved edits.
  useEffect(() => {
    if (!draftKey) return;
    // Persist ONLY the edited rows, each with the opening qty it was based on.
    // Saving the whole pre-filled table would freeze every row's opening at
    // draft time and overwrite later changes when the draft is restored.
    const edited = rows.filter((row) => {
      const qtyStr = quantities[row.itemId];
      if (qtyStr === undefined || qtyStr === '') return false;
      const qty = parseFloat(qtyStr);
      if (Number.isNaN(qty)) return false;
      if (qty < row.openingSoldQuantity - 1e-6) return false;
      const costStr = costs[row.itemId];
      const cost = costStr === undefined || costStr === '' ? 0 : parseFloat(costStr);
      return (
        Math.abs(qty - row.openingQuantity) > 1e-6 ||
        Math.abs(cost - row.openingUnitCost) > 1e-6
      );
    });
    if (edited.length === 0) return;
    const timer = setTimeout(() => {
      try {
        const draft = {
          quantities: Object.fromEntries(edited.map((r) => [r.itemId, quantities[r.itemId]])),
          costs: Object.fromEntries(
            edited
              .filter((r) => costs[r.itemId] !== undefined)
              .map((r) => [r.itemId, costs[r.itemId]])
          ),
          baselines: Object.fromEntries(edited.map((r) => [r.itemId, r.openingQuantity])),
          asOfDate,
        };
        localStorage.setItem(draftKey, JSON.stringify(draft));
        setIsDraftDirty(true);
      } catch {
        // localStorage full or unavailable — silently skip
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [quantities, costs, asOfDate, draftKey, rows]);

  // Is the entered opening qty for this row below the already-sold floor?
  const isBelowFloor = useCallback(
    (row: OpeningStockRow): boolean => {
      const raw = quantities[row.itemId];
      if (raw === undefined || raw === '') return false;
      const qty = parseFloat(raw);
      if (Number.isNaN(qty)) return false;
      return qty < row.openingSoldQuantity - 1e-6;
    },
    [quantities]
  );

  // buildItems reads the full rows list (not filteredRows). With set/replace
  // semantics we submit only rows whose entered qty or cost DIFFERS from the
  // current opening value, and never rows below the already-sold floor.
  const buildItems = useCallback((): OpeningStockItemInput[] => {
    return rows
      .map((row) => {
        const qtyStr = quantities[row.itemId];
        const costStr = costs[row.itemId];
        const qty = qtyStr === undefined || qtyStr === '' ? NaN : parseFloat(qtyStr);
        const cost = costStr === undefined || costStr === '' ? 0 : parseFloat(costStr);
        return { row, qty, cost };
      })
      .filter(({ row, qty, cost }) => {
        if (Number.isNaN(qty)) return false; // blank = not set → skip
        if (qty < row.openingSoldQuantity - 1e-6) return false; // below floor → skip
        const qtyChanged = Math.abs(qty - row.openingQuantity) > 1e-6;
        const costChanged = Math.abs(cost - row.openingUnitCost) > 1e-6;
        return qtyChanged || costChanged;
      })
      .map(({ row, qty, cost }) => ({
        itemId: row.itemId,
        quantity: qty,
        unitCost: cost,
      }));
  }, [rows, quantities, costs]);

  // Set synchronously, unlike mutation.isPending (which only disables the
  // button after a re-render): a double-click or double-tap used to send two
  // saves a fraction of a second apart.
  const savingRef = useRef(false);

  const handleSave = useCallback(() => {
    if (savingRef.current) return;
    const items = buildItems();
    if (items.length === 0) return;

    const hasExisting = items.some((item) => {
      const row = rows.find((r) => r.itemId === item.itemId);
      return row?.hasOpeningEntry;
    });

    if (hasExisting) {
      setShowConfirm(true);
    } else {
      doSave(items);
    }
  }, [buildItems, rows]);

  const doSave = useCallback(
    (items: OpeningStockItemInput[]) => {
      if (savingRef.current) return;
      savingRef.current = true;
      mutation.mutate(
        { asOfDate, items },
        {
          onSettled: () => {
            savingRef.current = false;
          },
          onSuccess: () => {
            toast({ title: t('saved') });
            // Clear only the submitted items' local overrides. The refetched
            // rows (with updated opening values) trigger the pre-fill effect,
            // which re-seeds exactly these cleared keys from the fresh data.
            // Untouched rows keep their pre-filled values, so only the edited
            // rows briefly refresh instead of the whole table blanking.
            const submittedIds = new Set(items.map((i) => i.itemId));
            setQuantities((prev) => {
              const next = { ...prev };
              submittedIds.forEach((id) => delete next[id]);
              return next;
            });
            setCosts((prev) => {
              const next = { ...prev };
              submittedIds.forEach((id) => delete next[id]);
              return next;
            });
            if (draftKey) {
              try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
            }
            setIsDraftDirty(false);
          },
          onError: () => {
            toast({ title: t('saveError'), variant: 'destructive' });
          },
        }
      );
    },
    [mutation, asOfDate, t, toast]
  );

  const handleDiscardDraft = useCallback(() => {
    if (draftKey) {
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    }
    setQuantities({});
    setCosts({});
    setAsOfDate(new Date().toISOString().slice(0, 10));
    setIsDraftDirty(false);
  }, [draftKey]);

  // After quick-creating an item, reload rows and highlight the new item in the search box
  const handleItemCreated = useCallback(
    (item: ItemWithRelations) => {
      if (warehouseId) {
        queryClient.invalidateQueries({ queryKey: openingStockKeys.rows(warehouseId) });
      }
      setSearch(item.name);
      setQuickAddOpen(false);
    },
    [warehouseId, queryClient]
  );

  const warehouses = warehousesQuery.data?.data ?? [];
  const submittableItems = buildItems();
  const hasFloorError = rows.some((row) => isBelowFloor(row));

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-center gap-3">
        <PackagePlus className="w-6 h-6 text-primary" />
        <div>
          <h1 className="text-2xl font-bold">{t('title')}</h1>
          <p className="text-muted-foreground text-sm">{t('description')}</p>
        </div>
      </div>

      {/* Filters */}
      <Card>
        <CardContent className="pt-6">
          <div className="flex flex-wrap gap-4 items-end">
            <div className="space-y-1 min-w-[220px]">
              <Label>{t('selectWarehouse')}</Label>
              <Select value={warehouseId} onValueChange={handleWarehouseChange}>
                <SelectTrigger>
                  <SelectValue placeholder={t('selectWarehouse')} />
                </SelectTrigger>
                <SelectContent>
                  {warehouses.map((w) => (
                    <SelectItem key={w.id} value={w.id}>
                      {w.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label>{t('asOfDate')}</Label>
              <Input
                type="date"
                value={asOfDate}
                onChange={(e) => setAsOfDate(e.target.value)}
                className="w-[180px]"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Items table */}
      {warehouseId && (
        <Card>
          <CardHeader>
            <div className="flex items-start justify-between gap-4">
              <div>
                <CardTitle>{t('title')}</CardTitle>
                {rows.length > 0 && (
                  <CardDescription className="mt-1">
                    {t('totalItems', { count: rows.length })}
                  </CardDescription>
                )}
              </div>

              {/* Search + Quick-add */}
              {rows.length > 0 && (
                <div className="flex items-center gap-2 flex-shrink-0">
                  <div className="relative">
                    <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder={t('searchItems')}
                      className="ps-8 pe-8 w-[220px] h-9"
                    />
                    {search && (
                      <button
                        onClick={() => setSearch('')}
                        className="absolute end-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        aria-label="Clear search"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  <Button
                    variant={costZeroOnly ? 'default' : 'outline'}
                    size="sm"
                    className="h-9"
                    onClick={() => setCostZeroOnly((v) => !v)}
                    aria-pressed={costZeroOnly}
                  >
                    {t('filterCostZero')}
                  </Button>
                  <Button
                    variant={qtyNotEnteredOnly ? 'default' : 'outline'}
                    size="sm"
                    className="h-9"
                    onClick={() => setQtyNotEnteredOnly((v) => !v)}
                    aria-pressed={qtyNotEnteredOnly}
                  >
                    {t('filterNoQty')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-9 gap-1"
                    onClick={() => setQuickAddOpen(true)}
                  >
                    <Plus className="w-4 h-4" />
                    {t('addItem')}
                  </Button>
                </div>
              )}
            </div>
          </CardHeader>
          <CardContent>
            {/* Draft restored banner */}
            {isDraftDirty && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/30 px-4 py-2.5 mb-4 text-sm">
                <div className="flex items-center gap-2 text-amber-800 dark:text-amber-300">
                  <Save className="w-4 h-4 flex-shrink-0" />
                  <span>{t('draftRestoredNotice')}</span>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-amber-700 hover:text-amber-900 dark:text-amber-400 h-7 px-2 flex-shrink-0"
                  onClick={handleDiscardDraft}
                >
                  {t('discardDraft')}
                </Button>
              </div>
            )}

            {rowsQuery.isLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
              </div>
            ) : rows.length === 0 ? (
              <p className="text-muted-foreground py-8 text-center">{t('noItems')}</p>
            ) : filteredRows.length === 0 ? (
              <p className="text-muted-foreground py-8 text-center">
                {search.trim()
                  ? t('noResults', { query: search })
                  : t('noFilterResults')}
              </p>
            ) : (
              <>
                <div className="rounded-md border overflow-auto max-h-[calc(100vh-18rem)]">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="sticky top-0 bg-background z-10">{t('itemName')}</TableHead>
                        <TableHead className="sticky top-0 bg-background z-10">{t('sku')}</TableHead>
                        <TableHead className="sticky top-0 bg-background z-10">{t('unit')}</TableHead>
                        <TableHead className="sticky top-0 bg-background z-10 text-end">{t('currentQty')}</TableHead>
                        <TableHead className="sticky top-0 bg-background z-10 w-32">{t('quantity')}</TableHead>
                        <TableHead className="sticky top-0 bg-background z-10 w-36">{t('unitCost')}</TableHead>
                        <TableHead className="sticky top-0 bg-background z-10"></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredRows.map((row) => (
                        <TableRow key={row.itemId}>
                          <TableCell className="font-medium">{row.itemName}</TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {row.sku ?? '—'}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {row.unitOfMeasure}
                          </TableCell>
                          <TableCell className="text-end tabular-nums">
                            {row.currentQuantity}
                          </TableCell>
                          <TableCell>
                            <Input
                              type="number"
                              min={row.openingSoldQuantity || 0}
                              step="0.001"
                              placeholder="0"
                              value={quantities[row.itemId] ?? ''}
                              onChange={(e) =>
                                setQuantities((prev) => ({
                                  ...prev,
                                  [row.itemId]: e.target.value,
                                }))
                              }
                              className={`h-8 text-sm ${isBelowFloor(row) ? 'border-red-500 focus-visible:ring-red-500' : ''}`}
                            />
                            {isBelowFloor(row) ? (
                              <p className="text-xs text-red-600 mt-1">
                                {t('belowSoldError', { count: row.openingSoldQuantity })}
                              </p>
                            ) : row.openingSoldQuantity > 0 ? (
                              <p className="text-xs text-muted-foreground mt-1">
                                {t('soldFromOpening', { count: row.openingSoldQuantity })}
                              </p>
                            ) : null}
                          </TableCell>
                          <TableCell>
                            <Input
                              type="number"
                              min="0"
                              step="0.0001"
                              placeholder="0"
                              value={costs[row.itemId] ?? ''}
                              onChange={(e) =>
                                setCosts((prev) => ({
                                  ...prev,
                                  [row.itemId]: e.target.value,
                                }))
                              }
                              className="h-8 text-sm"
                            />
                          </TableCell>
                          <TableCell>
                            {row.hasOpeningEntry && (
                              <Badge variant="outline" className="gap-1 text-amber-600 border-amber-300 bg-amber-50 whitespace-nowrap">
                                <AlertCircle className="w-3 h-3" />
                                {t('alreadyEntered')}
                              </Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                <div className="sticky bottom-0 z-10 bg-background border-t -mx-6 -mb-6 px-6 py-3 flex items-center justify-between rounded-b-lg mt-0">
                  <span className="text-sm text-muted-foreground">
                    {submittableItems.length > 0 && t('itemsWithQty', { count: submittableItems.length })}
                  </span>
                  <Button
                    onClick={handleSave}
                    disabled={submittableItems.length === 0 || hasFloorError || mutation.isPending}
                  >
                    {mutation.isPending ? (
                      <>
                        <Loader2 className="w-4 h-4 me-2 animate-spin" />
                        {t('saving')}
                      </>
                    ) : (
                      t('save')
                    )}
                  </Button>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {/* Confirmation dialog for items with existing opening entries */}
      <AlertDialog open={showConfirm} onOpenChange={setShowConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('confirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('confirmDescription')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('confirmCancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setShowConfirm(false);
                doSave(buildItems());
              }}
            >
              {t('confirmProceed')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Quick-add item modal */}
      <ItemQuickModal
        open={quickAddOpen}
        onOpenChange={setQuickAddOpen}
        mode="create"
        onSaved={handleItemCreated}
      />
    </div>
  );
}
