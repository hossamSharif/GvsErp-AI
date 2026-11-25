'use client';

/**
 * Sales List Page
 *
 * Displays all sales invoices with filtering, sorting, and pagination.
 */

import React, { useState, useMemo, useCallback } from 'react';
import Link from 'next/link';
import { useRouter, useParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  Plus,
  Search,
  Filter,
  MoreHorizontal,
  Eye,
  Edit,
  Undo2,
  FileText,
  CheckCircle,
  Clock,
  XCircle,
  RotateCcw,
  Trash2,
  User,
  X,
  Settings2,
  Printer,
  Download,
  MessageCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { PaymentFlowSettingsDialog } from '@/components/dialogs/payment-flow-settings-dialog';
import { LinkedPaymentsDialog } from '@/components/dialogs/linked-payments-dialog';
import { useToast } from '@/hooks/use-toast';
import { useIsMobile } from '@/hooks/use-media-query';
import { MobileList } from '@/components/mobile/mobile-list';
import { MobileFilterSheet } from '@/components/mobile/mobile-filter-sheet';
import { MobilePager } from '@/components/mobile/mobile-pager';
import type { RowAction } from '@/components/mobile/row-action-sheet';
import {
  InvoiceListPrinter,
  type InvoicePrintRequest,
} from '@/components/reports/invoice-list-printer';
import { InvoiceListSharer } from '@/components/reports/invoice-list-sharer';
import type { InvoicePrintTemplate } from '@/lib/print-template';
import { useInvoices, usePrefetchInvoice, useDeleteInvoice } from '@/hooks/use-invoices';
import { useUsers } from '@/hooks/use-users';
import { ApiClientError } from '@/lib/api-client';
import type {
  InvoiceStatus,
  InvoiceQueryParams,
  InvoiceWithParty,
  LinkedPaymentsMeta,
} from '@erp/shared';

/**
 * Linked payments returned with an INVOICE_HAS_PAYMENTS error, plus the invoice
 * they belong to — drives the cascade-delete confirmation dialog.
 */
type PaymentsPrompt = LinkedPaymentsMeta & { invoiceId: string };

// =============================================================================
// CONSTANTS
// =============================================================================

const STATUS_ICONS: Record<InvoiceStatus, { icon: React.ElementType; variant: 'default' | 'secondary' | 'destructive' | 'outline' }> = {
  draft: { icon: Clock, variant: 'secondary' },
  final: { icon: CheckCircle, variant: 'default' },
  returned: { icon: RotateCcw, variant: 'outline' },
  canceled: { icon: XCircle, variant: 'destructive' },
};

// =============================================================================
// COMPONENT
// =============================================================================

export default function SalesListPage() {
  const router = useRouter();
  const { locale } = useParams();
  const prefetchInvoice = usePrefetchInvoice();
  const { toast } = useToast();
  const t = useTranslations('sales.list');
  const tStatus = useTranslations('sales.status');
  const tActions = useTranslations('sales.actions');
  const tPrint = useTranslations('invoice.printMenu');
  const tShare = useTranslations('invoice.share');

  // Print / export straight from a row's actions menu
  const [printRequest, setPrintRequest] = useState<InvoicePrintRequest | null>(null);
  const requestPrint = (id: string, template?: InvoicePrintTemplate) =>
    setPrintRequest({ id, template, nonce: Date.now() });
  const clearPrintRequest = useCallback(() => setPrintRequest(null), []);
  const [shareInvoiceId, setShareInvoiceId] = useState<string | null>(null);
  const clearShareInvoice = useCallback(() => setShareInvoiceId(null), []);
  const tDetail = useTranslations('sales.detail');
  const tFlow = useTranslations('paymentFlow');

  // Payment-workflow settings dialog
  const [flowSettingsOpen, setFlowSettingsOpen] = useState(false);

  // Filter state
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<InvoiceStatus | 'all'>('all');
  const [userFilter, setUserFilter] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);

  // Users for the "created by" filter + resolving creator names in the table.
  // Degrades gracefully offline (the /users list is network-only).
  const { data: usersData } = useUsers({ limit: 100, includeInactive: true });
  const users = usersData?.data ?? [];
  const usersById = useMemo(
    () => new Map(users.map((u) => [u.id, u.full_name || u.email])),
    [users]
  );
  const hasActiveFilters =
    statusFilter !== 'all' || userFilter !== 'all' || dateFrom !== '' || dateTo !== '';
  const clearFilters = () => {
    setStatusFilter('all');
    setUserFilter('all');
    setDateFrom('');
    setDateTo('');
    setPage(1);
  };

  // Delete dialog state
  const [invoiceToDelete, setInvoiceToDelete] = useState<InvoiceWithParty | null>(null);
  // Second-step confirmation: linked payments to also delete (cascade).
  const [paymentsPrompt, setPaymentsPrompt] = useState<PaymentsPrompt | null>(null);
  const deleteInvoice = useDeleteInvoice();

  const handleDeleteConfirm = async (
    target?: { id: string; deletePayments?: boolean }
  ) => {
    const id = target?.id ?? invoiceToDelete?.id;
    if (!id) return;
    try {
      await deleteInvoice.mutateAsync(
        target?.deletePayments ? { id, deletePayments: true } : id
      );
      toast({
        title: tDetail('toasts.deleted'),
        description: tDetail('toasts.deletedDescription'),
      });
      setInvoiceToDelete(null);
      setPaymentsPrompt(null);
    } catch (error) {
      // Linked-payment block: offer a cascade delete unless a payment is shared
      // across other invoices (which we won't auto-delete).
      if (
        error instanceof ApiClientError &&
        error.code === 'INVOICE_HAS_PAYMENTS' &&
        error.meta
      ) {
        const meta = error.meta as unknown as Omit<PaymentsPrompt, 'invoiceId'>;
        setInvoiceToDelete(null);
        if (meta.hasSharedPayments) {
          setPaymentsPrompt(null);
          toast({
            variant: 'destructive',
            title: tDetail('toasts.blockedBySharedPayment'),
            description: error.message,
          });
          return;
        }
        setPaymentsPrompt({ ...meta, invoiceId: id });
        return;
      }

      const message = error instanceof Error ? error.message : tDetail('toasts.deleteFailed');
      const lower = message.toLowerCase();
      const isShared =
        error instanceof ApiClientError && error.code === 'INVOICE_HAS_SHARED_PAYMENTS';
      const title =
        isShared ? tDetail('toasts.blockedBySharedPayment')
        : lower.includes('payment') ? tDetail('toasts.blockedByPayments')
        : lower.includes('return') ? tDetail('toasts.blockedByReturn')
        : tDetail('toasts.deleteFailed');
      toast({
        variant: 'destructive',
        title,
        description: message,
      });
    }
  };

  // Build query params
  const queryParams: InvoiceQueryParams = useMemo(() => ({
    type: 'sale',
    search: searchQuery || undefined,
    status: statusFilter !== 'all' ? statusFilter : undefined,
    createdBy: userFilter !== 'all' ? userFilter : undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    page,
    limit: 20,
    sortBy: 'createdAt',
    sortDir: 'desc',
  }), [searchQuery, statusFilter, userFilter, dateFrom, dateTo, page]);

  // Fetch invoices
  const { data, isLoading, error, refetch } = useInvoices(queryParams);

  const invoices = data?.data || [];
  const meta = data?.meta;

  // Handle row click
  const handleRowClick = (invoiceId: string) => {
    router.push(`/${locale}/sales/${invoiceId}`);
  };

  // Handle row hover (prefetch)
  const handleRowHover = (invoiceId: string) => {
    prefetchInvoice(invoiceId);
  };

  const isMobile = useIsMobile();
  const activeFilterCount =
    (statusFilter !== 'all' ? 1 : 0) +
    (userFilter !== 'all' ? 1 : 0) +
    (dateFrom ? 1 : 0) +
    (dateTo ? 1 : 0);

  // Status / user / date filters — inline on desktop, in a bottom sheet on mobile.
  const filterControls = (
    <>
    <Select
      value={statusFilter}
      onValueChange={(value) => {
        setStatusFilter(value as InvoiceStatus | 'all');
        setPage(1);
      }}
    >
      <SelectTrigger className="w-full sm:w-[160px]">
        <Filter className="h-4 w-4 mr-2" />
        <SelectValue placeholder={t('filterPlaceholder')} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{tStatus('all')}</SelectItem>
        <SelectItem value="draft">{tStatus('draft')}</SelectItem>
        <SelectItem value="final">{tStatus('final')}</SelectItem>
        <SelectItem value="returned">{tStatus('returned')}</SelectItem>
        <SelectItem value="canceled">{tStatus('canceled')}</SelectItem>
      </SelectContent>
    </Select>

    {/* Filter by the user who created the invoice */}
    <Select
      value={userFilter}
      onValueChange={(value) => {
        setUserFilter(value);
        setPage(1);
      }}
    >
      <SelectTrigger className="w-full sm:w-[180px]">
        <User className="h-4 w-4 mr-2" />
        <SelectValue placeholder={t('filters.userPlaceholder')} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{t('filters.allUsers')}</SelectItem>
        {users.map((u) => (
          <SelectItem key={u.id} value={u.id}>
            {u.full_name || u.email}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>

    {/* Filter by date range (invoice creation date) */}
    <div className="flex items-center gap-2">
      <Input
        type="date"
        aria-label={t('filters.dateFrom')}
        value={dateFrom}
        max={dateTo || undefined}
        onChange={(e) => {
          setDateFrom(e.target.value);
          setPage(1);
        }}
        className="w-full sm:w-[150px]"
      />
      <span className="text-muted-foreground text-sm">–</span>
      <Input
        type="date"
        aria-label={t('filters.dateTo')}
        value={dateTo}
        min={dateFrom || undefined}
        onChange={(e) => {
          setDateTo(e.target.value);
          setPage(1);
        }}
        className="w-full sm:w-[150px]"
      />
    </div>
    </>
  );

  // Row actions for the mobile card list — mirror the desktop row menu.
  const getRowActions = (invoice: InvoiceWithParty): RowAction[] => [
    { id: 'view', label: tActions('view'), icon: Eye, href: `/${locale}/sales/${invoice.id}` },
    {
      id: 'edit',
      label: tActions('edit'),
      icon: Edit,
      href: `/${locale}/sales/${invoice.id}/edit`,
      hidden: !(invoice.status === 'draft' || invoice.status === 'final'),
    },
    { id: 'share', label: tShare('menuItem'), icon: MessageCircle, onSelect: () => setShareInvoiceId(invoice.id) },
    {
      id: 'return',
      label: tActions('createReturn'),
      icon: Undo2,
      href: `/${locale}/sales/${invoice.id}?return=true`,
      hidden: invoice.status !== 'final',
    },
    { id: 'print', label: tActions('print'), icon: Printer, onSelect: () => requestPrint(invoice.id) },
    { id: 'pdf', label: tActions('exportPdf'), icon: Download, onSelect: () => requestPrint(invoice.id) },
    {
      id: 'tpl-standard',
      label: tPrint('templateStandard'),
      icon: FileText,
      group: tPrint('printWithTemplate'),
      onSelect: () => requestPrint(invoice.id, 'standard'),
    },
    {
      id: 'tpl-statement',
      label: tPrint('templateStatement'),
      icon: FileText,
      group: tPrint('printWithTemplate'),
      onSelect: () => requestPrint(invoice.id, 'statement'),
    },
    {
      id: 'delete',
      label: tActions('delete'),
      icon: Trash2,
      destructive: true,
      onSelect: () => setInvoiceToDelete(invoice),
    },
  ];

  return (
    <div className="space-y-4 md:space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">{t('title')}</h1>
          <p className="text-muted-foreground">
            {t('description')}
          </p>
        </div>
        <div className="flex items-center gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
          <Button
            variant="outline"
            onClick={() => setFlowSettingsOpen(true)}
            title={tFlow('button')}
          >
            <Settings2 className="h-4 w-4 mr-2" />
            {tFlow('button')}
          </Button>
          <Button asChild>
            <Link href={`/${locale}/sales/new`}>
              <Plus className="h-4 w-4 mr-2" />
              {t('newSale')}
            </Link>
          </Button>
        </div>
      </div>

      <PaymentFlowSettingsDialog
        open={flowSettingsOpen}
        onOpenChange={setFlowSettingsOpen}
        type="sale"
      />

      {/* Stats Cards */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 md:gap-4">
        <Card>
          <CardHeader className="p-3 pb-3 md:p-6 md:pb-2">
            <CardDescription className="text-xs md:text-sm">{t('stats.totalSales')}</CardDescription>
            <CardTitle className="text-lg md:text-2xl">{meta?.total || 0}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="p-3 pb-3 md:p-6 md:pb-2">
            <CardDescription className="text-xs md:text-sm">{t('stats.showing')}</CardDescription>
            <CardTitle className="text-lg md:text-2xl">
              {invoices.length}
              <span className="text-sm font-normal text-muted-foreground ml-1">
                {t('stats.showingOf', { count: meta?.total || 0 })}
              </span>
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="p-3 pb-3 md:p-6 md:pb-2">
            <CardDescription className="text-xs md:text-sm">{t('stats.drafts')}</CardDescription>
            <CardTitle className="text-lg md:text-2xl text-amber-600">
              {invoices.filter(i => i.status === 'draft').length}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="p-3 pb-3 md:p-6 md:pb-2">
            <CardDescription className="text-xs md:text-sm">{t('stats.filteredTotal')}</CardDescription>
            <CardTitle className="text-lg md:text-2xl">
              {(meta?.totalAmount ?? invoices.reduce((sum, i) => sum + i.total, 0))
                .toLocaleString(undefined, { minimumFractionDigits: 2 })}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {/* Filters */}
      {isMobile ? (
        <div className="flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Search className="absolute start-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <Input
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchAriaLabel')}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(1);
              }}
              className="ps-9"
            />
          </div>
          <MobileFilterSheet activeCount={activeFilterCount} onClear={clearFilters}>
            {filterControls}
          </MobileFilterSheet>
        </div>
      ) : (
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-3">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute start-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <Input
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchAriaLabel')}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(1);
              }}
              className="ps-9"
            />
          </div>
          {filterControls}

          {hasActiveFilters && (
            <Button variant="ghost" onClick={clearFilters} className="shrink-0">
              <X className="h-4 w-4 mr-2" />
              {t('filters.clear')}
            </Button>
          )}
        </div>
      )}

      {/* Table — accordion cards on mobile */}
      {isMobile ? (
        error ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border py-8 text-destructive">
            <p>{t('errorLoad')}</p>
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              {t('tryAgain')}
            </Button>
          </div>
        ) : (
          <MobileList
            items={invoices}
            getKey={(invoice) => invoice.id}
            loading={isLoading}
            emptyMessage={t('empty')}
            getTitle={(invoice) => invoice.invoiceNumber}
            renderSummary={(invoice) => {
              const statusConfig = STATUS_ICONS[invoice.status];
              const StatusIcon = statusConfig.icon;
              return (
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{invoice.invoiceNumber}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {invoice.party?.name || t('walkIn')} ·{' '}
                      {new Date(invoice.createdAt).toLocaleDateString()}
                    </p>
                  </div>
                  <div className="shrink-0 text-end">
                    <p className="text-sm font-semibold tabular-nums">
                      {invoice.total.toLocaleString(undefined, {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </p>
                    <Badge variant={statusConfig.variant} className="mt-0.5 gap-1 px-1.5 py-0 text-[10px]">
                      <StatusIcon className="h-3 w-3" />
                      {tStatus(invoice.status)}
                    </Badge>
                  </div>
                </div>
              );
            }}
            getDetails={(invoice) => [
              { label: t('columns.user'), value: (invoice.createdBy && usersById.get(invoice.createdBy)) || '—' },
              { label: t('columns.date'), value: new Date(invoice.createdAt).toLocaleDateString() },
              { label: t('columns.status'), value: tStatus(invoice.status) },
              { label: t('columns.total'), value: `${invoice.total.toLocaleString(undefined, { minimumFractionDigits: 2 })} ${invoice.currency ?? ''}` },
            ]}
            getActions={getRowActions}
            primaryActionIds={['view', 'edit', 'share']}
          />
        )
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('columns.invoiceNumber')}</TableHead>
                  <TableHead>{t('columns.customer')}</TableHead>
                  <TableHead>{t('columns.user')}</TableHead>
                  <TableHead>{t('columns.date')}</TableHead>
                  <TableHead>{t('columns.status')}</TableHead>
                  <TableHead className="text-right">{t('columns.total')}</TableHead>
                  <TableHead className="w-12"></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow>
                    <TableCell colSpan={7} className="h-32 text-center">
                      {t('loading')}
                    </TableCell>
                  </TableRow>
                ) : error ? (
                  <TableRow>
                    <TableCell colSpan={7} className="h-32 text-center">
                      <div className="flex flex-col items-center gap-2 text-destructive">
                        <p>{t('errorLoad')}</p>
                        <Button variant="outline" size="sm" onClick={() => refetch()}>
                          {t('tryAgain')}
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : invoices.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="h-32 text-center">
                      <div className="flex flex-col items-center gap-2 text-muted-foreground">
                        <FileText className="h-8 w-8" />
                        <p>{t('empty')}</p>
                        <Button variant="outline" size="sm" asChild>
                          <Link href={`/${locale}/sales/new`}>{t('createFirst')}</Link>
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  invoices.map((invoice) => {
                    const statusConfig = STATUS_ICONS[invoice.status];
                    const StatusIcon = statusConfig.icon;

                    return (
                      <TableRow
                        key={invoice.id}
                        className="cursor-pointer"
                        tabIndex={0}
                        role="link"
                        aria-label={t('viewAriaLabel', { number: invoice.invoiceNumber })}
                        onClick={() => handleRowClick(invoice.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleRowClick(invoice.id);
                          }
                        }}
                        onMouseEnter={() => handleRowHover(invoice.id)}
                        onFocus={() => handleRowHover(invoice.id)}
                      >
                        <TableCell className="font-medium">
                          {invoice.invoiceNumber}
                        </TableCell>
                        <TableCell>
                          {invoice.party?.name || (
                            <span className="text-muted-foreground">{t('walkIn')}</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {invoice.createdBy && usersById.get(invoice.createdBy) ? (
                            usersById.get(invoice.createdBy)
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {new Date(invoice.createdAt).toLocaleDateString()}
                        </TableCell>
                        <TableCell>
                          <Badge variant={statusConfig.variant} className="gap-1">
                            <StatusIcon className="h-3 w-3" />
                            {tStatus(invoice.status)}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right font-medium">
                          {invoice.total.toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </TableCell>
                        <TableCell>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
                              <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('actionsAriaLabel')}>
                                <MoreHorizontal className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
                              <DropdownMenuLabel>{tActions('label')}</DropdownMenuLabel>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem asChild>
                                <Link href={`/${locale}/sales/${invoice.id}`}>
                                  <Eye className="h-4 w-4 mr-2" />
                                  {tActions('view')}
                                </Link>
                              </DropdownMenuItem>
                              {(invoice.status === 'draft' || invoice.status === 'final') && (
                                <DropdownMenuItem asChild>
                                  <Link href={`/${locale}/sales/${invoice.id}/edit`}>
                                    <Edit className="h-4 w-4 mr-2" />
                                    {tActions('edit')}
                                  </Link>
                                </DropdownMenuItem>
                              )}
                              {invoice.status === 'final' && (
                                <DropdownMenuItem asChild>
                                  <Link href={`/${locale}/sales/${invoice.id}?return=true`}>
                                    <Undo2 className="h-4 w-4 mr-2" />
                                    {tActions('createReturn')}
                                  </Link>
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onSelect={() => requestPrint(invoice.id)}>
                                <Printer className="h-4 w-4 mr-2" />
                                {tActions('print')}
                              </DropdownMenuItem>
                              <DropdownMenuItem onSelect={() => requestPrint(invoice.id)}>
                                <Download className="h-4 w-4 mr-2" />
                                {tActions('exportPdf')}
                              </DropdownMenuItem>
                              <DropdownMenuItem onSelect={() => setShareInvoiceId(invoice.id)}>
                                <MessageCircle className="h-4 w-4 mr-2 text-[#25D366]" />
                                {tShare('menuItem')}
                              </DropdownMenuItem>
                              <DropdownMenuSub>
                                <DropdownMenuSubTrigger>
                                  <FileText className="h-4 w-4 mr-2" />
                                  {tPrint('printWithTemplate')}
                                </DropdownMenuSubTrigger>
                                <DropdownMenuSubContent onClick={(e) => e.stopPropagation()}>
                                  <DropdownMenuItem onSelect={() => requestPrint(invoice.id, 'standard')}>
                                    {tPrint('templateStandard')}
                                  </DropdownMenuItem>
                                  <DropdownMenuItem onSelect={() => requestPrint(invoice.id, 'statement')}>
                                    {tPrint('templateStatement')}
                                  </DropdownMenuItem>
                                </DropdownMenuSubContent>
                              </DropdownMenuSub>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                className="text-destructive"
                                onSelect={(e) => {
                                  e.preventDefault();
                                  setInvoiceToDelete(invoice);
                                }}
                              >
                                <Trash2 className="h-4 w-4 mr-2" />
                                {tActions('delete')}
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Pagination */}
      {meta && meta.total_pages > 1 && (
        isMobile ? (
          <MobilePager
            page={page}
            totalPages={meta.total_pages}
            onPageChange={setPage}
            summary={t('pagination.summary', {
              from: ((page - 1) * 20) + 1,
              to: Math.min(page * 20, meta.total),
              total: meta.total,
            })}
          />
        ) : (
          <div className="flex items-center justify-between">
            <p className="text-sm text-muted-foreground">
              {t('pagination.summary', {
                from: ((page - 1) * 20) + 1,
                to: Math.min(page * 20, meta.total),
                total: meta.total,
              })}
            </p>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page === 1}
                onClick={() => setPage(p => p - 1)}
              >
                {t('pagination.previous')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= meta.total_pages}
                onClick={() => setPage(p => p + 1)}
              >
                {t('pagination.next')}
              </Button>
            </div>
          </div>
        )
      )}

      {/* Delete Confirmation Dialog */}
      <Dialog
        open={invoiceToDelete !== null}
        onOpenChange={(open) => !open && setInvoiceToDelete(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{tDetail('deleteDialog.title')}</DialogTitle>
            <DialogDescription>
              {invoiceToDelete?.status === 'final'
                ? tDetail('deleteDialog.bodyFinal')
                : invoiceToDelete?.status === 'returned'
                ? tDetail('deleteDialog.bodyReturned')
                : invoiceToDelete?.status === 'canceled'
                ? tDetail('deleteDialog.bodyCanceled')
                : tDetail('deleteDialog.bodyDraft')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setInvoiceToDelete(null)}>
              {tDetail('deleteDialog.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => handleDeleteConfirm()}
              disabled={deleteInvoice.isPending}
            >
              {deleteInvoice.isPending
                ? tDetail('deleteDialog.pending')
                : tDetail('deleteDialog.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Off-screen printable invoice for the row print/export actions */}
      <InvoiceListPrinter request={printRequest} onFailed={clearPrintRequest} />
      <InvoiceListSharer invoiceId={shareInvoiceId} onClose={clearShareInvoice} />

      {/* Cascade-delete confirmation: also delete the linked payment(s) */}
      <LinkedPaymentsDialog
        open={paymentsPrompt !== null}
        onOpenChange={(open) => !open && setPaymentsPrompt(null)}
        mode="delete"
        meta={paymentsPrompt}
        locale={locale as string}
        isPending={deleteInvoice.isPending}
        onConfirm={() =>
          paymentsPrompt &&
          handleDeleteConfirm({ id: paymentsPrompt.invoiceId, deletePayments: true })
        }
      />
    </div>
  );
}
