/**
 * Pure sorting and numeric helpers for Class-Wise & Multi-Class Revenue Reports.
 */

export function extractClassSortOrder(name?: string | null, code?: string | null): number {
  const combined = `${name || ''} ${code || ''}`;
  const match = combined.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/i);
  if (match && match[1]) {
    const num = parseInt(match[1], 10);
    if (!Number.isNaN(num)) return num;
  }
  return Number.MAX_SAFE_INTEGER;
}

export function compareClassesNaturally(
  a: { name?: string | null; code?: string | null },
  b: { name?: string | null; code?: string | null },
): number {
  const numA = extractClassSortOrder(a.name, a.code);
  const numB = extractClassSortOrder(b.name, b.code);
  if (numA !== numB) return numA - numB;
  return String(a.name || '').localeCompare(String(b.name || ''));
}

export interface ClassSubjectSummary {
  subjectId: string | null;
  subjectName: string;
  enrolledStudentsCount: number;
  billedAmount: number;
  collectedAmount: number;
  outstandingAmount: number;
}

export interface ClassRevenueRow {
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

export interface MultiClassCombinedSummary {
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

export interface ClassDetailedEntry {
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

export function roundMoney(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function computeCollectionRatePct(collected: number, outstanding: number): number {
  const denom = Math.max(0, collected) + Math.max(0, outstanding);
  if (denom <= 0) return 0;
  return Math.round((Math.max(0, collected) / denom) * 1000) / 10;
}
