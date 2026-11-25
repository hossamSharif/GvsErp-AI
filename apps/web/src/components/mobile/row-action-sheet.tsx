'use client';

/**
 * Row Action Sheet
 *
 * Bottom sheet listing every action for one list row on mobile. Pages build
 * their actions once as `RowAction[]` and hand them to MobileList, which opens
 * this sheet from a card's ⋯ / "More" button. Destructive actions render last,
 * in red, after a separator; `group` collects nested actions (e.g. print
 * templates) under a small heading.
 */

import React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';

export interface RowAction {
  id: string;
  label: string;
  icon?: LucideIcon;
  /** Navigate on select (rendered as a Link). */
  href?: string;
  onSelect?: () => void;
  destructive?: boolean;
  disabled?: boolean;
  hidden?: boolean;
  /** Optional group heading (e.g. "Print template"); grouped actions render together. */
  group?: string;
}

interface RowActionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  actions: RowAction[];
}

export function RowActionSheet({ open, onOpenChange, title, actions }: RowActionSheetProps) {
  const t = useTranslations('common.mobile');
  const visible = actions.filter((a) => !a.hidden);
  const regular = visible.filter((a) => !a.destructive && !a.group);
  const groups = Array.from(new Set(visible.filter((a) => a.group && !a.destructive).map((a) => a.group!)));
  const destructive = visible.filter((a) => a.destructive);

  const renderAction = (action: RowAction) => {
    const Icon = action.icon;
    const className = cn(
      'flex min-h-[48px] w-full items-center gap-3 rounded-md px-3 text-start text-base transition-colors hover:bg-muted active:bg-muted disabled:pointer-events-none disabled:opacity-50',
      action.destructive && 'text-destructive'
    );
    const content = (
      <>
        {Icon && <Icon className="h-5 w-5 shrink-0" />}
        <span className="min-w-0 flex-1 truncate">{action.label}</span>
      </>
    );
    if (action.href && !action.disabled) {
      return (
        <Link key={action.id} href={action.href} className={className} onClick={() => onOpenChange(false)}>
          {content}
        </Link>
      );
    }
    return (
      <button
        key={action.id}
        type="button"
        disabled={action.disabled}
        className={className}
        onClick={() => {
          onOpenChange(false);
          action.onSelect?.();
        }}
      >
        {content}
      </button>
    );
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" onOpenAutoFocus={(e) => e.preventDefault()} className="gap-2">
        <SheetTitle className="truncate pe-8 text-base">{title}</SheetTitle>
        <SheetDescription className="sr-only">{t('actions')}</SheetDescription>
        <div className="-mx-2 flex-1 space-y-1 overflow-y-auto">
          {regular.map(renderAction)}
          {groups.map((group) => (
            <div key={group} className="border-t pt-1">
              <p className="px-3 py-1 text-xs font-medium text-muted-foreground">{group}</p>
              {visible.filter((a) => a.group === group && !a.destructive).map(renderAction)}
            </div>
          ))}
          {destructive.length > 0 && (
            <div className="border-t pt-1">{destructive.map(renderAction)}</div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export default RowActionSheet;
