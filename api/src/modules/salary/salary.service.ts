import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import {
  UpdateSalaryConfigDto,
  CreatePayoutDto,
  DirectSettleStaffDto,
  ProcessPayoutDto,
  ResolveExceptionDto,
  SalaryLedgerQueryDto,
  AccrueFixedSalaryDto,
  AccrueFacultyMonthlySalaryDto,
  CreateSalaryAdjustmentDto,
} from './dto/salary.dto';
import {
  calculateStaffSettlement,
  calculateMonthlySalaryProration,
  parseStaffSettlementRule,
  resolveStudentFeeForTier,
  doesStudentEnrollmentsMatchAssignment,
  doesInvoiceScopeMatchAssignment,
  StudentTier,
} from '../staff/staff-settlement.helper';

@Injectable()
export class SalaryService {
  private readonly logger = new Logger(SalaryService.name);

  constructor(private readonly prisma: PrismaService) {}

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

  private resolvePayPeriod(
    paidAt?: Date | string | null,
    billingPeriod?: string | null,
    paymentNotes?: string | null,
    configSnapshot?: any,
  ): string {
    const parseCycleString = (raw?: string | null): string | null => {
      const cleaned = String(raw || '').trim().toLowerCase().replace(/,/g, '').replace(/\s+/g, ' ');
      if (!cleaned) return null;
      const ymMatch = cleaned.match(/\b(\d{4})-(\d{2})\b/);
      if (ymMatch) {
        const m = parseInt(ymMatch[2], 10);
        if (m >= 1 && m <= 12) return `${ymMatch[1]}-${ymMatch[2]}`;
      }
      const months = [
        'january', 'february', 'march', 'april', 'may', 'june',
        'july', 'august', 'september', 'october', 'november', 'december',
      ];
      const shortMonths = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
      const nameMatch = cleaned.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{4})\b/i);
      if (nameMatch) {
        const tok = nameMatch[1].toLowerCase();
        let idx = months.indexOf(tok);
        if (idx === -1) idx = shortMonths.indexOf(tok);
        if (idx >= 0) return `${nameMatch[2]}-${String(idx + 1).padStart(2, '0')}`;
      }
      return null;
    };

    const noteCycleMatch = typeof paymentNotes === 'string'
      ? paymentNotes.match(/\[Cycle:\s*([^\]]+)\]/i)
      : null;
    if (noteCycleMatch?.[1]) {
      const fromNote = parseCycleString(noteCycleMatch[1]);
      if (fromNote) return fromNote;
    }

    const snapCycle =
      configSnapshot && typeof configSnapshot === 'object'
        ? (configSnapshot as any).billingCycle
        : null;
    const fromSnap = parseCycleString(snapCycle);
    if (fromSnap) return fromSnap;

    const fromBp = parseCycleString(billingPeriod);
    if (fromBp) return fromBp;

    const d = paidAt ? new Date(paidAt) : new Date();
    const valid = Number.isNaN(d.getTime()) ? new Date() : d;
    return `${valid.getFullYear()}-${String(valid.getMonth() + 1).padStart(2, '0')}`;
  }

  private doesLedgerMatchPeriod(ledger: { payPeriod?: string | null; createdAt?: Date | string | null }, targetMonth: string): boolean {
    if (ledger.payPeriod) {
      return ledger.payPeriod === targetMonth;
    }
    if (!ledger.createdAt) return false;
    const d = new Date(ledger.createdAt);
    if (Number.isNaN(d.getTime())) return false;
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    return ym === targetMonth;
  }

  private getRealizedAccrualAmount(accrual: any, feeConfigs: any[]): number {
    const amt = Number(accrual?.amount || 0);
    if (!accrual?.assignment) {
      return amt;
    }
    const isPaidPct = this.usesPaidAmountPercentageBasis(
      accrual.assignment?.compensationRule,
      accrual.tier,
      Number(accrual.assignment?.staffSharePercentage ?? 70),
    );
    if (isPaidPct) {
      return amt;
    }
    let studentFee = 0;
    if (accrual.invoice && accrual.invoice.status !== 'CANCELLED') {
      studentFee = Math.max(
        0,
        Number(accrual.invoice.totalAmount || 0) - Number(accrual.invoice.discountAmount || 0),
      );
    }
    if (studentFee <= 0) {
      studentFee = resolveStudentFeeForTier(
        feeConfigs,
        accrual.assignment?.classId,
        accrual.tier,
        accrual.assignment?.subjectId,
      );
    }
    const paid = Number(accrual.studentFeePaid || 0);
    if (studentFee > 0) {
      const ratio = Math.min(1, Math.max(0, paid / studentFee));
      return Math.min(amt, Math.round(amt * ratio * 100) / 100);
    }
    return Math.min(amt, paid);
  }

  /**
   * Filters StaffAccrualLedger rows against live active student enrollments (when present)
   * so stale or mismatched subject accruals never contribute to totals or payouts.
   */
  private async filterValidAccruals(db: any, accruals: any[]): Promise<any[]> {
    if (!Array.isArray(accruals) || accruals.length === 0) return [];
    const studentIds = Array.from(
      new Set(accruals.map((a: any) => a.studentId).filter(Boolean)),
    ) as string[];
    const liveEnrolls: any[] =
      studentIds.length > 0 && db?.studentBatchEnrollment?.findMany
        ? await db.studentBatchEnrollment.findMany({
            where: { studentId: { in: studentIds }, isActive: true },
            include: { batch: true },
          })
        : [];
    const enrollsByStudent = new Map<string, any[]>();
    for (const en of liveEnrolls) {
      const list = enrollsByStudent.get(en.studentId) || [];
      list.push(en);
      enrollsByStudent.set(en.studentId, list);
    }
    const enforceSubjectMatch = liveEnrolls.length > 0;

    return accruals.filter((a: any) => {
      if (a.assignment?.isActive === false) return false;
      if (a.student?.status && ['WITHDRAWN', 'INACTIVE', 'DROPPED'].includes(a.student.status)) {
        return false;
      }
      if (enforceSubjectMatch && a.assignment) {
        return doesStudentEnrollmentsMatchAssignment(
          a.assignment,
          enrollsByStudent.get(a.studentId) || [],
        );
      }
      return true;
    });
  }

  // ==========================================
  // CONFIGURATION
  // ==========================================

  async getSalaryConfig() {
    let config = await this.prisma.academySalaryConfig.findFirst({
      orderBy: { updatedAt: 'desc' },
    });

    if (!config) {
      config = await this.prisma.academySalaryConfig.create({
        data: {
          defaultStaffPoolRate: new Decimal(70.0),
          defaultAcademyShareRate: new Decimal(30.0),
          isApprovalRequired: true,
        },
      });
    }

    return {
      id: config.id,
      defaultStaffPoolRate: Number(config.defaultStaffPoolRate),
      defaultAcademyShareRate: Number(config.defaultAcademyShareRate),
      isApprovalRequired: config.isApprovalRequired,
      updatedAt: config.updatedAt,
    };
  }

  async updateSalaryConfig(dto: UpdateSalaryConfigDto, actorId?: string) {
    const existing = await this.getSalaryConfig();

    const staffRate =
      dto.defaultStaffPoolRate !== undefined
        ? new Decimal(dto.defaultStaffPoolRate)
        : new Decimal(existing.defaultStaffPoolRate);

    const academyRate =
      dto.defaultAcademyShareRate !== undefined
        ? new Decimal(dto.defaultAcademyShareRate)
        : new Decimal(100).sub(staffRate);

    const updated = await this.prisma.academySalaryConfig.update({
      where: { id: existing.id },
      data: {
        defaultStaffPoolRate: staffRate,
        defaultAcademyShareRate: academyRate,
        ...(dto.isApprovalRequired !== undefined && {
          isApprovalRequired: dto.isApprovalRequired,
        }),
        updatedById: actorId,
      },
    });

    if (actorId) {
      await this.prisma.auditLog.create({
        data: {
          actorId,
          action: 'SALARY_CONFIG_UPDATE',
          entityType: 'AcademySalaryConfig',
          entityId: updated.id,
          details: {
            staffPoolRate: Number(staffRate),
            academyShareRate: Number(academyRate),
          },
        },
      });
    }

    return {
      id: updated.id,
      defaultStaffPoolRate: Number(updated.defaultStaffPoolRate),
      defaultAcademyShareRate: Number(updated.defaultAcademyShareRate),
      isApprovalRequired: updated.isApprovalRequired,
      updatedAt: updated.updatedAt,
    };
  }

  // ==========================================
  // AMOUNT-BASED ENROLLMENT ACCRUAL & PAYMENT REALIZATION
  // ==========================================

  /**
   * Accrues fixed staff compensation per student enrollment.
   * Entitlement is fixed amount owed per enrolled student based on compensationRule.config[tier].value.
   * Wraps in a Serializable transaction to avoid races, catching P2002 for idempotency.
   */
  async accrueForEnrollment(
    params: {
      studentId: string;
      classId: string;
      batchId?: string;
      studentTier?: StudentTier;
      enrollmentDate?: Date;
      payPeriod?: string;
    },
    existingTx?: Prisma.TransactionClient,
  ) {
    const runWork = async (tx: Prisma.TransactionClient) => {
      const {
        studentId,
        classId,
        batchId,
        enrollmentDate = new Date(),
      } = params;

      const payPeriod =
        params.payPeriod ||
        `${enrollmentDate.getFullYear()}-${String(enrollmentDate.getMonth() + 1).padStart(2, '0')}`;

      // 0. Verify student eligibility: student must be active
      if ((tx as any).student?.findUnique) {
        const student = await (tx as any).student.findUnique({
          where: { id: studentId },
          select: { id: true, status: true },
        });
        if (student && ['WITHDRAWN', 'INACTIVE', 'DROPPED'].includes(student.status)) {
          this.logger.debug(
            `Student ${studentId} is not active (status: ${student.status}). Skipping faculty entitlement accrual.`,
          );
          return [];
        }
      }

      // 1. Determine student tier if not provided
      let studentTier: StudentTier = params.studentTier || 'ALL';
      let studentEnrolledSubjectIds = new Set<string>();
      let hasAllSubjectsBatchEnrollment = false;
      let classEnrollmentsList: Array<{ batchId?: string | null; subjectId?: string | null; classId?: string | null }> = [];

      if ((tx as any).studentBatchEnrollment?.findMany) {
        const classEnrollments = await (tx as any).studentBatchEnrollment.findMany({
          where: {
            studentId,
            isActive: true,
            batch: { classId },
          },
          select: { batchId: true, subjectId: true },
        });

        if (Array.isArray(classEnrollments)) {
          classEnrollmentsList = classEnrollments.map((e: any) => ({
            batchId: e.batchId || null,
            subjectId: e.subjectId || null,
            classId,
          }));
          hasAllSubjectsBatchEnrollment = classEnrollments.some((e: any) => !e.subjectId);
          classEnrollments.forEach((e: any) => {
            if (e.subjectId) studentEnrolledSubjectIds.add(e.subjectId);
          });
        }
      }

      if (!params.studentTier) {
        // Priority A: Inspect explicit student FeeInvoice and CourseFeeConfig
        let explicitTierFound = false;
        if ((tx as any).feeInvoice?.findFirst) {
          const studentInvoice = await (tx as any).feeInvoice.findFirst({
            where: { studentId, classId },
            include: { courseFeeConfig: true },
            orderBy: { createdAt: 'desc' },
          });

          if (studentInvoice?.courseFeeConfig) {
            const cfg = studentInvoice.courseFeeConfig;
            const allowedDiscounts = Array.isArray(cfg.allowedDiscounts)
              ? (cfg.allowedDiscounts as any[])
              : [];
            const tierDiscount = allowedDiscounts.find(
              (d: any) =>
                d &&
                (d.tier ||
                  d.type === 'TWO_SUBJECTS_BUNDLE' ||
                  d.type === 'SINGLE_SUBJECT' ||
                  d.type === 'ALL_SUBJECTS_BUNDLE'),
            );

            if (
              tierDiscount?.tier === 'TWO_SUBJECTS' ||
              tierDiscount?.type === 'TWO_SUBJECTS_BUNDLE' ||
              cfg.name?.toLowerCase().includes('2 subject') ||
              cfg.name?.toLowerCase().includes('2 course')
            ) {
              studentTier = 'TWO_SUBJECTS';
              explicitTierFound = true;
            } else if (
              tierDiscount?.tier === 'SINGLE_SUBJECT' ||
              tierDiscount?.type === 'SINGLE_SUBJECT' ||
              cfg.subjectId ||
              cfg.name?.toLowerCase().includes('1 subject') ||
              cfg.name?.toLowerCase().includes('1 course')
            ) {
              studentTier = 'SINGLE';
              explicitTierFound = true;
            } else if (
              tierDiscount?.tier === 'ALL' ||
              tierDiscount?.type === 'ALL_SUBJECTS_BUNDLE'
            ) {
              studentTier = 'ALL';
              explicitTierFound = true;
            }
          }

          if (!explicitTierFound && studentInvoice?.configurationSnapshot) {
            const snapshot = studentInvoice.configurationSnapshot as any;
            if (snapshot.tier) {
              studentTier =
                snapshot.tier === 'TWO_SUBJECTS'
                  ? 'TWO_SUBJECTS'
                  : snapshot.tier === 'SINGLE_SUBJECT' || snapshot.tier === 'SINGLE'
                  ? 'SINGLE'
                  : 'ALL';
              explicitTierFound = true;
            }
          }
        }

        // Priority B: If no explicit invoice fee tier, determine from active enrolled subjects
        if (!explicitTierFound) {
          if (hasAllSubjectsBatchEnrollment || studentEnrolledSubjectIds.size >= 3 || studentEnrolledSubjectIds.size === 0) {
            studentTier = 'ALL';
          } else if (studentEnrolledSubjectIds.size === 2) {
            studentTier = 'TWO_SUBJECTS';
          } else if (studentEnrolledSubjectIds.size === 1) {
            studentTier = 'SINGLE';
          }
        }
      }

      // 2. Find active teaching assignments for this class (effective at enroll date)
      const assignments = await tx.staffCourseAssignment.findMany({
        where: {
          classId,
          isActive: true,
          effectiveFrom: { lte: enrollmentDate },
          OR: [
            { effectiveTo: null },
            { effectiveTo: { gte: enrollmentDate } },
          ],
        },
      });

      const feeConfigs = (tx as any).courseFeeConfig?.findMany
        ? await (tx as any).courseFeeConfig.findMany({
            where: { classId, isActive: true },
          })
        : [];

      const createdLedgers: any[] = [];

      for (const assign of assignments) {
        try {
          // Strict subject & batch matching:
          // Subject-specific assignments ONLY match students actively enrolled in that exact subject (and batch if specified).
          if (classEnrollmentsList.length > 0) {
            if (!doesStudentEnrollmentsMatchAssignment(assign, classEnrollmentsList)) {
              this.logger.debug(
                `Student ${studentId} does not match assignment ${assign.id} (subject ${assign.subjectId || 'ALL'}). Skipping accrual.`,
              );
              continue;
            }
          } else if (assign.subjectId) {
            this.logger.debug(
              `Student ${studentId} has no subject enrollment matching ${assign.subjectId} for staff ${assign.userId}. Skipping accrual.`,
            );
            continue;
          }
          // Pre-check idempotency guard (PostgreSQL null-uniqueness resilient)
          if ((tx as any).staffAccrualLedger?.findFirst) {
            const existingAccrual = await (tx as any).staffAccrualLedger.findFirst({
              where: {
                staffId: assign.userId,
                assignmentId: assign.id,
                studentId,
                payPeriod,
                type: 'ACCRUAL',
              },
              select: { id: true, amount: true },
            });

            if (existingAccrual) {
              this.logger.debug(
                `StaffAccrualLedger already exists for staff ${assign.userId}, student ${studentId}, period ${payPeriod}. Skipping duplicate accrual.`,
              );
              continue;
            }
          }

          const studentFee = resolveStudentFeeForTier(
            feeConfigs,
            classId,
            studentTier,
            assign.subjectId,
          );

          const calc = calculateStaffSettlement({
            compensationRule: assign.compensationRule,
            studentTier,
            collectedAmount: new Decimal(studentFee),
            defaultStaffRate: assign.staffSharePercentage ?? 70,
            studentFee: new Decimal(studentFee),
          });

          const ledger = await tx.staffAccrualLedger.create({
            data: {
              staffId: assign.userId,
              assignmentId: assign.id,
              studentId,
              invoiceId: null,
              payPeriod,
              type: 'ACCRUAL',
              tier: calc.tierUsed,
              amount: calc.staffPoolAmount,
              studentFeePaid: new Decimal(0),
              occurredAt: enrollmentDate,
              note: `Accrual for ${assign.role || 'TEACHER'} in course ${classId} (${payPeriod})`,
            },
          });
          createdLedgers.push(ledger);
        } catch (err: any) {
          // Idempotency: catch P2002 unique constraint violation and skip
          if (err.code === 'P2002') {
            this.logger.debug(
              `StaffAccrualLedger already exists for staff ${assign.userId}, student ${studentId}, period ${payPeriod}. Skipping.`,
            );
            continue;
          }
          throw err;
        }
      }

      return createdLedgers;
    };

    if (existingTx) {
      return runWork(existingTx);
    } else {
      return this.prisma.$transaction(runWork, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    }
  }

  /**
   * Updates StaffAccrualLedger with studentFeePaid when payment is allocated.
   * If payment is bounced / reversed, creates a REVERSAL ledger entry with amount = 0 (entitlement unchanged).
   * Emits audit log events PAYMENT_RECEIVED_FOR_STAFF_ACCRUAL and REVERSAL_LOGGED.
   */
  async accrueForPayment(
    params: {
      paymentId: string;
      studentId: string;
      allocatedAmount: Decimal | number;
      invoiceId?: string;
      isReversal?: boolean;
      reversalReason?: string;
      payPeriod?: string;
    },
    existingTx?: Prisma.TransactionClient,
  ) {
    const runWork = async (tx: Prisma.TransactionClient) => {
      const {
        paymentId,
        studentId,
        allocatedAmount,
        invoiceId,
        isReversal = false,
        reversalReason,
      } = params;

      const allocDecimal = new Decimal(allocatedAmount);

      // Resolve invoice scope so payments only credit matching course & subject accruals
      const targetInvoice =
        invoiceId && (tx as any).feeInvoice?.findUnique
          ? await (tx as any).feeInvoice.findUnique({
              where: { id: invoiceId },
              include: { lines: true },
            })
          : null;

      const where: Prisma.StaffAccrualLedgerWhereInput = {
        studentId,
        type: 'ACCRUAL',
      };
      if (params.payPeriod) {
        where.payPeriod = params.payPeriod;
      }

      const rawExistingAccruals = await tx.staffAccrualLedger.findMany({
        where,
        include: { assignment: true },
        orderBy: { occurredAt: 'desc' },
      });

      const filterByInvoiceScope = (rows: any[]) => {
        if (!targetInvoice) return rows;
        return rows.filter((ledger: any) => {
          if (!ledger.assignment) return true;
          if (targetInvoice.classId && ledger.assignment.classId !== targetInvoice.classId) {
            return false;
          }
          return doesInvoiceScopeMatchAssignment(targetInvoice, ledger.assignment.subjectId);
        });
      };

      let existingAccruals = filterByInvoiceScope(rawExistingAccruals);

      // If no accruals exist yet for this student/payPeriod when payment arrives, auto-accrue from active enrollments
      if (existingAccruals.length === 0 && !isReversal && (tx as any).studentBatchEnrollment?.findMany) {
        const activeEnrollments = await (tx as any).studentBatchEnrollment.findMany({
          where: {
            studentId,
            isActive: true,
            ...(targetInvoice?.classId ? { batch: { classId: targetInvoice.classId } } : {}),
          },
          include: { batch: true },
        });
        if (Array.isArray(activeEnrollments) && activeEnrollments.length > 0) {
          const targetPayPeriod =
            params.payPeriod ||
            `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
          const distinctClassIds = Array.from(
            new Set(activeEnrollments.map((e: any) => e.batch?.classId).filter(Boolean)),
          ) as string[];
          for (const classId of distinctClassIds) {
            await this.accrueForEnrollment(
              {
                studentId,
                classId,
                payPeriod: targetPayPeriod,
              },
              tx,
            );
          }
          const refreshed = await tx.staffAccrualLedger.findMany({
            where: {
              ...where,
              payPeriod: targetPayPeriod,
            },
            include: { assignment: true },
            orderBy: { occurredAt: 'desc' },
          });
          existingAccruals = filterByInvoiceScope(refreshed);
        }
      }

      if (isReversal) {
        // Create REVERSAL ledger entry with amount = 0 (entitlement unchanged)
        const createdReversals: any[] = [];
        for (const ledger of existingAccruals) {
          try {
            // Check for duplicate reversal request on same payment
            if ((tx as any).staffAccrualLedger?.findFirst) {
              const alreadyReversed = await (tx as any).staffAccrualLedger.findFirst({
                where: {
                  staffId: ledger.staffId,
                  studentId: ledger.studentId,
                  type: 'REVERSAL',
                  note: { contains: paymentId },
                },
              });
              if (alreadyReversed) {
                this.logger.debug(
                  `Payment ${paymentId} already reversed for staff ${ledger.staffId}. Skipping duplicate reversal.`,
                );
                continue;
              }
            }

            const currentPaid = new Decimal(ledger.studentFeePaid || 0);
            const decrementedPaid = Decimal.max(0, currentPaid.sub(allocDecimal));

            // Decrement realized collection reference on accrual ledger
            await tx.staffAccrualLedger.update({
              where: { id: ledger.id },
              data: { studentFeePaid: decrementedPaid },
            });

            const reversal = await tx.staffAccrualLedger.create({
              data: {
                staffId: ledger.staffId,
                assignmentId: ledger.assignmentId,
                studentId: ledger.studentId,
                invoiceId: invoiceId || ledger.invoiceId,
                payPeriod: ledger.payPeriod,
                type: 'REVERSAL',
                tier: ledger.tier,
                amount: new Decimal(0), // Business Rule 4: Entitlement remains unchanged
                studentFeePaid: new Decimal(0),
                occurredAt: new Date(),
                note: reversalReason
                  ? `${reversalReason} (Payment: ${paymentId})`
                  : `Payment bounced / reversed (Payment: ${paymentId})`,
              },
            });
            createdReversals.push(reversal);

            await tx.auditLog.create({
              data: {
                action: 'REVERSAL_LOGGED',
                entityType: 'StaffAccrualLedger',
                entityId: ledger.id,
                details: {
                  paymentId,
                  studentId: ledger.studentId,
                  staffId: ledger.staffId,
                  reversalReason,
                  amount: 0,
                  entitlementPreserved: ledger.amount.toNumber(),
                  previousFeePaid: currentPaid.toNumber(),
                  newFeePaid: decrementedPaid.toNumber(),
                },
              },
            });
          } catch (err: any) {
            if (err.code === 'P2002') continue;
            throw err;
          }
        }
        return { reversals: createdReversals };
      } else {
        // Payment allocation: Update studentFeePaid on existing ACCRUAL ledgers
        const updatedLedgers: any[] = [];
        for (const ledger of existingAccruals) {
          const currentPaid = new Decimal(ledger.studentFeePaid || 0);
          const newPaid = currentPaid.add(allocDecimal);

          const updated = await tx.staffAccrualLedger.update({
            where: { id: ledger.id },
            data: {
              studentFeePaid: newPaid,
              invoiceId: invoiceId || ledger.invoiceId,
            },
          });
          updatedLedgers.push(updated);

          await tx.auditLog.create({
            data: {
              action: 'PAYMENT_RECEIVED_FOR_STAFF_ACCRUAL',
              entityType: 'StaffAccrualLedger',
              entityId: ledger.id,
              details: {
                paymentId,
                studentId: ledger.studentId,
                staffId: ledger.staffId,
                allocatedAmount: allocDecimal.toNumber(),
                previousFeePaid: currentPaid.toNumber(),
                newFeePaid: newPaid.toNumber(),
              },
            },
          });
        }
        return { updated: updatedLedgers };
      }
    };

    if (existingTx) {
      return runWork(existingTx);
    } else {
      return this.prisma.$transaction(runWork, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    }
  }

  // ==========================================
  // REVENUE CALCULATION & LEDGER CREATION
  // ==========================================

  async calculatePaymentSalaryRevenue(
    paymentId: string,
    txClient?: Prisma.TransactionClient,
  ) {
    const db = txClient || this.prisma;

    // 1. Idempotency check: prevent duplicate earnings from retries or repeat events
    const existingLedgers = await db.staffSalaryLedger.findFirst({
      where: { paymentId, isReversed: false },
    });
    if (existingLedgers) {
      return { skipped: true, reason: 'PAYMENT_ALREADY_PROCESSED' };
    }

    // 2. Fetch payment with student and allocations
    const payment = await db.payment.findUnique({
      where: { id: paymentId },
      include: {
        student: {
          include: {
            batchEnrollments: {
              where: { isActive: true },
              include: {
                batch: {
                  include: {
                    class: true,
                  },
                },
              },
            },
          },
        },
        allocations: {
          where: { isReversed: false },
          include: {
            invoice: {
              include: {
                lines: true,
              },
            },
          },
        },
      },
    });

    if (!payment || payment.status !== 'COMPLETED' || payment.amount.lte(0)) {
      return { skipped: true, reason: 'INVALID_OR_NON_COMPLETED_PAYMENT' };
    }

    // Config defaults
    const config = await this.getSalaryConfig();
    const defaultStaffRate = new Decimal(config.defaultStaffPoolRate);
    const defaultAcademyRate = new Decimal(config.defaultAcademyShareRate);

    const createdLedgerEntries: any[] = [];
    const createdExceptions: any[] = [];

    // If there are no allocations (unallocated payment)
    if (payment.allocations.length === 0) {
      const exc = await db.paymentRevenueException.create({
        data: {
          paymentId: payment.id,
          receiptNumber: payment.receiptNumber,
          unallocatedAmount: payment.amount,
          reason: 'PAYMENT_HAS_NO_INVOICE_ALLOCATIONS',
          status: 'PENDING',
        },
      });
      createdExceptions.push(exc);
      return { createdLedgerEntries, createdExceptions };
    }

    const feeConfigs = (db as any).courseFeeConfig?.findMany
      ? await (db as any).courseFeeConfig.findMany({ where: { isActive: true } })
      : [];

    for (const alloc of payment.allocations) {
      const allocatedAmount = new Decimal(alloc.allocatedAmount);
      if (allocatedAmount.lte(0)) continue;

      const invoice = alloc.invoice;
      const lines = invoice?.lines || [];
      const allocPayPeriod = this.resolvePayPeriod(
        payment.paidAt,
        invoice?.billingPeriod,
        payment.notes,
        invoice?.configurationSnapshot,
      );
      const invoiceNetAmount = invoice
        ? Math.max(0, Number(invoice.totalAmount || 0) - Number(invoice.discountAmount || 0))
        : 0;

      // Determine eligible course/class & subject from invoice lines or student batch enrollment
      const matchedLines = lines.filter((l) => l.classId || l.subjectId);
      const classAllocationBuckets = new Map<
        string,
        { classAllocatedAmount: Decimal; explicitSubjectIds: Set<string>; batchId?: string | null }
      >();

      if (matchedLines.length === 0) {
        const fallbackEnrollment = payment.student.batchEnrollments.find(
          (be) => !invoice?.classId || be.batch?.classId === invoice.classId,
        ) || payment.student.batchEnrollments[0];

        const resolvedClassId = invoice?.classId || fallbackEnrollment?.batch?.classId;
        if (!resolvedClassId) {
          const exc = await db.paymentRevenueException.create({
            data: {
              paymentId: payment.id,
              receiptNumber: payment.receiptNumber,
              unallocatedAmount: allocatedAmount,
              reason: 'NO_ACTIVE_STUDENT_ENROLLMENT',
              status: 'PENDING',
            },
          });
          createdExceptions.push(exc);
          continue;
        }

        const explicitSubjectIds = new Set<string>();
        if (invoice?.subjectId) explicitSubjectIds.add(invoice.subjectId);
        classAllocationBuckets.set(resolvedClassId, {
          classAllocatedAmount: allocatedAmount,
          explicitSubjectIds,
          batchId: invoice?.batchId || fallbackEnrollment?.batchId || null,
        });
      } else {
        const totalLineAmount = matchedLines.reduce(
          (sum, l) => sum.add(l.amount || 0),
          new Decimal(0),
        );
        const classLineSums = new Map<
          string,
          { lineSum: Decimal; lineCount: number; explicitSubjectIds: Set<string> }
        >();

        for (const line of matchedLines) {
          const fallbackEnroll = payment.student.batchEnrollments.find(
            (be) => !line.subjectId || be.subjectId === line.subjectId,
          );
          const resolvedClassId =
            line.classId || invoice?.classId || fallbackEnroll?.batch?.classId;
          if (!resolvedClassId) continue;

          if (!classLineSums.has(resolvedClassId)) {
            classLineSums.set(resolvedClassId, {
              lineSum: new Decimal(0),
              lineCount: 0,
              explicitSubjectIds: new Set<string>(),
            });
          }
          const bucket = classLineSums.get(resolvedClassId)!;
          bucket.lineSum = bucket.lineSum.add(line.amount || 0);
          bucket.lineCount += 1;
          if (line.subjectId) bucket.explicitSubjectIds.add(line.subjectId);
        }

        for (const [clsId, bucket] of classLineSums.entries()) {
          const classAmount =
            totalLineAmount.gt(0)
              ? allocatedAmount.mul(bucket.lineSum).div(totalLineAmount)
              : allocatedAmount.div(classLineSums.size);
          classAllocationBuckets.set(clsId, {
            classAllocatedAmount: classAmount,
            explicitSubjectIds: bucket.explicitSubjectIds,
            batchId: invoice?.batchId || null,
          });
        }
      }

      for (const [classId, bucket] of classAllocationBuckets.entries()) {
        const classAllocatedAmount = bucket.classAllocatedAmount;
        if (classAllocatedAmount.lte(0)) continue;

        const studentClassEnrollments = payment.student.batchEnrollments.filter(
          (be) => be.batch?.classId === classId && be.isActive !== false,
        );
        const studentBatchIds = new Set(
          studentClassEnrollments.map((be) => be.batchId).filter(Boolean),
        );
        if (bucket.batchId) studentBatchIds.add(bucket.batchId);

        const studentSubjectIds = new Set(
          studentClassEnrollments.map((be) => be.subjectId).filter(Boolean) as string[],
        );
        const hasAllSubjectsBatch = studentClassEnrollments.some((be) => !be.subjectId);

        const totalClassSubjectsCount = await db.subject.count({
          where: { classId },
        });
        const effectiveSubjectIds =
          bucket.explicitSubjectIds.size > 0 &&
          (studentSubjectIds.size === 0 || bucket.explicitSubjectIds.size <= studentSubjectIds.size)
            ? bucket.explicitSubjectIds
            : studentSubjectIds;
        const studentSubCount = effectiveSubjectIds.size;

        let studentTier: 'ALL' | 'TWO_SUBJECTS' | 'SINGLE_SUBJECT' = 'ALL';
        if (hasAllSubjectsBatch && bucket.explicitSubjectIds.size === 0) {
          studentTier = 'ALL';
        } else if (totalClassSubjectsCount > 0 && studentSubCount >= totalClassSubjectsCount) {
          studentTier = 'ALL';
        } else if (studentSubCount >= 3) {
          studentTier = 'ALL';
        } else if (studentSubCount === 2) {
          studentTier = 'TWO_SUBJECTS';
        } else if (studentSubCount === 1) {
          studentTier = 'SINGLE_SUBJECT';
        } else {
          studentTier = 'ALL';
        }

        const candidateAssignments = await db.staffCourseAssignment.findMany({
          where: {
            classId,
            isActive: true,
            user: {
              compensationModel: 'REVENUE_SHARING',
            },
          },
          include: {
            user: true,
            class: true,
            subject: true,
          },
        });

        const assignments = candidateAssignments.filter((assign) => {
          if (assign.batchId && studentBatchIds.size > 0 && !studentBatchIds.has(assign.batchId)) {
            return false;
          }
          if (assign.subjectId) {
            // STRICT subject matching: student MUST have this exact subject (or invoice line explicitly targets it)
            const hasMatchingEnrollment = studentClassEnrollments.some(
              (be) =>
                be.subjectId === assign.subjectId &&
                (!assign.batchId || be.batchId === assign.batchId),
            );
            const hasExplicitInvoiceSubject = bucket.explicitSubjectIds.has(assign.subjectId);
            if (!hasMatchingEnrollment && !hasExplicitInvoiceSubject) {
              return false;
            }
            if (
              bucket.explicitSubjectIds.size > 0 &&
              !bucket.explicitSubjectIds.has(assign.subjectId)
            ) {
              return false;
            }
          }
          return true;
        });

        if (assignments.length === 0) {
          const exc = await db.paymentRevenueException.create({
            data: {
              paymentId: payment.id,
              receiptNumber: payment.receiptNumber,
              unallocatedAmount: classAllocatedAmount.toDecimalPlaces(2),
              reason: `NO_ACTIVE_STAFF_ASSIGNMENT_FOR_CLASS_${classId}`,
              status: 'PENDING',
            },
          });
          createdExceptions.push(exc);
          continue;
        }

        for (const assign of assignments) {
          const catalogFee = resolveStudentFeeForTier(
            feeConfigs,
            classId,
            studentTier,
            assign.subjectId,
          );
          const effectiveStudentFee = invoiceNetAmount > 0 ? invoiceNetAmount : catalogFee;

          const calc = calculateStaffSettlement({
            compensationRule: assign.compensationRule,
            defaultStaffRate: assign.staffSharePercentage || defaultStaffRate,
            collectedAmount: classAllocatedAmount,
            studentTier,
            studentFee: effectiveStudentFee > 0 ? new Decimal(effectiveStudentFee) : undefined,
          });

          const isPaidPct = this.usesPaidAmountPercentageBasis(
            assign.compensationRule,
            studentTier,
            Number(assign.staffSharePercentage ?? defaultStaffRate),
          );
          const earnedAmount = (
            isPaidPct ? calc.staffPoolAmount : calc.realizedAmount
          ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          const academyShareAmount = Decimal.max(
            new Decimal(0),
            classAllocatedAmount.sub(earnedAmount),
          ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          const staffPoolRate = classAllocatedAmount.gt(0)
            ? Decimal.min(
                new Decimal(100),
                earnedAmount.mul(100).div(classAllocatedAmount),
              ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            : calc.staffPoolRate;
          const academyShareRate = Decimal.max(
            new Decimal(0),
            new Decimal(100).sub(staffPoolRate),
          ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

          const entry = await db.staffSalaryLedger.create({
            data: {
              userId: assign.userId,
              compensationModel: 'REVENUE_SHARING',
              assignmentId: assign.id,
              classId: assign.classId,
              subjectId: assign.subjectId || null,
              paymentId: payment.id,
              paymentAllocationId: alloc.id,
              payPeriod: allocPayPeriod,
              receiptNumber: payment.receiptNumber,
              collectedAmount: classAllocatedAmount.toDecimalPlaces(2),
              staffPoolRate,
              academyShareRate,
              academyShareAmount,
              staffPoolAmount: earnedAmount,
              earnedAmount,
              ruleApplied: calc.ruleApplied,
              status: 'ACCRUED',
            },
          });
          createdLedgerEntries.push(entry);
        }
      }
    }

    return { createdLedgerEntries, createdExceptions };
  }

  // ==========================================
  // REVERSAL & ADJUSTMENT TRACKING
  // ==========================================

  async reversePaymentSalaryRevenue(
    paymentId: string,
    reversalReason: string,
    actorId?: string,
    txClient?: Prisma.TransactionClient,
  ) {
    const db = txClient || this.prisma;

    // Find all active (non-reversed) ledger entries for this payment
    const activeEntries = await db.staffSalaryLedger.findMany({
      where: {
        paymentId,
        isReversed: false,
      },
    });

    const reversedEntries = [];

    for (const entry of activeEntries) {
      // 1. Mark existing historical entry as reversed
      await db.staffSalaryLedger.update({
        where: { id: entry.id },
        data: {
          isReversed: true,
          reversedAt: new Date(),
          reversalReason,
          status: 'CANCELLED',
        },
      });

      // 2. Insert auditable negative compensating entry rather than deleting historical rows
      const reversalLedger = await db.staffSalaryLedger.create({
        data: {
          userId: entry.userId,
          assignmentId: entry.assignmentId,
          classId: entry.classId,
          subjectId: entry.subjectId,
          paymentId: entry.paymentId,
          paymentAllocationId: entry.paymentAllocationId,
          receiptNumber: `${entry.receiptNumber}-REV`,
          collectedAmount: entry.collectedAmount.negated(),
          staffPoolRate: entry.staffPoolRate,
          academyShareRate: entry.academyShareRate,
          academyShareAmount: entry.academyShareAmount.negated(),
          staffPoolAmount: entry.staffPoolAmount.negated(),
          earnedAmount: entry.earnedAmount.negated(),
          ruleApplied: 'REVERSAL_ADJUSTMENT',
          status: 'CANCELLED',
          isReversed: true,
          reversedAt: new Date(),
          reversalReason: `Compensating reversal for ${entry.receiptNumber}: ${reversalReason}`,
        },
      });

      reversedEntries.push(reversalLedger);
    }

    // Cancel pending exceptions for this payment
    await db.paymentRevenueException.updateMany({
      where: { paymentId, status: 'PENDING' },
      data: {
        status: 'RESOLVED',
        resolutionNotes: `Payment reversed: ${reversalReason}`,
        resolvedAt: new Date(),
        resolvedById: actorId,
      },
    });

    return reversedEntries;
  }

  // ==========================================
  // CONSOLIDATED STAFF VIEW
  // ==========================================

  async getStaffSalarySummary(staffId: string) {
    const staff = await this.prisma.user.findUnique({
      where: { id: staffId },
      include: {
        staffAssignments: {
          include: {
            class: true,
            subject: true,
            batch: true,
          },
        },
      },
    });

    if (!staff) {
      throw new NotFoundException(`Staff ${staffId} not found`);
    }

    // Fetch all ledger entries for this staff
    const ledgers = await this.prisma.staffSalaryLedger.findMany({
      where: { userId: staffId },
      include: {
        class: true,
        subject: true,
        assignment: true,
        payment: true,
        payout: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    // Calculate totals
    let totalEarned = new Decimal(0);
    let totalAdjustments = new Decimal(0);
    let totalApproved = new Decimal(0);
    let totalPaid = new Decimal(0);

    // Grouping by assignment
    const assignmentMap = new Map<
      string,
      {
        assignmentId: string;
        className: string;
        classCode: string;
        subjectName: string;
        subjectCode: string;
        batchName: string | null;
        rule: string;
        rate: number;
        earned: Decimal;
        entriesCount: number;
      }
    >();

    for (const entry of ledgers) {
      if (entry.isReversed) {
        totalAdjustments = totalAdjustments.add(entry.earnedAmount);
      } else {
        totalEarned = totalEarned.add(entry.earnedAmount);

        if (entry.status === 'APPROVED') {
          totalApproved = totalApproved.add(entry.earnedAmount);
        } else if (entry.status === 'PAID') {
          totalPaid = totalPaid.add(entry.earnedAmount);
        }

        // Group by assignment
        const key = entry.assignmentId || `${entry.classId || 'FIXED'}_${entry.subjectId || 'GENERAL'}`;
        if (!assignmentMap.has(key)) {
          assignmentMap.set(key, {
            assignmentId: entry.assignmentId || 'N/A',
            className: entry.class?.name || (entry.compensationModel === 'FIXED_SALARY' ? 'Fixed Staff Salary' : 'General Academy Offering'),
            classCode: entry.class?.code || (entry.compensationModel === 'FIXED_SALARY' ? 'FIXED' : 'GEN'),
            subjectName: entry.subject?.name || (entry.compensationModel === 'FIXED_SALARY' ? 'Fixed Salary Term' : 'General / Course'),
            subjectCode: entry.subject?.code || (entry.compensationModel === 'FIXED_SALARY' ? 'FIX' : 'GEN'),
            batchName: entry.assignment?.batchId || null,
            rule: entry.ruleApplied,
            rate: Number(entry.staffPoolRate),
            earned: new Decimal(0),
            entriesCount: 0,
          });
        }
        const grp = assignmentMap.get(key)!;
        grp.earned = grp.earned.add(entry.earnedAmount);
        grp.entriesCount += 1;
      }
    }

    const outstandingPayable = totalEarned.sub(totalPaid);

    // Fetch payouts
    const payouts = await this.prisma.staffSalaryPayout.findMany({
      where: { userId: staffId },
      orderBy: { approvedAt: 'desc' },
      include: {
        approvedBy: { select: { firstName: true, lastName: true } },
        paidBy: { select: { firstName: true, lastName: true } },
      },
    });

    return {
      staff: {
        id: staff.id,
        name: `${staff.firstName} ${staff.lastName}`,
        email: staff.email,
        phone: staff.phone,
        attendanceCode: staff.attendanceCode,
        staffCategory: staff.staffCategory,
        compensationModel: staff.compensationModel,
        fixedSalaryAmount: Number(staff.fixedSalaryAmount),
        payFrequency: staff.payFrequency,
        compensationEffectiveDate: staff.compensationEffectiveDate,
      },
      summary: {
        totalEarned: Number(totalEarned),
        totalAdjustments: Number(totalAdjustments),
        totalApproved: Number(totalApproved),
        totalPaid: Number(totalPaid),
        outstandingPayable: Number(outstandingPayable),
      },
      earningsByAssignment: Array.from(assignmentMap.values()).map((a) => ({
        ...a,
        earned: Number(a.earned),
      })),
      recentLedger: ledgers.slice(0, 50).map((l) => ({
        id: l.id,
        receiptNumber: l.receiptNumber,
        compensationModel: l.compensationModel,
        payPeriod: l.payPeriod,
        notes: l.notes,
        className: l.class?.name || (l.compensationModel === 'FIXED_SALARY' ? 'Fixed Staff Salary' : 'General Academy Offering'),
        subjectName: l.subject?.name || (l.compensationModel === 'FIXED_SALARY' ? 'Fixed Salary' : 'General'),
        collectedAmount: Number(l.collectedAmount),
        staffPoolRate: Number(l.staffPoolRate),
        earnedAmount: Number(l.earnedAmount),
        academyShareAmount: Number(l.academyShareAmount),
        ruleApplied: l.ruleApplied,
        status: l.status,
        isReversed: l.isReversed,
        reversalReason: l.reversalReason,
        createdAt: l.createdAt,
      })),
      payouts: payouts.map((p) => ({
        id: p.id,
        payoutNumber: p.payoutNumber,
        totalAmount: Number(p.totalAmount),
        status: p.status,
        paymentMethod: p.paymentMethod,
        reference: p.reference,
        notes: p.notes,
        approvedAt: p.approvedAt,
        approvedBy: p.approvedBy ? `${p.approvedBy.firstName} ${p.approvedBy.lastName}` : null,
        paidAt: p.paidAt,
        paidBy: p.paidBy ? `${p.paidBy.firstName} ${p.paidBy.lastName}` : null,
        createdAt: p.approvedAt,
      })),
    };
  }

  // ==========================================
  // ACADEMY FINANCE DASHBOARD
  // ==========================================

  async getAcademyRevenueSummary() {
    // 1. Total successfully collected eligible fees
    const collectedAggregate = await this.prisma.payment.aggregate({
      where: { status: 'COMPLETED' },
      _sum: { amount: true },
    });
    const totalCollected = collectedAggregate._sum.amount || new Decimal(0);

    // 2. Staff ledger aggregates
    const activeLedgers = await this.prisma.staffSalaryLedger.findMany({
      where: { isReversed: false },
    });

    let facultyAccrued = new Decimal(0);
    let fixedAccrued = new Decimal(0);
    let facultyPaid = new Decimal(0);
    let fixedPaid = new Decimal(0);
    let academyShareAccrued = new Decimal(0);

    for (const l of activeLedgers) {
      if (l.compensationModel === 'FIXED_SALARY') {
        fixedAccrued = fixedAccrued.add(l.earnedAmount);
        if (l.status === 'PAID') {
          fixedPaid = fixedPaid.add(l.earnedAmount);
        }
      } else {
        facultyAccrued = facultyAccrued.add(l.earnedAmount);
        academyShareAccrued = academyShareAccrued.add(l.academyShareAmount);
        if (l.status === 'PAID') {
          facultyPaid = facultyPaid.add(l.earnedAmount);
        }
      }
    }

    const totalStaffAccrued = facultyAccrued.add(fixedAccrued);
    const totalStaffPaid = facultyPaid.add(fixedPaid);
    const outstandingFacultyPayable = facultyAccrued.sub(facultyPaid);
    const outstandingFixedPayable = fixedAccrued.sub(fixedPaid);
    const outstandingStaffPayable = totalStaffAccrued.sub(totalStaffPaid);

    // 3. Reversals & Refunds
    const reversalAggregate = await this.prisma.payment.aggregate({
      where: { status: 'REVERSED' },
      _sum: { amount: true },
    });
    const totalRefunded = reversalAggregate._sum?.amount || new Decimal(0);

    // 4. Unallocated exceptions
    const pendingExceptions = await this.prisma.paymentRevenueException.findMany({
      where: { status: 'PENDING' },
    });
    const unallocatedAmount = pendingExceptions.reduce(
      (sum, e) => sum.add(e.unallocatedAmount),
      new Decimal(0),
    );

    // 5. Config
    const config = await this.getSalaryConfig();

    return {
      metrics: {
        totalCollectedFees: Number(totalCollected),
        facultyCompensationAccrued: Number(facultyAccrued),
        facultyCompensationPaid: Number(facultyPaid),
        outstandingFacultyPayable: Number(outstandingFacultyPayable),
        fixedSalaryAccrued: Number(fixedAccrued),
        fixedSalaryPaid: Number(fixedPaid),
        outstandingFixedPayable: Number(outstandingFixedPayable),
        staffCompensationAccrued: Number(totalStaffAccrued),
        staffCompensationPaid: Number(totalStaffPaid),
        outstandingStaffPayable: Number(outstandingStaffPayable),
        academyShareAccrued: Number(academyShareAccrued),
        refundsAndReversals: Number(totalRefunded),
        unallocatedCollections: Number(unallocatedAmount),
        pendingExceptionsCount: pendingExceptions.length,
        configStaffPoolRate: config.defaultStaffPoolRate,
        configAcademyShareRate: config.defaultAcademyShareRate,
      },
      note: 'Academy revenue share (30%) represents gross top-line allocation prior to general academy overhead and operating expenses.',
    };
  }

  // ==========================================
  // EXECUTIVE FINANCE ANALYTICS (SUPER ADMIN)
  // ==========================================

  async getFinanceExecutiveAnalytics(month?: string) {
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const selectedMonth = month && month !== 'ALL' ? month : undefined;

    let startDate: Date | undefined;
    let endDate: Date | undefined;
    if (selectedMonth) {
      const [yearStr, monthStr] = selectedMonth.split('-');
      const year = parseInt(yearStr, 10);
      const mIdx = parseInt(monthStr, 10) - 1;
      if (!isNaN(year) && !isNaN(mIdx)) {
        startDate = new Date(year, mIdx, 1, 0, 0, 0, 0);
        endDate = new Date(year, mIdx + 1, 0, 23, 59, 59, 999);
      }
    }

    // 1. Fee Invoices Aggregates
    const invoiceWhere: any = { status: { not: 'CANCELLED' } };
    if (startDate && endDate) {
      invoiceWhere.createdAt = { gte: startDate, lte: endDate };
    }
    const invoiceAgg = await this.prisma.feeInvoice.aggregate({
      where: invoiceWhere,
      _sum: {
        totalAmount: true,
        paidAmount: true,
        balanceAmount: true,
        discountAmount: true,
      },
      _count: { id: true },
    });

    const overdueWhere: any = {
      status: { in: ['UNPAID', 'PARTIAL'] },
      dueDate: { lt: endDate || now },
    };
    if (startDate && endDate) {
      overdueWhere.createdAt = { lte: endDate };
    }
    const overdueAgg = await this.prisma.feeInvoice.aggregate({
      where: overdueWhere,
      _sum: { balanceAmount: true },
      _count: { id: true },
    });

    // 2. Payments & Collections
    const paymentWhere: any = {};
    if (startDate && endDate) {
      paymentWhere.paidAt = { gte: startDate, lte: endDate };
    }
    const payments = await this.prisma.payment.findMany({
      where: paymentWhere,
      orderBy: { paidAt: 'desc' },
    });

    let totalCollected = new Decimal(0);
    let totalReversed = new Decimal(0);
    let cashCollected = new Decimal(0);
    let upiCollected = new Decimal(0);
    let otherCollected = new Decimal(0);
    let cashCount = 0;
    let upiCount = 0;
    let otherCount = 0;

    for (const p of payments) {
      if (p.status === 'COMPLETED') {
        totalCollected = totalCollected.add(p.amount);
        if (p.paymentMethod === 'CASH') {
          cashCollected = cashCollected.add(p.amount);
          cashCount++;
        } else if (p.paymentMethod === 'UPI') {
          upiCollected = upiCollected.add(p.amount);
          upiCount++;
        } else {
          otherCollected = otherCollected.add(p.amount);
          otherCount++;
        }
      } else if (p.status === 'REVERSED') {
        totalReversed = totalReversed.add(p.amount);
      }
    }

    // 3. Staff Salary Ledgers & Liabilities
    const ledgerWhere: any = { isReversed: false };
    if (selectedMonth && startDate && endDate) {
      ledgerWhere.OR = [
        { payPeriod: selectedMonth },
        { createdAt: { gte: startDate, lte: endDate } },
      ];
    }
    const activeLedgers = await this.prisma.staffSalaryLedger.findMany({
      where: ledgerWhere,
    });

    const rawAnalyticsAccruals = await this.prisma.staffAccrualLedger.findMany({
      where: {
        type: 'ACCRUAL',
        payPeriod: selectedMonth || currentMonth,
      },
      include: { assignment: true, invoice: true, student: { select: { status: true } } },
    });

    const analyticsFeeConfigs = (this.prisma as any).courseFeeConfig?.findMany
      ? await (this.prisma as any).courseFeeConfig.findMany({ where: { isActive: true } })
      : [];

    const activeAccruals = await this.filterValidAccruals(this.prisma, rawAnalyticsAccruals);

    let facultyAccrued = new Decimal(0);
    let facultyPaid = new Decimal(0);
    let fixedAccrued = new Decimal(0);
    let fixedPaid = new Decimal(0);
    let academyShareAccrued = new Decimal(0);

    const ledgerByStaff = new Map<string, Decimal>();

    for (const l of activeLedgers) {
      ledgerByStaff.set(
        l.userId,
        (ledgerByStaff.get(l.userId) || new Decimal(0)).add(l.earnedAmount),
      );
      if (l.compensationModel === 'FIXED_SALARY') {
        fixedAccrued = fixedAccrued.add(l.earnedAmount);
        if (l.status === 'PAID') {
          fixedPaid = fixedPaid.add(l.earnedAmount);
        }
      } else {
        facultyAccrued = facultyAccrued.add(l.earnedAmount);
        academyShareAccrued = academyShareAccrued.add(l.academyShareAmount);
        if (l.status === 'PAID') {
          facultyPaid = facultyPaid.add(l.earnedAmount);
        }
      }
    }

    // Include realized StaffAccrualLedger deltas not yet materialized in StaffSalaryLedger
    const realizedAccrualByStaff = new Map<string, Decimal>();
    for (const a of activeAccruals as any[]) {
      const realizedVal = new Decimal(this.getRealizedAccrualAmount(a, analyticsFeeConfigs));
      realizedAccrualByStaff.set(
        a.staffId,
        (realizedAccrualByStaff.get(a.staffId) || new Decimal(0)).add(realizedVal),
      );
    }

    for (const [uid, realizedTotal] of realizedAccrualByStaff.entries()) {
      const ledgerTotal = ledgerByStaff.get(uid) || new Decimal(0);
      if (realizedTotal.gt(ledgerTotal)) {
        facultyAccrued = facultyAccrued.add(realizedTotal.sub(ledgerTotal));
      }
    }

    const totalStaffAccrued = facultyAccrued.add(fixedAccrued);
    const totalStaffPaid = facultyPaid.add(fixedPaid);
    const pendingStaffSettlement = totalStaffAccrued.sub(totalStaffPaid);

    // 4. Institutional Expenses (Only Super Admin APPROVED expenses are calculated)
    const expenseWhere: any = { status: 'APPROVED' };
    if (startDate && endDate) {
      expenseWhere.expenseDate = { gte: startDate, lte: endDate };
    }
    const approvedExpensesAgg = await (this.prisma as any).expense.aggregate({
      where: expenseWhere,
      _sum: { amount: true },
      _count: { id: true },
    });
    const approvedExpensesAmount = approvedExpensesAgg._sum.amount || new Decimal(0);
    const approvedExpensesCount = approvedExpensesAgg._count.id || 0;

    // Expenses & Net Profitability (Staff payouts + Reversals + Super Admin Approved Expenses)
    const totalExpensesPaid = totalStaffPaid.add(totalReversed).add(approvedExpensesAmount);
    const netAcademyProfit = totalCollected.sub(totalStaffAccrued).sub(totalReversed).sub(approvedExpensesAmount);
    const grossInvoiced = invoiceAgg._sum.totalAmount || new Decimal(0);
    const grossBalance = invoiceAgg._sum.balanceAmount || new Decimal(0);
    const totalDiscounts = invoiceAgg._sum.discountAmount || new Decimal(0);

    const profitMargin = totalCollected.gt(0)
      ? Math.round((netAcademyProfit.toNumber() / totalCollected.toNumber()) * 100)
      : 0;

    const collectionEfficiency = grossInvoiced.gt(0)
      ? Math.round((totalCollected.toNumber() / grossInvoiced.toNumber()) * 100)
      : 0;

    // 5. Monthly trend calculation (last 6 months)
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlyMap = new Map<string, { month: string; collected: number; payouts: number }>();

    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${monthNames[d.getMonth()]} ${d.getFullYear()}`;
      monthlyMap.set(key, { month: key, collected: 0, payouts: 0 });
    }

    for (const p of payments) {
      if (p.status === 'COMPLETED' && p.paidAt) {
        const d = new Date(p.paidAt);
        const key = `${monthNames[d.getMonth()]} ${d.getFullYear()}`;
        if (monthlyMap.has(key)) {
          monthlyMap.get(key)!.collected += Number(p.amount);
        }
      }
    }

    for (const l of activeLedgers) {
      if (l.status === 'PAID' && l.payoutDate) {
        const d = new Date(l.payoutDate);
        const key = `${monthNames[d.getMonth()]} ${d.getFullYear()}`;
        if (monthlyMap.has(key)) {
          monthlyMap.get(key)!.payouts += Number(l.earnedAmount);
        }
      }
    }

    const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);
    const approvedMonthlyExpenses = await (this.prisma as any).expense.findMany({
      where: {
        status: 'APPROVED',
        expenseDate: { gte: sixMonthsAgo },
      },
    });

    for (const exp of approvedMonthlyExpenses) {
      if (exp.expenseDate) {
        const d = new Date(exp.expenseDate);
        const key = `${monthNames[d.getMonth()]} ${d.getFullYear()}`;
        if (monthlyMap.has(key)) {
          monthlyMap.get(key)!.payouts += Number(exp.amount);
        }
      }
    }

    // 6. Course Revenue Breakdown
    const classes = await this.prisma.class.findMany({
      include: {
        feeInvoices: {
          where: {
            status: { not: 'CANCELLED' },
            ...(startDate && endDate ? { createdAt: { gte: startDate, lte: endDate } } : {}),
          },
        },
      },
    });

    const courseBreakdown = classes.map((c) => {
      let invoiced = 0;
      let paid = 0;
      let balance = 0;
      for (const inv of c.feeInvoices) {
        invoiced += Number(inv.totalAmount);
        paid += Number(inv.paidAmount);
        balance += Number(inv.balanceAmount);
      }
      return {
        classId: c.id,
        className: c.name,
        code: c.code,
        invoiced,
        paid,
        balance,
        collectionRate: invoiced > 0 ? Math.round((paid / invoiced) * 100) : 0,
      };
    });

    // 7. Recent Payouts
    const recentPayouts = await this.prisma.staffSalaryPayout.findMany({
      take: 6,
      orderBy: { approvedAt: 'desc' },
      include: {
        user: { select: { firstName: true, lastName: true } },
      },
    });

    return {
      selectedMonth: selectedMonth || 'ALL',
      kpis: {
        totalCollected: totalCollected.toNumber(),
        netCollections: totalCollected.sub(totalReversed).toNumber(),
        totalInvoiced: grossInvoiced.toNumber(),
        totalOutstanding: grossBalance.toNumber(),
        overdueAmount: (overdueAgg._sum.balanceAmount || new Decimal(0)).toNumber(),
        totalDiscounts: totalDiscounts.toNumber(),
        totalReversals: totalReversed.toNumber(),

        // Staff Settlements
        facultyAccrued: facultyAccrued.toNumber(),
        facultyPaid: facultyPaid.toNumber(),
        fixedAccrued: fixedAccrued.toNumber(),
        fixedPaid: fixedPaid.toNumber(),
        totalStaffAccrued: totalStaffAccrued.toNumber(),
        totalStaffPaid: totalStaffPaid.toNumber(),
        pendingStaffSettlement: pendingStaffSettlement.toNumber(),
        academyShareAccrued: academyShareAccrued.toNumber(),

        // Expenses & Profit (Approved institutional expenses included)
        approvedExpensesAmount: approvedExpensesAmount.toNumber(),
        approvedExpensesCount,
        totalExpensesPaid: totalExpensesPaid.toNumber(),
        netAcademyProfit: netAcademyProfit.toNumber(),
        profitMargin,
        collectionEfficiency,

        invoicesCount: invoiceAgg._count.id || 0,
        paymentsCount: payments.filter((p) => p.status === 'COMPLETED').length,
        overdueCount: overdueAgg._count.id || 0,
      },
      paymentMethods: {
        cash: { amount: cashCollected.toNumber(), count: cashCount },
        upi: { amount: upiCollected.toNumber(), count: upiCount },
        other: { amount: otherCollected.toNumber(), count: otherCount },
      },
      monthlyTrends: Array.from(monthlyMap.values()),
      courseBreakdown,
      recentPayouts: recentPayouts.map((p) => {
        const cleanLast = p.user.lastName && p.user.lastName !== '.' && p.user.lastName !== '-' ? p.user.lastName : '';
        return {
          id: p.id,
          payoutNumber: p.payoutNumber,
          staffName: [p.user.firstName, cleanLast].filter(Boolean).join(' ').trim(),
          amount: Number(p.totalAmount),
          status: p.status,
          method: p.paymentMethod,
          date: p.paidAt || p.approvedAt,
        };
      }),
    };
  }

  // ==========================================
  // STAFF SETTLEMENTS OVERVIEW
  // ==========================================

  async getStaffSettlementsOverview(month?: string) {
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const targetMonth = month && month !== 'ALL' ? month : currentMonth;

    const staffUsers = await this.prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        OR: [
          { userRoles: { some: { role: { name: { in: ['TEACHER', 'STAFF', 'ACADEMY_ADMIN', 'ACCOUNTANT'] } } } } },
          { staffSalaryLedgers: { some: {} } },
          { staffAssignments: { some: {} } },
          { fixedSalaryAmount: { gt: 0 } },
        ],
      },
      include: {
        userRoles: { include: { role: true } },
        staffAssignments: {
          include: { class: true, subject: true },
        },
      },
      orderBy: { firstName: 'asc' },
    });

    const activeLedgers = await this.prisma.staffSalaryLedger.findMany({
      where: { isReversed: false },
    });

    const rawActiveAccruals = await this.prisma.staffAccrualLedger.findMany({
      where: {
        type: 'ACCRUAL',
        ...(month === 'ALL' ? {} : { payPeriod: targetMonth }),
      },
      include: { assignment: true, invoice: true, student: { select: { status: true } } },
    });

    const activeAccruals = await this.filterValidAccruals(this.prisma, rawActiveAccruals);

    const feeConfigs = (this.prisma as any).courseFeeConfig?.findMany
      ? await (this.prisma as any).courseFeeConfig.findMany({ where: { isActive: true } })
      : [];

    const isAllTime = month === 'ALL';
    const userLedgerMap = new Map<
      string,
      {
        accrued: Decimal;
        paid: Decimal;
        pending: Decimal;
        monthAccrued: Decimal;
        count: number;
        unsettledCount: number;
        models: Set<string>;
      }
    >();

    for (const l of activeLedgers) {
      const matchesSelectedPeriod = isAllTime || this.doesLedgerMatchPeriod(l, targetMonth);
      if (!matchesSelectedPeriod) continue;

      if (!userLedgerMap.has(l.userId)) {
        userLedgerMap.set(l.userId, {
          accrued: new Decimal(0),
          paid: new Decimal(0),
          pending: new Decimal(0),
          monthAccrued: new Decimal(0),
          count: 0,
          unsettledCount: 0,
          models: new Set(),
        });
      }
      const agg = userLedgerMap.get(l.userId)!;
      agg.accrued = agg.accrued.add(l.earnedAmount);
      agg.monthAccrued = agg.monthAccrued.add(l.earnedAmount);
      agg.count += 1;
      agg.models.add(l.compensationModel);
      if (l.status === 'PAID') {
        agg.paid = agg.paid.add(l.earnedAmount);
      } else {
        agg.pending = agg.pending.add(l.earnedAmount);
        agg.unsettledCount += 1;
      }
    }

    return staffUsers.map((u) => {
      const agg = userLedgerMap.get(u.id) || {
        accrued: new Decimal(0),
        paid: new Decimal(0),
        pending: new Decimal(0),
        monthAccrued: new Decimal(0),
        count: 0,
        unsettledCount: 0,
        models: new Set<string>(),
      };

      const userJoinDate = u.dateOfJoining || u.compensationEffectiveDate || u.createdAt;
      let isProrated = false;
      let daysWorked = 30;
      let daysInMonth = 30;
      let fullSalaryAmount = u.fixedSalaryAmount ? Number(u.fixedSalaryAmount) : 0;

      // Check realized accrual ledgers for targetMonth vs StaffSalaryLedger for targetMonth
      const userAccruals = activeAccruals.filter((a) => a.staffId === u.id);
      if (userAccruals.length > 0) {
        const realizedSum = userAccruals.reduce(
          (sum, a) => sum + this.getRealizedAccrualAmount(a, feeConfigs),
          0,
        );
        const periodDiff = Number((realizedSum - agg.monthAccrued.toNumber()).toFixed(2));
        if (periodDiff > 0) {
          const diff = new Decimal(periodDiff);
          agg.accrued = agg.accrued.add(diff);
          agg.pending = agg.pending.add(diff);
        }
      } else if (agg.monthAccrued.toNumber() === 0 && u.fixedSalaryAmount && Number(u.fixedSalaryAmount) > 0) {
        const proration = calculateMonthlySalaryProration(
          Number(u.fixedSalaryAmount),
          userJoinDate,
          targetMonth,
        );
        agg.accrued = new Decimal(proration.proratedSalary);
        agg.pending = new Decimal(proration.proratedSalary);
        isProrated = proration.isProrated;
        daysWorked = proration.daysWorked;
        daysInMonth = proration.daysInMonth;
        fullSalaryAmount = proration.fullMonthlySalary;
      }

      const model =
        agg.models.size > 0
          ? Array.from(agg.models).join(', ')
          : u.compensationModel || 'REVENUE_SHARING';

      const roles = u.userRoles.map((r) => r.role.name);
      const cleanLast = u.lastName && u.lastName !== '.' && u.lastName !== '-' ? u.lastName : '';
      const displayName = [u.firstName, cleanLast].filter(Boolean).join(' ').trim() || u.email;

      return {
        staffId: u.id,
        name: displayName,
        email: u.email,
        roles,
        designation: u.designation || (roles.includes('TEACHER') ? 'Faculty Member' : 'Academy Staff'),
        compensationModel: model,
        fixedSalaryAmount: u.fixedSalaryAmount ? Number(u.fixedSalaryAmount) : null,
        assignedCoursesCount: u.staffAssignments.length,
        totalEarned: agg.accrued.toNumber(),
        totalPaid: agg.paid.toNumber(),
        pendingSettlement: agg.pending.toNumber(),
        unsettledEntriesCount: agg.unsettledCount,
        hasPendingSettlement: agg.pending.gt(0),
        dateOfJoining: userJoinDate,
        isProrated,
        daysWorked,
        daysInMonth,
        fullSalaryAmount,
      };
    });
  }

  // ==========================================
  // ALL PAYOUTS LIST
  // ==========================================

  async getAllPayouts(query?: { status?: string; staffId?: string }) {
    const where: any = {};
    if (query?.status) where.status = query.status;
    if (query?.staffId) where.userId = query.staffId;

    const payouts = await this.prisma.staffSalaryPayout.findMany({
      where,
      orderBy: { approvedAt: 'desc' },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
        approvedBy: { select: { firstName: true, lastName: true, email: true } },
        paidBy: { select: { firstName: true, lastName: true, email: true } },
        ledgerEntries: {
          select: {
            id: true,
            receiptNumber: true,
            payPeriod: true,
            compensationModel: true,
            earnedAmount: true,
            class: { select: { name: true } },
            subject: { select: { name: true } },
          },
        },
      },
    });

    const formatPersonName = (person?: { firstName?: string | null; lastName?: string | null } | null) => {
      if (!person) return '';
      const cleanLast =
        person.lastName && person.lastName !== '.' && person.lastName !== '-'
          ? person.lastName
          : '';
      return [person.firstName, cleanLast].filter(Boolean).join(' ').trim();
    };

    return payouts.map((p) => ({
      id: p.id,
      payoutNumber: p.payoutNumber,
      staffId: p.userId,
      staffName: formatPersonName(p.user) || p.user.email,
      staffEmail: p.user.email,
      totalAmount: Number(p.totalAmount),
      status: p.status,
      paymentMethod: p.paymentMethod,
      reference: p.reference,
      notes: p.notes,
      approvedAt: p.approvedAt,
      approvedBy: formatPersonName(p.approvedBy) || p.approvedBy.email,
      paidAt: p.paidAt,
      paidBy: p.paidBy ? formatPersonName(p.paidBy) || p.paidBy.email : null,
      entriesCount: p.ledgerEntries.length,
      payPeriods: Array.from(
        new Set(p.ledgerEntries.map((e: any) => e.payPeriod).filter(Boolean)),
      ),
      subjects: Array.from(
        new Set(p.ledgerEntries.map((e: any) => e.subject?.name).filter(Boolean)),
      ),
      courses: Array.from(
        new Set(p.ledgerEntries.map((e: any) => e.class?.name).filter(Boolean)),
      ),
    }));
  }

  // ==========================================
  // DIRECT SETTLE STAFF (FULL OR SPLIT PAYOUT)
  // ==========================================

  private async generateNextPayoutNumber(tx: Prisma.TransactionClient): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `PAY-${year}-`;
    const existing = await tx.staffSalaryPayout.findMany({
      where: { payoutNumber: { startsWith: prefix } },
      select: { payoutNumber: true },
    });

    let maxSeq = 0;
    for (const row of existing) {
      const seq = parseInt(row.payoutNumber.slice(prefix.length), 10);
      if (Number.isFinite(seq) && seq > maxSeq) {
        maxSeq = seq;
      }
    }

    return `${prefix}${String(maxSeq + 1).padStart(5, '0')}`;
  }

  async directSettleStaff(dto: DirectSettleStaffDto, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const staff = await tx.user.findUnique({
        where: { id: dto.staffId },
      });
      if (!staff) {
        throw new NotFoundException(`Staff ${dto.staffId} not found`);
      }

      const now = new Date();
      const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const targetMonth = dto.month && dto.month !== 'ALL' ? dto.month : currentMonth;
      const cleanPeriod = targetMonth.replace(/[^A-Za-z0-9]/g, '');

      // Materialize un-materialized StaffAccrualLedger / Fixed Salary balances into StaffSalaryLedger
      if (!dto.ledgerIds || dto.ledgerIds.length === 0) {
        const allStaffLedgers = await tx.staffSalaryLedger.findMany({
          where: { userId: dto.staffId, isReversed: false },
          select: { earnedAmount: true, payPeriod: true, createdAt: true },
        });
        const periodStaffLedgers =
          dto.month === 'ALL'
            ? allStaffLedgers
            : allStaffLedgers.filter((l) => this.doesLedgerMatchPeriod(l, targetMonth));
        const periodLedgerTotal = periodStaffLedgers.reduce(
          (sum, l) => sum.add(l.earnedAmount),
          new Decimal(0),
        );

        const rawAccrualRows = await tx.staffAccrualLedger.findMany({
          where: {
            staffId: dto.staffId,
            type: 'ACCRUAL',
            ...(dto.month === 'ALL' ? {} : { payPeriod: targetMonth }),
          },
          include: { assignment: true, invoice: true, student: { select: { status: true } } },
        });
        const accrualRows = await this.filterValidAccruals(tx, rawAccrualRows);

        const feeConfigs = (tx as any).courseFeeConfig?.findMany
          ? await (tx as any).courseFeeConfig.findMany({ where: { isActive: true } })
          : [];

        if (accrualRows.length > 0) {
          const realizedSum = accrualRows.reduce(
            (sum, a) => sum.add(this.getRealizedAccrualAmount(a, feeConfigs)),
            new Decimal(0),
          );
          if (realizedSum.gt(periodLedgerTotal)) {
            const diff = realizedSum.sub(periodLedgerTotal).toDecimalPlaces(2);
            await tx.staffSalaryLedger.create({
              data: {
                userId: dto.staffId,
                compensationModel: staff.compensationModel || 'REVENUE_SHARING',
                payPeriod: targetMonth,
                receiptNumber: `ACCR-${staff.id.substring(0, 6).toUpperCase()}-${cleanPeriod}`,
                collectedAmount: diff,
                staffPoolRate: new Decimal(100.0),
                academyShareRate: new Decimal(0.0),
                staffPoolAmount: diff,
                academyShareAmount: new Decimal(0.0),
                earnedAmount: diff,
                ruleApplied: 'FACULTY_ACCRUAL_SYNC',
                notes: `Synced monthly faculty accrual (${targetMonth})`,
                status: 'ACCRUED',
              },
            });
          }
        } else if (
          periodLedgerTotal.eq(0) &&
          staff.fixedSalaryAmount &&
          Number(staff.fixedSalaryAmount) > 0
        ) {
          const userJoinDate =
            staff.dateOfJoining || staff.compensationEffectiveDate || staff.createdAt;
          const proration = calculateMonthlySalaryProration(
            Number(staff.fixedSalaryAmount),
            userJoinDate,
            targetMonth,
          );
          if (proration.proratedSalary > 0) {
            const proratedDec = new Decimal(proration.proratedSalary).toDecimalPlaces(2);
            await tx.staffSalaryLedger.create({
              data: {
                userId: dto.staffId,
                compensationModel: 'FIXED_SALARY',
                payPeriod: targetMonth,
                receiptNumber: `FIX-${staff.id.substring(0, 6).toUpperCase()}-${cleanPeriod}`,
                collectedAmount: proratedDec,
                staffPoolRate: new Decimal(100.0),
                academyShareRate: new Decimal(0.0),
                staffPoolAmount: proratedDec,
                academyShareAmount: new Decimal(0.0),
                earnedAmount: proratedDec,
                ruleApplied: 'FIXED_SALARY_ACCRUAL',
                notes: `Fixed salary accrual (${targetMonth})`,
                status: 'ACCRUED',
              },
            });
          }
        }
      }

      const ledgerWhere: any = {
        userId: dto.staffId,
        isReversed: false,
        status: 'ACCRUED',
      };
      if (dto.ledgerIds && dto.ledgerIds.length > 0) {
        ledgerWhere.id = { in: dto.ledgerIds };
      }

      const rawAccruedEntries = await tx.staffSalaryLedger.findMany({
        where: ledgerWhere,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      const accruedEntries =
        (!dto.ledgerIds || dto.ledgerIds.length === 0) && dto.month && dto.month !== 'ALL'
          ? rawAccruedEntries.filter((l) => this.doesLedgerMatchPeriod(l, targetMonth))
          : rawAccruedEntries;

      if (accruedEntries.length === 0) {
        const approvedCount = await tx.staffSalaryLedger.count({
          where: { userId: dto.staffId, isReversed: false, status: 'APPROVED' },
        });
        if (approvedCount > 0) {
          throw new BadRequestException(
            'Pending balance is linked to an existing approved payout awaiting confirmation.',
          );
        }
        throw new BadRequestException('No accrued earnings available for payout');
      }

      const availableDecimal = accruedEntries
        .reduce((sum, l) => sum.add(l.earnedAmount), new Decimal(0))
        .toDecimalPlaces(2);

      if (availableDecimal.lte(0)) {
        throw new BadRequestException('No positive pending settlement balance available');
      }

      let requestedDecimal = availableDecimal;
      if (dto.amount !== undefined && dto.amount !== null) {
        requestedDecimal = new Decimal(dto.amount).toDecimalPlaces(2);
        if (requestedDecimal.lte(0)) {
          throw new BadRequestException('Settlement amount must be greater than zero');
        }
        if (requestedDecimal.gt(availableDecimal)) {
          throw new BadRequestException(
            `Requested amount (₹${requestedDecimal.toFixed(2)}) exceeds pending balance (₹${availableDecimal.toFixed(2)})`,
          );
        }
      }

      const payoutNumber = await this.generateNextPayoutNumber(tx);
      const payout = await tx.staffSalaryPayout.create({
        data: {
          payoutNumber,
          userId: dto.staffId,
          totalAmount: requestedDecimal,
          status: 'PAID',
          paymentMethod: dto.paymentMethod || 'BANK_TRANSFER',
          reference: dto.reference,
          notes: dto.notes,
          approvedById: actorId,
          approvedAt: now,
          paidById: actorId,
          paidAt: now,
        },
      });

      const negativeEntries = accruedEntries.filter((l) => new Decimal(l.earnedAmount).lte(0));
      const positiveEntries = accruedEntries.filter((l) => new Decimal(l.earnedAmount).gt(0));
      const negativeSum = negativeEntries.reduce(
        (sum, l) => sum.add(l.earnedAmount),
        new Decimal(0),
      );

      // Settle negative adjustments alongside enough positive accruals so total === requestedDecimal
      let remainingPositiveNeeded = requestedDecimal.sub(negativeSum).toDecimalPlaces(2);
      const fullPaidIds: string[] = negativeEntries.map((l) => l.id);

      for (const entry of positiveEntries) {
        if (remainingPositiveNeeded.lte(0)) break;
        const entryEarned = new Decimal(entry.earnedAmount);

        if (entryEarned.lte(remainingPositiveNeeded)) {
          fullPaidIds.push(entry.id);
          remainingPositiveNeeded = remainingPositiveNeeded.sub(entryEarned).toDecimalPlaces(2);
        } else {
          // Split boundary ledger row proportionally into PAID slice + ACCRUED remainder
          const settledEarned = remainingPositiveNeeded.toDecimalPlaces(2);
          const unsettledEarned = entryEarned.sub(settledEarned).toDecimalPlaces(2);
          const ratio = settledEarned.div(entryEarned);

          const entryCollected = new Decimal(entry.collectedAmount || 0);
          const settledCollected = entryCollected.mul(ratio).toDecimalPlaces(2);
          const unsettledCollected = entryCollected.sub(settledCollected).toDecimalPlaces(2);

          const entryPool = new Decimal(entry.staffPoolAmount || 0);
          const settledPool = entryPool.mul(ratio).toDecimalPlaces(2);
          const unsettledPool = entryPool.sub(settledPool).toDecimalPlaces(2);

          const entryAcademy = new Decimal(entry.academyShareAmount || 0);
          const settledAcademy = entryAcademy.mul(ratio).toDecimalPlaces(2);
          const unsettledAcademy = entryAcademy.sub(settledAcademy).toDecimalPlaces(2);

          await tx.staffSalaryLedger.update({
            where: { id: entry.id },
            data: {
              collectedAmount: settledCollected,
              staffPoolAmount: settledPool,
              academyShareAmount: settledAcademy,
              earnedAmount: settledEarned,
              status: 'PAID',
              payoutId: payout.id,
              payoutReference: payoutNumber,
              payoutDate: now,
            },
          });

          await tx.staffSalaryLedger.create({
            data: {
              userId: entry.userId,
              compensationModel: entry.compensationModel,
              assignmentId: entry.assignmentId,
              classId: entry.classId,
              subjectId: entry.subjectId,
              paymentId: entry.paymentId,
              paymentAllocationId: entry.paymentAllocationId,
              receiptNumber: entry.receiptNumber,
              collectedAmount: unsettledCollected,
              staffPoolRate: entry.staffPoolRate,
              academyShareRate: entry.academyShareRate,
              academyShareAmount: unsettledAcademy,
              staffPoolAmount: unsettledPool,
              earnedAmount: unsettledEarned,
              ruleApplied: entry.ruleApplied,
              payPeriod: entry.payPeriod,
              notes: entry.notes
                ? `${entry.notes} (Remaining split balance after ${payoutNumber})`
                : `Remaining split balance after ${payoutNumber}`,
              status: 'ACCRUED',
            },
          });

          remainingPositiveNeeded = new Decimal(0);
        }
      }

      if (fullPaidIds.length > 0) {
        await tx.staffSalaryLedger.updateMany({
          where: { id: { in: fullPaidIds } },
          data: {
            status: 'PAID',
            payoutId: payout.id,
            payoutReference: payoutNumber,
            payoutDate: now,
          },
        });
      }

      const remainingPending = availableDecimal.sub(requestedDecimal).toDecimalPlaces(2);

      await tx.auditLog.create({
        data: {
          actorId,
          action: 'STAFF_SALARY_PAYOUT_EXECUTED',
          entityType: 'StaffSalaryPayout',
          entityId: payout.id,
          details: {
            payoutNumber,
            staffId: dto.staffId,
            amount: Number(requestedDecimal),
            remainingPending: Number(remainingPending),
            isPartial: remainingPending.gt(0),
            ref: dto.reference,
          },
        },
      });

      return {
        ...payout,
        settledAmount: Number(requestedDecimal),
        remainingPending: Number(remainingPending),
        isPartial: remainingPending.gt(0),
      };
    });
  }

  // ==========================================
  // LEDGER AUDIT LIST WITH FILTERS
  // ==========================================

  async getSalaryLedger(query: SalaryLedgerQueryDto) {
    const where: any = {};
    if (query.staffId) where.userId = query.staffId;
    if (query.compensationModel) where.compensationModel = query.compensationModel;
    if (query.payPeriod) where.payPeriod = query.payPeriod;
    if (query.classId) where.classId = query.classId;
    if (query.subjectId) where.subjectId = query.subjectId;
    if (query.status) where.status = query.status;
    if (query.isReversed !== undefined) where.isReversed = query.isReversed;

    if (query.startDate || query.endDate) {
      where.createdAt = {};
      if (query.startDate) where.createdAt.gte = new Date(query.startDate);
      if (query.endDate) where.createdAt.lte = new Date(query.endDate);
    }

    const entries = await this.prisma.staffSalaryLedger.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        user: { select: { firstName: true, lastName: true, email: true } },
        class: { select: { name: true, code: true } },
        subject: { select: { name: true, code: true } },
        payment: { select: { receiptNumber: true, amount: true, paidAt: true } },
      },
    });

    return entries.map((e) => ({
      id: e.id,
      receiptNumber: e.receiptNumber,
      compensationModel: e.compensationModel,
      payPeriod: e.payPeriod,
      notes: e.notes,
      staffId: e.userId,
      staffName: `${e.user.firstName} ${e.user.lastName}`,
      staffEmail: e.user.email,
      className: e.class?.name || (e.compensationModel === 'FIXED_SALARY' ? 'Fixed Staff Salary' : 'General Academy Offering'),
      classCode: e.class?.code || (e.compensationModel === 'FIXED_SALARY' ? 'FIXED' : 'GEN'),
      subjectName: e.subject?.name || (e.compensationModel === 'FIXED_SALARY' ? 'Fixed Salary' : 'General'),
      subjectCode: e.subject?.code || null,
      collectedAmount: Number(e.collectedAmount),
      staffPoolRate: Number(e.staffPoolRate),
      academyShareRate: Number(e.academyShareRate),
      staffPoolAmount: Number(e.staffPoolAmount),
      academyShareAmount: Number(e.academyShareAmount),
      earnedAmount: Number(e.earnedAmount),
      ruleApplied: e.ruleApplied,
      status: e.status,
      isReversed: e.isReversed,
      reversalReason: e.reversalReason,
      createdAt: e.createdAt,
    }));
  }

  // ==========================================
  // PAYOUTS MANAGEMENT
  // ==========================================

  async createPayout(dto: CreatePayoutDto, actorId: string) {
    const staff = await this.prisma.user.findUnique({
      where: { id: dto.staffId },
    });
    if (!staff) {
      throw new NotFoundException(`Staff ${dto.staffId} not found`);
    }

    const where: any = {
      userId: dto.staffId,
      isReversed: false,
      status: 'ACCRUED',
    };
    if (dto.ledgerIds && dto.ledgerIds.length > 0) {
      where.id = { in: dto.ledgerIds };
    }

    const ledgerEntries = await this.prisma.staffSalaryLedger.findMany({
      where,
    });

    if (ledgerEntries.length === 0) {
      throw new BadRequestException('No accrued earnings available for payout');
    }

    const totalAmount = ledgerEntries.reduce(
      (sum, l) => sum.add(l.earnedAmount),
      new Decimal(0),
    );

    return this.prisma.$transaction(async (tx) => {
      const payoutNumber = await this.generateNextPayoutNumber(tx);

      const payout = await tx.staffSalaryPayout.create({
        data: {
          payoutNumber,
          userId: dto.staffId,
          totalAmount,
          status: 'APPROVED',
          paymentMethod: dto.paymentMethod || 'BANK_TRANSFER',
          reference: dto.reference,
          notes: dto.notes,
          approvedById: actorId,
          approvedAt: new Date(),
        },
      });

      // Update linked ledger items
      await tx.staffSalaryLedger.updateMany({
        where: { id: { in: ledgerEntries.map((l) => l.id) } },
        data: {
          payoutId: payout.id,
          payoutReference: payoutNumber,
          status: 'APPROVED',
        },
      });

      await tx.auditLog.create({
        data: {
          actorId,
          action: 'STAFF_SALARY_PAYOUT_CREATED',
          entityType: 'StaffSalaryPayout',
          entityId: payout.id,
          details: {
            payoutNumber,
            staffId: dto.staffId,
            totalAmount: Number(totalAmount),
            entryCount: ledgerEntries.length,
          },
        },
      });

      return payout;
    });
  }

  async processPayout(payoutId: string, dto: ProcessPayoutDto, actorId: string) {
    const payout = await this.prisma.staffSalaryPayout.findUnique({
      where: { id: payoutId },
    });
    if (!payout) {
      throw new NotFoundException(`Payout ${payoutId} not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      if (dto.action === 'PAY') {
        const updated = await tx.staffSalaryPayout.update({
          where: { id: payoutId },
          data: {
            status: 'PAID',
            paidAt: new Date(),
            paidById: actorId,
            ...(dto.transactionRef && { reference: dto.transactionRef }),
            ...(dto.notes && { notes: dto.notes }),
          },
        });

        await tx.staffSalaryLedger.updateMany({
          where: { payoutId },
          data: {
            status: 'PAID',
            payoutDate: new Date(),
          },
        });

        await tx.auditLog.create({
          data: {
            actorId,
            action: 'STAFF_SALARY_PAYOUT_EXECUTED',
            entityType: 'StaffSalaryPayout',
            entityId: payoutId,
            details: {
              payoutNumber: payout.payoutNumber,
              amount: Number(payout.totalAmount),
              ref: dto.transactionRef,
            },
          },
        });

        return updated;
      } else if (dto.action === 'CANCEL') {
        const updated = await tx.staffSalaryPayout.update({
          where: { id: payoutId },
          data: {
            status: 'CANCELLED',
            ...(dto.notes && { notes: dto.notes }),
          },
        });

        await tx.staffSalaryLedger.updateMany({
          where: { payoutId },
          data: {
            status: 'ACCRUED',
            payoutId: null,
            payoutReference: null,
          },
        });

        return updated;
      }

      return payout;
    });
  }

  // ==========================================
  // RECONCILIATION & EXCEPTIONS
  // ==========================================

  async getRevenueExceptions() {
    return this.prisma.paymentRevenueException.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        payment: {
          select: {
            receiptNumber: true,
            amount: true,
            paidAt: true,
            student: { select: { firstName: true, lastName: true, studentCode: true } },
          },
        },
      },
    });
  }

  async resolveRevenueException(
    exceptionId: string,
    dto: ResolveExceptionDto,
    actorId?: string,
  ) {
    const exc = await this.prisma.paymentRevenueException.findUnique({
      where: { id: exceptionId },
    });
    if (!exc) {
      throw new NotFoundException(`Exception ${exceptionId} not found`);
    }

    return this.prisma.paymentRevenueException.update({
      where: { id: exceptionId },
      data: {
        status: dto.status || 'RESOLVED',
        resolutionNotes: dto.resolutionNotes,
        resolvedById: actorId,
        resolvedAt: new Date(),
      },
    });
  }

  // ==========================================
  // FIXED SALARY ACCRUAL & MANUAL ADJUSTMENTS
  // ==========================================

  async accrueFixedSalaries(dto: AccrueFixedSalaryDto, actorId?: string) {
    const whereStaff: any = {
      compensationModel: 'FIXED_SALARY',
      status: 'ACTIVE',
    };
    if (dto.staffId) {
      whereStaff.id = dto.staffId;
    }

    const fixedStaffMembers = await this.prisma.user.findMany({
      where: whereStaff,
    });

    if (fixedStaffMembers.length === 0) {
      return {
        message: 'No active fixed salary staff found for accrual',
        accruedCount: 0,
        entries: [],
        skipped: [],
      };
    }

    const createdEntries = [];
    const skippedStaff = [];

    for (const staff of fixedStaffMembers) {
      const salaryAmount = staff.fixedSalaryAmount || new Decimal(0);
      if (salaryAmount.lte(0)) {
        skippedStaff.push({
          staffId: staff.id,
          name: `${staff.firstName} ${staff.lastName}`,
          reason: 'FIXED_SALARY_AMOUNT_IS_ZERO',
        });
        continue;
      }

      // Check idempotency: check if already accrued for this payPeriod
      const existing = await this.prisma.staffSalaryLedger.findFirst({
        where: {
          userId: staff.id,
          compensationModel: 'FIXED_SALARY',
          payPeriod: dto.payPeriod,
          isReversed: false,
        },
      });

      if (existing) {
        skippedStaff.push({
          staffId: staff.id,
          name: `${staff.firstName} ${staff.lastName}`,
          reason: `ALREADY_ACCRUED_FOR_PERIOD_${dto.payPeriod}`,
        });
        continue;
      }

      const cleanPeriod = dto.payPeriod.replace(/[^A-Za-z0-9]/g, '');
      const receiptNumber = `FIX-${staff.id.substring(0, 6).toUpperCase()}-${cleanPeriod}`;

      const entry = await this.prisma.staffSalaryLedger.create({
        data: {
          userId: staff.id,
          compensationModel: 'FIXED_SALARY',
          payPeriod: dto.payPeriod,
          notes: dto.notes || `Fixed salary accrual for ${dto.payPeriod}`,
          receiptNumber,
          collectedAmount: salaryAmount,
          staffPoolRate: new Decimal(100.0),
          academyShareRate: new Decimal(0.0),
          staffPoolAmount: salaryAmount,
          academyShareAmount: new Decimal(0.0),
          earnedAmount: salaryAmount,
          ruleApplied: 'FIXED_SALARY_ACCRUAL',
          status: 'ACCRUED',
        },
      });

      createdEntries.push(entry);
    }

    if (actorId && createdEntries.length > 0) {
      await this.prisma.auditLog.create({
        data: {
          actorId,
          action: 'STAFF_FIXED_SALARY_ACCRUED',
          entityType: 'StaffSalaryLedger',
          entityId: dto.payPeriod,
          details: {
            payPeriod: dto.payPeriod,
            accruedCount: createdEntries.length,
            totalAccruedAmount: createdEntries.reduce(
              (sum, e) => sum + Number(e.earnedAmount),
              0,
            ),
          },
        },
      });
    }

    return {
      message: `Successfully accrued fixed salaries for ${createdEntries.length} staff member(s)`,
      payPeriod: dto.payPeriod,
      accruedCount: createdEntries.length,
      skippedCount: skippedStaff.length,
      entries: createdEntries.map((e) => ({
        id: e.id,
        staffId: e.userId,
        payPeriod: e.payPeriod,
        receiptNumber: e.receiptNumber,
        earnedAmount: Number(e.earnedAmount),
        status: e.status,
      })),
      skipped: skippedStaff,
    };
  }

  /**
   * Recurrent monthly/term billing period accrual for teaching faculty.
   * Scans active enrolled students and creates idempotent StaffAccrualLedger rows.
   */
  async accrueMonthlyFacultyEntitlements(
    dto: AccrueFacultyMonthlySalaryDto,
    actorId?: string,
  ) {
    const { payPeriod, classId, subjectId } = dto;

    const whereEnrollment: any = {
      isActive: true,
      student: {
        status: { in: ['ACTIVE', 'ENROLLED'] },
      },
    };
    if (classId) {
      whereEnrollment.batch = { classId };
    }
    if (subjectId) {
      whereEnrollment.subjectId = subjectId;
    }

    const activeEnrollments = await this.prisma.studentBatchEnrollment.findMany({
      where: whereEnrollment,
      include: {
        student: true,
        batch: { include: { class: true } },
      },
    });

    const accrued: any[] = [];
    const skipped: any[] = [];

    for (const enroll of activeEnrollments) {
      const clsId = enroll.batch?.classId;
      if (!clsId) continue;

      const results = await this.accrueForEnrollment({
        studentId: enroll.studentId,
        classId: clsId,
        batchId: enroll.batchId,
        payPeriod,
      });

      if (results.length > 0) {
        accrued.push(...results);
      } else {
        skipped.push({ studentId: enroll.studentId, classId: clsId });
      }
    }

    if (actorId && accrued.length > 0) {
      await this.prisma.auditLog.create({
        data: {
          actorId,
          action: 'FACULTY_MONTHLY_ENTITLEMENTS_ACCRUED',
          entityType: 'StaffAccrualLedger',
          entityId: payPeriod,
          details: {
            payPeriod,
            classId,
            subjectId,
            accruedCount: accrued.length,
            totalAccruedAmount: accrued.reduce(
              (sum, e) => sum + Number(e.amount),
              0,
            ),
          },
        },
      });
    }

    return {
      message: `Monthly faculty accrual processed for period ${payPeriod}`,
      payPeriod,
      accruedCount: accrued.length,
      skippedCount: skipped.length,
      accrued,
    };
  }

  async createSalaryAdjustment(dto: CreateSalaryAdjustmentDto, actorId: string) {
    const staff = await this.prisma.user.findUnique({
      where: { id: dto.staffId },
    });
    if (!staff) {
      throw new NotFoundException(`Staff ${dto.staffId} not found`);
    }

    const rawAmount = new Decimal(Math.abs(dto.amount));
    if (rawAmount.lte(0)) {
      throw new BadRequestException('Adjustment amount must be greater than zero');
    }

    // Deduction is negative, Bonus/Adjustment is positive
    const earnedAmount = dto.type === 'DEDUCTION' ? rawAmount.negated() : rawAmount;
    const receiptNumber = `ADJ-${staff.id.substring(0, 6).toUpperCase()}-${Date.now().toString().slice(-6)}`;

    const entry = await this.prisma.staffSalaryLedger.create({
      data: {
        userId: staff.id,
        compensationModel: staff.compensationModel,
        payPeriod: dto.payPeriod || null,
        notes: `${dto.type}: ${dto.reason}${dto.notes ? ` - ${dto.notes}` : ''}`,
        receiptNumber,
        collectedAmount: rawAmount,
        staffPoolRate: new Decimal(100.0),
        academyShareRate: new Decimal(0.0),
        staffPoolAmount: earnedAmount,
        academyShareAmount: new Decimal(0.0),
        earnedAmount,
        ruleApplied: `MANUAL_${dto.type}`,
        status: 'ACCRUED',
      },
    });

    await this.prisma.auditLog.create({
      data: {
        actorId,
        action: 'STAFF_SALARY_ADJUSTMENT_CREATED',
        entityType: 'StaffSalaryLedger',
        entityId: entry.id,
        details: {
          staffId: dto.staffId,
          type: dto.type,
          amount: Number(earnedAmount),
          reason: dto.reason,
        },
      },
    });

    return {
      id: entry.id,
      staffId: entry.userId,
      receiptNumber: entry.receiptNumber,
      type: dto.type,
      earnedAmount: Number(entry.earnedAmount),
      notes: entry.notes,
      status: entry.status,
      createdAt: entry.createdAt,
    };
  }
}
