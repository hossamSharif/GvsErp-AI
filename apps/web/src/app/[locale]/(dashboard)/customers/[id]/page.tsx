'use client';

/**
 * Customer Detail Page
 *
 * Page for viewing customer details with:
 * - Customer information
 * - Current balance
 * - Transaction history (invoices and payments)
 * - Quick actions (edit, record payment)
 */

import { useState, useCallback, useMemo } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useTranslations, useLocale } from 'next-intl';
import { ColumnDef } from '@tanstack/react-table';
import { useParty, usePartyStatement, useRecalculateBalance } from '@/hooks/use-parties';
import { EntityAuditTrail } from '@/components/audit/entity-audit-trail';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Separator } from '@/components/ui/separator';
import { DataTable } from '@/components/tables/data-table';
import {
  StatementDateRange,
  type StatementRange,
  type StatementRangePreset,
} from '@/components/parties/statement-date-range';
import { useToast } from '@/components/ui/use-toast';
import { cn } from '@/lib/utils';
import type { PartyTransaction } from '@erp/shared';
import Link from 'next/link';
import {
  ArrowLeft,
  Mail,
  Phone,
  MapPin,
  FileText,
  DollarSign,
  RefreshCw,
  Pencil,
  Receipt,
  TrendingUp,
  TrendingDown,
  BookOpen,
} from 'lucide-react';

/**
 * Synthetic first ledger row carrying the balance the window opens at. Real
 * opening-balance rows share its `type`, so anything that needs to tell them
 * apart matches on this id.
 */
const BROUGHT_FORWARD_ID = '__brought_forward__';

export default function CustomerDetailPage() {
  const router = useRouter();
  const params = useParams();
  const locale = params.locale as string;
  const intlLocale = useLocale();
  const customerId = params.id as string;
  const { toast } = useToast();
  const t = useTranslations('parties');
  const tCommon = useTranslations('common');

  // Statement period. All time by default so the ledger's closing balance ties
  // to the balance card; a narrower window is opt-in via the picker.
  const [preset, setPreset] = useState<StatementRangePreset>('all');
  const [dateRange, setDateRange] = useState<StatementRange>({});

  // Fetch customer data
  const {
    data: customerData,
    isLoading: isCustomerLoading,
    error: customerError,
  } = useParty(customerId);

  // Fetch transaction statement
  const {
    data: statementData,
    isLoading: isStatementLoading,
  } = usePartyStatement({
    partyId: customerId,
    ...dateRange,
  });

  // Recalculate balance mutation
  const recalculateMutation = useRecalculateBalance({
    onSuccess: (response) => {
      toast({
        title: t('detail.balanceRecalculated'),
        description: t('detail.balanceRecalculatedDesc', {
          amount: response.data.balance.toFixed(2),
        }),
      });
    },
    onError: (error) => {
      toast({
        title: tCommon('error'),
        description: error.message || t('detail.recalcFailed'),
        variant: 'destructive',
      });
    },
  });

  // Handlers
  const handleEdit = useCallback(() => {
    router.push(`/${locale}/customers/${customerId}/edit`);
  }, [router, locale, customerId]);

  const handleRecordPayment = useCallback(() => {
    router.push(`/${locale}/payments/new?partyId=${customerId}&type=received`);
  }, [router, locale, customerId]);

  const handleRecalculateBalance = useCallback(() => {
    recalculateMutation.mutate(customerId);
  }, [recalculateMutation, customerId]);

  const handleBack = useCallback(() => {
    router.push(`/${locale}/customers`);
  }, [router, locale]);

  // Format currency (locale-aware). Falls back to zero for a missing or
  // non-finite amount: the web deploys ahead of the API, so a field the older
  // API does not return yet must not render as "NaN" across the whole card.
  const formatCurrency = useCallback(
    (amount: number | null | undefined) => {
      const value = Number(amount);
      return new Intl.NumberFormat(intlLocale === 'ar' ? 'ar-EG' : 'en-US', {
        style: 'currency',
        currency: 'USD',
      }).format(Number.isFinite(value) ? value : 0);
    },
    [intlLocale],
  );

  // Format date (locale-aware)
  const formatDate = useCallback(
    (date: string) => {
      return new Date(date).toLocaleDateString(intlLocale === 'ar' ? 'ar-EG' : 'en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    },
    [intlLocale],
  );

  // Ledger rows, led by the balance the window opens at. Without it the running
  // balance column starts mid-air and cannot be reconciled against the card.
  const ledgerRows = useMemo<PartyTransaction[]>(() => {
    const statement = statementData?.data;
    if (!statement) return [];

    return [
      {
        id: BROUGHT_FORWARD_ID,
        type: 'opening' as const,
        date: statement.dateFrom,
        reference: '',
        description: t('detail.broughtForward'),
        debit: 0,
        credit: 0,
        balance: statement.openingBalance,
      },
      ...statement.transactions,
    ];
  }, [statementData, t]);

  // Transaction table columns
  const columns = useMemo<ColumnDef<PartyTransaction>[]>(
    () => [
      {
        accessorKey: 'date',
        header: t('txnColumns.date'),
        // The brought-forward row carries the window start, which is a sentinel
        // year on an all-time statement — showing it would be noise.
        cell: ({ row }) =>
          row.original.id === BROUGHT_FORWARD_ID ? '—' : formatDate(row.original.date),
      },
      {
        accessorKey: 'type',
        header: t('txnColumns.type'),
        cell: ({ row }) =>
          row.original.id === BROUGHT_FORWARD_ID ? null : (
            <Badge
              variant={
                row.original.type === 'invoice'
                  ? 'default'
                  : row.original.type === 'opening'
                    ? 'outline'
                    : row.original.type === 'return'
                      ? 'destructive'
                      : 'secondary'
              }
            >
              {t(
                `txnTypes.${row.original.type}` as
                  | 'txnTypes.invoice'
                  | 'txnTypes.payment'
                  | 'txnTypes.return'
                  | 'txnTypes.opening'
              )}
            </Badge>
          ),
      },
      {
        accessorKey: 'reference',
        header: t('txnColumns.reference'),
        cell: ({ row }) => (
          <span className="font-mono text-sm">{row.original.reference}</span>
        ),
      },
      {
        accessorKey: 'description',
        header: t('txnColumns.description'),
        cell: ({ row }) => row.original.description || '-',
      },
      {
        accessorKey: 'debit',
        header: t('txnColumns.debit'),
        cell: ({ row }) => (
          <span className={cn('font-medium', row.original.debit > 0 && 'text-red-600')}>
            {row.original.debit > 0 ? formatCurrency(row.original.debit) : '-'}
          </span>
        ),
      },
      {
        accessorKey: 'credit',
        header: t('txnColumns.credit'),
        cell: ({ row }) => (
          <span className={cn('font-medium', row.original.credit > 0 && 'text-green-600')}>
            {row.original.credit > 0 ? formatCurrency(row.original.credit) : '-'}
          </span>
        ),
      },
      {
        accessorKey: 'balance',
        header: t('txnColumns.balance'),
        cell: ({ row }) => (
          <span className={cn('font-medium', {
            'text-red-600': row.original.balance > 0,
            'text-green-600': row.original.balance < 0,
          })}>
            {formatCurrency(row.original.balance)}
          </span>
        ),
      },
    ],
    [formatCurrency, formatDate, t]
  );

  // Loading state
  if (isCustomerLoading) {
    return (
      <div className="space-y-4 md:space-y-6 md:p-8">
        <div className="flex items-center gap-4">
          <Skeleton className="h-10 w-10" />
          <div className="space-y-2">
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-4 w-64" />
          </div>
        </div>
        <div className="grid gap-6 md:grid-cols-3">
          <Skeleton className="h-48" />
          <Skeleton className="h-48" />
          <Skeleton className="h-48" />
        </div>
        <Skeleton className="h-96" />
      </div>
    );
  }

  // Error state
  if (customerError || !customerData?.data) {
    return (
      <div className="flex flex-col items-center justify-center h-[50vh] gap-4 p-8">
        <p className="text-destructive">
          {customerError?.message || t('detail.customerNotFound')}
        </p>
        <Button onClick={handleBack}>{t('detail.backToCustomers')}</Button>
      </div>
    );
  }

  const customer = customerData.data;
  const statement = statementData?.data;
  const balance = customer.balance || 0;

  return (
    <div className="space-y-4 md:space-y-6 md:p-8">
      {/* Page Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2 sm:gap-4">
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('detail.goBack')}
            onClick={handleBack}
          >
            <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
          </Button>
          <div className="min-w-0">
            <h1 className="truncate text-xl font-bold tracking-tight sm:text-2xl">{customer.name}</h1>
            <p className="text-muted-foreground">{t('detail.customerSubtitle')}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 [&>*]:flex-1 sm:flex-nowrap sm:[&>*]:flex-none">
          {customer.ledgerAccountId && (
            <Button asChild variant="outline">
              <Link href={`/${locale}/accounting/ledger?account_id=${customer.ledgerAccountId}`}>
                <BookOpen className="mr-2 h-4 w-4 rtl:ml-2 rtl:mr-0" />
                {t('actions.viewLedger')}
              </Link>
            </Button>
          )}
          <Button variant="outline" onClick={handleEdit}>
            <Pencil className="mr-2 h-4 w-4 rtl:ml-2 rtl:mr-0" />
            {t('actions.edit')}
          </Button>
          <Button onClick={handleRecordPayment}>
            <DollarSign className="mr-2 h-4 w-4 rtl:ml-2 rtl:mr-0" />
            {t('actions.recordPayment')}
          </Button>
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid gap-6 md:grid-cols-3">
        {/* Customer Info Card */}
        <Card>
          <CardHeader>
            <CardTitle>{t('detail.contactInformation')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {customer.email && (
              <div className="flex items-center gap-2">
                <Mail className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm">{customer.email}</span>
              </div>
            )}
            {customer.phone && (
              <div className="flex items-center gap-2">
                <Phone className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm">{customer.phone}</span>
              </div>
            )}
            {customer.address && (
              <div className="flex items-start gap-2">
                <MapPin className="h-4 w-4 text-muted-foreground mt-0.5" />
                <span className="text-sm">{customer.address}</span>
              </div>
            )}
            {customer.taxNumber && (
              <div className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm">
                  {t('detail.taxPrefix')} {customer.taxNumber}
                </span>
              </div>
            )}
            <Separator />
            <div className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">{t('columns.status')}</span>
              <Badge variant={customer.isActive ? 'default' : 'secondary'}>
                {customer.isActive ? t('status.active') : t('status.inactive')}
              </Badge>
            </div>
          </CardContent>
        </Card>

        {/* Balance Card */}
        <Card>
          <CardHeader>
            <CardTitle>{t('detail.currentBalance')}</CardTitle>
            <CardDescription>{t('detail.outstandingAmount')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center gap-2">
              {balance > 0 ? (
                <TrendingUp className="h-8 w-8 text-red-600" />
              ) : balance < 0 ? (
                <TrendingDown className="h-8 w-8 text-green-600" />
              ) : (
                <DollarSign className="h-8 w-8 text-muted-foreground" />
              )}
              <div>
                <p className={cn('text-3xl font-bold', {
                  'text-red-600': balance > 0,
                  'text-green-600': balance < 0,
                  'text-muted-foreground': balance === 0,
                })}>
                  {formatCurrency(Math.abs(balance))}
                </p>
                <p className="text-sm text-muted-foreground">
                  {balance > 0
                    ? t('detail.receivable')
                    : balance < 0
                      ? t('detail.overpaid')
                      : t('detail.settled')}
                </p>
              </div>
            </div>
            {customer.openingBalance !== 0 && customer.openingBalanceDate && (
              <p className="text-xs text-muted-foreground">
                {t('detail.openingBalanceLine', {
                  amount: formatCurrency(Math.abs(customer.openingBalance)),
                  date: formatDate(customer.openingBalanceDate),
                })}
              </p>
            )}
            {statement && Math.abs(statement.closingBalance - balance) > 0.005 && (
              <p className="text-xs text-muted-foreground">
                {t('detail.periodDiffersFromBalance')}
              </p>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={handleRecalculateBalance}
              disabled={recalculateMutation.isPending}
              className="w-full"
            >
              <RefreshCw className={cn('mr-2 h-4 w-4 rtl:ml-2 rtl:mr-0', recalculateMutation.isPending && 'animate-spin')} />
              {t('detail.recalculateBalance')}
            </Button>
          </CardContent>
        </Card>

        {/* Summary Stats Card */}
        <Card>
          <CardHeader>
            <CardTitle>{t('detail.summary')}</CardTitle>
            <CardDescription>{t('detail.transactionTotals')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {statement && (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">
                    {t('detail.broughtForward')}
                  </span>
                  <span className="font-medium">
                    {formatCurrency(statement.openingBalance)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">
                    {t('detail.invoicedInPeriod')}
                  </span>
                  <span className="font-medium">{formatCurrency(statement.totalInvoiced)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">{t('detail.paidInPeriod')}</span>
                  <span className="font-medium">{formatCurrency(statement.totalPaid)}</span>
                </div>
                {statement.totalReturns > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-muted-foreground">
                      {t('detail.returnsInPeriod')}
                    </span>
                    <span className="font-medium">{formatCurrency(statement.totalReturns)}</span>
                  </div>
                )}
                <Separator />
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">
                    {t('detail.closingBalance')}
                  </span>
                  <span className="font-medium">
                    {formatCurrency(statement.closingBalance)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">{t('detail.transactions')}</span>
                  <Badge variant="outline">{statement.transactions.length}</Badge>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">{t('detail.period')}</span>
                  <span className="text-xs text-muted-foreground">
                    {preset === 'all'
                      ? t('detail.rangeAllTime')
                      : `${formatDate(statement.dateFrom)} - ${formatDate(statement.dateTo)}`}
                  </span>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Transaction History */}
      <Card>
        <CardHeader>
          <CardTitle>{t('detail.transactionHistory')}</CardTitle>
          <CardDescription>
            {t('detail.transactionHistoryDescription')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <StatementDateRange
            preset={preset}
            range={dateRange}
            onPresetChange={setPreset}
            onRangeChange={setDateRange}
          />
          {isStatementLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : statement &&
            (statement.transactions.length > 0 || statement.openingBalance !== 0) ? (
            <DataTable
              columns={columns}
              data={ledgerRows}
              pageCount={1}
              pageIndex={0}
              pageSize={ledgerRows.length}
              onPageChange={() => {}}
              onSortingChange={() => {}}
              isLoading={false}
              mobileCard={{
                renderSummary: (row) => (
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate font-medium">
                        {row.id === BROUGHT_FORWARD_ID
                          ? row.description
                          : row.reference || row.description || '-'}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        {row.id === BROUGHT_FORWARD_ID ? '—' : formatDate(row.date)}
                        {row.id !== BROUGHT_FORWARD_ID &&
                          ` · ${t(
                            `txnTypes.${row.type}` as
                              | 'txnTypes.invoice'
                              | 'txnTypes.payment'
                              | 'txnTypes.return'
                              | 'txnTypes.opening'
                          )}`}
                      </p>
                    </div>
                    <div className="shrink-0 text-end">
                      {row.debit > 0 && (
                        <p className="text-sm font-semibold tabular-nums text-red-600">
                          +{formatCurrency(row.debit)}
                        </p>
                      )}
                      {row.credit > 0 && (
                        <p className="text-sm font-semibold tabular-nums text-green-600">
                          −{formatCurrency(row.credit)}
                        </p>
                      )}
                      <p
                        className={cn('text-xs tabular-nums', {
                          'text-red-600': row.balance > 0,
                          'text-green-600': row.balance < 0,
                          'text-muted-foreground': row.balance === 0,
                        })}
                      >
                        {formatCurrency(row.balance)}
                      </p>
                    </div>
                  </div>
                ),
                getDetails: (row) => [
                  { label: t('txnColumns.reference'), value: row.reference || '-' },
                  { label: t('txnColumns.description'), value: row.description || '-' },
                  {
                    label: t('txnColumns.debit'),
                    value: row.debit > 0 ? formatCurrency(row.debit) : '-',
                  },
                  {
                    label: t('txnColumns.credit'),
                    value: row.credit > 0 ? formatCurrency(row.credit) : '-',
                  },
                  { label: t('txnColumns.balance'), value: formatCurrency(row.balance) },
                ],
              }}
            />
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Receipt className="h-12 w-12 text-muted-foreground mb-4" />
              <p className="text-muted-foreground">{t('detail.noTransactions')}</p>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Notes Section */}
      {customer.notes && (
        <Card>
          <CardHeader>
            <CardTitle>{t('detail.notes')}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground whitespace-pre-wrap">
              {customer.notes}
            </p>
          </CardContent>
        </Card>
      )}

      {/* Phase 8: per-entity audit trail */}
      <EntityAuditTrail entityType="party" entityId={customerId} />

      {customer.ledgerAccountId && (
        <EntityAuditTrail
          entityType="account"
          entityId={customer.ledgerAccountId}
        />
      )}
    </div>
  );
}
