'use client';

/**
 * Mobile List
 *
 * Accordion-card replacement for list tables on phones. Collapsed, a card
 * shows the row summary and a ⋯ button (all actions in a bottom sheet).
 * Expanded, it adds detail rows and the page's primary actions as large
 * buttons, plus "More" for the rest. One card is open at a time.
 */

import React, { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { RowActionSheet, type RowAction } from '@/components/mobile/row-action-sheet';

export interface MobileDetail {
  label: string;
  value: React.ReactNode;
}

export interface MobileListProps<T> {
  items: T[];
  getKey: (item: T) => string;
  /** Card face: usually title/subtitle on the start, amount/badge on the end. */
  renderSummary: (item: T) => React.ReactNode;
  /** Label/value rows shown when the card is expanded. */
  getDetails?: (item: T) => MobileDetail[];
  /** Every action for the row (also listed in the ⋯ sheet). */
  getActions?: (item: T) => RowAction[];
  /** Action ids shown as buttons inside the expanded card, in this order. */
  primaryActionIds?: string[];
  /** Title for the action sheet. */
  getTitle?: (item: T) => string;
  loading?: boolean;
  emptyMessage?: string;
  className?: string;
}

function ActionButton({ action }: { action: RowAction }) {
  const Icon = action.icon;
  const content = (
    <>
      {Icon && <Icon className="h-4 w-4 shrink-0" />}
      <span className="line-clamp-2 max-w-full whitespace-normal text-center text-xs leading-tight">{action.label}</span>
    </>
  );
  const className = cn('h-auto min-h-[56px] min-w-0 flex-1 flex-col gap-1 whitespace-normal px-1 py-2', action.destructive && 'text-destructive');
  if (action.href && !action.disabled) {
    return (
      <Button asChild variant="outline" className={className}>
        <Link href={action.href}>{content}</Link>
      </Button>
    );
  }
  return (
    <Button
      type="button"
      variant="outline"
      className={className}
      disabled={action.disabled}
      onClick={action.onSelect}
    >
      {content}
    </Button>
  );
}

export function MobileList<T>({
  items,
  getKey,
  renderSummary,
  getDetails,
  getActions,
  primaryActionIds = [],
  getTitle,
  loading,
  emptyMessage,
  className,
}: MobileListProps<T>) {
  const t = useTranslations('common.mobile');
  const tCommon = useTranslations('common');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [sheetItem, setSheetItem] = useState<T | null>(null);

  if (loading && items.length === 0) {
    return (
      <div className={cn('space-y-2', className)}>
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-20 animate-pulse rounded-lg border bg-muted/40" />
        ))}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div
        className={cn(
          'rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground',
          className
        )}
      >
        {emptyMessage ?? tCommon('noResults')}
      </div>
    );
  }

  const sheetActions = sheetItem && getActions ? getActions(sheetItem) : [];

  return (
    <div className={cn('space-y-2', className)}>
      {items.map((item) => {
        const key = getKey(item);
        const expanded = expandedKey === key;
        const actions = getActions ? getActions(item).filter((a) => !a.hidden) : [];
        const primary = primaryActionIds
          .map((id) => actions.find((a) => a.id === id))
          .filter((a): a is RowAction => !!a);
        const hasMore = actions.length > primary.length;
        const details = expanded && getDetails ? getDetails(item) : [];

        return (
          <div
            key={key}
            className={cn('rounded-lg border bg-card transition-shadow', expanded && 'shadow-sm')}
          >
            <div className="flex items-stretch">
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpandedKey(expanded ? null : key)}
                className="flex min-w-0 flex-1 items-center gap-2 p-3 text-start"
              >
                <div className="min-w-0 flex-1">{renderSummary(item)}</div>
                <ChevronDown
                  className={cn(
                    'h-4 w-4 shrink-0 text-muted-foreground transition-transform',
                    expanded && 'rotate-180'
                  )}
                />
              </button>
              {actions.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSheetItem(item)}
                  className="flex w-11 shrink-0 items-center justify-center border-s text-muted-foreground hover:bg-muted"
                  aria-label={t('moreActions')}
                >
                  <MoreHorizontal className="h-5 w-5" />
                </button>
              )}
            </div>

            {expanded && (details.length > 0 || actions.length > 0) && (
              <div className="space-y-3 border-t p-3">
                {details.length > 0 && (
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                    {details.map((d) => (
                      <div key={d.label} className="min-w-0">
                        <dt className="text-xs text-muted-foreground">{d.label}</dt>
                        <dd className="truncate">{d.value ?? '—'}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                {(primary.length > 0 || hasMore) && (
                  <div className="flex gap-2">
                    {primary.map((action) => (
                      <ActionButton key={action.id} action={action} />
                    ))}
                    {hasMore && (
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="h-auto min-h-[56px] w-12 shrink-0 self-stretch"
                        onClick={() => setSheetItem(item)}
                        aria-label={t('moreActions')}
                      >
                        <MoreHorizontal className="h-5 w-5" />
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}

      <RowActionSheet
        open={sheetItem !== null}
        onOpenChange={(open) => !open && setSheetItem(null)}
        title={sheetItem && getTitle ? getTitle(sheetItem) : t('actions')}
        actions={sheetActions}
      />
    </div>
  );
}

export default MobileList;
