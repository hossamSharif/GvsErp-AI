'use client';

/**
 * Mobile Filter Sheet
 *
 * "Filters" button (with an active-filter count) that opens a bottom sheet
 * holding the page's existing filter controls. Filters apply live, exactly as
 * on desktop; "Done" just closes the sheet.
 */

import React, { useState } from 'react';
import { useTranslations } from 'next-intl';
import { SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';

interface MobileFilterSheetProps {
  activeCount: number;
  onClear?: () => void;
  children: React.ReactNode;
}

export function MobileFilterSheet({ activeCount, onClear, children }: MobileFilterSheetProps) {
  const t = useTranslations('common.mobile');
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="h-10 shrink-0"
        onClick={() => setOpen(true)}
      >
        <SlidersHorizontal className="me-2 h-4 w-4" />
        {t('filters')}
        {activeCount > 0 && (
          <span className="ms-2 flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-primary px-1 text-xs text-primary-foreground">
            {activeCount}
          </span>
        )}
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="bottom" onOpenAutoFocus={(e) => e.preventDefault()}>
          <SheetTitle>{t('filters')}</SheetTitle>
          <SheetDescription className="sr-only">{t('filters')}</SheetDescription>
          <div className="-mx-4 flex-1 space-y-3 overflow-y-auto px-4 [&>*]:w-full">{children}</div>
          <div className="flex gap-2">
            {onClear && (
              <Button
                type="button"
                variant="outline"
                className="h-11 flex-1"
                disabled={activeCount === 0}
                onClick={onClear}
              >
                {t('clear')}
              </Button>
            )}
            <Button type="button" className="h-11 flex-1" onClick={() => setOpen(false)}>
              {t('done')}
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

export default MobileFilterSheet;
