'use client';

import React from 'react';
import { useTranslations } from 'next-intl';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface MobilePagerProps {
  /** 1-based current page. */
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  /** Optional "x–y of z" text shown above the buttons. */
  summary?: React.ReactNode;
}

/** Compact ‹ page X of Y › pager with touch-sized buttons. */
export function MobilePager({ page, totalPages, onPageChange, summary }: MobilePagerProps) {
  const t = useTranslations('common.mobile');
  const pages = Math.max(1, totalPages);
  return (
    <div className="space-y-1">
      {summary && <p className="text-center text-xs text-muted-foreground">{summary}</p>}
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="h-11 w-11"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          aria-label={t('previousPage')}
        >
          <ChevronLeft className="h-5 w-5 rtl:rotate-180" />
        </Button>
        <span className="text-sm tabular-nums">{t('pageOf', { page, total: pages })}</span>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="h-11 w-11"
          disabled={page >= pages}
          onClick={() => onPageChange(page + 1)}
          aria-label={t('nextPage')}
        >
          <ChevronRight className="h-5 w-5 rtl:rotate-180" />
        </Button>
      </div>
    </div>
  );
}

export default MobilePager;
