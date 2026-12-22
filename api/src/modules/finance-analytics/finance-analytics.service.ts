import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { Decimal } from '@prisma/client/runtime/library';
import {
  calculateStaffSettlement,
  calculateMonthlySalaryProration,
  parseStaffSettlementRule,
  resolveStudentFeeForTier,
  doesStudentEnrollmentsMatchAssignment,
  doesInvoiceScopeMatchAssignment,
  getInvoiceNetPayable,
  resolveEffectiveInvoiceSubjectId,
  StudentTier,
} from '../staff/staff-settlement.helper';
import {
  ClassDetailedEntry,
  ClassRevenueRow,
  MultiClassCombinedSummary,
  compareClassesNaturally,
  computeCollectionRatePct,
  roundMoney,
} from './class-collections-report.helper';
import { isStaleHistoricalUnpaidInvoice } from '../fees/fees.service';

@Injectable()
export class FinanceAnalyticsService {
  private readonly logger = new Logger(FinanceAnalyticsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Formats a YYYY-MM string into human-readable "MonthName YYYY" (e.g. "November 2026")
   */
  private formatCycleLabel(targetMonth: string): string {
    const [yearStr, monthStr] = (targetMonth || '').split('-');
    const monthNames = [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ];
    const idx = parseInt(monthStr, 10) - 1;
    if (idx >= 0 && idx < 12 && yearStr) {
      return `${monthNames[idx]} ${yearStr}`;
    }
    return targetMonth;
  }

  private extractExplicitCycleMonth(text?: string | null): string | null {
    const raw = String(text || '').trim().toLowerCase().replace(/,/g, '').replace(/\s+/g, ' ');
    if (!raw) return null;

    const ymMatch = raw.match(/\b(\d{4})-(\d{2})\b/);
    if (ymMatch) {
      const m = parseInt(ymMatch[2], 10);
      if (m >= 1 && m <= 12) return `${ymMatch[1]}-${ymMatch[2]}`;
    }

    const months = [
      'january', 'february', 'march', 'april', 'may', 'june',
      'july', 'august', 'september', 'october', 'november', 'december',
    ];
    const shortMonths = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const nameMatch = raw.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{4})\b/i);
    if (nameMatch) {
      const token = nameMatch[1].toLowerCase();
      let idx = months.indexOf(token);
      if (idx === -1) idx = shortMonths.indexOf(token);
      if (idx >= 0) {
        return `${nameMatch[2]}-${String(idx + 1).padStart(2, '0')}`;
      }
    }

    return null;
  }

  private getInvoiceExplicitCycleMonth(invoice: any): string | null {
    if (!invoice) return null;
    const snapCycle =
      invoice.configurationSnapshot && typeof invoice.configurationSnapshot === 'object'
        ? (invoice.configurationSnapshot as any).billingCycle
        : null;
    const fromSnap = this.extractExplicitCycleMonth(snapCycle);
    if (fromSnap) return fromSnap;

    const fromBp = this.extractExplicitCycleMonth(invoice.billingPeriod);
    if (fromBp) return fromBp;

    if (Array.isArray(invoice.lines)) {
      for (const l of invoice.lines) {
        const fromLine = this.extractExplicitCycleMonth(l?.description);
        if (fromLine) return fromLine;
      }
    }

    // Monthly invoice without explicit month label anchors to invoice creation month (matching FeesService)
    const bpUpper = String(invoice.billingPeriod || '').trim().toUpperCase();
    if ((!bpUpper || bpUpper === 'MONTHLY') && invoice.createdAt) {
      const invCreated = new Date(invoice.createdAt);
      if (!Number.isNaN(invCreated.getTime())) {
        return `${invCreated.getFullYear()}-${String(invCreated.getMonth() + 1).padStart(2, '0')}`;
      }
    }

    return null;
  }

  /**
   * Checks whether a completed Payment record belongs to the requested monthly cycle (YYYY-MM).
   * Priority 1: Explicit `[Cycle: Month Year]` tag in `payment.notes`.
   * Priority 2: Linked invoice `billingCycle` / `billingPeriod` month when explicitly specified.
   * Priority 3: `payment.paidAt` falling within `targetMonth` when no explicit cycle is specified.
   */
  private doesPaymentMatchMonthlyCycle(payment: any, targetMonth: string): boolean {
    if (!payment || payment.status !== 'COMPLETED' || payment.reversedAt) {
      return false;
    }

    const cycleLabel = this.formatCycleLabel(targetMonth).toLowerCase();
    const notes = typeof payment.notes === 'string' ? payment.notes : '';
    const cycleMatch = notes.match(/\[Cycle:\s*([^\]]+)\]/i);

    if (cycleMatch && cycleMatch[1]) {
      const normalizedNoteCycle = cycleMatch[1].trim().toLowerCase().replace(/,/g, '').replace(/\s+/g, ' ');
      const extractedNoteMonth = this.extractExplicitCycleMonth(normalizedNoteCycle);
      if (
        normalizedNoteCycle === cycleLabel ||
        normalizedNoteCycle === targetMonth.toLowerCase() ||
        extractedNoteMonth === targetMonth
      ) {
        return true;
      }
      return false;
    }

    const activeAllocs = Array.isArray(payment.allocations)
      ? payment.allocations.filter((a: any) => !a.isReversed && a.invoice)
      : [];
    const invoiceMonths = activeAllocs
      .map((a: any) => this.getInvoiceExplicitCycleMonth(a.invoice))
      .filter(Boolean) as string[];

    if (invoiceMonths.length > 0) {
      return invoiceMonths.includes(targetMonth);
    }

    if (payment.paidAt) {
      const d = new Date(payment.paidAt);
      if (!isNaN(d.getTime())) {
        const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        return ym === targetMonth;
      }
    }

    return false;
  }

  /**
   * Resolves the configured student fee for a given Standard (classId) and StudentTier from active CourseFeeConfigs.
   */
  private resolveStudentFeeForTier(
    feeConfigs: any[],
    classId?: string | null,
    tier?: string | null,
    subjectId?: string | null,
  ): number {
    return resolveStudentFeeForTier(feeConfigs, classId, tier, subjectId);
  }

  private usesPaidAmountPercentageBasis(
    compensationRule: unknown,
    tier?: string | null,
    fallbackShare: number = 70,
  ): boolean {
    if (!compensationRule) return false;
    const parsed = parseStaffSettlementRule(compensationRule, fallbackShare);
    const cfg = parsed.config;
    if (cfg?.percentageBasis === 'BILLED_AMOUNT') return false;
    if (parsed.mode === 'REVENUE_SHARE_PERCENTAGE' || parsed.mode === 'LEGACY') return true;
    if (parsed.mode !== 'STUDENT_TIER_BASED' || !cfg) return false;
    const normalized =
      tier === 'TWO_SUBJECTS' ? 'TWO_SUBJECTS' : tier === 'SINGLE' || tier === 'SINGLE_SUBJECT' ? 'SINGLE' : 'ALL';
    if (normalized === 'ALL') return cfg.allSubjects?.type === 'PERCENTAGE';
    if (normalized === 'TWO_SUBJECTS') return cfg.twoSubjects?.type === 'PERCENTAGE';
    return cfg.singleSubject?.type === 'PERCENTAGE';
  }

  private resolveLedgerStudentFee(ledger: any, feeConfigs: any[]): number {
    if (ledger?.invoice && ledger.invoice.status !== 'CANCELLED') {
      const net = getInvoiceNetPayable(ledger.invoice);
      if (net > 0) return net;
    }
    return this.resolveStudentFeeForTier(
      feeConfigs,
      ledger?.assignment?.classId,
      ledger?.tier,
      ledger?.assignment?.subjectId,
    );
  }

  private doesLedgerMatchPeriod(
    ledger: { payPeriod?: string | null; createdAt?: Date | string | null },
    targetMonth: string,
  ): boolean {
    if (ledger.payPeriod) {
      return ledger.payPeriod === targetMonth;
    }
    if (!ledger.createdAt) return false;
    const d = new Date(ledger.createdAt);
    if (Number.isNaN(d.getTime())) return false;
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    return ym === targetMonth;
  }

  private getRawInvoiceExplicitSubjectId(invoice: any): string | null {
    if (!invoice) return null;
    if (invoice.subjectId) return invoice.subjectId;
    const lineSubjects = Array.from(
      new Set(
        (Array.isArray(invoice.lines) ? invoice.lines : [])
          .map((l: any) => l?.subjectId)
          .filter(Boolean) as string[],
      ),
    );
    return lineSubjects.length === 1 ? lineSubjects[0] : null;
  }

  private collectDistinctSubjectInvoiceClasses(
    invoices: any[],
    targetMonth?: string,
  ): Set<string> {
    const subjectsByStudentClass = new Map<string, Set<string>>();
    for (const inv of invoices) {
      if (!inv || inv.status === 'CANCELLED' || !inv.studentId || !inv.classId) continue;
      if (targetMonth) {
        const invMonth = this.getInvoiceExplicitCycleMonth(inv);
        if (invMonth && invMonth !== targetMonth) continue;
      }
      const rawSub = this.getRawInvoiceExplicitSubjectId(inv);
      if (!rawSub) continue;
      const key = `${inv.studentId}::${inv.classId}`;
      const set = subjectsByStudentClass.get(key) || new Set<string>();
      set.add(rawSub);
      subjectsByStudentClass.set(key, set);
    }

    const result = new Set<string>();
    for (const [key, set] of subjectsByStudentClass.entries()) {
      if (set.size >= 2) {
        result.add(key);
      }
    }
    return result;
  }

  private resolveStudentTierFromCount(subjectCount: number): StudentTier {
    if (subjectCount === 1) return 'SINGLE';
    if (subjectCount === 2) return 'TWO_SUBJECTS';
    return 'ALL';
  }

  private isAssignmentActiveForMonth(assign: any, targetMonth: string): boolean {
    if (!assign || assign.isActive === false) return false;
    const [yStr, mStr] = (targetMonth || '').split('-');
    const y = parseInt(yStr, 10);
    const m = parseInt(mStr, 10);
    if (Number.isNaN(y) || Number.isNaN(m)) return true;

    const startOfMonth = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
    const endOfMonth = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

    let effectiveStart: Date | null = assign.effectiveFrom ? new Date(assign.effectiveFrom) : null;
    if (effectiveStart && assign.createdAt && assign.user) {
      const createdAtMs = new Date(assign.createdAt).getTime();
      const wasAutoDefaultedToCreateTime =
        !Number.isNaN(createdAtMs) && Math.abs(effectiveStart.getTime() - createdAtMs) < 5 * 60 * 1000;
      if (wasAutoDefaultedToCreateTime) {
        const userAnchorRaw =
          assign.user.compensationEffectiveDate || assign.user.dateOfJoining || assign.user.createdAt;
        if (userAnchorRaw) {
          const userAnchor = new Date(userAnchorRaw);
          if (!Number.isNaN(userAnchor.getTime()) && userAnchor < effectiveStart) {
            effectiveStart = userAnchor;
          }
        }
      }
    }

    if (effectiveStart && effectiveStart > endOfMonth) {
      return false;
    }
    if (assign.effectiveTo && new Date(assign.effectiveTo) < startOfMonth) {
      return false;
    }
    return true;
  }

  /**
   * Synchronizes StaffAccrualLedger rows for a given monthly cycle (YYYY-MM) from live
   * active StaffCourseAssignments, active StudentBatchEnrollments, and monthly cycle Payments.
   */
  private async syncMonthlyAccruals(targetMonth: string, filterStaffId?: string) {
    if (
      !(this.prisma as any).studentBatchEnrollment?.findMany ||
      !(this.prisma as any).staffCourseAssignment?.findMany
    ) {
      return;
    }

    try {
      const rawAssignments = await this.prisma.staffCourseAssignment.findMany({
        where: {
          isActive: true,
          ...(filterStaffId ? { userId: filterStaffId } : {}),
        },
        include: {
          user: true,
          class: true,
          subject: true,
        },
      });

      const activeAssignments = (rawAssignments || []).filter(
        (a: any) =>
          this.isAssignmentActiveForMonth(a, targetMonth) &&
          a.user?.compensationModel !== 'FIXED_SALARY',
      );

      if (activeAssignments.length === 0) {
        if (
          filterStaffId &&
          (this.prisma as any).staffAccrualLedger?.deleteMany
        ) {
          // Only clean stale accruals if enrollments subsystem is active
          const anyEnrolls = await this.prisma.studentBatchEnrollment.findMany({
            take: 1,
          });
          if (Array.isArray(anyEnrolls) && anyEnrolls.length > 0) {
            await (this.prisma as any).staffAccrualLedger.deleteMany({
              where: {
                staffId: filterStaffId,
                payPeriod: targetMonth,
                type: 'ACCRUAL',
              },
            });
          }
        }
        return;
      }

      const classIds = Array.from(
        new Set(activeAssignments.map((a: any) => a.classId).filter(Boolean)),
      ) as string[];

      if (classIds.length === 0) {
        return;
      }

      const enrollments = await this.prisma.studentBatchEnrollment.findMany({
        where: {
          isActive: true,
          batch: { classId: { in: classIds } },
        },
        include: {
          student: true,
          batch: true,
          subject: true,
        },
      });

      // If no live enrollments exist (e.g., isolated unit test mocks), skip auto-sync
      if (!Array.isArray(enrollments) || enrollments.length === 0) {
        return;
      }

      const feeConfigs = await this.prisma.courseFeeConfig.findMany({
        where: { isActive: true },
      });

      const skippedRows: any[] = (this.prisma as any).studentFeeSkip?.findMany
        ? await (this.prisma as any).studentFeeSkip.findMany({
            where: { payPeriod: targetMonth },
            select: { studentId: true },
          })
        : [];
      const skippedStudentIds = new Set(skippedRows.map((r: any) => r.studentId));

      // Group active enrollments by studentId::classId
      interface StudentClassEnrollmentGroup {
        studentId: string;
        classId: string;
        batchIds: Set<string>;
        subjectIds: Set<string>;
        subjectNames: Set<string>;
        enrollments: Array<{
          batchId: string | null;
          subjectId: string | null;
          classId: string;
        }>;
        hasAllSubjectsBatchEnrollment: boolean;
        earliestStartDate: Date;
        studentTier: StudentTier;
      }

      const studentClassGroups = new Map<string, StudentClassEnrollmentGroup>();

      for (const en of enrollments as any[]) {
        if (
          !en.student ||
          ['WITHDRAWN', 'INACTIVE', 'DROPPED'].includes(en.student.status) ||
          skippedStudentIds.has(en.studentId)
        ) {
          continue;
        }
        const classId = en.batch?.classId;
        if (!classId) continue;

        const key = `${en.studentId}::${classId}`;
        if (!studentClassGroups.has(key)) {
          studentClassGroups.set(key, {
            studentId: en.studentId,
            classId,
            batchIds: new Set<string>(),
            subjectIds: new Set<string>(),
            subjectNames: new Set<string>(),
            enrollments: [],
            hasAllSubjectsBatchEnrollment: false,
            earliestStartDate: en.startDate ? new Date(en.startDate) : new Date(),
            studentTier: 'ALL',
          });
        }

        const group = studentClassGroups.get(key)!;
        group.enrollments.push({
          batchId: en.batchId || null,
          subjectId: en.subjectId || null,
          classId,
        });
        if (en.batchId) group.batchIds.add(en.batchId);
        if (en.subjectId) {
          group.subjectIds.add(en.subjectId);
          if (en.subject?.name) group.subjectNames.add(en.subject.name);
        } else {
          group.hasAllSubjectsBatchEnrollment = true;
        }
        if (en.startDate && new Date(en.startDate) < group.earliestStartDate) {
          group.earliestStartDate = new Date(en.startDate);
        }
      }

      for (const group of studentClassGroups.values()) {
        if (
          group.hasAllSubjectsBatchEnrollment ||
          group.subjectIds.size >= 3 ||
          group.subjectIds.size === 0
        ) {
          group.studentTier = 'ALL';
        } else if (group.subjectIds.size === 2) {
          group.studentTier = 'TWO_SUBJECTS';
        } else {
          group.studentTier = 'SINGLE';
        }
      }

      // Fetch completed student payments to determine paid amount in targetMonth
      const allStudentIds = Array.from(
        new Set(Array.from(studentClassGroups.values()).map((g) => g.studentId)),
      );

      const payments: any[] = (this.prisma as any).payment?.findMany
        ? await (this.prisma as any).payment.findMany({
            where: {
              studentId: { in: allStudentIds },
              status: 'COMPLETED',
              reversedAt: null,
            },
            include: {
              allocations: {
                where: { isReversed: false },
                include: { invoice: { include: { lines: true } } },
              },
            },
            orderBy: { paidAt: 'asc' },
          })
        : [];

      const invoices: any[] = (this.prisma as any).feeInvoice?.findMany
        ? await (this.prisma as any).feeInvoice.findMany({
            where: {
              studentId: { in: allStudentIds },
              status: { not: 'CANCELLED' },
            },
            include: { lines: true },
            orderBy: { createdAt: 'desc' },
          })
        : [];

      const advanceAllocations: any[] =
        allStudentIds.length > 0 && (this.prisma as any).studentAdvanceAllocation?.findMany
          ? await (this.prisma as any).studentAdvanceAllocation.findMany({
              where: {
                advance: { studentId: { in: allStudentIds } },
              },
              include: {
                advance: { select: { studentId: true } },
                invoice: { include: { lines: true } },
              },
              orderBy: { allocatedAt: 'asc' },
            })
          : [];

      const distinctSubjectClasses = this.collectDistinctSubjectInvoiceClasses(invoices, targetMonth);
      const getScopeOptions = (studentId: string, classId: string) => {
        const key = `${studentId}::${classId}`;
        const grp = studentClassGroups.get(key);
        return {
          enrolledSubjectCount: grp ? grp.subjectIds.size : 0,
          classId,
          studentTier: grp?.studentTier || null,
          feeConfigs,
          hasDistinctSubjectInvoicesInClass: distinctSubjectClasses.has(key),
        };
      };

      const cycleLabelLower = this.formatCycleLabel(targetMonth).toLowerCase();
      // Key: studentId::classId::(subjectId | 'CLASS_WIDE')
      const invoiceByStudentScope = new Map<
        string,
        { id: string; netAmount: number; isCycleMatch: boolean }
      >();
      for (const inv of invoices) {
        if (!inv.classId) continue;
        const explicitSub = resolveEffectiveInvoiceSubjectId(
          inv,
          getScopeOptions(inv.studentId, inv.classId),
        );
        const scopeKey = `${inv.studentId}::${inv.classId}::${explicitSub || 'CLASS_WIDE'}`;
        const bp = String(inv.billingPeriod || '').toLowerCase();
        const invCycleMonth = this.getInvoiceExplicitCycleMonth(inv);
        const isCycleMatch =
          invCycleMonth === targetMonth ||
          bp.includes(cycleLabelLower) ||
          bp.includes(targetMonth.toLowerCase());
        const netAmount = getInvoiceNetPayable(inv);
        const existing = invoiceByStudentScope.get(scopeKey);
        if (!existing || (!existing.isCycleMatch && isCycleMatch)) {
          invoiceByStudentScope.set(scopeKey, { id: inv.id, netAmount, isCycleMatch });
        }
      }

      // Map of studentId::classId::(subjectId | 'CLASS_WIDE') -> { paidAmount, latestInvoiceId, latestPaidAt }
      const monthlyPaymentByScope = new Map<
        string,
        { paidAmount: number; latestInvoiceId: string | null; latestPaidAt: Date | null }
      >();

      const addScopedPayment = (
        scopeKey: string,
        amount: number,
        invoiceId: string | null,
        paidAt: Date | null,
      ) => {
        const prev = monthlyPaymentByScope.get(scopeKey) || {
          paidAmount: 0,
          latestInvoiceId: null,
          latestPaidAt: null,
        };
        prev.paidAmount += amount;
        prev.latestInvoiceId = invoiceId || prev.latestInvoiceId;
        if (paidAt && (!prev.latestPaidAt || paidAt > prev.latestPaidAt)) {
          prev.latestPaidAt = paidAt;
        }
        monthlyPaymentByScope.set(scopeKey, prev);
      };

      for (const p of payments) {
        if (!this.doesPaymentMatchMonthlyCycle(p, targetMonth)) {
          continue;
        }

        const allocations = Array.isArray(p.allocations) ? p.allocations : [];
        const hasExplicitNoteCycle =
          typeof p.notes === 'string' && /\[Cycle:\s*[^\]]+\]/i.test(p.notes);
        const paidAt = p.paidAt ? new Date(p.paidAt) : null;

        if (allocations.length > 0) {
          for (const alloc of allocations) {
            if (alloc.isReversed) continue;
            if (!hasExplicitNoteCycle) {
              const allocInvMonth = this.getInvoiceExplicitCycleMonth(alloc.invoice);
              if (allocInvMonth && allocInvMonth !== targetMonth) {
                continue;
              }
            }
            const allocClassId = alloc.invoice?.classId;
            if (!allocClassId) continue;
            const explicitSub = resolveEffectiveInvoiceSubjectId(
              alloc.invoice,
              getScopeOptions(p.studentId, allocClassId),
            );
            const scopeKey = `${p.studentId}::${allocClassId}::${explicitSub || 'CLASS_WIDE'}`;
            addScopedPayment(
              scopeKey,
              Number(alloc.allocatedAmount || 0),
              alloc.invoiceId || null,
              paidAt,
            );
          }
        } else {
          // Unallocated payment fallback: only credit CLASS_WIDE when student has exactly one enrolled class
          const studentGroups = Array.from(studentClassGroups.values()).filter(
            (g) => g.studentId === p.studentId,
          );
          if (studentGroups.length === 1) {
            const g = studentGroups[0];
            addScopedPayment(
              `${p.studentId}::${g.classId}::CLASS_WIDE`,
              Number(p.amount || 0),
              null,
              paidAt,
            );
          }
        }
      }

      // Include Student Advance wallet allocations applied to targetMonth fee invoices
      for (const advAlloc of advanceAllocations) {
        const inv = advAlloc.invoice;
        const advStudentId = advAlloc.advance?.studentId || inv?.studentId;
        if (!inv || !inv.classId || !advStudentId) continue;

        const invMonth = this.getInvoiceExplicitCycleMonth(inv);
        const allocAt = advAlloc.allocatedAt ? new Date(advAlloc.allocatedAt) : null;
        const allocMonth =
          allocAt && !Number.isNaN(allocAt.getTime())
            ? `${allocAt.getFullYear()}-${String(allocAt.getMonth() + 1).padStart(2, '0')}`
            : null;
        const matchesCycle = invMonth ? invMonth === targetMonth : allocMonth === targetMonth;
        if (!matchesCycle) continue;

        const explicitSub = resolveEffectiveInvoiceSubjectId(
          inv,
          getScopeOptions(advStudentId, inv.classId),
        );
        const scopeKey = `${advStudentId}::${inv.classId}::${explicitSub || 'CLASS_WIDE'}`;
        addScopedPayment(
          scopeKey,
          Number(advAlloc.allocatedAmount || 0),
          inv.id || null,
          allocAt,
        );
      }

      const validLedgerIds = new Set<string>();

      // Sync accruals for each active assignment & strictly matching enrolled students
      for (const assign of activeAssignments as any[]) {
        const classGroups = Array.from(studentClassGroups.values()).filter(
          (g) => g.classId === assign.classId,
        );

        for (const group of classGroups) {
          // STRICT subject & batch matching:
          // Subject-specific staff assignments ONLY match students enrolled in that exact subject (and batch if specified)
          if (!doesStudentEnrollmentsMatchAssignment(assign, group.enrollments)) {
            continue;
          }

          const classWidePay = monthlyPaymentByScope.get(
            `${group.studentId}::${assign.classId}::CLASS_WIDE`,
          );
          const subjectPay = assign.subjectId
            ? monthlyPaymentByScope.get(
                `${group.studentId}::${assign.classId}::${assign.subjectId}`,
              )
            : null;

          let paidInCycle = 0;
          let latestInvoiceId: string | null = null;
          let latestPaidAt: Date | null = null;

          if (assign.subjectId) {
            paidInCycle = (subjectPay?.paidAmount || 0) + (classWidePay?.paidAmount || 0);
            latestInvoiceId = subjectPay?.latestInvoiceId || classWidePay?.latestInvoiceId || null;
            latestPaidAt = subjectPay?.latestPaidAt || classWidePay?.latestPaidAt || null;
          } else {
            // Class-wide staff assignment sums class-wide + any subject-specific payments in this class
            let totalClassPaid = classWidePay?.paidAmount || 0;
            let bestInvId = classWidePay?.latestInvoiceId || null;
            let bestPaidAt = classWidePay?.latestPaidAt || null;
            const prefix = `${group.studentId}::${assign.classId}::`;
            for (const [k, v] of monthlyPaymentByScope.entries()) {
              if (k.startsWith(prefix) && k !== `${prefix}CLASS_WIDE`) {
                totalClassPaid += v.paidAmount;
                if (!bestInvId && v.latestInvoiceId) bestInvId = v.latestInvoiceId;
                if (v.latestPaidAt && (!bestPaidAt || v.latestPaidAt > bestPaidAt)) {
                  bestPaidAt = v.latestPaidAt;
                }
              }
            }
            paidInCycle = totalClassPaid;
            latestInvoiceId = bestInvId;
            latestPaidAt = bestPaidAt;
          }

          const subjectInvInfo = assign.subjectId
            ? invoiceByStudentScope.get(
                `${group.studentId}::${assign.classId}::${assign.subjectId}`,
              )
            : null;
          const classWideInvInfo = invoiceByStudentScope.get(
            `${group.studentId}::${assign.classId}::CLASS_WIDE`,
          );
          const invoiceInfo = subjectInvInfo || classWideInvInfo || null;
          const invoiceId = latestInvoiceId || invoiceInfo?.id || null;
          const occurredAt = latestPaidAt || group.earliestStartDate || new Date();

          const catalogFee = this.resolveStudentFeeForTier(
            feeConfigs,
            assign.classId,
            group.studentTier,
            assign.subjectId,
          );
          const billedStudentFee =
            invoiceInfo && invoiceInfo.netAmount > 0
              ? invoiceInfo.netAmount
              : paidInCycle > 0
              ? paidInCycle
              : catalogFee;

          const usePaidBasis = this.usesPaidAmountPercentageBasis(
            assign.compensationRule,
            group.studentTier,
            assign.staffSharePercentage ?? 70,
          );
          const feeBaseForCalc = usePaidBasis ? paidInCycle : billedStudentFee;

          let calc;
          try {
            calc = calculateStaffSettlement({
              compensationRule: assign.compensationRule,
              studentTier: group.studentTier,
              collectedAmount: new Decimal(feeBaseForCalc),
              defaultStaffRate: assign.staffSharePercentage ?? 70,
              studentFee: new Decimal(billedStudentFee),
            });
          } catch {
            continue;
          }

          const existingLedgers = await this.prisma.staffAccrualLedger.findMany({
            where: {
              staffId: assign.userId,
              studentId: group.studentId,
              payPeriod: targetMonth,
              type: 'ACCRUAL',
            },
          });

          // Match strictly by assignmentId so multiple subject assignments never overwrite each other
          const existingForAssign = existingLedgers.find(
            (l: any) => l.assignmentId === assign.id,
          );

          if (!existingForAssign) {
            try {
              const created = await this.prisma.staffAccrualLedger.create({
                data: {
                  staffId: assign.userId,
                  assignmentId: assign.id,
                  studentId: group.studentId,
                  invoiceId,
                  payPeriod: targetMonth,
                  type: 'ACCRUAL',
                  tier: calc.tierUsed,
                  amount: calc.staffPoolAmount,
                  studentFeePaid: new Decimal(paidInCycle),
                  occurredAt,
                  note: `Monthly entitlement (${this.formatCycleLabel(targetMonth)}) — ${assign.class?.name || 'Course'}${assign.subject?.name ? ` • ${assign.subject.name}` : ''}`,
                },
              });
              if (created?.id) validLedgerIds.add(created.id);
            } catch (err: any) {
              if (err?.code !== 'P2002') {
                this.logger.warn(`Failed to create accrual ledger: ${err?.message}`);
              }
            }
          } else {
            validLedgerIds.add(existingForAssign.id);
            const currentAmt = Number(existingForAssign.amount || 0);
            const targetAmt = Number(calc.staffPoolAmount || 0);
            const currentPaid = Number(existingForAssign.studentFeePaid || 0);
            const shouldUpdatePaid =
              Boolean((this.prisma as any).payment?.findMany) && currentPaid !== paidInCycle;

            if (
              currentAmt !== targetAmt ||
              shouldUpdatePaid ||
              existingForAssign.tier !== calc.tierUsed
            ) {
              await this.prisma.staffAccrualLedger.update({
                where: { id: existingForAssign.id },
                data: {
                  tier: calc.tierUsed,
                  amount: calc.staffPoolAmount,
                  ...(shouldUpdatePaid ? { studentFeePaid: new Decimal(paidInCycle) } : {}),
                  ...(invoiceId ? { invoiceId } : {}),
                  ...(latestPaidAt ? { occurredAt: latestPaidAt } : {}),
                },
              });
            }
          }
        }
      }

      // Remove any stale/mismatched ACCRUAL rows in this payPeriod that no longer match active student subjects/assignments
      if ((this.prisma as any).staffAccrualLedger?.deleteMany) {
        await (this.prisma as any).staffAccrualLedger.deleteMany({
          where: {
            payPeriod: targetMonth,
            type: 'ACCRUAL',
            ...(filterStaffId ? { staffId: filterStaffId } : {}),
            ...(validLedgerIds.size > 0 ? { id: { notIn: Array.from(validLedgerIds) } } : {}),
          },
        });
      }
    } catch (err: any) {
      this.logger.warn(`syncMonthlyAccruals warning for ${targetMonth}: ${err?.message}`);
    }
  }

  /**
   * Aggregates staff settlements for a given payPeriod month (YYYY-MM).
   * Pulls from StaffAccrualLedger, Student, Class/Course, and CourseFeeConfig.
   */
  async getStaffSettlements(month: string) {
    const targetMonth =
      month || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;

    // Reconcile monthly accruals and student cycle payments first
    await this.syncMonthlyAccruals(targetMonth);

    // 1. Fetch all accrual ledger records for this pay period
    const ledgers = await this.prisma.staffAccrualLedger.findMany({
      where: {
        payPeriod: targetMonth,
      },
      include: {
        staff: true,
        assignment: {
          include: {
            class: true,
            subject: true,
          },
        },
        student: true,
        invoice: {
          include: { lines: true },
        },
      },
      orderBy: { occurredAt: 'asc' },
    });

    // Fetch live active enrollments for students in ledger to strictly validate subject/batch match
    const ledgerStudentIds = Array.from(
      new Set(ledgers.map((l: any) => l.studentId).filter(Boolean)),
    ) as string[];
    const liveEnrollments: any[] =
      ledgerStudentIds.length > 0 && (this.prisma as any).studentBatchEnrollment?.findMany
        ? await (this.prisma as any).studentBatchEnrollment.findMany({
            where: {
              studentId: { in: ledgerStudentIds },
              isActive: true,
            },
            include: {
              batch: true,
            },
          })
        : [];
    const enrollmentsByStudent = new Map<string, any[]>();
    for (const en of liveEnrollments) {
      const list = enrollmentsByStudent.get(en.studentId) || [];
      list.push(en);
      enrollmentsByStudent.set(en.studentId, list);
    }
    const enforceEnrollmentSubjectCheck = liveEnrollments.length > 0;

    // 2. Fetch all course fee configs to look up student fees and calculate margin
    const feeConfigs = await this.prisma.courseFeeConfig.findMany({
      where: { isActive: true },
    });

    // 3. Group by staff member
    const staffMap = new Map<string, any>();

    for (const entry of ledgers) {
      // Skip accruals from deactivated assignments when assignment state is explicitly false
      if (entry.type === 'ACCRUAL' && (entry.assignment as any)?.isActive === false) {
        continue;
      }
      if (
        entry.type === 'ACCRUAL' &&
        (entry.student as any)?.status &&
        ['WITHDRAWN', 'INACTIVE', 'DROPPED'].includes((entry.student as any).status)
      ) {
        continue;
      }
      if (enforceEnrollmentSubjectCheck && entry.type === 'ACCRUAL' && entry.assignment) {
        const studentEnrolls = enrollmentsByStudent.get(entry.studentId) || [];
        if (!doesStudentEnrollmentsMatchAssignment(entry.assignment, studentEnrolls)) {
          continue;
        }
      }

      const staffId = entry.staffId;
      if (!staffMap.has(staffId)) {
        const staffUser = entry.staff;
        const cleanLast =
          staffUser?.lastName && staffUser.lastName !== '.' ? staffUser.lastName : '';
        const staffName =
          `${staffUser?.firstName || ''} ${cleanLast}`.trim() || 'Staff Member';
        staffMap.set(staffId, {
          staffId,
          staffName,
          coursesMap: new Map<string, { courseId: string; courseName: string; subjects: Set<string> }>(),
          allLedgers: [],
          reversalCount: 0,
        });
      }

      const staffData = staffMap.get(staffId);
      if (entry.assignment?.class) {
        const cId = entry.assignment.class.id;
        if (!staffData.coursesMap.has(cId)) {
          staffData.coursesMap.set(cId, {
            courseId: cId,
            courseName: entry.assignment.class.name,
            subjects: new Set<string>(),
          });
        }
        if ((entry.assignment as any)?.subject?.name) {
          staffData.coursesMap.get(cId).subjects.add((entry.assignment as any).subject.name);
        }
      }
      staffData.allLedgers.push(entry);
      if (entry.type === 'REVERSAL') {
        staffData.reversalCount++;
      }
    }

    // Also include any staff with active teaching assignments for this month even if no accruals yet
    const allActiveAssignments = await this.prisma.staffCourseAssignment.findMany({
      where: {
        isActive: true,
      },
      include: {
        user: true,
        class: true,
        subject: true,
      },
    });
    const activeAssignments = allActiveAssignments.filter((a: any) =>
      this.isAssignmentActiveForMonth(a, targetMonth),
    );

    for (const assign of activeAssignments) {
      if (!staffMap.has(assign.userId)) {
        const staffUser = assign.user;
        const cleanLast =
          staffUser?.lastName && staffUser.lastName !== '.' ? staffUser.lastName : '';
        const staffName =
          `${staffUser?.firstName || ''} ${cleanLast}`.trim() || 'Staff Member';
        const subjects = new Set<string>();
        if ((assign as any).subject?.name) subjects.add((assign as any).subject.name);
        staffMap.set(assign.userId, {
          staffId: assign.userId,
          staffName,
          coursesMap: new Map<string, { courseId: string; courseName: string; subjects: Set<string> }>([
            [
              assign.class.id,
              { courseId: assign.class.id, courseName: assign.class.name, subjects },
            ],
          ]),
          allLedgers: [],
          reversalCount: 0,
        });
      } else {
        const existing = staffMap.get(assign.userId);
        if (!existing.coursesMap.has(assign.class.id)) {
          existing.coursesMap.set(assign.class.id, {
            courseId: assign.class.id,
            courseName: assign.class.name,
            subjects: new Set<string>(),
          });
        }
        if ((assign as any).subject?.name) {
          existing.coursesMap.get(assign.class.id).subjects.add((assign as any).subject.name);
        }
      }
    }

    // Also include general staff & administrative staff with fixed compensation terms
    const generalStaff = (this.prisma as any).user?.findMany
      ? await (this.prisma as any).user.findMany({
          where: {
            status: 'ACTIVE',
            OR: [
              { staffCategory: 'GENERAL' },
              { compensationModel: 'FIXED_SALARY' },
              { fixedSalaryAmount: { gt: 0 } },
              { userRoles: { some: { role: { name: { in: ['STAFF', 'ACCOUNTANT'] } } } } },
            ],
          },
        })
      : [];

    for (const gs of generalStaff) {
      if (!staffMap.has(gs.id)) {
        const cleanLast = gs.lastName && gs.lastName !== '.' ? gs.lastName : '';
        const staffName = `${gs.firstName || ''} ${cleanLast}`.trim() || 'Staff Member';
        staffMap.set(gs.id, {
          staffId: gs.id,
          staffName,
          coursesMap: new Map<string, { courseId: string; courseName: string; subjects: Set<string> }>([
            ['general', { courseId: 'general', courseName: 'General Staff (Non-Teaching)', subjects: new Set<string>() }],
          ]),
          allLedgers: [],
          reversalCount: 0,
          isGeneralStaff: true,
          fixedSalaryAmount: gs.fixedSalaryAmount ? Number(gs.fixedSalaryAmount) : 0,
          dateOfJoining: gs.dateOfJoining || gs.compensationEffectiveDate || gs.createdAt,
        });
      }
    }

    const getSettledAmountForMonth = async (uid: string): Promise<number> => {
      if (!(this.prisma as any).staffSalaryLedger?.findMany) return 0;
      const rows = await this.prisma.staffSalaryLedger.findMany({
        where: {
          userId: uid,
          status: 'PAID',
          isReversed: false,
        },
        select: { earnedAmount: true, payPeriod: true, createdAt: true },
      });
      return rows
        .filter((l: any) => !targetMonth || this.doesLedgerMatchPeriod(l, targetMonth))
        .reduce((sum: number, l: any) => sum + Number(l.earnedAmount || 0), 0);
    };

    const results: any[] = [];

    for (const [staffId, data] of staffMap.entries()) {
      if (data.isGeneralStaff && (!data.allLedgers || data.allLedgers.length === 0)) {
        const proration = calculateMonthlySalaryProration(
          data.fixedSalaryAmount,
          data.dateOfJoining,
          targetMonth,
        );
        const settledAmount = await getSettledAmountForMonth(staffId);
        const payableBalance = Math.max(0, proration.proratedSalary - settledAmount);
        results.push({
          staffId,
          staffName: data.staffName,
          payPeriod: targetMonth,
          cycleLabel: this.formatCycleLabel(targetMonth),
          courses: [{ courseId: 'general', courseName: 'General & Support Staff', subjectNames: [] }],
          tiers: {
            all: { students: 0, rate: 0, entitlement: 0 },
            two: { students: 0, rate: 0, entitlement: 0 },
            single: { students: 0, rate: 0, entitlement: 0 },
          },
          totalStudents: 0,
          eligibleStudents: 0,
          paidStudentsCount: 0,
          amountPerStudent: 0,
          totalEntitlement: proration.proratedSalary,
          realizedAmount: proration.proratedSalary,
          pendingAmount: 0,
          settledAmount,
          payableBalance,
          marginPct: 0,
          reversalCount: 0,
          byAssignment: {},
          isGeneralStaff: true,
          fixedSalaryAmount: data.fixedSalaryAmount,
          proration,
        });
        continue;
      }

      const courses = Array.from(data.coursesMap.values()).map((c: any) => ({
        courseId: c.courseId,
        courseName: c.courseName,
        subjectNames: Array.from(c.subjects || []),
      }));

      const accruals = data.allLedgers.filter((l: any) => l.type === 'ACCRUAL');

      // Group students by tier
      const allTier = accruals.filter((l: any) => l.tier === 'ALL');
      const twoTier = accruals.filter((l: any) => l.tier === 'TWO_SUBJECTS');
      const singleTier = accruals.filter(
        (l: any) => l.tier === 'SINGLE' || l.tier === 'SINGLE_SUBJECT' || l.tier === 'CUSTOM',
      );

      const allRate = allTier.length > 0 ? Number(allTier[0].amount) : 0;
      const twoRate = twoTier.length > 0 ? Number(twoTier[0].amount) : 0;
      const singleRate = singleTier.length > 0 ? Number(singleTier[0].amount) : 0;

      const allEntitlement = allTier.reduce((sum: number, l: any) => sum + Number(l.amount), 0);
      const twoEntitlement = twoTier.reduce((sum: number, l: any) => sum + Number(l.amount), 0);
      const singleEntitlement = singleTier.reduce(
        (sum: number, l: any) => sum + Number(l.amount),
        0,
      );

      const totalStudents = new Set(accruals.map((l: any) => l.studentId)).size;
      const totalEntitlement = allEntitlement + twoEntitlement + singleEntitlement;

      // Realized calculation per student & per assignment
      let realizedAmount = 0;
      let totalTuitionPool = 0;
      let paidStudentsCount = 0;
      const byAssignment: Record<
        string,
        {
          assignmentId: string;
          eligibleStudents: number;
          paidStudentsCount: number;
          totalEntitlement: number;
          realizedAmount: number;
          pendingAmount: number;
          tiers: {
            all: { students: number; rate: number; entitlement: number };
            two: { students: number; rate: number; entitlement: number };
            single: { students: number; rate: number; entitlement: number };
          };
        }
      > = {};

      for (const l of accruals) {
        const studentFee = this.resolveLedgerStudentFee(l, feeConfigs);
        totalTuitionPool += studentFee;

        const paid = Number(l.studentFeePaid || 0);
        const staffAmt = Number(l.amount || 0);

        const isPaidPctBasis = this.usesPaidAmountPercentageBasis(
          l.assignment?.compensationRule,
          l.tier,
          (l.assignment as any)?.staffSharePercentage ?? 70,
        );

        let itemRealized = 0;
        if (isPaidPctBasis) {
          itemRealized = staffAmt;
        } else if (studentFee > 0) {
          const ratio = Math.min(1, Math.max(0, paid / studentFee));
          itemRealized = Math.round(staffAmt * ratio);
        } else {
          itemRealized = Math.min(staffAmt, paid);
        }

        realizedAmount += itemRealized;
        if (paid > 0) {
          paidStudentsCount++;
        }

        if (l.assignmentId) {
          if (!byAssignment[l.assignmentId]) {
            byAssignment[l.assignmentId] = {
              assignmentId: l.assignmentId,
              eligibleStudents: 0,
              paidStudentsCount: 0,
              totalEntitlement: 0,
              realizedAmount: 0,
              pendingAmount: 0,
              tiers: {
                all: { students: 0, rate: 0, entitlement: 0 },
                two: { students: 0, rate: 0, entitlement: 0 },
                single: { students: 0, rate: 0, entitlement: 0 },
              },
            };
          }
          const b = byAssignment[l.assignmentId];
          b.eligibleStudents++;
          if (paid > 0) b.paidStudentsCount++;
          b.totalEntitlement += staffAmt;
          b.realizedAmount += itemRealized;
          b.pendingAmount = Math.max(0, b.totalEntitlement - b.realizedAmount);
          if (l.tier === 'ALL') {
            b.tiers.all.students++;
            b.tiers.all.rate = staffAmt;
            b.tiers.all.entitlement += staffAmt;
          } else if (l.tier === 'TWO_SUBJECTS') {
            b.tiers.two.students++;
            b.tiers.two.rate = staffAmt;
            b.tiers.two.entitlement += staffAmt;
          } else {
            b.tiers.single.students++;
            b.tiers.single.rate = staffAmt;
            b.tiers.single.entitlement += staffAmt;
          }
        }
      }

      // If teaching faculty member currently has 0 student fee accruals in this cycle, check if they have a base salary & joining date
      let effectiveTotalEntitlement = totalEntitlement;
      let effectiveRealizedAmount = realizedAmount;
      let facultyProration: any = null;

      if (totalEntitlement === 0 && accruals.length === 0) {
        const facultyUser = await this.prisma.user.findUnique({
          where: { id: staffId },
          select: { fixedSalaryAmount: true, dateOfJoining: true, compensationEffectiveDate: true, createdAt: true },
        });
        const fixedSalary = facultyUser?.fixedSalaryAmount ? Number(facultyUser.fixedSalaryAmount) : 0;
        if (fixedSalary > 0) {
          facultyProration = calculateMonthlySalaryProration(
            fixedSalary,
            facultyUser?.dateOfJoining || facultyUser?.compensationEffectiveDate || facultyUser?.createdAt,
            targetMonth,
          );
          effectiveTotalEntitlement = facultyProration.proratedSalary;
          effectiveRealizedAmount = facultyProration.proratedSalary;
        }
      }

      const pendingAmount = Math.max(0, effectiveTotalEntitlement - effectiveRealizedAmount);
      const marginPct =
        totalTuitionPool > 0
          ? Number((((totalTuitionPool - effectiveTotalEntitlement) / totalTuitionPool) * 100).toFixed(1))
          : 0.0;

      // Calculate settled disbursements for this staff member in this month
      const settledAmount = await getSettledAmountForMonth(staffId);
      const payableBalance = Math.max(0, effectiveRealizedAmount - settledAmount);
      const amountPerStudent =
        totalStudents > 0 ? Math.round(effectiveTotalEntitlement / totalStudents) : 0;

      results.push({
        staffId,
        staffName: data.staffName,
        payPeriod: targetMonth,
        cycleLabel: this.formatCycleLabel(targetMonth),
        courses,
        tiers: {
          all: { students: allTier.length, rate: allRate, entitlement: allEntitlement },
          two: { students: twoTier.length, rate: twoRate, entitlement: twoEntitlement },
          single: { students: singleTier.length, rate: singleRate, entitlement: singleEntitlement },
        },
        totalStudents,
        eligibleStudents: totalStudents,
        paidStudentsCount,
        amountPerStudent,
        totalEntitlement: effectiveTotalEntitlement,
        realizedAmount: effectiveRealizedAmount,
        pendingAmount,
        settledAmount,
        payableBalance,
        marginPct,
        reversalCount: data.reversalCount,
        byAssignment,
        proration: facultyProration,
      });
    }

    return results;
  }

  /**
   * Detailed settlement history and chronological timeline for a specific staff member.
   * RBAC restricted; logs viewer access into audit log.
   */
  async getStaffSettlementHistory(staffId: string, month: string, viewerId?: string) {
    const targetMonth =
      month || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;

    const staffUser = await this.prisma.user.findUnique({
      where: { id: staffId },
      include: {
        staffAssignments: {
          where: { isActive: true },
          include: { class: true, subject: true },
        },
      },
    });

    if (!staffUser) {
      throw new NotFoundException(`Staff member with ID ${staffId} not found`);
    }

    // Reconcile monthly accruals and student cycle payments for this staff member
    await this.syncMonthlyAccruals(targetMonth, staffId);

    // Audit log access
    await this.prisma.auditLog.create({
      data: {
        actorId: viewerId || staffId,
        action: 'VIEW_STAFF_SETTLEMENT_HISTORY',
        entityType: 'StaffAccrualLedger',
        entityId: staffId,
        details: {
          staffId,
          month: targetMonth,
          viewedAt: new Date().toISOString(),
        },
      },
    });

    const cleanLast =
      staffUser.lastName && staffUser.lastName !== '.' ? staffUser.lastName : '';
    const staffName =
      `${staffUser.firstName || ''} ${cleanLast}`.trim() || 'Staff Member';
    const courseMap = new Map<
      string,
      { courseId: string; courseName: string; subjects: Set<string> }
    >();
    for (const a of staffUser.staffAssignments || []) {
      if (a?.class?.id && a?.class?.name) {
        if (!courseMap.has(a.class.id)) {
          courseMap.set(a.class.id, {
            courseId: a.class.id,
            courseName: a.class.name,
            subjects: new Set<string>(),
          });
        }
        if ((a as any).subject?.name) {
          courseMap.get(a.class.id)!.subjects.add((a as any).subject.name);
        }
      }
    }
    const courses = Array.from(courseMap.values()).map((c) => ({
      courseId: c.courseId,
      courseName: c.courseName,
      subjectNames: Array.from(c.subjects),
    }));

    // 1. Fetch all ledgers for this staff & month
    const ledgers = await this.prisma.staffAccrualLedger.findMany({
      where: {
        staffId,
        payPeriod: targetMonth,
      },
      include: {
        student: true,
        assignment: { include: { class: true, subject: true } },
        invoice: { include: { lines: true } },
      },
      orderBy: { occurredAt: 'asc' },
    });

    // 2. Fetch fee configs for fee amounts
    const feeConfigs = await this.prisma.courseFeeConfig.findMany({ where: { isActive: true } });

    // Optional: fetch actual monthly payment & advance records for rich receipt details in drawer
    const studentIdsInLedger = Array.from(
      new Set(ledgers.map((l: any) => l.studentId).filter(Boolean)),
    ) as string[];

    const rawPayments: any[] =
      studentIdsInLedger.length > 0 && (this.prisma as any).payment?.findMany
        ? await (this.prisma as any).payment.findMany({
            where: {
              studentId: { in: studentIdsInLedger },
              status: 'COMPLETED',
              reversedAt: null,
            },
            include: {
              allocations: {
                where: { isReversed: false },
                include: { invoice: { include: { lines: true } } },
              },
            },
            orderBy: { paidAt: 'asc' },
          })
        : [];

    const rawAdvanceAllocs: any[] =
      studentIdsInLedger.length > 0 && (this.prisma as any).studentAdvanceAllocation?.findMany
        ? await (this.prisma as any).studentAdvanceAllocation.findMany({
            where: {
              advance: { studentId: { in: studentIdsInLedger } },
            },
            include: {
              advance: { select: { studentId: true, receiptNumber: true, paymentMethod: true } },
              invoice: { include: { lines: true } },
            },
            orderBy: { allocatedAt: 'asc' },
          })
        : [];

    // Fetch student subject enrollments for strict matching and display
    const studentEnrollments: any[] =
      studentIdsInLedger.length > 0 && (this.prisma as any).studentBatchEnrollment?.findMany
        ? await (this.prisma as any).studentBatchEnrollment.findMany({
            where: {
              studentId: { in: studentIdsInLedger },
              isActive: true,
            },
            include: {
              batch: { include: { class: true } },
              subject: true,
            },
          })
        : [];

    const enrollmentsByStudent = new Map<string, any[]>();
    const subjectIdsByStudentClass = new Map<string, Set<string>>();
    for (const en of studentEnrollments) {
      const list = enrollmentsByStudent.get(en.studentId) || [];
      list.push(en);
      enrollmentsByStudent.set(en.studentId, list);

      const enClassId = en.batch?.classId;
      if (enClassId && en.subjectId) {
        const scKey = `${en.studentId}::${enClassId}`;
        const set = subjectIdsByStudentClass.get(scKey) || new Set<string>();
        set.add(en.subjectId);
        subjectIdsByStudentClass.set(scKey, set);
      }
    }
    const enforceEnrollmentSubjectCheck = studentEnrollments.length > 0;

    const observedInvoicesForScope: any[] = [];
    for (const l of ledgers) {
      if ((l as any).invoice) observedInvoicesForScope.push((l as any).invoice);
    }
    for (const p of rawPayments) {
      for (const a of p.allocations || []) {
        if (!a.isReversed && a.invoice) observedInvoicesForScope.push(a.invoice);
      }
    }
    for (const a of rawAdvanceAllocs) {
      if (a.invoice) observedInvoicesForScope.push(a.invoice);
    }
    const distinctSubjectClassesDetail = this.collectDistinctSubjectInvoiceClasses(
      observedInvoicesForScope,
      targetMonth,
    );
    const getDetailScopeOptions = (studentId: string, invClassId?: string | null, ledgerTier?: any) => {
      if (!invClassId) return undefined;
      const scKey = `${studentId}::${invClassId}`;
      const subCount = subjectIdsByStudentClass.get(scKey)?.size || 0;
      const tier: StudentTier =
        ledgerTier === 'TWO_SUBJECTS' || ledgerTier === 'SINGLE' || ledgerTier === 'ALL'
          ? ledgerTier
          : this.resolveStudentTierFromCount(subCount);
      return {
        enrolledSubjectCount: subCount,
        classId: invClassId,
        studentTier: tier,
        feeConfigs,
        hasDistinctSubjectInvoicesInClass: distinctSubjectClassesDetail.has(scKey),
      };
    };

    // 3. Student breakdown
    const studentsMap = new Map<string, any>();
    let totalEntitlement = 0;
    let realizedAmount = 0;
    const validLedgers: any[] = [];

    for (const l of ledgers) {
      if (l.type === 'ACCRUAL') {
        if ((l.assignment as any)?.isActive === false) {
          continue;
        }
        if (
          (l.student as any)?.status &&
          ['WITHDRAWN', 'INACTIVE', 'DROPPED'].includes((l.student as any).status)
        ) {
          continue;
        }
        if (enforceEnrollmentSubjectCheck && l.assignment) {
          const studentEnrolls = enrollmentsByStudent.get(l.studentId) || [];
          if (!doesStudentEnrollmentsMatchAssignment(l.assignment, studentEnrolls)) {
            continue;
          }
        }
        validLedgers.push(l);

        const studentId = l.studentId;
        const studentName =
          `${l.student?.firstName || ''} ${l.student?.lastName || ''}`.trim() || 'Student';
        const studentCode = (l.student as any)?.studentCode || '';
        const classId = l.assignment?.classId;
        const assignSubjectId = (l.assignment as any)?.subjectId || null;
        const matchedSubjectName = (l.assignment as any)?.subject?.name || null;
        const courseName = l.assignment?.class?.name || '';

        const studentFee = this.resolveLedgerStudentFee(l, feeConfigs);

        const staffAmount = Number(l.amount);
        totalEntitlement += staffAmount;

        const paid = Number(l.studentFeePaid || 0);
        const isPaidPctBasis = this.usesPaidAmountPercentageBasis(
          l.assignment?.compensationRule,
          l.tier,
          (l.assignment as any)?.staffSharePercentage ?? 70,
        );
        const staffRealized = isPaidPctBasis
          ? staffAmount
          : studentFee > 0
          ? Math.min(staffAmount, Math.round(staffAmount * (paid / studentFee)))
          : Math.min(staffAmount, paid);
        const staffPending = Math.max(0, staffAmount - staffRealized);
        realizedAmount += staffRealized;

        // Enrolled subjects for this student in this class
        const matchingEnrolls = studentEnrollments.filter(
          (e: any) => e.studentId === studentId && (!classId || e.batch?.classId === classId),
        );
        const enrolledSubjects = matchedSubjectName
          ? matchedSubjectName
          : Array.from(
              new Set(matchingEnrolls.map((e: any) => e.subject?.name).filter(Boolean)),
            ).join(', ');

        // Find payments associated with this student + course + subject in targetMonth
        const studentCyclePayments = rawPayments.filter(
          (p: any) =>
            p.studentId === studentId && this.doesPaymentMatchMonthlyCycle(p, targetMonth),
        );

        const paymentsList: any[] = [];
        for (const p of studentCyclePayments) {
          const hasExplicitNoteCycle =
            typeof p.notes === 'string' && /\[Cycle:\s*[^\]]+\]/i.test(p.notes);
          const allocs = Array.isArray(p.allocations) ? p.allocations : [];
          let amtPaidForAssignment = 0;
          let matchedAllocInvNum: string | null = null;

          if (allocs.length > 0) {
            const matchingAllocs = allocs.filter((a: any) => {
              if (a.isReversed) return false;
              if (classId && a.invoice?.classId !== classId) return false;
              if (
                !doesInvoiceScopeMatchAssignment(
                  a.invoice,
                  assignSubjectId,
                  getDetailScopeOptions(studentId, a.invoice?.classId || classId, l.tier),
                )
              ) {
                return false;
              }
              if (!hasExplicitNoteCycle) {
                const invMonth = this.getInvoiceExplicitCycleMonth(a.invoice);
                if (invMonth && invMonth !== targetMonth) return false;
              }
              return true;
            });
            amtPaidForAssignment = matchingAllocs.reduce(
              (s: number, a: any) => s + Number(a.allocatedAmount || 0),
              0,
            );
            matchedAllocInvNum = matchingAllocs[0]?.invoice?.invoiceNumber || null;
          } else {
            // Unallocated payment only counts if student has a single enrolled class
            const distinctStudentClasses = new Set(
              (enrollmentsByStudent.get(studentId) || [])
                .map((e: any) => e.batch?.classId)
                .filter(Boolean),
            );
            if (distinctStudentClasses.size <= 1) {
              amtPaidForAssignment = Number(p.amount || 0);
            }
          }

          if (amtPaidForAssignment > 0) {
            const invNum =
              matchedAllocInvNum ||
              (l as any).invoice?.invoiceNumber ||
              p.receiptNumber ||
              l.invoiceId ||
              'INV-REF';
            const proportionalAccrual =
              paid > 0
                ? Math.round((amtPaidForAssignment / paid) * staffRealized * 100) / 100
                : staffRealized;
            paymentsList.push({
              date: (p.paidAt ? new Date(p.paidAt) : l.occurredAt).toISOString(),
              receiptNumber: p.receiptNumber || invNum,
              invoiceId: invNum,
              paymentMethod: p.paymentMethod || 'UPI',
              cycleLabel: this.formatCycleLabel(targetMonth),
              amountPaid: amtPaidForAssignment,
              status: paid >= studentFee ? 'PAID' : 'PARTIAL',
              ledgerId: l.id,
              accrualAmount: proportionalAccrual,
            });
          }
        }

        // Include Advance Wallet allocations applied to matching invoices in targetMonth
        for (const advAlloc of rawAdvanceAllocs) {
          const advStudentId = advAlloc.advance?.studentId || advAlloc.invoice?.studentId;
          if (advStudentId !== studentId) continue;
          const inv = advAlloc.invoice;
          if (!inv || (classId && inv.classId !== classId)) continue;
          if (
            !doesInvoiceScopeMatchAssignment(
              inv,
              assignSubjectId,
              getDetailScopeOptions(studentId, inv.classId || classId, l.tier),
            )
          ) {
            continue;
          }

          const invMonth = this.getInvoiceExplicitCycleMonth(inv);
          const allocAt = advAlloc.allocatedAt ? new Date(advAlloc.allocatedAt) : null;
          const allocMonth =
            allocAt && !Number.isNaN(allocAt.getTime())
              ? `${allocAt.getFullYear()}-${String(allocAt.getMonth() + 1).padStart(2, '0')}`
              : null;
          const matchesCycle = invMonth ? invMonth === targetMonth : allocMonth === targetMonth;
          if (!matchesCycle) continue;

          const amtPaidAdv = Number(advAlloc.allocatedAmount || 0);
          if (amtPaidAdv > 0) {
            const invNum = inv.invoiceNumber || l.invoiceId || 'INV-REF';
            const proportionalAccrual =
              paid > 0
                ? Math.round((amtPaidAdv / paid) * staffRealized * 100) / 100
                : staffRealized;
            paymentsList.push({
              date: (allocAt || l.occurredAt).toISOString(),
              receiptNumber: advAlloc.advance?.receiptNumber || invNum,
              invoiceId: invNum,
              paymentMethod: advAlloc.advance?.paymentMethod
                ? `ADVANCE (${advAlloc.advance.paymentMethod})`
                : 'ADVANCE',
              cycleLabel: this.formatCycleLabel(targetMonth),
              amountPaid: amtPaidAdv,
              status: paid >= studentFee ? 'PAID' : 'PARTIAL',
              ledgerId: l.id,
              accrualAmount: proportionalAccrual,
            });
          }
        }

        if (paymentsList.length === 0 && paid > 0) {
          paymentsList.push({
            date: l.occurredAt.toISOString(),
            receiptNumber: (l as any).invoice?.invoiceNumber || l.invoiceId || 'PAID',
            invoiceId: (l as any).invoice?.invoiceNumber || l.invoiceId || 'INV-REF',
            paymentMethod: 'DIRECT',
            cycleLabel: this.formatCycleLabel(targetMonth),
            amountPaid: paid,
            status: paid >= studentFee ? 'PAID' : 'PARTIAL',
            ledgerId: l.id,
            accrualAmount: staffRealized,
          });
        }

        const studentAssignmentKey = `${studentId}::${l.assignmentId || classId || ''}`;
        studentsMap.set(studentAssignmentKey, {
          studentId,
          studentName,
          studentCode,
          assignmentId: l.assignmentId || '',
          courseId: classId || '',
          courseName,
          subjectId: assignSubjectId,
          matchedSubjectName,
          enrolledSubjects,
          tier: l.tier,
          studentFee,
          staffAmount,
          payments: paymentsList,
          staffRealized,
          staffPending,
        });
      } else {
        validLedgers.push(l);
      }
    }

    const pendingAmount = Math.max(0, totalEntitlement - realizedAmount);

    // Calculate settled amount for this staff member in target month
    const settledLedgers = (this.prisma as any).staffSalaryLedger?.findMany
      ? await this.prisma.staffSalaryLedger.findMany({
          where: {
            userId: staffId,
            status: 'PAID',
            isReversed: false,
          },
          select: { earnedAmount: true, payPeriod: true, createdAt: true },
        })
      : [];
    const settledAmount = settledLedgers
      .filter((l: any) => !targetMonth || this.doesLedgerMatchPeriod(l, targetMonth))
      .reduce((sum: number, l: any) => sum + Number(l.earnedAmount || 0), 0);
    const payableBalance = Math.max(0, realizedAmount - settledAmount);

    // 4. Chronological timeline & running total
    // Sort accrualLedger ASC by occurredAt so the UI shows payout "growing" over time
    const sortedLedgers = [...validLedgers].sort(
      (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
    );

    let runningSum = 0;
    const runningTotal: any[] = [];
    const accrualLedger = sortedLedgers.map((l) => {
      if (l.type === 'ACCRUAL') {
        runningSum += Number(l.amount);
      }
      runningTotal.push({
        at: l.occurredAt.toISOString(),
        cumulative: runningSum,
      });

      const studentAssignKey = `${l.studentId}::${l.assignmentId || l.assignment?.classId || ''}`;
      const studentInfo = studentsMap.get(studentAssignKey) || studentsMap.get(l.studentId);
      const paidAmt = Number(l.studentFeePaid || 0);
      const receiptRef =
        studentInfo?.payments?.[0]?.receiptNumber ||
        (l as any).invoice?.invoiceNumber ||
        l.invoiceId;

      return {
        at: l.occurredAt.toISOString(),
        studentId: l.studentId,
        studentName:
          `${l.student?.firstName || ''} ${l.student?.lastName || ''}`.trim() || 'Student',
        assignmentId: l.assignmentId || '',
        courseId: l.assignment?.classId || '',
        courseName: l.assignment?.class?.name || '',
        subjectId: (l.assignment as any)?.subjectId || null,
        subjectName: (l.assignment as any)?.subject?.name || null,
        tier: l.tier,
        type: l.type,
        amount: Number(l.amount),
        studentFeePaid: paidAmt,
        staffRealized: studentInfo?.staffRealized ?? 0,
        invoiceId: receiptRef,
        note:
          paidAmt > 0
            ? `Student paid ₹${paidAmt.toLocaleString('en-IN')} (${this.formatCycleLabel(targetMonth)}) • Faculty Share Realized: ₹${(studentInfo?.staffRealized ?? Number(l.amount)).toLocaleString('en-IN')}`
            : l.note,
      };
    });

    return {
      staff: {
        id: staffUser.id,
        name: staffName,
        courses,
      },
      payPeriod: targetMonth,
      cycleLabel: this.formatCycleLabel(targetMonth),
      summary: {
        totalEntitlement,
        realizedAmount,
        pendingAmount,
        settledAmount,
        payableBalance,
      },
      students: Array.from(studentsMap.values()),
      accrualLedger,
      runningTotal,
    };
  }

  /**
   * Generates a unified all-transactions financial report for admin:
   * 1. Fee Collections (inflows from students)
   * 2. Staff & Faculty Settlements / Payouts (outflows)
   * 3. Super Admin Approved Institutional Expenses (outflows)
   * 4. Fee Reversals / Refunds (outflows)
   * Includes summary totals (total received, total settled, total expenses, net cash flow)
   */
  async getTransactionsReport(query: {
    startDate?: string;
    endDate?: string;
    month?: string;
    type?: string;
    paymentMethod?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    let startDate: Date | undefined;
    let endDate: Date | undefined;

    if (query.month && query.month !== 'ALL') {
      const [yearStr, monthStr] = query.month.split('-');
      const y = parseInt(yearStr, 10);
      const m = parseInt(monthStr, 10) - 1;
      if (!isNaN(y) && !isNaN(m)) {
        startDate = new Date(y, m, 1, 0, 0, 0, 0);
        endDate = new Date(y, m + 1, 0, 23, 59, 59, 999);
      }
    } else {
      if (query.startDate) startDate = new Date(query.startDate);
      if (query.endDate) {
        const ed = new Date(query.endDate);
        ed.setHours(23, 59, 59, 999);
        endDate = ed;
      }
    }

    const paymentWhere: any = {};
    if (startDate && endDate) {
      paymentWhere.paidAt = { gte: startDate, lte: endDate };
    }
    if (query.paymentMethod && query.paymentMethod !== 'ALL') {
      paymentWhere.paymentMethod = query.paymentMethod;
    }

    const payoutWhere: any = {
      status: { in: ['PAID', 'APPROVED'] },
    };
    if (startDate && endDate) {
      payoutWhere.OR = [
        { paidAt: { gte: startDate, lte: endDate } },
        { approvedAt: { gte: startDate, lte: endDate } },
      ];
    }
    if (query.paymentMethod && query.paymentMethod !== 'ALL') {
      payoutWhere.paymentMethod = query.paymentMethod;
    }

    const expenseWhere: any = {
      status: 'APPROVED',
    };
    if (startDate && endDate) {
      expenseWhere.expenseDate = { gte: startDate, lte: endDate };
    }
    if (query.paymentMethod && query.paymentMethod !== 'ALL') {
      expenseWhere.paymentMethod = query.paymentMethod;
    }

    const [payments, payouts, expenses] = await Promise.all([
      this.prisma.payment.findMany({
        where: paymentWhere,
        include: {
          student: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              studentCode: true,
              admissionNumber: true,
            },
          },
          allocations: {
            include: {
              invoice: {
                select: {
                  invoiceNumber: true,
                  class: { select: { id: true, name: true } },
                },
              },
            },
          },
          recordedBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: { paidAt: 'desc' },
      }),
      this.prisma.staffSalaryPayout.findMany({
        where: payoutWhere,
        include: {
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              designation: true,
              email: true,
            },
          },
          approvedBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: { approvedAt: 'desc' },
      }),
      (this.prisma as any).expense.findMany({
        where: expenseWhere,
        include: {
          createdBy: {
            select: { id: true, firstName: true, lastName: true },
          },
          approvedBy: {
            select: { id: true, firstName: true, lastName: true },
          },
        },
        orderBy: { expenseDate: 'desc' },
      }),
    ]);

    const allTransactions: Array<{
      id: string;
      date: string;
      type: 'FEE_COLLECTION' | 'STAFF_PAYOUT' | 'EXPENSE' | 'REVERSAL';
      typeLabel: string;
      reference: string;
      title: string;
      party: string;
      partySubtitle?: string;
      flow: 'INFLOW' | 'OUTFLOW';
      amount: number;
      paymentMethod: string;
      status: string;
      notes?: string | null;
      recordedBy?: string;
      category?: string;
      hasProof?: boolean;
      proofUrl?: string | null;
    }> = [];

    // Map payments
    for (const p of payments) {
      const studentName = p.student
        ? `${p.student.firstName} ${p.student.lastName || ''}`.trim()
        : 'Student';
      const className = p.allocations?.[0]?.invoice?.class?.name || '';
      const recordedByName = p.recordedBy
        ? `${p.recordedBy.firstName} ${p.recordedBy.lastName || ''}`.trim()
        : 'Admin';

      if (p.status === 'COMPLETED') {
        allTransactions.push({
          id: `pay-${p.id}`,
          date: (p.paidAt || new Date()).toISOString(),
          type: 'FEE_COLLECTION',
          typeLabel: 'Student Fee Collection',
          reference: p.receiptNumber || `REC-${p.id.slice(0, 8).toUpperCase()}`,
          title: `Fee Payment - ${studentName}${className ? ` (${className})` : ''}`,
          party: studentName,
          partySubtitle: className || p.student?.admissionNumber || p.student?.studentCode || 'Student Fee',
          flow: 'INFLOW',
          amount: Number(p.amount),
          paymentMethod: p.paymentMethod || 'CASH',
          status: p.status,
          notes: p.notes,
          recordedBy: recordedByName,
          category: 'STUDENT_FEE',
        });
      }

      if (p.status === 'REVERSED' || p.reversedAt) {
        allTransactions.push({
          id: `rev-${p.id}`,
          date: (p.reversedAt || p.paidAt || new Date()).toISOString(),
          type: 'REVERSAL',
          typeLabel: 'Fee Refund / Reversal',
          reference: p.receiptNumber ? `${p.receiptNumber}-REV` : `REV-${p.id.slice(0, 8).toUpperCase()}`,
          title: `Payment Reversal - ${studentName}`,
          party: studentName,
          partySubtitle: 'Reversed / Refunded Fee',
          flow: 'OUTFLOW',
          amount: Number(p.amount),
          paymentMethod: p.paymentMethod || 'CASH',
          status: 'REVERSED',
          notes: p.reversalReason || p.notes,
          recordedBy: recordedByName,
          category: 'REFUND',
        });
      }
    }

    // Map staff payouts
    for (const s of payouts) {
      const staffName = s.user
        ? `${s.user.firstName} ${s.user.lastName || ''}`.trim()
        : 'Faculty / Staff';
      const approverName = s.approvedBy
        ? `${s.approvedBy.firstName} ${s.approvedBy.lastName || ''}`.trim()
        : 'Super Admin';

      allTransactions.push({
        id: `payout-${s.id}`,
        date: (s.paidAt || s.approvedAt || new Date()).toISOString(),
        type: 'STAFF_PAYOUT',
        typeLabel: 'Staff Compensation Payout',
        reference: s.payoutNumber || s.reference || `PAY-${s.id.slice(0, 8).toUpperCase()}`,
        title: `Compensation Settlement - ${staffName}`,
        party: staffName,
        partySubtitle: s.user?.designation || 'Staff Member',
        flow: 'OUTFLOW',
        amount: Number(s.totalAmount),
        paymentMethod: s.paymentMethod || 'BANK_TRANSFER',
        status: s.status,
        notes: s.notes,
        recordedBy: approverName,
        category: 'STAFF_SALARY',
      });
    }

    // Map operational expenses
    for (const e of expenses) {
      const recordedBy = e.createdBy
        ? `${e.createdBy.firstName} ${e.createdBy.lastName || ''}`.trim()
        : 'Admin';
      const categoryLabel = (e.category || 'OTHER').replace(/_/g, ' ');
      allTransactions.push({
        id: `exp-${e.id}`,
        date: (e.expenseDate || e.createdAt).toISOString(),
        type: 'EXPENSE',
        typeLabel: 'Operational Expense',
        reference: e.referenceNumber || `EXP-${e.id.slice(0, 8).toUpperCase()}`,
        title: e.title,
        party: categoryLabel,
        partySubtitle: e.approvedBy ? `Approved by ${e.approvedBy.firstName}` : 'Approved Expense',
        flow: 'OUTFLOW',
        amount: Number(e.amount),
        paymentMethod: e.paymentMethod || 'CASH',
        status: e.status,
        notes: e.notes,
        recordedBy,
        category: e.category,
        hasProof: Boolean(e.proofObjectKey || e.proofUrl),
        proofUrl: e.proofUrl,
      });
    }

    let totalReceived = 0;
    let receivedCount = 0;
    let totalSettled = 0;
    let settledCount = 0;
    let totalExpenses = 0;
    let expensesCount = 0;
    let totalReversals = 0;
    let reversalsCount = 0;

    for (const t of allTransactions) {
      if (t.type === 'FEE_COLLECTION') {
        totalReceived += t.amount;
        receivedCount++;
      } else if (t.type === 'STAFF_PAYOUT') {
        totalSettled += t.amount;
        settledCount++;
      } else if (t.type === 'EXPENSE') {
        totalExpenses += t.amount;
        expensesCount++;
      } else if (t.type === 'REVERSAL') {
        totalReversals += t.amount;
        reversalsCount++;
      }
    }

    const netCashFlow = totalReceived - totalSettled - totalExpenses - totalReversals;

    let filtered = allTransactions;

    if (query.type && query.type !== 'ALL') {
      filtered = filtered.filter((t) => t.type === query.type);
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim().toLowerCase();
      filtered = filtered.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.reference.toLowerCase().includes(q) ||
          t.party.toLowerCase().includes(q) ||
          (t.partySubtitle && t.partySubtitle.toLowerCase().includes(q)) ||
          (t.notes && t.notes.toLowerCase().includes(q)) ||
          (t.paymentMethod && t.paymentMethod.toLowerCase().includes(q)),
      );
    }

    // Sort chronologically descending (newest first)
    filtered.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    const page = Math.max(1, query.page || 1);
    const limit = Math.max(1, Math.min(200, query.limit || 50));
    const skip = (page - 1) * limit;
    const paginatedItems = filtered.slice(skip, skip + limit);

    return {
      selectedMonth: query.month || (startDate ? this.formatCycleLabel(query.month || '') : 'ALL'),
      summary: {
        totalReceived,
        receivedCount,
        totalSettled,
        settledCount,
        totalExpenses,
        expensesCount,
        totalReversals,
        reversalsCount,
        netCashFlow,
        totalTransactionsCount: allTransactions.length,
      },
      items: paginatedItems,
      pagination: {
        page,
        limit,
        total: filtered.length,
        totalPages: Math.ceil(filtered.length / limit) || 1,
      },
    };
  }

  /**
   * Generates a Class-Wise & Multi-Class Revenue Report:
   * - Supports selecting multiple classes (e.g. 1st to 8th Standard) or all classes
   * - Returns individual revenue/collection metrics per selected class AND combined multi-class totals
   * - Includes per-subject breakdown inside each class and detailed student/receipt lines
   */
  async getClassCollectionsReport(query: {
    classIds?: string;
    month?: string;
    startDate?: string;
    endDate?: string;
    paymentMethod?: string;
    search?: string;
  }) {
    const requestedMonth = (query.month || '').trim();
    const isMonthlyMode = /^\d{4}-\d{2}$/.test(requestedMonth);

    let startDate: Date | undefined;
    let endDate: Date | undefined;
    if (isMonthlyMode) {
      const [yStr, mStr] = requestedMonth.split('-');
      const y = parseInt(yStr, 10);
      const m = parseInt(mStr, 10) - 1;
      startDate = new Date(y, m, 1, 0, 0, 0, 0);
      endDate = new Date(y, m + 1, 0, 23, 59, 59, 999);
      await this.syncMonthlyAccruals(requestedMonth);
    } else if (requestedMonth !== 'ALL') {
      if (query.startDate) {
        const sd = new Date(query.startDate);
        if (!Number.isNaN(sd.getTime())) startDate = sd;
      }
      if (query.endDate) {
        const ed = new Date(query.endDate);
        if (!Number.isNaN(ed.getTime())) {
          ed.setHours(23, 59, 59, 999);
          endDate = ed;
        }
      }
    }

    const isInDateWindow = (d?: Date | string | null): boolean => {
      if (!startDate && !endDate) return true;
      if (!d) return false;
      const dt = new Date(d);
      if (Number.isNaN(dt.getTime())) return false;
      if (startDate && dt < startDate) return false;
      if (endDate && dt > endDate) return false;
      return true;
    };

    const rawClasses: any[] = (this.prisma as any).class?.findMany
      ? await (this.prisma as any).class.findMany({
          where: { isActive: true },
          include: { subjects: true },
        })
      : [];
    const sortedClasses = [...rawClasses].sort(compareClassesNaturally);

    const requestedClassIds = query.classIds
      ? Array.from(
          new Set(
            query.classIds
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        )
      : [];
    const availableClassIdSet = new Set(sortedClasses.map((c) => c.id));
    const selectedClassIds =
      requestedClassIds.length > 0
        ? sortedClasses.filter((c) => requestedClassIds.includes(c.id)).map((c) => c.id)
        : sortedClasses.map((c) => c.id);
    const selectedClassSet = new Set(selectedClassIds);

    const methodFilter =
      query.paymentMethod && query.paymentMethod !== 'ALL' ? query.paymentMethod : null;

    const [enrollments, invoices, payments, advanceAllocations, accruals] = await Promise.all([
      (this.prisma as any).studentBatchEnrollment?.findMany
        ? (this.prisma as any).studentBatchEnrollment.findMany({
            where: { isActive: true },
            include: {
              student: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  studentCode: true,
                  status: true,
                },
              },
              batch: { select: { id: true, name: true, classId: true } },
              subject: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).feeInvoice?.findMany
        ? (this.prisma as any).feeInvoice.findMany({
            where: { status: { not: 'CANCELLED' } },
            include: {
              enrollment: { select: { id: true, isActive: true } },
              student: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  studentCode: true,
                },
              },
              batch: { select: { id: true, name: true } },
              subject: { select: { id: true, name: true } },
              lines: true,
              allocations: {
                where: { isReversed: false },
                include: { payment: true },
              },
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).payment?.findMany
        ? (this.prisma as any).payment.findMany({
            include: {
              student: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  studentCode: true,
                },
              },
              allocations: {
                where: { isReversed: false },
                include: {
                  invoice: {
                    include: { lines: true },
                  },
                },
              },
            },
            orderBy: { paidAt: 'desc' },
          })
        : Promise.resolve([]),
      (this.prisma as any).studentAdvanceAllocation?.findMany
        ? (this.prisma as any).studentAdvanceAllocation.findMany({
            include: {
              advance: {
                select: {
                  studentId: true,
                  receiptNumber: true,
                  paymentMethod: true,
                  student: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                      studentCode: true,
                    },
                  },
                },
              },
              invoice: { include: { lines: true } },
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).staffAccrualLedger?.findMany
        ? (this.prisma as any).staffAccrualLedger.findMany({
            where: {
              type: 'ACCRUAL',
              ...(isMonthlyMode ? { payPeriod: requestedMonth } : {}),
            },
            include: {
              assignment: true,
              invoice: { include: { lines: true } },
            },
          })
        : Promise.resolve([]),
    ]);

    // Active enrollment maps per class & per (studentId::classId)
    const activeStudentsByClass = new Map<string, Set<string>>();
    const enrolledSubjectsByStudentClass = new Map<string, Set<string>>();
    const enrolledSubjectNamesByStudentClass = new Map<string, Set<string>>();
    const batchNameByStudentClass = new Map<string, string>();
    const studentInfoById = new Map<string, { name: string; code: string }>();

    for (const en of enrollments as any[]) {
      const classId = en.batch?.classId;
      if (!classId || !availableClassIdSet.has(classId)) continue;
      if (en.student && ['WITHDRAWN', 'INACTIVE', 'DROPPED'].includes(en.student.status)) {
        continue;
      }

      if (en.student) {
        studentInfoById.set(en.studentId, {
          name: `${en.student.firstName || ''} ${en.student.lastName || ''}`.trim() || 'Student',
          code: en.student.studentCode || '',
        });
      }

      const clsSet = activeStudentsByClass.get(classId) || new Set<string>();
      clsSet.add(en.studentId);
      activeStudentsByClass.set(classId, clsSet);

      const scKey = `${en.studentId}::${classId}`;
      if (en.batch?.name && !batchNameByStudentClass.has(scKey)) {
        batchNameByStudentClass.set(scKey, en.batch.name);
      }
      if (en.subjectId) {
        const subSet = enrolledSubjectsByStudentClass.get(scKey) || new Set<string>();
        subSet.add(en.subjectId);
        enrolledSubjectsByStudentClass.set(scKey, subSet);
      }
      if (en.subject?.name) {
        const subNameSet = enrolledSubjectNamesByStudentClass.get(scKey) || new Set<string>();
        subNameSet.add(en.subject.name);
        enrolledSubjectNamesByStudentClass.set(scKey, subNameSet);
      }
    }

    const doesInvoiceMatchPeriod = (inv: any): boolean => {
      if (isMonthlyMode) {
        const invMonth = this.getInvoiceExplicitCycleMonth(inv);
        if (invMonth === requestedMonth) return true;
        if (Array.isArray(inv.allocations) && inv.allocations.length > 0) {
          return inv.allocations.some(
            (a: any) => !a.isReversed && a.payment && this.doesPaymentMatchMonthlyCycle(a.payment, requestedMonth),
          );
        }
        return false;
      }
      return isInDateWindow(inv.createdAt);
    };

    const doesPaymentMatchPeriod = (p: any): boolean => {
      if (isMonthlyMode) {
        return this.doesPaymentMatchMonthlyCycle(p, requestedMonth);
      }
      return isInDateWindow(p.paidAt);
    };

    // Accumulators per classId
    interface ClassAcc {
      billed: number;
      discounts: number;
      outstanding: number;
      cashCollected: number;
      advanceCollected: number;
      reversals: number;
      receiptIds: Set<string>;
      paidStudentIds: Set<string>;
      paymentMethods: Record<string, number>;
      staffEntitlement: number;
      staffRealized: number;
      subjects: Map<
        string,
        {
          subjectId: string | null;
          subjectName: string;
          enrolledStudents: Set<string>;
          billed: number;
          collected: number;
          outstanding: number;
        }
      >;
    }

    const classAccMap = new Map<string, ClassAcc>();
    for (const c of sortedClasses) {
      const subMap = new Map<string, any>();
      for (const s of c.subjects || []) {
        subMap.set(s.id, {
          subjectId: s.id,
          subjectName: s.name,
          enrolledStudents: new Set<string>(),
          billed: 0,
          collected: 0,
          outstanding: 0,
        });
      }
      classAccMap.set(c.id, {
        billed: 0,
        discounts: 0,
        outstanding: 0,
        cashCollected: 0,
        advanceCollected: 0,
        reversals: 0,
        receiptIds: new Set<string>(),
        paidStudentIds: new Set<string>(),
        paymentMethods: {},
        staffEntitlement: 0,
        staffRealized: 0,
        subjects: subMap,
      });
    }

    for (const [scKey, subSet] of enrolledSubjectsByStudentClass.entries()) {
      const [studentId, classId] = scKey.split('::');
      const acc = classAccMap.get(classId);
      if (!acc) continue;
      for (const subId of subSet) {
        const subRow = acc.subjects.get(subId);
        if (subRow) subRow.enrolledStudents.add(studentId);
      }
    }

    // Student-level detailed entries accumulator keyed by `${studentId}::${classId}`
    const studentDetailMap = new Map<
      string,
      {
        studentId: string;
        studentName: string;
        studentCode: string;
        classId: string;
        className: string;
        classCode: string;
        batchName: string;
        invoiceNumbers: Set<string>;
        receiptNumbers: Set<string>;
        paymentMethods: Set<string>;
        latestPaidAt: Date | null;
        billedAmount: number;
        discountAmount: number;
        paidAmount: number;
        balanceAmount: number;
      }
    >();

    const classById = new Map(sortedClasses.map((c) => [c.id, c]));

    const ensureStudentDetail = (studentId: string, classId: string, stuObj?: any) => {
      const key = `${studentId}::${classId}`;
      let entry = studentDetailMap.get(key);
      if (!entry) {
        const cls = classById.get(classId);
        const info = studentInfoById.get(studentId);
        const name =
          info?.name ||
          (stuObj ? `${stuObj.firstName || ''} ${stuObj.lastName || ''}`.trim() : '') ||
          'Student';
        const code = info?.code || stuObj?.studentCode || '';
        entry = {
          studentId,
          studentName: name,
          studentCode: code,
          classId,
          className: cls?.name || 'Course',
          classCode: cls?.code || '',
          batchName: batchNameByStudentClass.get(key) || '',
          invoiceNumbers: new Set<string>(),
          receiptNumbers: new Set<string>(),
          paymentMethods: new Set<string>(),
          latestPaidAt: null,
          billedAmount: 0,
          discountAmount: 0,
          paidAmount: 0,
          balanceAmount: 0,
        };
        studentDetailMap.set(key, entry);
      }
      return entry;
    };

    const distributeToSubjects = (
      classId: string,
      studentId: string,
      invoice: any,
      delta: { billed?: number; collected?: number; outstanding?: number },
    ) => {
      const acc = classAccMap.get(classId);
      if (!acc) return;
      const scKey = `${studentId}::${classId}`;
      const enrolledSubs = Array.from(enrolledSubjectsByStudentClass.get(scKey) || []);
      const effectiveSub = invoice
        ? resolveEffectiveInvoiceSubjectId(invoice, {
            enrolledSubjectCount: enrolledSubs.length,
            classId,
          })
        : null;

      let targetSubIds: string[] = [];
      if (effectiveSub && acc.subjects.has(effectiveSub)) {
        targetSubIds = [effectiveSub];
      } else {
        targetSubIds = enrolledSubs.filter((sid) => acc.subjects.has(sid));
      }

      if (targetSubIds.length === 0) {
        const genKey = '__GENERAL__';
        if (!acc.subjects.has(genKey)) {
          acc.subjects.set(genKey, {
            subjectId: null,
            subjectName: 'Standard General',
            enrolledStudents: new Set<string>(),
            billed: 0,
            collected: 0,
            outstanding: 0,
          });
        }
        const gen = acc.subjects.get(genKey)!;
        gen.billed += delta.billed || 0;
        gen.collected += delta.collected || 0;
        gen.outstanding += delta.outstanding || 0;
        return;
      }

      const divisor = targetSubIds.length;
      for (const sid of targetSubIds) {
        const sRow = acc.subjects.get(sid)!;
        sRow.billed += (delta.billed || 0) / divisor;
        sRow.collected += (delta.collected || 0) / divisor;
        sRow.outstanding += (delta.outstanding || 0) / divisor;
      }
    };

    // 1. Aggregate Invoices matching period (excluding stale unpaid historical-enrollment invoices)
    const matchedInvoices = (invoices as any[]).filter((inv) => {
      if (!inv.classId || !classAccMap.has(inv.classId) || !doesInvoiceMatchPeriod(inv)) {
        return false;
      }
      const isStudentActiveInClass = activeStudentsByClass.get(inv.classId)?.has(inv.studentId);
      const studentActiveClasses = isStudentActiveInClass
        ? new Set<string>([inv.classId])
        : new Set<string>();
      return !isStaleHistoricalUnpaidInvoice(inv, studentActiveClasses);
    });
    for (const inv of matchedInvoices) {
      const acc = classAccMap.get(inv.classId)!;
      const netBilled = getInvoiceNetPayable(inv);
      const disc = Math.max(0, Number(inv.discountAmount || 0));
      const bal = Math.max(0, Number(inv.balanceAmount || 0));

      acc.billed += netBilled;
      acc.discounts += disc;
      acc.outstanding += bal;

      const det = ensureStudentDetail(inv.studentId, inv.classId, inv.student);
      if (inv.invoiceNumber) det.invoiceNumbers.add(inv.invoiceNumber);
      if (!det.batchName && inv.batch?.name) det.batchName = inv.batch.name;
      det.billedAmount += netBilled;
      det.discountAmount += disc;
      det.balanceAmount += bal;

      distributeToSubjects(inv.classId, inv.studentId, inv, {
        billed: netBilled,
        outstanding: bal,
      });
    }

    // 2. Aggregate Payments (completed & reversed) matching period
    for (const p of payments as any[]) {
      if (methodFilter && p.paymentMethod !== methodFilter) continue;

      if (p.status === 'REVERSED' || p.reversedAt) {
        const revMatches = isMonthlyMode
          ? this.doesPaymentMatchMonthlyCycle({ ...p, status: 'COMPLETED', reversedAt: null }, requestedMonth) ||
            isInDateWindow(p.reversedAt || p.paidAt)
          : isInDateWindow(p.reversedAt || p.paidAt);
        if (!revMatches) continue;

        const allocs = Array.isArray(p.allocations) ? p.allocations : [];
        if (allocs.length > 0) {
          for (const a of allocs) {
            const cid = a.invoice?.classId;
            if (cid && classAccMap.has(cid)) {
              classAccMap.get(cid)!.reversals += Number(a.allocatedAmount || 0);
            }
          }
        }
        continue;
      }

      if (p.status !== 'COMPLETED' || !doesPaymentMatchPeriod(p)) continue;

      const paidAt = p.paidAt ? new Date(p.paidAt) : null;
      const method = p.paymentMethod || 'CASH';
      const allocs = Array.isArray(p.allocations) ? p.allocations.filter((a: any) => !a.isReversed) : [];

      if (allocs.length > 0) {
        const hasExplicitNoteCycle =
          typeof p.notes === 'string' && /\[Cycle:\s*[^\]]+\]/i.test(p.notes);
        for (const alloc of allocs) {
          if (isMonthlyMode && !hasExplicitNoteCycle) {
            const allocInvMonth = this.getInvoiceExplicitCycleMonth(alloc.invoice);
            if (allocInvMonth && allocInvMonth !== requestedMonth) continue;
          }
          const cid = alloc.invoice?.classId;
          if (!cid || !classAccMap.has(cid)) continue;

          const amt = Number(alloc.allocatedAmount || 0);
          if (amt <= 0) continue;

          const acc = classAccMap.get(cid)!;
          acc.cashCollected += amt;
          acc.receiptIds.add(p.id);
          acc.paidStudentIds.add(p.studentId);
          acc.paymentMethods[method] = (acc.paymentMethods[method] || 0) + amt;

          const det = ensureStudentDetail(p.studentId, cid, p.student);
          det.paidAmount += amt;
          if (p.receiptNumber) det.receiptNumbers.add(p.receiptNumber);
          if (alloc.invoice?.invoiceNumber) det.invoiceNumbers.add(alloc.invoice.invoiceNumber);
          det.paymentMethods.add(method);
          if (paidAt && (!det.latestPaidAt || paidAt > det.latestPaidAt)) {
            det.latestPaidAt = paidAt;
          }

          distributeToSubjects(cid, p.studentId, alloc.invoice, { collected: amt });
        }
      } else {
        // Unallocated payment fallback when student belongs to a single active class
        const studentClassIds: string[] = [];
        for (const [cid, stSet] of activeStudentsByClass.entries()) {
          if (stSet.has(p.studentId)) studentClassIds.push(cid);
        }
        if (studentClassIds.length === 1) {
          const cid = studentClassIds[0];
          const amt = Number(p.amount || 0);
          if (amt > 0 && classAccMap.has(cid)) {
            const acc = classAccMap.get(cid)!;
            acc.cashCollected += amt;
            acc.receiptIds.add(p.id);
            acc.paidStudentIds.add(p.studentId);
            acc.paymentMethods[method] = (acc.paymentMethods[method] || 0) + amt;

            const det = ensureStudentDetail(p.studentId, cid, p.student);
            det.paidAmount += amt;
            if (p.receiptNumber) det.receiptNumbers.add(p.receiptNumber);
            det.paymentMethods.add(method);
            if (paidAt && (!det.latestPaidAt || paidAt > det.latestPaidAt)) {
              det.latestPaidAt = paidAt;
            }
            distributeToSubjects(cid, p.studentId, null, { collected: amt });
          }
        }
      }
    }

    // 3. Aggregate Student Advance Wallet allocations
    if (!methodFilter || methodFilter === 'ADVANCE') {
      for (const advAlloc of advanceAllocations as any[]) {
        const inv = advAlloc.invoice;
        const cid = inv?.classId;
        const studentId = advAlloc.advance?.studentId || inv?.studentId;
        if (!inv || !cid || !studentId || !classAccMap.has(cid)) continue;

        const allocAt = advAlloc.allocatedAt ? new Date(advAlloc.allocatedAt) : null;
        if (isMonthlyMode) {
          const invMonth = this.getInvoiceExplicitCycleMonth(inv);
          const allocMonth =
            allocAt && !Number.isNaN(allocAt.getTime())
              ? `${allocAt.getFullYear()}-${String(allocAt.getMonth() + 1).padStart(2, '0')}`
              : null;
          if (!(invMonth ? invMonth === requestedMonth : allocMonth === requestedMonth)) continue;
        } else if (!isInDateWindow(allocAt)) {
          continue;
        }

        const amt = Number(advAlloc.allocatedAmount || 0);
        if (amt <= 0) continue;

        const acc = classAccMap.get(cid)!;
        acc.advanceCollected += amt;
        acc.receiptIds.add(`adv-${advAlloc.id}`);
        acc.paidStudentIds.add(studentId);
        acc.paymentMethods.ADVANCE = (acc.paymentMethods.ADVANCE || 0) + amt;

        const det = ensureStudentDetail(studentId, cid, advAlloc.advance?.student);
        det.paidAmount += amt;
        if (advAlloc.advance?.receiptNumber) det.receiptNumbers.add(advAlloc.advance.receiptNumber);
        if (inv.invoiceNumber) det.invoiceNumbers.add(inv.invoiceNumber);
        det.paymentMethods.add('ADVANCE');
        if (allocAt && (!det.latestPaidAt || allocAt > det.latestPaidAt)) {
          det.latestPaidAt = allocAt;
        }
        distributeToSubjects(cid, studentId, inv, { collected: amt });
      }
    }

    // 4. Aggregate Staff Accruals / Share per Class
    const feeConfigs = await this.prisma.courseFeeConfig.findMany({ where: { isActive: true } });
    for (const l of accruals as any[]) {
      if (!isMonthlyMode && !isInDateWindow(l.occurredAt)) continue;
      const cid = l.assignment?.classId || l.invoice?.classId;
      if (!cid || !classAccMap.has(cid)) continue;

      const staffAmt = Number(l.amount || 0);
      const paid = Number(l.studentFeePaid || 0);
      const studentFee = this.resolveLedgerStudentFee(l, feeConfigs);
      const isPaidPctBasis = this.usesPaidAmountPercentageBasis(
        l.assignment?.compensationRule,
        l.tier,
        l.assignment?.staffSharePercentage ?? 70,
      );
      const realizedAmt = isPaidPctBasis
        ? staffAmt
        : studentFee > 0
        ? Math.min(staffAmt, Math.round(staffAmt * (paid / studentFee)))
        : Math.min(staffAmt, paid);

      const acc = classAccMap.get(cid)!;
      acc.staffEntitlement += staffAmt;
      acc.staffRealized += realizedAmt;
    }

    // 5. Build Selected Detailed Entries & Per-Class Status Counts
    const searchLower = query.search ? query.search.trim().toLowerCase() : '';
    const rawDetailEntries: ClassDetailedEntry[] = [];

    for (const det of studentDetailMap.values()) {
      const scKey = `${det.studentId}::${det.classId}`;
      const subNames = Array.from(enrolledSubjectNamesByStudentClass.get(scKey) || []);
      const subjectsLabel = subNames.length > 0 ? subNames.join(', ') : 'All Subjects';

      let status: 'PAID' | 'PARTIAL' | 'UNPAID' = 'UNPAID';
      if (det.paidAmount > 0 && det.balanceAmount <= 0) {
        status = 'PAID';
      } else if (det.paidAmount > 0) {
        status = 'PARTIAL';
      }

      const acc = classAccMap.get(det.classId);
      if (acc && status === 'PARTIAL') {
        // tracked below via partial counts
      }

      if (!selectedClassSet.has(det.classId)) continue;

      const entry: ClassDetailedEntry = {
        studentId: det.studentId,
        studentName: det.studentName,
        studentCode: det.studentCode,
        classId: det.classId,
        className: det.className,
        classCode: det.classCode,
        batchName: det.batchName,
        subjects: subjectsLabel,
        invoiceNumbers: Array.from(det.invoiceNumbers),
        receiptNumbers: Array.from(det.receiptNumbers),
        paymentMethods: Array.from(det.paymentMethods),
        latestPaidAt: det.latestPaidAt ? det.latestPaidAt.toISOString() : null,
        billedAmount: roundMoney(det.billedAmount),
        discountAmount: roundMoney(det.discountAmount),
        paidAmount: roundMoney(det.paidAmount),
        balanceAmount: roundMoney(det.balanceAmount),
        status,
      };

      if (searchLower) {
        const haystack = [
          entry.studentName,
          entry.studentCode,
          entry.className,
          entry.subjects,
          ...entry.invoiceNumbers,
          ...entry.receiptNumbers,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(searchLower)) continue;
      }

      rawDetailEntries.push(entry);
    }

    rawDetailEntries.sort((a, b) => {
      const clsCmp = compareClassesNaturally(
        { name: a.className, code: a.classCode },
        { name: b.className, code: b.classCode },
      );
      if (clsCmp !== 0) return clsCmp;
      return a.studentName.localeCompare(b.studentName);
    });

    // Compute per-class partial/unpaid student counts & revenue rows for selected classes
    const selectedTotalCollected = selectedClassIds.reduce((sum, cid) => {
      const acc = classAccMap.get(cid);
      return sum + (acc ? acc.cashCollected + acc.advanceCollected : 0);
    }, 0);

    const classes: ClassRevenueRow[] = [];
    for (const cid of selectedClassIds) {
      const cls = classById.get(cid);
      const acc = classAccMap.get(cid);
      if (!cls || !acc) continue;

      const activeStudents = activeStudentsByClass.get(cid) || new Set<string>();
      let paidStudents = 0;
      let partialStudents = 0;
      let unpaidStudents = 0;

      const trackedStudents = new Set<string>([...activeStudents, ...acc.paidStudentIds]);
      for (const sid of trackedStudents) {
        const det = studentDetailMap.get(`${sid}::${cid}`);
        if (!det || det.paidAmount <= 0) {
          unpaidStudents++;
        } else if (det.balanceAmount > 0) {
          partialStudents++;
        } else {
          paidStudents++;
        }
      }

      const totalCollected = roundMoney(acc.cashCollected + acc.advanceCollected);
      const netCollected = roundMoney(totalCollected - acc.reversals);
      const staffRealized = roundMoney(acc.staffRealized);
      const academyNetRevenue = roundMoney(netCollected - staffRealized);
      const revenueSharePct =
        selectedTotalCollected > 0
          ? Math.round((totalCollected / selectedTotalCollected) * 1000) / 10
          : 0;

      const methodBreakdown: Record<string, number> = {};
      for (const [k, v] of Object.entries(acc.paymentMethods)) {
        methodBreakdown[k] = roundMoney(v);
      }

      const subjects = Array.from(acc.subjects.values())
        .filter((s) => s.enrolledStudents.size > 0 || s.billed > 0 || s.collected > 0)
        .map((s) => ({
          subjectId: s.subjectId,
          subjectName: s.subjectName,
          enrolledStudentsCount: s.enrolledStudents.size,
          billedAmount: roundMoney(s.billed),
          collectedAmount: roundMoney(s.collected),
          outstandingAmount: roundMoney(s.outstanding),
        }));

      classes.push({
        classId: cls.id,
        className: cls.name,
        classCode: cls.code,
        category: cls.category || 'ACADEMIC',
        activeStudentsCount: activeStudents.size,
        paidStudentsCount: paidStudents,
        partialStudentsCount: partialStudents,
        unpaidStudentsCount: unpaidStudents,
        receiptsCount: acc.receiptIds.size,
        totalBilled: roundMoney(acc.billed),
        totalDiscounts: roundMoney(acc.discounts),
        totalCollected,
        cashCollected: roundMoney(acc.cashCollected),
        advanceCollected: roundMoney(acc.advanceCollected),
        totalReversals: roundMoney(acc.reversals),
        netCollected,
        totalOutstanding: roundMoney(acc.outstanding),
        staffEntitlement: roundMoney(acc.staffEntitlement),
        staffRealized,
        academyNetRevenue,
        collectionRatePct: computeCollectionRatePct(totalCollected, acc.outstanding),
        revenueSharePct,
        paymentMethodBreakdown: methodBreakdown,
        subjects,
      });
    }

    // Combined totals across all selected classes
    const combinedPaymentMethods: Record<string, number> = {};
    for (const c of classes) {
      for (const [m, amt] of Object.entries(c.paymentMethodBreakdown)) {
        combinedPaymentMethods[m] = roundMoney((combinedPaymentMethods[m] || 0) + amt);
      }
    }

    const totalCollectedSum = roundMoney(classes.reduce((s, c) => s + c.totalCollected, 0));
    const totalOutstandingSum = roundMoney(classes.reduce((s, c) => s + c.totalOutstanding, 0));
    const netCollectedSum = roundMoney(classes.reduce((s, c) => s + c.netCollected, 0));
    const staffRealizedSum = roundMoney(classes.reduce((s, c) => s + c.staffRealized, 0));
    const academyNetSum = roundMoney(netCollectedSum - staffRealizedSum);

    const combinedSummary: MultiClassCombinedSummary = {
      selectedClassCount: classes.length,
      totalClassesAvailable: sortedClasses.length,
      activeStudentsCount: classes.reduce((s, c) => s + c.activeStudentsCount, 0),
      paidStudentsCount: classes.reduce((s, c) => s + c.paidStudentsCount, 0),
      partialStudentsCount: classes.reduce((s, c) => s + c.partialStudentsCount, 0),
      unpaidStudentsCount: classes.reduce((s, c) => s + c.unpaidStudentsCount, 0),
      receiptsCount: classes.reduce((s, c) => s + c.receiptsCount, 0),
      totalBilled: roundMoney(classes.reduce((s, c) => s + c.totalBilled, 0)),
      totalDiscounts: roundMoney(classes.reduce((s, c) => s + c.totalDiscounts, 0)),
      totalCollected: totalCollectedSum,
      cashCollected: roundMoney(classes.reduce((s, c) => s + c.cashCollected, 0)),
      advanceCollected: roundMoney(classes.reduce((s, c) => s + c.advanceCollected, 0)),
      totalReversals: roundMoney(classes.reduce((s, c) => s + c.totalReversals, 0)),
      netCollected: netCollectedSum,
      totalOutstanding: totalOutstandingSum,
      staffEntitlement: roundMoney(classes.reduce((s, c) => s + c.staffEntitlement, 0)),
      staffRealized: staffRealizedSum,
      academyNetRevenue: academyNetSum,
      collectionRatePct: computeCollectionRatePct(totalCollectedSum, totalOutstandingSum),
      academyMarginPct:
        netCollectedSum > 0 ? Math.round((academyNetSum / netCollectedSum) * 1000) / 10 : 0,
      paymentMethodBreakdown: combinedPaymentMethods,
    };

    const availableClasses = sortedClasses.map((cls) => {
      const acc = classAccMap.get(cls.id);
      const totalCol = acc ? roundMoney(acc.cashCollected + acc.advanceCollected) : 0;
      return {
        id: cls.id,
        name: cls.name,
        code: cls.code,
        category: cls.category || 'ACADEMIC',
        activeStudentsCount: activeStudentsByClass.get(cls.id)?.size || 0,
        totalCollected: totalCol,
      };
    });

    return {
      period: {
        mode: isMonthlyMode ? 'MONTHLY' : requestedMonth === 'ALL' ? 'ALL' : 'CUSTOM',
        month: isMonthlyMode ? requestedMonth : null,
        label: isMonthlyMode
          ? this.formatCycleLabel(requestedMonth)
          : requestedMonth === 'ALL'
          ? 'All Time'
          : `${startDate ? startDate.toISOString().split('T')[0] : 'Start'} to ${endDate ? endDate.toISOString().split('T')[0] : 'Today'}`,
      },
      availableClasses,
      selectedClassIds,
      combinedSummary,
      classes,
      detailedEntries: rawDetailEntries,
    };
  }
}


