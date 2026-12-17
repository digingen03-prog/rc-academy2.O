'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { ApiClient } from '@/lib/api/api-client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  GraduationCap,
  Check,
  CheckSquare,
  Square,
  Download,
  Printer,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Search,
  Layers,
  TrendingUp,
  Wallet,
  Users,
  AlertCircle,
  BookOpen,
} from 'lucide-react';

interface AvailableClassOption {
  id: string;
  name: string;
  code: string;
  category: string;
  activeStudentsCount: number;
  totalCollected: number;
}

interface ClassSubjectSummary {
  subjectId: string | null;
  subjectName: string;
  enrolledStudentsCount: number;
  billedAmount: number;
  collectedAmount: number;
  outstandingAmount: number;
}

interface ClassRevenueRow {
  classId: string;
  className: string;
  classCode: string;
  category: string;
  activeStudentsCount: number;
  paidStudentsCount: number;
  partialStudentsCount: number;
  unpaidStudentsCount: number;
  receiptsCount: number;
  totalBilled: number;
  totalDiscounts: number;
  totalCollected: number;
  cashCollected: number;
  advanceCollected: number;
  totalReversals: number;
  netCollected: number;
  totalOutstanding: number;
  staffEntitlement: number;
  staffRealized: number;
  academyNetRevenue: number;
  collectionRatePct: number;
  revenueSharePct: number;
  paymentMethodBreakdown: Record<string, number>;
  subjects: ClassSubjectSummary[];
}

interface MultiClassCombinedSummary {
  selectedClassCount: number;
  totalClassesAvailable: number;
  activeStudentsCount: number;
  paidStudentsCount: number;
  partialStudentsCount: number;
  unpaidStudentsCount: number;
  receiptsCount: number;
  totalBilled: number;
  totalDiscounts: number;
  totalCollected: number;
  cashCollected: number;
  advanceCollected: number;
  totalReversals: number;
  netCollected: number;
  totalOutstanding: number;
  staffEntitlement: number;
  staffRealized: number;
  academyNetRevenue: number;
  collectionRatePct: number;
  academyMarginPct: number;
  paymentMethodBreakdown: Record<string, number>;
}

interface ClassDetailedEntry {
  studentId: string;
  studentName: string;
  studentCode: string;
  classId: string;
  className: string;
  classCode: string;
  batchName: string;
  subjects: string;
  invoiceNumbers: string[];
  receiptNumbers: string[];
  paymentMethods: string[];
  latestPaidAt: string | null;
  billedAmount: number;
  discountAmount: number;
  paidAmount: number;
  balanceAmount: number;
  status: 'PAID' | 'PARTIAL' | 'UNPAID';
}

interface ClassCollectionsResponse {
  period: {
    mode: string;
    month: string | null;
    label: string;
  };
  availableClasses: AvailableClassOption[];
  selectedClassIds: string[];
  combinedSummary: MultiClassCombinedSummary;
  classes: ClassRevenueRow[];
  detailedEntries: ClassDetailedEntry[];
}

interface ClassCollectionsReportProps {
  periodPreset: 'THIS_MONTH' | 'LAST_MONTH' | 'CUSTOM' | 'ALL';
  monthFilter: string;
  startDate: string;
  endDate: string;
  paymentMethodFilter: string;
  refreshSignal: number;
}

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

function extractGradeNum(cls: { name: string; code: string }): number | null {
  const match = `${cls.name} ${cls.code}`.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/i);
  if (!match || !match[1]) return null;
  const num = parseInt(match[1], 10);
  return Number.isNaN(num) ? null : num;
}

export function ClassCollectionsReport({
  periodPreset,
  monthFilter,
  startDate,
  endDate,
  paymentMethodFilter,
  refreshSignal,
}: ClassCollectionsReportProps) {
  const [data, setData] = useState<ClassCollectionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Selected Class IDs (`null` before initial load = all classes)
  const [selectedClassIds, setSelectedClassIds] = useState<string[] | null>(null);

  // Range quick selector (e.g. From 1st Standard -> To 8th Standard)
  const [rangeStartId, setRangeStartId] = useState<string>('');
  const [rangeEndId, setRangeEndId] = useState<string>('');

  // Expandable subject breakdown & detailed student drilldown filters
  const [expandedClassIds, setExpandedClassIds] = useState<Set<string>>(new Set());
  const [detailClassFilter, setDetailClassFilter] = useState<string>('ALL');
  const [detailStatusFilter, setDetailStatusFilter] = useState<'ALL' | 'PAID' | 'PARTIAL' | 'UNPAID'>('ALL');
  const [detailSearch, setDetailSearch] = useState<string>('');

  const fetchClassReport = async (overrideClassIds?: string[] | null) => {
    try {
      setLoading(true);
      setError(null);
      const effectiveIds = overrideClassIds !== undefined ? overrideClassIds : selectedClassIds;

      const params = new URLSearchParams();
      if (periodPreset === 'ALL') {
        params.append('month', 'ALL');
      } else if (periodPreset === 'CUSTOM') {
        if (startDate) params.append('startDate', startDate);
        if (endDate) params.append('endDate', endDate);
      } else if (monthFilter) {
        params.append('month', monthFilter);
      }

      if (paymentMethodFilter && paymentMethodFilter !== 'ALL') {
        params.append('paymentMethod', paymentMethodFilter);
      }

      if (effectiveIds && effectiveIds.length > 0) {
        params.append('classIds', effectiveIds.join(','));
      }

      const res = await ApiClient.fetch<ClassCollectionsResponse>(
        `/finance-analytics/reports/class-collections?${params.toString()}`,
      );
      setData(res);

      if (effectiveIds === null && res?.availableClasses?.length > 0) {
        setSelectedClassIds(res.availableClasses.map((c) => c.id));
        setRangeStartId(res.availableClasses[0].id);
        setRangeEndId(res.availableClasses[res.availableClasses.length - 1].id);
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load class-wise collection report');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // If user explicitly cleared all checkboxes, show empty selection state without triggering all-classes fallback
    if (selectedClassIds !== null && selectedClassIds.length === 0) {
      return;
    }
    fetchClassReport();
  }, [periodPreset, monthFilter, startDate, endDate, paymentMethodFilter, selectedClassIds, refreshSignal]);

  const availableClasses = data?.availableClasses || [];
  const selectedSet = useMemo(() => new Set(selectedClassIds || []), [selectedClassIds]);
  const hasEmptyExplicitSelection = selectedClassIds !== null && selectedClassIds.length === 0;

  // Smart presets computed dynamically from available classes (e.g. 1st to 8th, 9th to 12th)
  const quickGradePresets = useMemo(() => {
    const presets: Array<{ id: string; label: string; ids: string[] }> = [];
    const primary = availableClasses.filter((c) => {
      const g = extractGradeNum(c);
      return g !== null && g >= 1 && g <= 8;
    });
    if (primary.length >= 2 && primary.length < availableClasses.length) {
      presets.push({ id: '1_TO_8', label: `1st to 8th (${primary.length})`, ids: primary.map((c) => c.id) });
    }
    const secondary = availableClasses.filter((c) => {
      const g = extractGradeNum(c);
      return g !== null && g >= 9 && g <= 12;
    });
    if (secondary.length >= 2 && secondary.length < availableClasses.length) {
      presets.push({ id: '9_TO_12', label: `9th to 12th (${secondary.length})`, ids: secondary.map((c) => c.id) });
    }
    return presets;
  }, [availableClasses]);

  const toggleClassId = (id: string) => {
    setDetailClassFilter('ALL');
    setSelectedClassIds((prev) => {
      const curr = prev || availableClasses.map((c) => c.id);
      if (curr.includes(id)) {
        return curr.filter((x) => x !== id);
      }
      return availableClasses.map((c) => c.id).filter((cid) => cid === id || curr.includes(cid));
    });
  };

  const handleSelectAll = () => {
    setDetailClassFilter('ALL');
    setSelectedClassIds(availableClasses.map((c) => c.id));
  };

  const handleClearSelection = () => {
    setDetailClassFilter('ALL');
    setSelectedClassIds([]);
  };

  const handleApplyRange = () => {
    if (!rangeStartId || !rangeEndId || availableClasses.length === 0) return;
    const idx1 = availableClasses.findIndex((c) => c.id === rangeStartId);
    const idx2 = availableClasses.findIndex((c) => c.id === rangeEndId);
    if (idx1 === -1 || idx2 === -1) return;
    const startIdx = Math.min(idx1, idx2);
    const endIdx = Math.max(idx1, idx2);
    const rangeIds = availableClasses.slice(startIdx, endIdx + 1).map((c) => c.id);
    setDetailClassFilter('ALL');
    setSelectedClassIds(rangeIds);
  };

  const toggleExpandClass = (classId: string) => {
    setExpandedClassIds((prev) => {
      const next = new Set(prev);
      if (next.has(classId)) next.delete(classId);
      else next.add(classId);
      return next;
    });
  };

  const displayedClasses = hasEmptyExplicitSelection ? [] : data?.classes || [];
  const combinedSummary = hasEmptyExplicitSelection
    ? null
    : data?.combinedSummary || null;

  const filteredDetailEntries = useMemo(() => {
    if (hasEmptyExplicitSelection || !data?.detailedEntries) return [];
    const q = detailSearch.trim().toLowerCase();
    return data.detailedEntries.filter((e) => {
      if (detailClassFilter !== 'ALL' && e.classId !== detailClassFilter) return false;
      if (detailStatusFilter !== 'ALL' && e.status !== detailStatusFilter) return false;
      if (q) {
        const hay = [
          e.studentName,
          e.studentCode,
          e.className,
          e.batchName,
          e.subjects,
          ...e.invoiceNumbers,
          ...e.receiptNumbers,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, hasEmptyExplicitSelection, detailClassFilter, detailStatusFilter, detailSearch]);

  const handleExportDetailedCSV = () => {
    if (!combinedSummary || displayedClasses.length === 0) {
      alert('Select at least one class with data before exporting.');
      return;
    }

    const lines: string[] = [
      `"RC ACADEMY - DETAILED CLASS-WISE & MULTI-CLASS REVENUE REPORT"`,
      `"Period","${data?.period?.label || ''}"`,
      `"Selected Classes (${displayedClasses.length})","${displayedClasses.map((c) => c.className).join('; ')}"`,
      '',
      `"COMBINED MULTI-CLASS SUMMARY"`,
      `"Combined Active Students",${combinedSummary.activeStudentsCount}`,
      `"Combined Gross Billed (INR)",${combinedSummary.totalBilled}`,
      `"Combined Discounts (INR)",${combinedSummary.totalDiscounts}`,
      `"Combined Collected Revenue (INR)",${combinedSummary.totalCollected}`,
      `"Combined Fee Reversals (INR)",${combinedSummary.totalReversals}`,
      `"Combined Net Collected (INR)",${combinedSummary.netCollected}`,
      `"Combined Outstanding Due (INR)",${combinedSummary.totalOutstanding}`,
      `"Combined Staff Share Realized (INR)",${combinedSummary.staffRealized}`,
      `"Combined Academy Net Revenue (INR)",${combinedSummary.academyNetRevenue}`,
      `"Collection Rate (%)",${combinedSummary.collectionRatePct}%`,
      '',
      `"INDIVIDUAL CLASS-WISE BREAKDOWN"`,
      [
        'Class / Standard',
        'Code',
        'Active Students',
        'Paid Students',
        'Partial Students',
        'Unpaid Students',
        'Receipts Count',
        'Total Billed (INR)',
        'Discounts (INR)',
        'Collected Revenue (INR)',
        'Reversals (INR)',
        'Net Collected (INR)',
        'Outstanding Due (INR)',
        'Staff Share Realized (INR)',
        'Academy Net Revenue (INR)',
        'Collection Rate (%)',
        'Share of Selected Revenue (%)',
      ].join(','),
      ...displayedClasses.map((c) =>
        [
          `"${c.className}"`,
          `"${c.classCode}"`,
          c.activeStudentsCount,
          c.paidStudentsCount,
          c.partialStudentsCount,
          c.unpaidStudentsCount,
          c.receiptsCount,
          c.totalBilled,
          c.totalDiscounts,
          c.totalCollected,
          c.totalReversals,
          c.netCollected,
          c.totalOutstanding,
          c.staffRealized,
          c.academyNetRevenue,
          `${c.collectionRatePct}%`,
          `${c.revenueSharePct}%`,
        ].join(','),
      ),
      [
        `"COMBINED TOTAL (${displayedClasses.length} Classes)"`,
        `""`,
        combinedSummary.activeStudentsCount,
        combinedSummary.paidStudentsCount,
        combinedSummary.partialStudentsCount,
        combinedSummary.unpaidStudentsCount,
        combinedSummary.receiptsCount,
        combinedSummary.totalBilled,
        combinedSummary.totalDiscounts,
        combinedSummary.totalCollected,
        combinedSummary.totalReversals,
        combinedSummary.netCollected,
        combinedSummary.totalOutstanding,
        combinedSummary.staffRealized,
        combinedSummary.academyNetRevenue,
        `${combinedSummary.collectionRatePct}%`,
        `100%`,
      ].join(','),
      '',
      `"DETAILED STUDENT & RECEIPT BREAKDOWN (${filteredDetailEntries.length} rows)"`,
      [
        'Student Name',
        'Student Code',
        'Class / Standard',
        'Batch',
        'Subjects',
        'Invoice #',
        'Receipt #',
        'Payment Methods',
        'Latest Paid Date',
        'Billed (INR)',
        'Discount (INR)',
        'Paid (INR)',
        'Balance Due (INR)',
        'Status',
      ].join(','),
      ...filteredDetailEntries.map((e) =>
        [
          `"${e.studentName.replace(/"/g, '""')}"`,
          `"${e.studentCode}"`,
          `"${e.className}"`,
          `"${e.batchName}"`,
          `"${e.subjects.replace(/"/g, '""')}"`,
          `"${e.invoiceNumbers.join('; ')}"`,
          `"${e.receiptNumbers.join('; ')}"`,
          `"${e.paymentMethods.join('; ')}"`,
          `"${e.latestPaidAt ? new Date(e.latestPaidAt).toLocaleDateString('en-IN') : '-'}"`,
          e.billedAmount,
          e.discountAmount,
          e.paidAmount,
          e.balanceAmount,
          `"${e.status}"`,
        ].join(','),
      ),
    ];

    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute(
      'download',
      `rca2_class_revenue_report_${periodPreset}_${new Date().toISOString().split('T')[0]}.csv`,
    );
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="space-y-6">
      {/* ==================================================================== */}
      {/* 1. MULTI-CLASS & RANGE SELECTOR CARD */}
      {/* ==================================================================== */}
      <div className="bg-white rounded-2xl border border-neutral-200 shadow-subtle p-4 sm:p-5 space-y-4 print:border-neutral-300">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 border-b border-neutral-100 pb-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <GraduationCap className="w-4 h-4 text-[#FF8500]" />
              <h2 className="text-sm font-bold text-neutral-900">
                Multi-Class &amp; Individual Class Selector
              </h2>
              <Badge variant="primary" className="text-[10px] font-bold">
                {selectedSet.size} of {availableClasses.length} Classes Selected
              </Badge>
            </div>
            <p className="text-[11px] text-neutral-500">
              Check one or multiple classes (for example, 1st to 8th Standard) to combine their totals and compare each class&apos;s individual revenue.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 print:hidden">
            <Button
              variant="outline"
              size="sm"
              onClick={() => window.print()}
              disabled={displayedClasses.length === 0}
              className="text-xs"
            >
              <Printer className="w-3.5 h-3.5 mr-1" />
              <span>Print Detailed Report</span>
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={handleExportDetailedCSV}
              disabled={displayedClasses.length === 0}
              className="text-xs bg-[#FF8500] hover:bg-[#e67700] text-white font-semibold"
            >
              <Download className="w-3.5 h-3.5 mr-1" />
              <span>Export Class Report CSV</span>
            </Button>
          </div>
        </div>

        {/* Quick Multi-Select Controls & From -> To Class Range Picker */}
        <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleSelectAll}
              className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-neutral-900 text-white hover:bg-neutral-800 transition cursor-pointer"
            >
              Select All ({availableClasses.length})
            </button>
            {quickGradePresets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  setDetailClassFilter('ALL');
                  setSelectedClassIds(preset.ids);
                }}
                className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-[#FFF4E5] text-[#CC6B00] border border-[#FF8500]/30 hover:bg-[#ffe8cc] transition cursor-pointer"
              >
                {preset.label}
              </button>
            ))}
            <button
              type="button"
              onClick={handleClearSelection}
              className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-neutral-100 text-neutral-600 hover:bg-neutral-200 transition cursor-pointer"
            >
              Clear
            </button>
          </div>

          {availableClasses.length >= 2 && (
            <div className="flex flex-wrap items-center gap-1.5 bg-neutral-50 border border-neutral-200 rounded-xl px-2.5 py-1.5 text-xs">
              <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-500">
                Range:
              </span>
              <select
                value={rangeStartId}
                onChange={(e) => setRangeStartId(e.target.value)}
                className="bg-white border border-neutral-200 rounded-lg px-2 py-1 text-[11px] font-semibold text-neutral-800 focus:outline-none focus:border-[#FF8500]"
              >
                {availableClasses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <span className="text-neutral-400 text-[11px]">to</span>
              <select
                value={rangeEndId}
                onChange={(e) => setRangeEndId(e.target.value)}
                className="bg-white border border-neutral-200 rounded-lg px-2 py-1 text-[11px] font-semibold text-neutral-800 focus:outline-none focus:border-[#FF8500]"
              >
                {availableClasses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleApplyRange}
                className="px-2.5 py-1 rounded-lg bg-[#FF8500] hover:bg-[#e67700] text-white text-[11px] font-bold transition cursor-pointer"
              >
                Apply Range
              </button>
            </div>
          )}
        </div>

        {/* Multi-Select Class Pills */}
        {availableClasses.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {availableClasses.map((cls) => {
              const checked = selectedSet.has(cls.id);
              return (
                <button
                  key={cls.id}
                  type="button"
                  onClick={() => toggleClassId(cls.id)}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs font-semibold transition cursor-pointer ${
                    checked
                      ? 'bg-[#FFF4E5] border-[#FF8500] text-neutral-900 shadow-2xs'
                      : 'bg-neutral-50/70 border-neutral-200 text-neutral-500 hover:bg-neutral-100'
                  }`}
                >
                  {checked ? (
                    <CheckSquare className="w-3.5 h-3.5 text-[#FF8500] shrink-0" />
                  ) : (
                    <Square className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                  )}
                  <span>{cls.name}</span>
                  <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-white/80 border border-neutral-200/80 text-neutral-600">
                    {cls.activeStudentsCount} std
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {error && (
        <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {hasEmptyExplicitSelection ? (
        <div className="bg-white rounded-2xl border border-dashed border-neutral-300 p-10 text-center space-y-2">
          <GraduationCap className="w-8 h-8 text-neutral-300 mx-auto" />
          <div className="text-sm font-bold text-neutral-800">No classes selected</div>
          <p className="text-xs text-neutral-500">
            Select one or more classes above (or click &quot;Select All&quot; / &quot;Apply Range&quot;) to view combined &amp; individual revenue details.
          </p>
        </div>
      ) : loading && !data ? (
        <div className="bg-white rounded-2xl border border-neutral-200 p-14 text-center text-xs text-neutral-500">
          <RefreshCw className="w-5 h-5 animate-spin text-[#FF8500] mx-auto mb-2" />
          Calculating class-wise &amp; combined revenue breakdown...
        </div>
      ) : (
        <>
          {/* ==================================================================== */}
          {/* 2. COMBINED MULTI-CLASS KPI SUMMARY CARDS */}
          {/* ==================================================================== */}
          {combinedSummary && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-white p-5 rounded-2xl border border-emerald-200/80 shadow-subtle">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-emerald-700 uppercase tracking-wider">
                    Combined Collected ({combinedSummary.selectedClassCount} Classes)
                  </span>
                  <div className="w-8 h-8 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center">
                    <Wallet className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl sm:text-3xl font-extrabold font-mono text-emerald-950 mt-2">
                  {inr.format(combinedSummary.netCollected)}
                </div>
                <div className="flex items-center justify-between mt-2 text-[11px] text-emerald-700 font-medium">
                  <span>{combinedSummary.receiptsCount} receipts</span>
                  <span className="font-mono font-bold">{combinedSummary.collectionRatePct}% collected</span>
                </div>
              </div>

              <div className="bg-white p-5 rounded-2xl border border-amber-200/80 shadow-subtle">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-amber-700 uppercase tracking-wider">
                    Combined Billed &amp; Due
                  </span>
                  <div className="w-8 h-8 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center">
                    <Layers className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl sm:text-3xl font-extrabold font-mono text-amber-950 mt-2">
                  {inr.format(combinedSummary.totalBilled)}
                </div>
                <div className="flex items-center justify-between mt-2 text-[11px] font-medium">
                  <span className="text-rose-600 font-semibold">
                    Due: {inr.format(combinedSummary.totalOutstanding)}
                  </span>
                  <span className="text-neutral-500">
                    Disc: {inr.format(combinedSummary.totalDiscounts)}
                  </span>
                </div>
              </div>

              <div className="bg-white p-5 rounded-2xl border border-purple-200/80 shadow-subtle">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-purple-700 uppercase tracking-wider">
                    Combined Staff Share
                  </span>
                  <div className="w-8 h-8 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center">
                    <Users className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl sm:text-3xl font-extrabold font-mono text-purple-950 mt-2">
                  {inr.format(combinedSummary.staffRealized)}
                </div>
                <div className="flex items-center justify-between mt-2 text-[11px] text-purple-700 font-medium">
                  <span>{combinedSummary.paidStudentsCount} paid / {combinedSummary.activeStudentsCount} active std</span>
                </div>
              </div>

              <div className="bg-white p-5 rounded-2xl border border-neutral-200 shadow-subtle">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-neutral-600 uppercase tracking-wider">
                    Academy Net Revenue
                  </span>
                  <div className="w-8 h-8 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center">
                    <TrendingUp className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl sm:text-3xl font-extrabold font-mono text-blue-950 mt-2">
                  {inr.format(combinedSummary.academyNetRevenue)}
                </div>
                <div className="flex items-center justify-between mt-2 text-[11px] text-neutral-600 font-medium">
                  <span>Retained after faculty share</span>
                  <span className="font-mono font-bold text-blue-700">
                    {combinedSummary.academyMarginPct}% margin
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Payment Channels Summary Bar */}
          {combinedSummary && Object.keys(combinedSummary.paymentMethodBreakdown).length > 0 && (
            <div className="bg-white rounded-2xl border border-neutral-200 px-4 py-3 flex flex-wrap items-center gap-3 text-xs">
              <span className="text-[11px] font-bold uppercase tracking-wider text-neutral-500">
                Channel Split (Selected Classes):
              </span>
              {Object.entries(combinedSummary.paymentMethodBreakdown).map(([method, amt]) => (
                <span
                  key={method}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-neutral-50 border border-neutral-200 text-neutral-800 font-medium"
                >
                  <span className="text-[10px] font-bold uppercase text-neutral-500">
                    {method.replace(/_/g, ' ')}:
                  </span>
                  <span className="font-mono font-bold text-emerald-700">{inr.format(amt)}</span>
                </span>
              ))}
            </div>
          )}

          {/* ==================================================================== */}
          {/* 3. INDIVIDUAL CLASS-WISE REVENUE TABLE (+ COMBINED FOOTER) */}
          {/* ==================================================================== */}
          <div className="bg-white rounded-2xl border border-neutral-200 shadow-card overflow-hidden">
            <div className="px-4 sm:px-5 py-3.5 border-b border-neutral-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 bg-neutral-50/60">
              <div>
                <h3 className="text-sm font-bold text-neutral-900">
                  Individual Class Revenue Breakdown ({displayedClasses.length} Selected)
                </h3>
                <p className="text-[11px] text-neutral-500">
                  Click any class row to expand its subject-level breakdown or filter the detailed student ledger below.
                </p>
              </div>
              <Badge variant="outline" className="text-[11px] font-semibold bg-white">
                {data?.period?.label || monthFilter}
              </Badge>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 font-semibold uppercase tracking-wider text-[10.5px]">
                    <th className="py-3 px-4">Class / Standard</th>
                    <th className="py-3 px-3 text-center">Students (Paid / Total)</th>
                    <th className="py-3 px-3 text-right">Billed</th>
                    <th className="py-3 px-4 text-right">Collected Revenue &amp; Share</th>
                    <th className="py-3 px-3 text-right">Outstanding</th>
                    <th className="py-3 px-3 text-right">Staff Share</th>
                    <th className="py-3 px-4 text-right">Academy Net</th>
                    <th className="py-3 px-3 text-center print:hidden">Drilldown</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100">
                  {displayedClasses.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-neutral-400">
                        No class revenue data available for this period.
                      </td>
                    </tr>
                  ) : (
                    displayedClasses.map((cls) => {
                      const isExpanded = expandedClassIds.has(cls.classId);
                      const isDetailFiltered = detailClassFilter === cls.classId;
                      return (
                        <React.Fragment key={cls.classId}>
                          <tr
                            className={`transition-colors ${
                              isDetailFiltered ? 'bg-[#FFF4E5]/45' : 'hover:bg-neutral-50/70'
                            }`}
                          >
                            <td className="py-3 px-4">
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => toggleExpandClass(cls.classId)}
                                  className="p-0.5 rounded hover:bg-neutral-200/70 text-neutral-500 cursor-pointer print:hidden"
                                  title="Toggle subject breakdown"
                                >
                                  {isExpanded ? (
                                    <ChevronDown className="w-4 h-4 text-[#FF8500]" />
                                  ) : (
                                    <ChevronRight className="w-4 h-4" />
                                  )}
                                </button>
                                <div>
                                  <div className="font-bold text-neutral-900">{cls.className}</div>
                                  <div className="text-[10px] text-neutral-500 font-mono">
                                    {cls.classCode} • {cls.receiptsCount} receipt(s)
                                  </div>
                                </div>
                              </div>
                            </td>

                            <td className="py-3 px-3 text-center">
                              <div className="font-mono font-bold text-neutral-900">
                                {cls.paidStudentsCount + cls.partialStudentsCount} / {cls.activeStudentsCount}
                              </div>
                              <div className="text-[10px] text-neutral-500">
                                {cls.paidStudentsCount} paid
                                {cls.partialStudentsCount > 0 ? ` • ${cls.partialStudentsCount} part` : ''}
                                {cls.unpaidStudentsCount > 0 ? ` • ${cls.unpaidStudentsCount} due` : ''}
                              </div>
                            </td>

                            <td className="py-3 px-3 text-right font-mono">
                              <div className="font-semibold text-neutral-800">
                                {inr.format(cls.totalBilled)}
                              </div>
                              {cls.totalDiscounts > 0 && (
                                <div className="text-[10px] text-neutral-400">
                                  Disc {inr.format(cls.totalDiscounts)}
                                </div>
                              )}
                            </td>

                            <td className="py-3 px-4 text-right min-w-[180px]">
                              <div className="font-mono font-bold text-emerald-700 text-sm">
                                {inr.format(cls.netCollected)}
                              </div>
                              <div className="mt-1 flex items-center justify-end gap-2">
                                <div className="w-24 h-1.5 rounded-full bg-neutral-100 overflow-hidden">
                                  <div
                                    className="h-full rounded-full bg-[#FF8500]"
                                    style={{ width: `${Math.min(100, cls.revenueSharePct)}%` }}
                                  />
                                </div>
                                <span className="text-[10px] font-mono text-neutral-500 w-10 text-right">
                                  {cls.revenueSharePct}%
                                </span>
                              </div>
                              {Object.keys(cls.paymentMethodBreakdown).length > 0 && (
                                <div className="text-[9.5px] text-neutral-400 mt-0.5 truncate max-w-[200px] ml-auto">
                                  {Object.entries(cls.paymentMethodBreakdown)
                                    .map(([m, a]) => `${m}: ${inr.format(a)}`)
                                    .join(' • ')}
                                </div>
                              )}
                            </td>

                            <td className="py-3 px-3 text-right font-mono">
                              <div
                                className={`font-semibold ${
                                  cls.totalOutstanding > 0 ? 'text-rose-600' : 'text-neutral-400'
                                }`}
                              >
                                {inr.format(cls.totalOutstanding)}
                              </div>
                              <div className="text-[10px] text-neutral-400">
                                {cls.collectionRatePct}% coll.
                              </div>
                            </td>

                            <td className="py-3 px-3 text-right font-mono font-semibold text-purple-800">
                              {inr.format(cls.staffRealized)}
                            </td>

                            <td className="py-3 px-4 text-right font-mono font-bold text-blue-900">
                              {inr.format(cls.academyNetRevenue)}
                            </td>

                            <td className="py-3 px-3 text-center print:hidden">
                              <button
                                type="button"
                                onClick={() =>
                                  setDetailClassFilter((prev) =>
                                    prev === cls.classId ? 'ALL' : cls.classId,
                                  )
                                }
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                                  isDetailFiltered
                                    ? 'bg-[#FF8500] text-white border-[#FF8500]'
                                    : 'bg-neutral-50 hover:bg-[#FFF4E5] text-neutral-700 hover:text-[#CC6B00] border-neutral-200'
                                }`}
                              >
                                {isDetailFiltered ? 'Showing' : 'Students'}
                              </button>
                            </td>
                          </tr>

                          {/* Expanded Subject Sub-Breakdown */}
                          {isExpanded && cls.subjects.length > 0 && (
                            <tr className="bg-neutral-50/80">
                              <td colSpan={8} className="px-6 py-3">
                                <div className="text-[10px] font-bold uppercase tracking-wider text-neutral-500 mb-2 flex items-center gap-1.5">
                                  <BookOpen className="w-3.5 h-3.5 text-[#FF8500]" />
                                  <span>{cls.className} — Subject-Level Breakdown (multi-subject bundles split proportionally)</span>
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                                  {cls.subjects.map((sub) => (
                                    <div
                                      key={sub.subjectId || sub.subjectName}
                                      className="bg-white border border-neutral-200 rounded-xl p-2.5 text-[11px] space-y-1"
                                    >
                                      <div className="flex items-center justify-between font-bold text-neutral-900">
                                        <span>{sub.subjectName}</span>
                                        <span className="font-mono text-[10px] text-neutral-500">
                                          {sub.enrolledStudentsCount} std
                                        </span>
                                      </div>
                                      <div className="flex items-center justify-between text-neutral-600">
                                        <span>Collected:</span>
                                        <span className="font-mono font-bold text-emerald-700">
                                          {inr.format(sub.collectedAmount)}
                                        </span>
                                      </div>
                                      <div className="flex items-center justify-between text-neutral-500 text-[10px]">
                                        <span>Billed: {inr.format(sub.billedAmount)}</span>
                                        <span>Due: {inr.format(sub.outstandingAmount)}</span>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })
                  )}
                </tbody>

                {combinedSummary && displayedClasses.length > 1 && (
                  <tfoot>
                    <tr className="bg-neutral-900 text-white font-semibold text-xs">
                      <td className="py-3 px-4 font-bold">
                        Combined Total ({combinedSummary.selectedClassCount} Classes)
                      </td>
                      <td className="py-3 px-3 text-center font-mono">
                        {combinedSummary.paidStudentsCount + combinedSummary.partialStudentsCount} /{' '}
                        {combinedSummary.activeStudentsCount}
                      </td>
                      <td className="py-3 px-3 text-right font-mono">
                        {inr.format(combinedSummary.totalBilled)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-emerald-300">
                        {inr.format(combinedSummary.netCollected)} ({combinedSummary.collectionRatePct}%)
                      </td>
                      <td className="py-3 px-3 text-right font-mono text-rose-300">
                        {inr.format(combinedSummary.totalOutstanding)}
                      </td>
                      <td className="py-3 px-3 text-right font-mono text-purple-200">
                        {inr.format(combinedSummary.staffRealized)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-blue-200">
                        {inr.format(combinedSummary.academyNetRevenue)}
                      </td>
                      <td className="py-3 px-3 print:hidden" />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>

          {/* ==================================================================== */}
          {/* 4. DETAILED STUDENT & RECEIPT REPORT TABLE */}
          {/* ==================================================================== */}
          <div className="bg-white rounded-2xl border border-neutral-200 shadow-card overflow-hidden">
            <div className="px-4 sm:px-5 py-3.5 border-b border-neutral-200 space-y-3 bg-neutral-50/60">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-neutral-900">
                    Detailed Student &amp; Receipt Statement ({filteredDetailEntries.length} Records)
                  </h3>
                  <p className="text-[11px] text-neutral-500">
                    {detailClassFilter === 'ALL'
                      ? `Showing student collections across all ${displayedClasses.length} selected classes.`
                      : `Filtered to ${displayedClasses.find((c) => c.classId === detailClassFilter)?.className || 'selected class'}.`}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 print:hidden">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={detailSearch}
                      onChange={(e) => setDetailSearch(e.target.value)}
                      placeholder="Filter student, receipt, invoice..."
                      className="pl-8 pr-3 py-1.5 text-xs rounded-xl border border-neutral-200 bg-white focus:outline-none focus:border-[#FF8500] w-52"
                    />
                  </div>
                  <select
                    value={detailStatusFilter}
                    onChange={(e) => setDetailStatusFilter(e.target.value as any)}
                    className="px-2.5 py-1.5 text-xs rounded-xl border border-neutral-200 bg-white font-medium text-neutral-700 focus:outline-none focus:border-[#FF8500]"
                  >
                    <option value="ALL">All Statuses</option>
                    <option value="PAID">Paid</option>
                    <option value="PARTIAL">Partial</option>
                    <option value="UNPAID">Unpaid / Due</option>
                  </select>
                </div>
              </div>

              {/* Class Filter Strip for Detailed Entries */}
              {displayedClasses.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5 print:hidden">
                  <button
                    type="button"
                    onClick={() => setDetailClassFilter('ALL')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                      detailClassFilter === 'ALL'
                        ? 'bg-neutral-900 text-white border-neutral-900'
                        : 'bg-white text-neutral-600 border-neutral-200 hover:bg-neutral-100'
                    }`}
                  >
                    All Selected ({displayedClasses.length})
                  </button>
                  {displayedClasses.map((c) => (
                    <button
                      key={c.classId}
                      type="button"
                      onClick={() => setDetailClassFilter(c.classId)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                        detailClassFilter === c.classId
                          ? 'bg-[#FF8500] text-white border-[#FF8500]'
                          : 'bg-white text-neutral-600 border-neutral-200 hover:bg-[#FFF4E5]'
                      }`}
                    >
                      {c.className}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 font-semibold uppercase tracking-wider text-[10.5px]">
                    <th className="py-2.5 px-4">Student</th>
                    <th className="py-2.5 px-3">Class &amp; Subjects</th>
                    <th className="py-2.5 px-3">Receipt / Invoice #</th>
                    <th className="py-2.5 px-3">Date &amp; Method</th>
                    <th className="py-2.5 px-3 text-right">Billed</th>
                    <th className="py-2.5 px-3 text-right">Paid</th>
                    <th className="py-2.5 px-3 text-right">Balance</th>
                    <th className="py-2.5 px-4 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100">
                  {filteredDetailEntries.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-neutral-400">
                        No billed or paid student entries match this filter.
                      </td>
                    </tr>
                  ) : (
                    filteredDetailEntries.map((entry) => (
                      <tr key={`${entry.studentId}-${entry.classId}`} className="hover:bg-neutral-50/60">
                        <td className="py-2.5 px-4">
                          <div className="font-semibold text-neutral-900">{entry.studentName}</div>
                          <div className="text-[10px] font-mono text-neutral-500">
                            {entry.studentCode || '-'}
                          </div>
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-semibold text-neutral-800">{entry.className}</div>
                          <div className="text-[10.5px] text-neutral-500">{entry.subjects}</div>
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-neutral-700">
                          {entry.receiptNumbers.length > 0 && (
                            <div className="font-semibold text-emerald-700">
                              {entry.receiptNumbers.join(', ')}
                            </div>
                          )}
                          {entry.invoiceNumbers.length > 0 && (
                            <div className="text-[10px] text-neutral-400">
                              {entry.invoiceNumbers.join(', ')}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-[11px] text-neutral-600">
                          <div className="font-mono">
                            {entry.latestPaidAt
                              ? new Date(entry.latestPaidAt).toLocaleDateString('en-IN')
                              : '-'}
                          </div>
                          {entry.paymentMethods.length > 0 && (
                            <div className="text-[10px] text-neutral-400">
                              {entry.paymentMethods.map((m) => m.replace(/_/g, ' ')).join(', ')}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-neutral-700">
                          {inr.format(entry.billedAmount)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-700">
                          {inr.format(entry.paidAmount)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-rose-600">
                          {entry.balanceAmount > 0 ? inr.format(entry.balanceAmount) : '₹0'}
                        </td>
                        <td className="py-2.5 px-4 text-center">
                          {entry.status === 'PAID' && (
                            <Badge variant="success" className="text-[10px] font-bold">
                              <Check className="w-2.5 h-2.5 mr-0.5" />
                              PAID
                            </Badge>
                          )}
                          {entry.status === 'PARTIAL' && (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200">
                              PARTIAL
                            </span>
                          )}
                          {entry.status === 'UNPAID' && (
                            <Badge variant="error" className="text-[10px] font-bold">
                              UNPAID
                            </Badge>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
