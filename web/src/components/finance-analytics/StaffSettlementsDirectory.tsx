'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  Users,
  Calendar,
  Filter,
  RefreshCw,
  Info,
  X,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  TrendingUp,
  Receipt,
  FileText,
  Clock,
  Sparkles,
  BookOpen,
  Search,
  Wallet,
  Check,
  Download,
} from 'lucide-react';
import { ApiClient } from '@/lib/api/api-client';

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

export interface StaffSettlementRow {
  staffId: string;
  staffName: string;
  courses: { courseId: string; courseName: string; subjectNames?: string[] }[];
  tiers: {
    all: { students: number; rate: number; entitlement: number };
    two: { students: number; rate: number; entitlement: number };
    single: { students: number; rate: number; entitlement: number };
  };
  totalStudents: number;
  eligibleStudents?: number;
  amountPerStudent?: number;
  totalEntitlement: number;
  realizedAmount: number;
  pendingAmount: number;
  settledAmount?: number;
  payableBalance?: number;
  marginPct: number;
  reversalCount?: number;
  isGeneralStaff?: boolean;
  proration?: {
    fullMonthlySalary: number;
    daysInMonth: number;
    daysWorked: number;
    proratedSalary: number;
    isProrated: boolean;
    joiningDate: string;
    month: string;
  };
}

export interface StudentHistoryItem {
  studentId: string;
  studentName: string;
  studentCode?: string;
  assignmentId?: string;
  courseId?: string;
  courseName?: string;
  subjectId?: string | null;
  matchedSubjectName?: string | null;
  enrolledSubjects?: string;
  tier: string;
  studentFee: number;
  staffAmount: number;
  payments: {
    date: string;
    receiptNumber?: string;
    invoiceId: string;
    paymentMethod?: string;
    cycleLabel?: string;
    amountPaid: number;
    status: string;
    ledgerId: string;
    accrualAmount: number;
  }[];
  staffRealized: number;
  staffPending: number;
}

export interface AccrualLedgerNode {
  at: string;
  studentId: string;
  studentName: string;
  assignmentId?: string;
  courseId?: string;
  courseName?: string;
  subjectId?: string | null;
  subjectName?: string | null;
  tier: string;
  type: 'ACCRUAL' | 'REVERSAL' | 'TRUE_UP';
  amount: number;
  studentFeePaid?: number;
  staffRealized?: number;
  invoiceId?: string;
  note?: string;
}

export interface StaffPayoutRecordSummary {
  id: string;
  payoutNumber: string;
  totalAmount: number;
  status: string;
  paymentMethod: string;
  reference?: string | null;
  notes?: string | null;
  approvedAt: string;
  approvedBy?: string | null;
  paidAt?: string | null;
  paidBy?: string | null;
}

export interface RunningTotalNode {
  at: string;
  cumulative: number;
}

export interface StaffHistoryDetail {
  staff: { id: string; name: string; courses: { courseId: string; courseName: string }[] };
  payPeriod?: string;
  cycleLabel?: string;
  summary: {
    totalEntitlement: number;
    realizedAmount: number;
    pendingAmount: number;
    settledAmount?: number;
    payableBalance?: number;
  };
  students: StudentHistoryItem[];
  accrualLedger: AccrualLedgerNode[];
  runningTotal: RunningTotalNode[];
}

export interface StaffSettlementDetailSummary {
  staffId: string;
  name: string;
  email: string;
  roles: string[];
  designation: string;
  compensationModel: string;
  fixedSalaryAmount: number | null;
  assignedCoursesCount: number;
  totalEarned: number;
  totalPaid: number;
  pendingSettlement: number;
  unsettledEntriesCount: number;
  hasPendingSettlement: boolean;
  dateOfJoining?: string;
  isProrated?: boolean;
  daysWorked?: number;
  daysInMonth?: number;
  fullSalaryAmount?: number;
}

export interface StaffSettlementsDirectoryProps {
  month?: string;
  onMonthChange?: (month: string) => void;
  salarySettlements?: StaffSettlementDetailSummary[];
  payoutStaffIds?: string[];
  onOpenSettleModal?: (staff: StaffSettlementDetailSummary, mode: 'settle' | 'history') => void;
  onRefreshParent?: () => Promise<void> | void;
  refreshSignal?: number;
}

export default function StaffSettlementsDirectory({
  month,
  onMonthChange,
  salarySettlements = [],
  payoutStaffIds = [],
  onOpenSettleModal,
  onRefreshParent,
  refreshSignal = 0,
}: StaffSettlementsDirectoryProps = {}) {
  const currentMonthStr = new Date().toISOString().slice(0, 7);
  const [internalMonth, setInternalMonth] = useState<string>(
    month && month !== 'ALL' ? month : currentMonthStr,
  );
  const selectedMonth = month && month !== 'ALL' ? month : internalMonth;

  useEffect(() => {
    if (month && month !== 'ALL') {
      setInternalMonth(month);
    }
  }, [month]);

  const [filterType, setFilterType] = useState<'ALL' | 'PENDING' | 'REVERSALS'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [settlements, setSettlements] = useState<StaffSettlementRow[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Drawer State
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedStaffForDrawer, setSelectedStaffForDrawer] = useState<StaffSettlementRow | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [drawerDetail, setDrawerDetail] = useState<StaffHistoryDetail | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [drawerCourseFilter, setDrawerCourseFilter] = useState<string>('ALL');

  const fetchSettlements = useCallback(async () => {
    try {
      setLoading(true);
      setErrorMsg(null);
      const data: StaffSettlementRow[] = await ApiClient.fetch(
        `/finance-analytics/staff-settlements?month=${selectedMonth}`,
      );
      setSettlements(Array.isArray(data) ? data : []);
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to load staff settlements');
    } finally {
      setLoading(false);
    }
  }, [selectedMonth]);

  // Initial fetch and on month/refreshSignal change
  useEffect(() => {
    fetchSettlements();
  }, [fetchSettlements, refreshSignal]);

  const handleMonthSelect = (nextMonth: string) => {
    const resolved = nextMonth || currentMonthStr;
    setInternalMonth(resolved);
    onMonthChange?.(resolved);
  };

  const handleRefreshAll = async () => {
    await Promise.all([fetchSettlements(), Promise.resolve(onRefreshParent?.())]);
  };

  const csvEscape = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    const str = String(value);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const handleDownloadPayoutHistoryCsv = () => {
    if (!drawerDetail || !selectedStaffForDrawer) return;

    const rows: string[] = [];
    const pushRow = (cells: unknown[]) => {
      rows.push(cells.map(csvEscape).join(','));
    };

    const staffName = drawerDetail.staff?.name || selectedStaffForDrawer.staffName;
    const cycleDisplay = drawerDetail.cycleLabel || drawerDetail.payPeriod || selectedMonth;
    const isCourseFiltered = drawerCourseFilter !== 'ALL' && Boolean(activeDrawerCourse);
    const studentsToExport = filteredDrawerStudents;

    if (isCourseFiltered && activeDrawerCourse) {
      pushRow(['Staff Name', staffName, 'Standard', activeDrawerCourse.label, 'Month', cycleDisplay]);
    } else {
      pushRow(['Staff Name', staffName, 'Month', cycleDisplay]);
    }
    pushRow([]);
    pushRow(['S.No', 'Student Name', 'Course', 'Subject', 'Paid', 'Paid Amount', 'Splitting Amount']);

    if (studentsToExport.length === 0) {
      pushRow(['', 'No students recorded for this filter', '', '', '', 0, 0]);
    } else {
      let sumPaidAmount = 0;
      let sumSplittingAmount = 0;
      let paidStudentsCount = 0;

      studentsToExport.forEach((student, idx) => {
        const studentPaidTotal = (student.payments || []).reduce(
          (sum, p) => sum + Number(p.amountPaid || 0),
          0,
        );
        const splittingAmount = Number(student.staffRealized || 0);
        const paidStatus =
          studentPaidTotal <= 0
            ? 'Unpaid'
            : student.studentFee > 0 && studentPaidTotal < student.studentFee
              ? 'Partial'
              : 'Paid';

        if (studentPaidTotal > 0) {
          paidStudentsCount += 1;
        }
        sumPaidAmount += studentPaidTotal;
        sumSplittingAmount += splittingAmount;

        pushRow([
          idx + 1,
          student.studentName,
          student.courseName || '',
          student.matchedSubjectName || student.enrolledSubjects || '',
          paidStatus,
          Math.round(studentPaidTotal * 100) / 100,
          Math.round(splittingAmount * 100) / 100,
        ]);
      });

      pushRow([
        'Total',
        `${studentsToExport.length} Students`,
        '',
        '',
        `${paidStudentsCount} Paid`,
        Math.round(sumPaidAmount * 100) / 100,
        Math.round(sumSplittingAmount * 100) / 100,
      ]);
    }

    const csvContent = '\uFEFF' + rows.join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const safeName =
      staffName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'staff';
    const safeCourseSuffix =
      isCourseFiltered && activeDrawerCourse
        ? `-${activeDrawerCourse.label
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')}`
        : '';
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `payout-history-${safeName}${safeCourseSuffix}-${selectedMonth}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Window focus & interval re-fetch (every 60s) so new payments visibly increase totals
  useEffect(() => {
    const handleFocus = () => {
      fetchSettlements();
    };
    window.addEventListener('focus', handleFocus);
    const interval = setInterval(fetchSettlements, 60000);

    return () => {
      window.removeEventListener('focus', handleFocus);
      clearInterval(interval);
    };
  }, [fetchSettlements]);

  // Open drawer and fetch fresh detail
  const handleOpenDrawer = async (row: StaffSettlementRow) => {
    setSelectedStaffForDrawer(row);
    setDrawerCourseFilter('ALL');
    setDrawerOpen(true);
    setDrawerLoading(true);
    setDrawerError(null);
    setDrawerDetail(null);

    try {
      const detail: StaffHistoryDetail = await ApiClient.fetch(
        `/finance-analytics/staff-settlements/${row.staffId}/history?month=${selectedMonth}`,
      );
      setDrawerDetail(detail);
    } catch (err: any) {
      setDrawerError(err.message || 'Failed to load payout history details');
    } finally {
      setDrawerLoading(false);
    }
  };

  const drawerCourseTabs = (() => {
    if (!drawerDetail) return [] as Array<{ id: string; label: string; count: number }>;
    const tabMap = new Map<string, { id: string; label: string; count: number }>();

    for (const c of drawerDetail.staff?.courses || []) {
      const id = c.courseId || c.courseName;
      if (id && !tabMap.has(id)) {
        tabMap.set(id, { id, label: c.courseName, count: 0 });
      }
    }

    for (const st of drawerDetail.students || []) {
      const matchId =
        (st.courseId && tabMap.has(st.courseId) ? st.courseId : '') ||
        Array.from(tabMap.values()).find((t) => t.label === st.courseName)?.id ||
        st.courseId ||
        st.courseName ||
        '';
      if (!matchId) continue;
      if (!tabMap.has(matchId)) {
        tabMap.set(matchId, { id: matchId, label: st.courseName || matchId, count: 0 });
      }
      tabMap.get(matchId)!.count += 1;
    }

    return Array.from(tabMap.values());
  })();

  const activeDrawerCourse = drawerCourseTabs.find((t) => t.id === drawerCourseFilter) || null;

  const matchesDrawerCourse = (item: { courseId?: string; courseName?: string }) => {
    if (drawerCourseFilter === 'ALL') return true;
    if (item.courseId && item.courseId === drawerCourseFilter) return true;
    if (activeDrawerCourse && item.courseName === activeDrawerCourse.label) return true;
    return false;
  };

  const filteredDrawerStudents = drawerDetail
    ? drawerDetail.students.filter(matchesDrawerCourse)
    : [];

  const filteredDrawerLedger = drawerDetail
    ? drawerDetail.accrualLedger.filter(matchesDrawerCourse)
    : [];

  const filteredDrawerRunningTotals = (() => {
    if (!drawerDetail) return [] as number[];
    if (drawerCourseFilter === 'ALL') {
      return drawerDetail.accrualLedger.map(
        (_, idx) => drawerDetail.runningTotal[idx]?.cumulative ?? 0,
      );
    }
    let acc = 0;
    return filteredDrawerLedger.map((node) => {
      if (node.type === 'ACCRUAL') {
        acc += Number(node.amount || 0);
      }
      return acc;
    });
  })();

  const drawerComputedSummary = (() => {
    if (!drawerDetail) {
      return {
        totalEntitlement: 0,
        realizedAmount: 0,
        pendingAmount: 0,
        settledAmount: 0,
        payableBalance: 0,
        marginPct: 0,
      };
    }
    if (drawerCourseFilter === 'ALL') {
      return {
        totalEntitlement: drawerDetail.summary.totalEntitlement,
        realizedAmount: drawerDetail.summary.realizedAmount,
        pendingAmount: drawerDetail.summary.pendingAmount,
        settledAmount: drawerDetail.summary.settledAmount || 0,
        payableBalance: drawerDetail.summary.payableBalance || 0,
        marginPct: selectedStaffForDrawer?.marginPct ?? 0,
      };
    }
    const totalEntitlement = filteredDrawerStudents.reduce(
      (s, st) => s + Number(st.staffAmount || 0),
      0,
    );
    const realizedAmount = filteredDrawerStudents.reduce(
      (s, st) => s + Number(st.staffRealized || 0),
      0,
    );
    const pendingAmount = Math.max(0, totalEntitlement - realizedAmount);
    const totalStudentFeePool = filteredDrawerStudents.reduce(
      (s, st) => s + Number(st.studentFee || 0),
      0,
    );
    const marginPct =
      totalStudentFeePool > 0
        ? Number((((totalStudentFeePool - totalEntitlement) / totalStudentFeePool) * 100).toFixed(1))
        : 0;
    return {
      totalEntitlement,
      realizedAmount,
      pendingAmount,
      settledAmount: drawerDetail.summary.settledAmount || 0,
      payableBalance: drawerDetail.summary.payableBalance || 0,
      marginPct,
    };
  })();

  // Unify rows across /finance-analytics/staff-settlements and /salary/staff-settlements
  const salaryById = new Map<string, StaffSettlementDetailSummary>(
    salarySettlements.map((s) => [s.staffId, s]),
  );
  const payoutStaffSet = new Set(payoutStaffIds);

  const unifiedRows = (() => {
    const list: Array<{
      staffId: string;
      row: StaffSettlementRow | null;
      salary: StaffSettlementDetailSummary;
      accrued: number;
      settled: number;
      pending: number;
      reversalCount: number;
    }> = [];
    const seenIds = new Set<string>();

    const toFallbackSalary = (row: StaffSettlementRow): StaffSettlementDetailSummary => ({
      staffId: row.staffId,
      name: row.staffName,
      email: '',
      roles: [],
      designation: row.isGeneralStaff ? 'Academy Staff' : 'Faculty Member',
      compensationModel: row.isGeneralStaff ? 'FIXED_SALARY' : 'REVENUE_SHARING',
      fixedSalaryAmount: null,
      assignedCoursesCount: row.courses.length,
      totalEarned: row.totalEntitlement,
      totalPaid: row.settledAmount ?? 0,
      pendingSettlement: row.payableBalance ?? row.pendingAmount ?? 0,
      unsettledEntriesCount: 0,
      hasPendingSettlement: (row.payableBalance ?? row.pendingAmount ?? 0) > 0,
    });

    for (const row of settlements) {
      seenIds.add(row.staffId);
      const salary = salaryById.get(row.staffId) || toFallbackSalary(row);
      list.push({
        staffId: row.staffId,
        row,
        salary,
        accrued: salary.totalEarned,
        settled: salary.totalPaid,
        pending: salary.pendingSettlement,
        reversalCount: row.reversalCount || 0,
      });
    }

    for (const s of salarySettlements) {
      if (seenIds.has(s.staffId)) continue;
      list.push({
        staffId: s.staffId,
        row: null,
        salary: s,
        accrued: s.totalEarned,
        settled: s.totalPaid,
        pending: s.pendingSettlement,
        reversalCount: 0,
      });
    }

    return list;
  })();

  const filteredRows = unifiedRows.filter((item) => {
    if (filterType === 'PENDING' && item.pending <= 0) return false;
    if (filterType === 'REVERSALS' && item.reversalCount <= 0) return false;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    const coursesMatch = item.row?.courses?.some((c) => c.courseName.toLowerCase().includes(q));
    return (
      item.salary.name.toLowerCase().includes(q) ||
      item.salary.email.toLowerCase().includes(q) ||
      item.salary.designation.toLowerCase().includes(q) ||
      item.salary.compensationModel.toLowerCase().includes(q) ||
      Boolean(coursesMatch)
    );
  });

  return (
    <div className="space-y-4">
      {/* Unified Control Bar: Pay Period, Filters, Search, and Refresh */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-white p-3.5 rounded-2xl border border-neutral-200/90 shadow-2xs">
        <div className="flex items-center gap-2.5 flex-wrap">
          <div className="flex items-center gap-2 bg-neutral-50 px-3 py-1.5 rounded-xl border border-neutral-200 text-xs font-semibold text-neutral-700">
            <Calendar className="w-4 h-4 text-[#FF8500]" />
            <span>Pay Period:</span>
            <input
              type="month"
              value={selectedMonth}
              onChange={(e) => handleMonthSelect(e.target.value)}
              className="bg-transparent font-bold text-neutral-900 border-none outline-none cursor-pointer"
            />
          </div>

          <div className="flex items-center gap-1 bg-neutral-100/80 p-1 rounded-xl text-xs">
            <button
              type="button"
              onClick={() => setFilterType('ALL')}
              className={`px-3 py-1 rounded-lg font-bold transition cursor-pointer ${
                filterType === 'ALL' ? 'bg-white text-neutral-900 shadow-2xs' : 'text-neutral-600 hover:text-black'
              }`}
            >
              All Staff ({unifiedRows.length})
            </button>
            <button
              type="button"
              onClick={() => setFilterType('PENDING')}
              className={`px-3 py-1 rounded-lg font-bold transition cursor-pointer ${
                filterType === 'PENDING' ? 'bg-white text-neutral-900 shadow-2xs' : 'text-neutral-600 hover:text-black'
              }`}
            >
              With Pending ({unifiedRows.filter((s) => s.pending > 0).length})
            </button>
            <button
              type="button"
              onClick={() => setFilterType('REVERSALS')}
              className={`px-3 py-1 rounded-lg font-bold transition cursor-pointer ${
                filterType === 'REVERSALS' ? 'bg-white text-neutral-900 shadow-2xs' : 'text-neutral-600 hover:text-black'
              }`}
            >
              Reversals ({unifiedRows.filter((s) => s.reversalCount > 0).length})
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 w-full lg:w-auto">
          <div className="relative flex-1 sm:w-64">
            <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-neutral-400" />
            <input
              type="text"
              placeholder="Search staff, role or course..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-neutral-200 rounded-xl focus:outline-none focus:border-[#FF8500]"
            />
          </div>

          <button
            type="button"
            onClick={handleRefreshAll}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-neutral-200 hover:border-neutral-300 bg-white hover:bg-neutral-50 text-neutral-700 text-xs font-semibold rounded-xl transition cursor-pointer disabled:opacity-50 shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 flex items-center justify-between">
          <span>{errorMsg}</span>
          <button onClick={() => setErrorMsg(null)} className="text-red-500 hover:text-red-800">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Directory Table */}
      <div className="bg-white rounded-2xl border border-neutral-200/90 shadow-card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-neutral-50/80 border-b border-neutral-200 text-neutral-600 uppercase font-semibold text-[11px] tracking-wider">
                <th className="py-3 px-4">Staff Member</th>
                <th className="py-3 px-4">Assigned Courses</th>
                <th className="py-3 px-4">All Subjects</th>
                <th className="py-3 px-4">2-Subject</th>
                <th className="py-3 px-4">Single Sub</th>
                <th className="py-3 px-4 text-center">Total Students</th>
                <th className="py-3 px-4">Total Payout</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 text-neutral-800">
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-neutral-400">
                    <Users className="w-8 h-8 mx-auto mb-2 text-neutral-300" />
                    <p className="text-xs font-semibold text-neutral-700">No settlements for this month yet.</p>
                    <p className="text-[11px] text-neutral-400 mt-0.5">
                      Entitlement accrues automatically when students enroll into assigned courses.
                    </p>
                  </td>
                </tr>
              ) : (
                filteredRows.map(({ staffId, row, salary, accrued, settled, pending, reversalCount }) => {
                  const hasSettlementHistory = settled > 0 || payoutStaffSet.has(staffId);
                  return (
                    <tr key={staffId} className="hover:bg-neutral-50/80 transition-colors">
                      <td className="py-3.5 px-4 font-bold text-neutral-900">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-full bg-orange-100 text-[#CC6B00] flex items-center justify-center font-bold text-xs uppercase shadow-2xs shrink-0">
                            {salary.name ? salary.name.charAt(0) : 'S'}
                          </div>
                          <div className="min-w-0">
                            <div className="font-bold text-sm text-neutral-900">{salary.name}</div>
                            <div className="text-[11px] font-normal text-neutral-500 truncate max-w-[190px]">
                              {salary.designation}
                            </div>
                            <div className="flex items-center gap-1 flex-wrap mt-0.5">
                              <span
                                className={`text-[10px] font-semibold px-1.5 py-0.2 rounded border ${
                                  salary.compensationModel.includes('FIXED')
                                    ? 'border-blue-200 text-blue-700 bg-blue-50/60'
                                    : 'border-[#FF8500]/30 text-[#CC6B00] bg-orange-50/60'
                                }`}
                              >
                                {salary.compensationModel.replace('_', ' ')}
                              </span>
                              {reversalCount > 0 && (
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded">
                                  <AlertTriangle className="w-2.5 h-2.5" /> Reversal
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>

                      <td className="py-3.5 px-4">
                        <div className="flex flex-wrap gap-1 max-w-[200px]">
                          {!row || row.courses.length === 0 ? (
                            <span className="text-neutral-400 text-[11px] italic">General Staff</span>
                          ) : (
                            row.courses.map((c) => (
                              <span
                                key={c.courseId}
                                className="px-2 py-0.5 rounded text-[10.5px] font-semibold bg-neutral-100 text-neutral-700 border border-neutral-200/60"
                              >
                                {c.courseName}
                                {c.subjectNames && c.subjectNames.length > 0
                                  ? ` • ${c.subjectNames.join(', ')}`
                                  : ''}
                              </span>
                            ))
                          )}
                        </div>
                      </td>

                      {!row || (row.totalStudents === 0 && accrued > 0) ? (
                        <td colSpan={3} className="py-3.5 px-4 font-mono text-neutral-600">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-semibold text-xs text-neutral-800">
                              {salary.compensationModel.includes('FIXED') || row?.isGeneralStaff
                                ? 'Fixed Monthly Agreement'
                                : 'Accrued Balance'}
                            </span>
                            {(row?.proration?.isProrated || salary.isProrated) ? (
                              <span className="text-[10px] font-bold text-amber-800 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">
                                Prorated ({row?.proration?.daysWorked ?? salary.daysWorked}/
                                {row?.proration?.daysInMonth ?? salary.daysInMonth}d)
                              </span>
                            ) : accrued > 0 ? (
                              <span className="text-[10px] font-bold text-emerald-800 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200">
                                Full Month ({inr.format(row?.proration?.fullMonthlySalary || salary.fullSalaryAmount || accrued)})
                              </span>
                            ) : null}
                          </div>
                        </td>
                      ) : (
                        <>
                          <td className="py-3.5 px-4 font-mono">
                            <span className="font-bold text-neutral-900">{row.tiers.all.students} std</span>
                            <div className="text-[10px] text-neutral-500">→ {inr.format(row.tiers.all.entitlement)}</div>
                          </td>

                          <td className="py-3.5 px-4 font-mono">
                            <span className="font-bold text-neutral-900">{row.tiers.two.students} std</span>
                            <div className="text-[10px] text-neutral-500">→ {inr.format(row.tiers.two.entitlement)}</div>
                          </td>

                          <td className="py-3.5 px-4 font-mono">
                            <span className="font-bold text-neutral-900">{row.tiers.single.students} std</span>
                            <div className="text-[10px] text-neutral-500">→ {inr.format(row.tiers.single.entitlement)}</div>
                          </td>
                        </>
                      )}

                      <td className="py-3.5 px-4 text-center font-bold text-sm font-mono text-neutral-900">
                        {row?.totalStudents ?? 0}
                      </td>

                      {/* Unified Payout & Settlement Summary Cell */}
                      <td className="py-3.5 px-4">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-extrabold text-sm font-mono text-[#CC6B00]">
                            ₹{accrued.toLocaleString('en-IN')}
                          </span>
                          <span
                            className={`text-[10px] font-bold px-1.5 py-0.2 rounded-full border ${
                              pending <= 0
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                : settled > 0
                                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                                  : 'bg-orange-50 text-[#CC6B00] border-orange-200'
                            }`}
                          >
                            {pending <= 0 ? 'Settled' : settled > 0 ? 'Partial' : 'Due'}
                          </span>
                        </div>
                        <div className="text-[10.5px] font-mono mt-0.5 flex flex-wrap gap-x-2">
                          <span className="text-emerald-700 font-semibold">
                            Settled: ₹{settled.toLocaleString('en-IN')}
                          </span>
                          <span className="text-purple-700 font-bold">
                            Pending: ₹{pending.toLocaleString('en-IN')}
                          </span>
                        </div>
                        {row && row.pendingAmount > 0 && (
                          <div className="text-[10px] font-mono text-neutral-500 mt-0.5">
                            Cycle Realized {inr.format(row.realizedAmount)} / Awaiting {inr.format(row.pendingAmount)}
                          </div>
                        )}
                      </td>

                      {/* Single-Table Actions: History (Drawer) + Settlement History + Settle Now */}
                      <td className="py-3.5 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                          {row && (
                            <button
                              type="button"
                              onClick={() => handleOpenDrawer(row)}
                              title="History — Student Breakdown & Accrual Timeline"
                              aria-label="History — Student Breakdown & Accrual Timeline"
                              className="w-8 h-8 rounded-lg border border-orange-200 bg-orange-50/70 hover:bg-orange-100 text-[#FF8500] inline-flex items-center justify-center transition cursor-pointer shadow-2xs"
                            >
                              <Info className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {onOpenSettleModal && hasSettlementHistory && (
                            <button
                              type="button"
                              onClick={() => onOpenSettleModal(salary, 'history')}
                              title="Settlement History — Bank Payout & Split Payouts"
                              aria-label="Settlement History — Bank Payout & Split Payouts"
                              className="w-8 h-8 rounded-lg border border-emerald-200 bg-emerald-50/70 hover:bg-emerald-100 text-emerald-700 inline-flex items-center justify-center transition cursor-pointer shadow-2xs"
                            >
                              <Clock className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {onOpenSettleModal && (
                            pending > 0 ? (
                              <button
                                type="button"
                                onClick={() => onOpenSettleModal(salary, 'settle')}
                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#FF8500] hover:bg-[#e67800] text-white font-bold text-xs transition cursor-pointer shadow-xs"
                              >
                                <Wallet className="w-3.5 h-3.5" />
                                <span>Settle Now</span>
                              </button>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-xs text-emerald-700 font-semibold px-2 py-1">
                                <Check className="w-3.5 h-3.5" /> Settled
                              </span>
                            )
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Right-Side Drawer (Not a Modal) for Payout History */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 overflow-hidden">
          {/* Backdrop */}
          <div
            className="absolute inset-0 bg-black/40 backdrop-blur-xs transition-opacity"
            onClick={() => setDrawerOpen(false)}
          />

          {/* Drawer Panel */}
          <div className="absolute inset-y-0 right-0 max-w-full flex pl-10">
            <div className="w-screen max-w-2xl bg-white shadow-2xl border-l border-neutral-200 flex flex-col animate-in slide-in-from-right duration-200">
              {/* Drawer Header */}
              <div className="p-4 sm:p-5 border-b border-neutral-200 bg-gradient-to-r from-orange-50/40 via-neutral-50 to-white flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-neutral-900 flex items-center gap-2">
                    <Receipt className="w-4 h-4 text-[#FF8500]" />
                    Payout History — {selectedStaffForDrawer?.staffName} — {selectedMonth}
                  </h3>
                  <p className="text-xs text-neutral-500 mt-0.5">
                    Live audit trail of enrollment entitlements, student payments, and realization timeline.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleDownloadPayoutHistoryCsv}
                    disabled={drawerLoading || !drawerDetail}
                    title="Download detailed CSV report"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-orange-200 bg-orange-50 hover:bg-orange-100 text-[#C25E00] text-xs font-semibold transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => setDrawerOpen(false)}
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-neutral-400 hover:text-black hover:bg-neutral-100 transition cursor-pointer"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              {/* Drawer Body */}
              <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
                {drawerLoading ? (
                  <div className="py-20 text-center text-neutral-400 space-y-2">
                    <RefreshCw className="w-6 h-6 animate-spin mx-auto text-[#FF8500]" />
                    <p className="text-xs font-semibold">Loading fresh payout history...</p>
                  </div>
                ) : drawerError ? (
                  <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">
                    {drawerError}
                  </div>
                ) : drawerDetail ? (
                  <>
                    {/* Standard / Course Filter Bar (check 10th, 11th, 12th separately) */}
                    {drawerCourseTabs.length > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap bg-neutral-50 p-2 rounded-xl border border-neutral-200/90">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-500 px-1.5">
                          Standard:
                        </span>
                        <button
                          type="button"
                          onClick={() => setDrawerCourseFilter('ALL')}
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                            drawerCourseFilter === 'ALL'
                              ? 'bg-[#FF8500] text-white shadow-2xs'
                              : 'bg-white text-neutral-700 border border-neutral-200 hover:bg-neutral-100'
                          }`}
                        >
                          All Standards ({drawerDetail.students.length})
                        </button>
                        {drawerCourseTabs.map((tab) => (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => setDrawerCourseFilter(tab.id)}
                            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                              drawerCourseFilter === tab.id
                                ? 'bg-[#FF8500] text-white shadow-2xs'
                                : 'bg-white text-neutral-700 border border-neutral-200 hover:bg-neutral-100'
                            }`}
                          >
                            {tab.label} ({tab.count})
                          </button>
                        ))}
                      </div>
                    )}

                    {/* SECTION A: Summary Cards (Entitlement | Realized | Pending | Settled | Payable | Margin %) */}
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                      <div className="p-3 bg-neutral-50 border border-neutral-200 rounded-xl">
                        <span className="text-[10px] font-bold uppercase text-neutral-500 tracking-wider block">
                          Total Entitlement
                        </span>
                        <div className="text-lg font-bold font-mono text-neutral-900 mt-1">
                          {inr.format(drawerComputedSummary.totalEntitlement)}
                        </div>
                        <span className="text-[10px] text-neutral-400">
                          {activeDrawerCourse ? activeDrawerCourse.label : 'Fixed amount owed'}
                        </span>
                      </div>

                      <div className="p-3 bg-emerald-50/60 border border-emerald-200 rounded-xl">
                        <span className="text-[10px] font-bold uppercase text-emerald-800 tracking-wider block">
                          Realized Amount
                        </span>
                        <div className="text-lg font-bold font-mono text-emerald-700 mt-1">
                          {inr.format(drawerComputedSummary.realizedAmount)}
                        </div>
                        <span className="text-[10px] text-emerald-600">Unlocked by fees</span>
                      </div>

                      <div className="p-3 bg-amber-50/60 border border-amber-200 rounded-xl">
                        <span className="text-[10px] font-bold uppercase text-amber-800 tracking-wider block">
                          Pending Realization
                        </span>
                        <div className="text-lg font-bold font-mono text-amber-700 mt-1">
                          {inr.format(drawerComputedSummary.pendingAmount)}
                        </div>
                        <span className="text-[10px] text-amber-600">Awaiting student fees</span>
                      </div>

                      <div className="p-3 bg-blue-50/60 border border-blue-200 rounded-xl">
                        <span className="text-[10px] font-bold uppercase text-blue-800 tracking-wider block">
                          Settled Amount
                        </span>
                        <div className="text-lg font-bold font-mono text-blue-700 mt-1">
                          {inr.format(drawerComputedSummary.settledAmount)}
                        </div>
                        <span className="text-[10px] text-blue-600">
                          {activeDrawerCourse ? 'Overall paid to faculty' : 'Paid out to faculty'}
                        </span>
                      </div>

                      <div className="p-3 bg-purple-50/60 border border-purple-200 rounded-xl">
                        <span className="text-[10px] font-bold uppercase text-purple-800 tracking-wider block">
                          Payable Balance
                        </span>
                        <div className="text-lg font-bold font-mono text-purple-700 mt-1">
                          {inr.format(drawerComputedSummary.payableBalance)}
                        </div>
                        <span className="text-[10px] text-purple-600">
                          {activeDrawerCourse ? 'Overall Realized - Settled' : 'Realized - Settled'}
                        </span>
                      </div>

                      <div className="p-3 bg-neutral-50 border border-neutral-200 rounded-xl">
                        <span className="text-[10px] font-bold uppercase text-neutral-600 tracking-wider block">
                          Academy Margin
                        </span>
                        <div className="text-lg font-bold font-mono text-neutral-800 mt-1">
                          {drawerComputedSummary.marginPct}%
                        </div>
                        <span className="text-[10px] text-neutral-500">Retained net share</span>
                      </div>
                    </div>

                    {/* SECTION B: Student Breakdown Table */}
                    <div className="space-y-2">
                      <h4 className="text-xs font-bold uppercase tracking-wider text-neutral-800 flex items-center justify-between gap-1.5">
                        <span className="flex items-center gap-1.5">
                          <Users className="w-3.5 h-3.5 text-[#FF8500]" />
                          <span>Student Entitlement & Fee Breakdown</span>
                        </span>
                        {activeDrawerCourse && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange-50 text-[#CC6B00] border border-orange-200 normal-case">
                            {activeDrawerCourse.label} ({filteredDrawerStudents.length})
                          </span>
                        )}
                      </h4>

                      <div className="border border-neutral-200 rounded-xl overflow-hidden bg-white">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 uppercase font-semibold text-[10px]">
                              <th className="py-2.5 px-3">Student</th>
                              <th className="py-2.5 px-3">Tier</th>
                              <th className="py-2.5 px-3">Student Fee</th>
                              <th className="py-2.5 px-3">Staff Amount</th>
                              <th className="py-2.5 px-3">Paid?</th>
                              <th className="py-2.5 px-3 text-right">Staff Realized</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-neutral-100">
                            {filteredDrawerStudents.length === 0 ? (
                              <tr>
                                <td colSpan={6} className="py-6 text-center text-neutral-400 text-xs">
                                  No enrolled students in this standard for this pay period.
                                </td>
                              </tr>
                            ) : (
                              filteredDrawerStudents.map((std, idx) => (
                                <tr
                                  key={`${std.studentId}-${std.assignmentId || std.courseId || idx}`}
                                  className="hover:bg-neutral-50/60"
                                >
                                  <td className="py-2 px-3">
                                    <div className="font-semibold text-neutral-900">{std.studentName}</div>
                                    {(std.courseName || std.matchedSubjectName || std.enrolledSubjects) && (
                                      <div className="text-[10px] font-medium text-neutral-500 flex items-center gap-1 flex-wrap mt-0.5">
                                        {drawerCourseFilter === 'ALL' && std.courseName && (
                                          <span>{std.courseName}</span>
                                        )}
                                        {(std.matchedSubjectName || std.enrolledSubjects) && (
                                          <span className="px-1.5 py-0.2 rounded bg-orange-50 text-[#CC6B00] border border-orange-200/70 font-semibold">
                                            {std.matchedSubjectName || std.enrolledSubjects}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-2 px-3">
                                    <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-neutral-100 text-neutral-700 border border-neutral-200">
                                      {std.tier}
                                    </span>
                                  </td>
                                  <td className="py-2 px-3 font-mono text-neutral-600">{inr.format(std.studentFee)}</td>
                                  <td className="py-2 px-3 font-mono font-bold text-neutral-900">{inr.format(std.staffAmount)}</td>
                                  <td className="py-2 px-3">
                                    {(() => {
                                      const totalPaid = std.payments.reduce((s, p) => s + p.amountPaid, 0);
                                      if (totalPaid <= 0) {
                                        return <span className="text-neutral-400 text-[10px] italic">Unpaid</span>;
                                      }
                                      const isPartialPaid = std.studentFee > 0 && totalPaid < std.studentFee;
                                      return (
                                        <div>
                                          <span
                                            title={std.payments
                                              .map((p) => `${p.receiptNumber || p.invoiceId}: ₹${p.amountPaid.toLocaleString('en-IN')}`)
                                              .join(' | ')}
                                            className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-bold border ${
                                              isPartialPaid
                                                ? 'bg-amber-50 text-amber-800 border-amber-200'
                                                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                            }`}
                                          >
                                            <CheckCircle2 className="w-2.5 h-2.5" />
                                            {inr.format(totalPaid)}
                                            {isPartialPaid ? ' (Partial)' : ''}
                                          </span>
                                          {std.payments.length > 1 && (
                                            <div className="text-[9.5px] text-amber-700 font-medium mt-0.5">
                                              {std.payments.length} receipts:{' '}
                                              {std.payments
                                                .map((p) => `${p.receiptNumber || p.invoiceId} (${inr.format(p.amountPaid)})`)
                                                .join(' + ')}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}
                                  </td>
                                  <td className="py-2 px-3 text-right font-mono font-bold text-emerald-700">
                                    {inr.format(std.staffRealized)}
                                  </td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    {/* SECTION C: Payment / Accrual Vertical Timeline */}
                    <div className="space-y-3">
                      <h4 className="text-xs font-bold uppercase tracking-wider text-neutral-800 flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-[#FF8500]" />
                        <span>Payment / Accrual Monotonic Timeline</span>
                      </h4>

                      <div className="relative pl-6 space-y-4 before:absolute before:left-2 before:top-2 before:bottom-2 before:w-0.5 before:bg-neutral-200">
                        {filteredDrawerLedger.length === 0 ? (
                          <p className="text-xs text-neutral-400 italic">No timeline events recorded.</p>
                        ) : (
                          filteredDrawerLedger.map((node, idx) => {
                            const runningCumulative = filteredDrawerRunningTotals[idx] ?? 0;
                            const isAccrual = node.type === 'ACCRUAL';

                            return (
                              <div key={`${node.at}-${idx}`} className="relative group">
                                {/* Dot indicator */}
                                <div
                                  className={`absolute -left-6 top-1 w-3.5 h-3.5 rounded-full border-2 border-white shadow-xs ${
                                    isAccrual ? 'bg-emerald-500' : 'bg-amber-500'
                                  }`}
                                />

                                <div className="p-3 bg-neutral-50/80 hover:bg-neutral-50 border border-neutral-200/80 rounded-xl transition space-y-1">
                                  <div className="flex items-center justify-between text-xs gap-2">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="text-[10.5px] font-mono text-neutral-400">
                                        {new Date(node.at).toLocaleDateString('en-IN', {
                                          month: 'short',
                                          day: 'numeric',
                                          hour: '2-digit',
                                          minute: '2-digit',
                                          hour12: true,
                                        })}
                                      </span>
                                      <span className="font-bold text-neutral-900">{node.studentName}</span>
                                      {drawerCourseFilter === 'ALL' && node.courseName && (
                                        <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-orange-50 text-[#CC6B00] border border-orange-200">
                                          {node.courseName}
                                          {node.subjectName ? ` • ${node.subjectName}` : ''}
                                        </span>
                                      )}
                                      {drawerCourseFilter !== 'ALL' && node.subjectName && (
                                        <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-orange-50 text-[#CC6B00] border border-orange-200">
                                          {node.subjectName}
                                        </span>
                                      )}
                                      <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-neutral-200/80 text-neutral-700">
                                        {node.tier}
                                      </span>
                                    </div>

                                    {isAccrual ? (
                                      <span className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                                        Accrued {inr.format(node.amount)}
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-amber-100 text-amber-800 border border-amber-200">
                                        Reversal logged
                                      </span>
                                    )}
                                  </div>

                                  {node.note && (
                                    <p className="text-[11px] text-neutral-500 italic">{node.note}</p>
                                  )}

                                  {/* Cumulative Running Total */}
                                  <div className="pt-1 border-t border-neutral-200/60 flex items-center justify-between text-[11px]">
                                    <span className="text-neutral-500 font-medium">Running Total:</span>
                                    <span className="font-mono font-black text-neutral-900 text-xs">
                                      {inr.format(runningCumulative)}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  </>
                ) : null}
              </div>

              {/* Drawer Footer */}
              <div className="p-4 border-t border-neutral-200 bg-neutral-50/60 flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={handleDownloadPayoutHistoryCsv}
                  disabled={drawerLoading || !drawerDetail}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-white hover:bg-orange-50 text-[#C25E00] border border-orange-200 text-xs font-semibold rounded-xl transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Download className="w-4 h-4" />
                  Download CSV
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="px-4 py-2 bg-neutral-900 hover:bg-black text-white text-xs font-semibold rounded-xl transition cursor-pointer"
                >
                  Close History
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
