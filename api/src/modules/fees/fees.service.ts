import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { S3StorageService } from '../../common/services/s3-storage.service';
import {
  RecordPaymentDto,
  CreateInvoiceDto,
  CreateFeePlanDto,
  ReversePaymentDto,
} from './dto/record-payment.dto';
import {
  CreateCourseFeeConfigDto,
  UpdateCourseFeeConfigDto,
  CreateCourseInvoiceDto,
  ApplyFeeAdjustmentDto,
  SkipStudentFeeDto,
  UpdatePaymentDto,
} from './dto/course-fee.dto';
import { InvoiceStatus, PaymentStatus, FeeAdjustmentType, Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { SalaryService } from '../salary/salary.service';
import { FeesProofService } from './fees-proof.service';

export interface ParsedCycle {
  year: number;
  month: number;
  cycleLabel: string;
  cycleLabelLower: string;
  startOfMonth: Date;
  endOfMonth: Date;
}

export function parseBillingCycle(cycleStr?: string | null): ParsedCycle | null {
  if (!cycleStr || !cycleStr.trim() || cycleStr.toUpperCase() === 'ALL') return null;
  const trimmed = cycleStr.trim();
  const d = new Date(trimmed);
  if (isNaN(d.getTime())) return null;

  const year = d.getFullYear();
  const month = d.getMonth();
  const cycleLabel = d.toLocaleString('en-US', { month: 'long', year: 'numeric' });
  const cycleLabelLower = cycleLabel.toLowerCase();
  const startOfMonth = new Date(year, month, 1, 0, 0, 0, 0);
  const endOfMonth = new Date(year, month + 1, 0, 23, 59, 59, 999);

  return {
    year,
    month,
    cycleLabel,
    cycleLabelLower,
    startOfMonth,
    endOfMonth,
  };
}

export function resolveCyclePeriodKeys(billingCycle?: string | null): {
  parsedCycle: ParsedCycle | null;
  payPeriod: string | null;
  cycleLabel: string | null;
  prevPayPeriod: string | null;
  prevCycleLabel: string | null;
} {
  const parsed = parseBillingCycle(billingCycle);
  if (!parsed) {
    return {
      parsedCycle: null,
      payPeriod: null,
      cycleLabel: null,
      prevPayPeriod: null,
      prevCycleLabel: null,
    };
  }

  const payPeriod = `${parsed.year}-${String(parsed.month + 1).padStart(2, '0')}`;
  const prevDate = new Date(parsed.year, parsed.month - 1, 1);
  const prevPayPeriod = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
  const prevCycleLabel = prevDate.toLocaleString('en-US', { month: 'long', year: 'numeric' });

  return {
    parsedCycle: parsed,
    payPeriod,
    cycleLabel: parsed.cycleLabel,
    prevPayPeriod,
    prevCycleLabel,
  };
}

export function getMonthlyDueDate(targetMonth?: Date | string | null): Date {
  let base: Date;
  if (!targetMonth) {
    base = new Date();
  } else if (typeof targetMonth === 'string') {
    const parsed = new Date(targetMonth);
    base = isNaN(parsed.getTime()) ? new Date() : parsed;
  } else {
    base = targetMonth;
  }

  const year = base.getFullYear();
  const month = base.getMonth();
  const now = new Date();

  const isCurrentMonth = now.getFullYear() === year && now.getMonth() === month;
  const day = isCurrentMonth && now.getDate() > 10
    ? new Date(year, month + 1, 0).getDate()
    : 10;

  return new Date(year, month, day, 23, 59, 59, 999);
}

export function isInvoiceInBillingCycle(inv: any, cycle: ParsedCycle): boolean {
  if (!cycle) return true;

  const bp = (inv.billingPeriod || '').toLowerCase().trim();

  // 1. Exact match or contains cycle label (e.g. "november 2026")
  if (bp === cycle.cycleLabelLower || bp.includes(cycle.cycleLabelLower)) {
    return true;
  }

  // 2. Check configuration snapshot or line descriptions
  if (inv.configurationSnapshot && typeof inv.configurationSnapshot === 'object') {
    const snap = inv.configurationSnapshot as any;
    if (snap.billingCycle && String(snap.billingCycle).toLowerCase().trim() === cycle.cycleLabelLower) {
      return true;
    }
  }
  if (Array.isArray(inv.lines)) {
    const lineMatch = inv.lines.some((l: any) =>
      l.description && l.description.toLowerCase().includes(cycle.cycleLabelLower),
    );
    if (lineMatch) return true;
  }

  // 3. If the invoice was paid, check the payment notes allocated to this invoice
  if (Array.isArray(inv.allocations) && inv.allocations.length > 0) {
    const allocCycleMatch = inv.allocations.some((a: any) => {
      const p = a.payment;
      if (!p) return false;
      if (p.notes && p.notes.toLowerCase().includes(`[cycle: ${cycle.cycleLabelLower}]`)) {
        return true;
      }
      return false;
    });
    if (allocCycleMatch) return true;

    const allocOtherCycle = inv.allocations.some((a: any) => {
      const p = a.payment;
      if (!p || !p.notes) return false;
      const m = p.notes.match(/\[Cycle:\s*([^\]]+)\]/i);
      return m && m[1].toLowerCase().trim() !== cycle.cycleLabelLower;
    });
    if (allocOtherCycle) return false;
  }

  // 4. If billingPeriod explicitly specifies another month, exclude it
  const otherMonthMatch = bp.match(/(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{4}/i);
  if (otherMonthMatch && otherMonthMatch[0].toLowerCase() !== cycle.cycleLabelLower) {
    return false;
  }

  // 5. Fallback for monthly invoices: anchor strictly to the month of creation (createdAt).
  // IMPORTANT: Do NOT use dueDate because rolling 30-day dueDate causes cross-month bleeding!
  const invCreated = new Date(inv.createdAt);
  if (invCreated >= cycle.startOfMonth && invCreated <= cycle.endOfMonth) {
    return true;
  }

  return false;
}

export function isPaymentInBillingCycle(payment: any, cycle: ParsedCycle): boolean {
  if (!cycle) return true;

  // 1. Explicit cycle in notes: "[Cycle: November 2026]"
  if (payment.notes) {
    const cycleMatch = payment.notes.match(/\[Cycle:\s*([^\]]+)\]/i);
    if (cycleMatch) {
      return cycleMatch[1].trim().toLowerCase() === cycle.cycleLabelLower;
    }
  }

  // 2. Fallback to payment date (paidAt) within the calendar month
  const paidDate = new Date(payment.paidAt);
  return paidDate >= cycle.startOfMonth && paidDate <= cycle.endOfMonth;
}

/**
 * Returns true when an invoice is completely unpaid (no cash/advance allocations) and belongs
 * to a deactivated/historical enrollment (`enrollment.isActive === false` or a class where the
 * student only has inactive historical enrollments and no active enrollment).
 */
export function isStaleHistoricalUnpaidInvoice(
  inv: any,
  activeClassIds: Set<string>,
  inactiveClassIds?: Set<string>,
): boolean {
  if (!inv) return false;
  const paidAmt = Number(inv.paidAmount || 0);
  const activePaymentAllocs = Array.isArray(inv.allocations)
    ? inv.allocations.filter((a: any) => !a.isReversed)
    : [];
  const advanceAllocs = Array.isArray(inv.advanceAllocations) ? inv.advanceAllocations : [];
  if (
    paidAmt > 0 ||
    activePaymentAllocs.length > 0 ||
    advanceAllocs.length > 0 ||
    (inv.status && inv.status !== InvoiceStatus.UNPAID && inv.status !== 'UNPAID')
  ) {
    return false;
  }

  if (inv.enrollment && inv.enrollment.isActive === false) {
    return true;
  }

  if (
    inv.classId &&
    inactiveClassIds &&
    inactiveClassIds.has(inv.classId) &&
    !activeClassIds.has(inv.classId)
  ) {
    return true;
  }

  return false;
}

@Injectable()
export class FeesService {
  private readonly logger = new Logger(FeesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly salaryService: SalaryService,
    private readonly s3StorageService: S3StorageService,
    private readonly feesProofService: FeesProofService = new FeesProofService(
      prisma,
      s3StorageService,
    ),
  ) {}

  // ==========================================
  // 1. COURSE FEE CONFIGURATION
  // ==========================================

  async getCourseFeeConfigs(query: {
    academicYearId?: string;
    classId?: string;
    subjectId?: string;
    batchId?: string;
    isActive?: boolean;
  }) {
    const where: any = {};
    if (query.academicYearId) where.academicYearId = query.academicYearId;
    if (query.classId) where.classId = query.classId;
    if (query.subjectId) where.subjectId = query.subjectId;
    if (query.batchId) where.batchId = query.batchId;
    if (query.isActive !== undefined) where.isActive = query.isActive;

    return this.prisma.courseFeeConfig.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        academicYear: true,
        class: true,
        subject: true,
        batch: true,
        _count: {
          select: { invoices: true },
        },
      },
    });
  }

  async getCourseFeeConfigById(id: string) {
    const config = await this.prisma.courseFeeConfig.findUnique({
      where: { id },
      include: {
        academicYear: true,
        class: true,
        subject: true,
        batch: true,
        invoices: {
          take: 20,
          include: {
            student: true,
          },
        },
      },
    });

    if (!config) {
      throw new NotFoundException(`Course fee configuration with ID ${id} not found`);
    }

    return config;
  }

  async createCourseFeeConfig(dto: CreateCourseFeeConfigDto, actorId?: string) {
    // Validate academic year and class
    const [academicYear, courseClass] = await Promise.all([
      this.prisma.academicYear.findUnique({ where: { id: dto.academicYearId } }),
      this.prisma.class.findUnique({ where: { id: dto.classId } }),
    ]);

    if (!academicYear) {
      throw new NotFoundException(`Academic year ${dto.academicYearId} not found`);
    }
    if (!courseClass) {
      throw new NotFoundException(`Course/Class ${dto.classId} not found`);
    }

    if (dto.subjectId) {
      const subject = await this.prisma.subject.findUnique({ where: { id: dto.subjectId } });
      if (!subject) throw new NotFoundException(`Subject ${dto.subjectId} not found`);
    }

    if (dto.batchId) {
      const batch = await this.prisma.batch.findUnique({ where: { id: dto.batchId } });
      if (!batch) throw new NotFoundException(`Batch ${dto.batchId} not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      const config = await tx.courseFeeConfig.create({
        data: {
          name: dto.name.trim(),
          academicYearId: dto.academicYearId,
          classId: dto.classId,
          subjectId: dto.subjectId || null,
          batchId: dto.batchId || null,
          amount: new Decimal(dto.amount),
          billingPeriod: dto.billingPeriod || 'ANNUAL',
          installmentCount: dto.installmentCount || 1,
          installmentsSchedule: dto.installmentsSchedule ? (dto.installmentsSchedule as any) : null,
          allowedDiscounts: dto.allowedDiscounts
            ? (dto.allowedDiscounts as any)
            : [
                {
                  tier:
                    dto.subjectTier ||
                    (dto.subjectId
                      ? 'SINGLE_SUBJECT'
                      : dto.selectedSubjectIds && dto.selectedSubjectIds.length === 2
                      ? 'TWO_SUBJECTS'
                      : dto.selectedSubjectIds && dto.selectedSubjectIds.length === 1
                      ? 'SINGLE_SUBJECT'
                      : 'ALL'),
                  targetSubjectCount:
                    dto.targetSubjectCount !== undefined
                      ? dto.targetSubjectCount
                      : dto.subjectTier === 'TWO_SUBJECTS'
                      ? 2
                      : dto.subjectTier === 'SINGLE_SUBJECT' || dto.subjectId
                      ? 1
                      : null,
                  selectedSubjectIds: dto.selectedSubjectIds || (dto.subjectId ? [dto.subjectId] : []),
                  type:
                    dto.subjectTier === 'TWO_SUBJECTS'
                      ? 'TWO_SUBJECTS_BUNDLE'
                      : dto.subjectTier === 'SINGLE_SUBJECT'
                      ? 'SINGLE_SUBJECT'
                      : 'ALL_SUBJECTS_BUNDLE',
                  name: 'Course Package Offer Discount',
                  amount: Number(dto.discountAmount || 0),
                },
              ],
          effectiveStartDate: dto.effectiveStartDate ? new Date(dto.effectiveStartDate) : new Date(),
          effectiveEndDate: dto.effectiveEndDate ? new Date(dto.effectiveEndDate) : null,
          description: dto.description?.trim() || null,
          isActive: dto.isActive !== undefined ? dto.isActive : true,
          createdById: actorId || null,
        },
        include: {
          academicYear: true,
          class: true,
          subject: true,
          batch: true,
        },
      });

      if (actorId) {
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'COURSE_FEE_CONFIG_CREATED',
            entityType: 'CourseFeeConfig',
            entityId: config.id,
            details: {
              name: config.name,
              amount: dto.amount,
              classId: dto.classId,
              billingPeriod: config.billingPeriod,
            },
          },
        });
      }

      return config;
    }).then(async (config) => {
      if (dto.replicateToStudents) {
        const replication = await this.replicateFeeConfigToStudents(config.id, actorId);
        return { ...config, replication };
      }
      return config;
    });
  }

  async updateCourseFeeConfig(id: string, dto: UpdateCourseFeeConfigDto, actorId?: string) {
    const existing = await this.prisma.courseFeeConfig.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Course fee configuration ${id} not found`);
    }

    if (dto.classId) {
      const classEntity = await this.prisma.class.findUnique({ where: { id: dto.classId } });
      if (!classEntity) throw new NotFoundException(`Class/Course ${dto.classId} not found`);
    }

    if (dto.subjectId) {
      const subject = await this.prisma.subject.findUnique({ where: { id: dto.subjectId } });
      if (!subject) throw new NotFoundException(`Subject ${dto.subjectId} not found`);
    }

    if (dto.batchId) {
      const batch = await this.prisma.batch.findUnique({ where: { id: dto.batchId } });
      if (!batch) throw new NotFoundException(`Batch ${dto.batchId} not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.courseFeeConfig.update({
        where: { id },
        data: {
          ...(dto.name && { name: dto.name.trim() }),
          ...(dto.classId && { classId: dto.classId }),
          ...(dto.batchId !== undefined && { batchId: dto.batchId || null }),
          ...(dto.subjectId !== undefined && { subjectId: dto.subjectId || null }),
          ...(dto.academicYearId && dto.academicYearId !== 'any' && { academicYearId: dto.academicYearId }),
          ...(dto.amount !== undefined && { amount: new Decimal(dto.amount) }),
          ...(dto.billingPeriod && { billingPeriod: dto.billingPeriod }),
          ...(dto.installmentCount !== undefined && { installmentCount: dto.installmentCount }),
          ...(dto.installmentsSchedule !== undefined && { installmentsSchedule: dto.installmentsSchedule as any }),
          ...(dto.allowedDiscounts !== undefined
            ? { allowedDiscounts: dto.allowedDiscounts as any }
            : dto.subjectTier !== undefined ||
              dto.discountAmount !== undefined ||
              dto.selectedSubjectIds !== undefined ||
              dto.targetSubjectCount !== undefined
            ? {
                allowedDiscounts: [
                  {
                    tier:
                      dto.subjectTier ||
                      (dto.subjectId
                        ? 'SINGLE_SUBJECT'
                        : dto.selectedSubjectIds && dto.selectedSubjectIds.length === 2
                        ? 'TWO_SUBJECTS'
                        : dto.selectedSubjectIds && dto.selectedSubjectIds.length === 1
                        ? 'SINGLE_SUBJECT'
                        : 'ALL'),
                    targetSubjectCount:
                      dto.targetSubjectCount !== undefined
                        ? dto.targetSubjectCount
                        : dto.subjectTier === 'TWO_SUBJECTS'
                        ? 2
                        : dto.subjectTier === 'SINGLE_SUBJECT' || dto.subjectId
                        ? 1
                        : null,
                    selectedSubjectIds: dto.selectedSubjectIds || (dto.subjectId ? [dto.subjectId] : []),
                    type:
                      dto.subjectTier === 'TWO_SUBJECTS'
                        ? 'TWO_SUBJECTS_BUNDLE'
                        : dto.subjectTier === 'SINGLE_SUBJECT'
                        ? 'SINGLE_SUBJECT'
                        : 'ALL_SUBJECTS_BUNDLE',
                    name: 'Course Package Offer Discount',
                    amount: Number(dto.discountAmount || 0),
                  },
                ],
              }
            : {}),
          ...(dto.effectiveStartDate && { effectiveStartDate: new Date(dto.effectiveStartDate) }),
          ...(dto.effectiveEndDate !== undefined && {
            effectiveEndDate: dto.effectiveEndDate ? new Date(dto.effectiveEndDate) : null,
          }),
          ...(dto.description !== undefined && { description: dto.description?.trim() }),
          ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        },
        include: {
          academicYear: true,
          class: true,
          subject: true,
          batch: true,
        },
      });

      if (actorId) {
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'COURSE_FEE_CONFIG_UPDATED',
            entityType: 'CourseFeeConfig',
            entityId: id,
            details: { ...dto } as any,
          },
        });
      }

      return updated;
    }).then(async (updated) => {
      if (dto.replicateToStudents) {
        const replication = await this.replicateFeeConfigToStudents(updated.id, actorId);
        return { ...updated, replication };
      }
      return updated;
    });
  }

  async deleteCourseFeeConfig(id: string, actorId?: string) {
    const config = await this.prisma.courseFeeConfig.findUnique({
      where: { id },
      include: {
        _count: {
          select: { invoices: true },
        },
      },
    });

    if (!config) {
      throw new NotFoundException(`Course fee configuration ${id} not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      // Find all invoices associated with this fee config
      const linkedInvoices = await tx.feeInvoice.findMany({
        where: { courseFeeConfigId: id },
        include: { allocations: true },
      });

      for (const inv of linkedInvoices) {
        if (inv.allocations.length === 0 && inv.paidAmount.lte(0)) {
          // Unpaid invoice: delete lines, adjustments, and invoice so fee becomes 0
          await tx.feeAdjustment.deleteMany({ where: { invoiceId: inv.id } });
          await tx.feeInvoiceLine.deleteMany({ where: { invoiceId: inv.id } });
          await tx.feeInvoice.delete({ where: { id: inv.id } });
        } else {
          // Paid invoice: retain financial record but unlink rule
          await tx.feeInvoice.update({
            where: { id: inv.id },
            data: { courseFeeConfigId: null },
          });
        }
      }

      await tx.courseFeeConfig.delete({
        where: { id },
      });

      if (actorId) {
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'COURSE_FEE_CONFIG_DELETED',
            entityType: 'CourseFeeConfig',
            entityId: id,
            details: {
              name: config.name,
              amount: config.amount.toNumber(),
              linkedInvoicesCount: config._count.invoices,
            },
          },
        });
      }

      this.logger.log(`Deleted CourseFeeConfig: "${config.name}" (${id})`);

      return {
        success: true,
        message: `Course fee rule "${config.name}" was successfully deleted.`,
      };
    });
  }

  async replicateFeeConfigToStudents(configId: string, actorId?: string) {
    const config = await this.prisma.courseFeeConfig.findUnique({
      where: { id: configId },
      include: {
        class: {
          include: { subjects: true },
        },
        batch: true,
        subject: true,
      },
    });

    if (!config) {
      throw new NotFoundException(`Course fee configuration ${configId} not found`);
    }

    // Determine configured enrollment tier and target constraints
    let tier: 'ALL' | 'TWO_SUBJECTS' | 'SINGLE_SUBJECT' | 'CUSTOM' = 'ALL';
    let targetSubjectCount: number | null = null;
    let selectedSubjectIds: string[] = [];
    let discountAmount = 0;

    if (Array.isArray(config.allowedDiscounts)) {
      const tierConfig = (config.allowedDiscounts as any[]).find(
        (d: any) =>
          d &&
          (d.tier ||
            Array.isArray(d.selectedSubjectIds) ||
            d.targetSubjectCount !== undefined ||
            d.type === 'TWO_SUBJECTS_BUNDLE' ||
            d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
            d.type === 'SINGLE_SUBJECT'),
      );
      if (tierConfig) {
        if (tierConfig.tier) {
          tier = tierConfig.tier;
        } else if (tierConfig.type === 'TWO_SUBJECTS_BUNDLE') {
          tier = 'TWO_SUBJECTS';
        } else if (tierConfig.type === 'SINGLE_SUBJECT') {
          tier = 'SINGLE_SUBJECT';
        }
        if (tierConfig.targetSubjectCount !== undefined) {
          targetSubjectCount = tierConfig.targetSubjectCount;
        }
        if (Array.isArray(tierConfig.selectedSubjectIds)) {
          selectedSubjectIds = tierConfig.selectedSubjectIds;
        }
      }

      const bundleDisc = (config.allowedDiscounts as any[]).find((d: any) => d && Number(d.amount) > 0);
      if (bundleDisc?.amount) {
        discountAmount = Number(bundleDisc.amount) || 0;
      }
    }

    // Auto-detect tier from direct rule properties if not explicitly stored
    if (config.subjectId) {
      tier = 'SINGLE_SUBJECT';
      targetSubjectCount = 1;
      selectedSubjectIds = [config.subjectId];
    } else if (tier === 'ALL') {
      if (
        selectedSubjectIds.length === 2 ||
        config.name?.toLowerCase().includes('2 subject') ||
        config.name?.toLowerCase().includes('2 course')
      ) {
        tier = 'TWO_SUBJECTS';
        targetSubjectCount = 2;
      } else if (
        selectedSubjectIds.length === 1 ||
        config.name?.toLowerCase().includes('1 subject') ||
        config.name?.toLowerCase().includes('1 course')
      ) {
        tier = 'SINGLE_SUBJECT';
        targetSubjectCount = 1;
      }
    }

    const totalClassSubjectsCount = config.class.subjects.length;

    // Fetch all active enrollments for this class (and batch if scoped)
    const whereEnrollment: any = {
      isActive: true,
      batch: {
        classId: config.classId,
        ...(config.batchId ? { id: config.batchId } : {}),
      },
    };

    const eligibleEnrollments = await this.prisma.studentBatchEnrollment.findMany({
      where: whereEnrollment,
      include: {
        student: true,
        batch: {
          include: {
            class: true,
          },
        },
        subject: true,
      },
    });

    // Group enrollments by student
    const studentEnrollmentsMap = new Map<string, typeof eligibleEnrollments>();
    for (const en of eligibleEnrollments) {
      const list = studentEnrollmentsMap.get(en.studentId) || [];
      list.push(en);
      studentEnrollmentsMap.set(en.studentId, list);
    }

    // Filter students who strictly match this tier rule
    const qualifyingStudents: {
      studentId: string;
      primaryEnrollment: typeof eligibleEnrollments[0];
      enrolledSubjectNames: string[];
    }[] = [];

    for (const [studentId, enrollments] of studentEnrollmentsMap.entries()) {
      const studentSubjectIds = enrollments.map((e) => e.subjectId).filter(Boolean) as string[];
      const studentSubCount = studentSubjectIds.length;
      const enrolledSubjectNames = enrollments.map((e) => e.subject?.name).filter(Boolean) as string[];

      let isQualified = false;

      if (tier === 'ALL') {
        // Enrolled in ALL subjects of the class (e.g. all 3 subjects).
        // If student only joined 1 or 2 subjects, DO NOT mix them!
        if (totalClassSubjectsCount > 0 && studentSubCount >= totalClassSubjectsCount) {
          isQualified = true;
        } else if (totalClassSubjectsCount === 0 && studentSubCount >= 1) {
          isQualified = true;
        }
      } else if (tier === 'TWO_SUBJECTS') {
        // Must have joined EXACTLY 2 subjects!
        if (studentSubCount === 2) {
          if (selectedSubjectIds.length === 2) {
            // Must be enrolled in the specific 2 selected subjects
            const matchesSelected = selectedSubjectIds.every((id) => studentSubjectIds.includes(id));
            if (matchesSelected) isQualified = true;
          } else {
            // Any 2 subjects joined
            isQualified = true;
          }
        }
      } else if (tier === 'SINGLE_SUBJECT') {
        // Must have joined ONLY 1 subject!
        if (studentSubCount === 1) {
          if (config.subjectId) {
            if (studentSubjectIds.includes(config.subjectId)) isQualified = true;
          } else if (selectedSubjectIds.length > 0) {
            if (selectedSubjectIds.some((id) => studentSubjectIds.includes(id))) isQualified = true;
          } else {
            isQualified = true;
          }
        }
      } else if (tier === 'CUSTOM') {
        if (targetSubjectCount !== null) {
          if (studentSubCount === targetSubjectCount) {
            if (selectedSubjectIds.length > 0) {
              const hasAll = selectedSubjectIds.every((id) => studentSubjectIds.includes(id));
              if (hasAll) isQualified = true;
            } else {
              isQualified = true;
            }
          }
        } else if (selectedSubjectIds.length > 0) {
          const hasAll = selectedSubjectIds.every((id) => studentSubjectIds.includes(id));
          if (hasAll) isQualified = true;
        }
      }

      if (isQualified) {
        qualifyingStudents.push({
          studentId,
          primaryEnrollment: enrollments[0],
          enrolledSubjectNames,
        });
      }
    }

    let created = 0;
    let skippedExisting = 0;

    for (const q of qualifyingStudents) {
      const existingInvoices = await this.prisma.feeInvoice.findMany({
        where: {
          studentId: q.studentId,
          classId: q.primaryEnrollment.batch.classId,
          status: { not: InvoiceStatus.CANCELLED },
        },
        include: { allocations: true },
        orderBy: { createdAt: 'asc' },
      });

      const hasPaidInvoice = existingInvoices.some(
        (inv) => inv.paidAmount.gt(0) || inv.allocations.length > 0,
      );
      if (hasPaidInvoice) {
        skippedExisting++;
        continue;
      }

      // If student already has unpaid invoices for this class (e.g. duplicate per-subject invoices or outdated amount),
      // remove extra unpaid invoices and update or replace so there is strictly 1 invoice matching the Fee Rule!
      if (existingInvoices.length > 0) {
        const netPayable = Decimal.max(0, config.amount.sub(discountAmount));
        const primaryExisting = existingInvoices[0];

        if (
          existingInvoices.length === 1 &&
          primaryExisting.courseFeeConfigId === config.id &&
          primaryExisting.totalAmount.eq(config.amount) &&
          primaryExisting.balanceAmount.eq(netPayable)
        ) {
          skippedExisting++;
          continue;
        }

        // Delete all unpaid existing invoices for this class so we can create a clean single Fee Rule invoice
        for (const oldInv of existingInvoices) {
          await this.prisma.feeAdjustment.deleteMany({ where: { invoiceId: oldInv.id } });
          await this.prisma.feeInvoiceLine.deleteMany({ where: { invoiceId: oldInv.id } });
          await this.prisma.feeInvoice.delete({ where: { id: oldInv.id } });
        }
      }

      const dueDate = getMonthlyDueDate();

      const scopeDetail =
        tier === 'ALL'
          ? ' (All Subjects Standard)'
          : tier === 'TWO_SUBJECTS'
          ? ` (2 Subjects: ${q.enrolledSubjectNames.join(', ')})`
          : tier === 'SINGLE_SUBJECT'
          ? ` (1 Subject: ${q.enrolledSubjectNames.join(', ')})`
          : ` (${q.enrolledSubjectNames.join(', ')})`;

      const description = `${q.primaryEnrollment.batch.class.name}${scopeDetail} [${config.billingPeriod}]`;

      try {
        await this.createCourseInvoice(
          {
            studentId: q.studentId,
            enrollmentId: q.primaryEnrollment.id,
            classId: q.primaryEnrollment.batch.classId,
            batchId: q.primaryEnrollment.batchId,
            subjectId: tier === 'SINGLE_SUBJECT' ? (config.subjectId || q.primaryEnrollment.subjectId || undefined) : undefined,
            courseFeeConfigId: config.id,
            billingPeriod: config.billingPeriod,
            totalAmount: config.amount.toNumber(),
            discountAmount: discountAmount,
            dueDate: dueDate.toISOString().split('T')[0],
            description,
          },
          actorId,
        );
        created++;
      } catch (err: any) {
        this.logger.warn(`Skipping invoice creation for student ${q.studentId}: ${err.message}`);
        skippedExisting++;
      }
    }

    return {
      totalEligible: qualifyingStudents.length,
      created,
      skippedExisting,
      configId: config.id,
      configName: config.name,
      tier,
    };
  }

  async resolveFeeForEnrollment(params: {
    classId: string;
    batchId?: string;
    subjectId?: string;
    academicYearId?: string;
    enrolledSubjectCount?: number;
  }) {
    const now = new Date();

    const baseWhere: any = {
      classId: params.classId,
      isActive: true,
      effectiveStartDate: { lte: now },
      OR: [{ effectiveEndDate: null }, { effectiveEndDate: { gte: now } }],
    };

    if (params.academicYearId) {
      baseWhere.academicYearId = params.academicYearId;
    }

    const configs = await this.prisma.courseFeeConfig.findMany({
      where: baseWhere,
      orderBy: { createdAt: 'desc' },
      include: { class: { include: { subjects: true } }, subject: true },
    });

    if (configs.length === 0) return null;

    const subCount = params.enrolledSubjectCount ?? (params.subjectId ? 1 : 0);

    // If student has exactly 2 subjects, prioritize a TWO_SUBJECTS tier rule
    if (subCount === 2) {
      const twoSubMatch = configs.find((c) => {
        if (Array.isArray(c.allowedDiscounts)) {
          const t = (c.allowedDiscounts as any[]).find(
            (d) => d && (d.tier === 'TWO_SUBJECTS' || d.targetSubjectCount === 2 || d.type === 'TWO_SUBJECTS_BUNDLE'),
          );
          if (t) return true;
        }
        return c.name.toLowerCase().includes('2 subject') || c.name.toLowerCase().includes('2 course');
      });
      if (twoSubMatch) return twoSubMatch;
    }

    // If student has exactly 1 subject, prioritize a SINGLE_SUBJECT tier rule
    if (subCount === 1) {
      if (params.subjectId) {
        const specificSubMatch = configs.find((c) => c.subjectId === params.subjectId);
        if (specificSubMatch) return specificSubMatch;
      }
      const singleSubMatch = configs.find((c) => {
        if (Array.isArray(c.allowedDiscounts)) {
          const t = (c.allowedDiscounts as any[]).find(
            (d) => d && (d.tier === 'SINGLE_SUBJECT' || d.targetSubjectCount === 1 || d.type === 'SINGLE_SUBJECT'),
          );
          if (t) return true;
        }
        return c.subjectId !== null || c.name.toLowerCase().includes('1 subject');
      });
      if (singleSubMatch) return singleSubMatch;
    }

    // Helper to find the Standard's general/all-subjects Fee Rule
    const findStandardGeneralRule = () =>
      configs.find((c) => {
        if (c.subjectId) return false;
        if (
          c.name.toLowerCase().includes('2 subject') ||
          c.name.toLowerCase().includes('2 course') ||
          c.name.toLowerCase().includes('1 subject')
        ) {
          return false;
        }
        if (Array.isArray(c.allowedDiscounts)) {
          const t = (c.allowedDiscounts as any[]).find(
            (d) =>
              d &&
              (d.tier === 'TWO_SUBJECTS' ||
                d.targetSubjectCount === 2 ||
                d.type === 'TWO_SUBJECTS_BUNDLE' ||
                d.tier === 'SINGLE_SUBJECT' ||
                d.targetSubjectCount === 1 ||
                d.type === 'SINGLE_SUBJECT'),
          );
          if (t) return false;
        }
        return !c.batchId || !params.batchId || c.batchId === params.batchId;
      }) ||
      configs.find((c) => !c.subjectId);

    // If student has all subjects (or subCount not specified), match ALL tier rule
    if (subCount >= 3 || subCount === 0) {
      const allMatch = findStandardGeneralRule();
      if (allMatch) return allMatch;
    }

    // Fallback to the Standard's general Fee Rule (or primary configured rule for this Standard)
    // so students always follow the configured Standard Fee Rule amount without auto-calculating per subject
    return findStandardGeneralRule() || configs[0] || null;
  }

  // ==========================================
  // NUMBER GENERATORS (COLLISION-SAFE)
  // ==========================================

  async generateNextInvoiceNumber(txClient?: Prisma.TransactionClient): Promise<string> {
    const db = txClient || this.prisma;
    const year = new Date().getFullYear();
    const prefix = `INV-${year}-`;

    const latest = await db.feeInvoice.findFirst({
      where: { invoiceNumber: { startsWith: prefix } },
      orderBy: { invoiceNumber: 'desc' },
      select: { invoiceNumber: true },
    });

    let nextSeq = 1;
    if (latest && latest.invoiceNumber) {
      const match = latest.invoiceNumber.match(/INV-\d{4}-(\d+)/);
      if (match) {
        nextSeq = parseInt(match[1], 10) + 1;
      }
    }

    while (true) {
      const candidate = `${prefix}${String(nextSeq).padStart(5, '0')}`;
      const exists = await db.feeInvoice.findUnique({
        where: { invoiceNumber: candidate },
        select: { id: true },
      });
      if (!exists) {
        return candidate;
      }
      nextSeq++;
    }
  }

  async generateNextReceiptNumber(txClient?: Prisma.TransactionClient): Promise<string> {
    const db = txClient || this.prisma;
    const year = new Date().getFullYear();
    const prefix = `REC-${year}-`;

    const latest = await db.payment.findFirst({
      where: { receiptNumber: { startsWith: prefix } },
      orderBy: { receiptNumber: 'desc' },
      select: { receiptNumber: true },
    });

    let nextSeq = 1;
    if (latest && latest.receiptNumber) {
      const match = latest.receiptNumber.match(/REC-\d{4}-(\d+)/);
      if (match) {
        nextSeq = parseInt(match[1], 10) + 1;
      }
    }

    while (true) {
      const candidate = `${prefix}${String(nextSeq).padStart(5, '0')}`;
      const exists = await db.payment.findUnique({
        where: { receiptNumber: candidate },
        select: { id: true },
      });
      if (!exists) {
        return candidate;
      }
      nextSeq++;
    }
  }

  // ==========================================
  // 2. COURSE INVOICES & MULTI-COURSE BILLING
  // ==========================================

  async createCourseInvoice(dto: CreateCourseInvoiceDto, actorId?: string) {
    const student = await this.prisma.student.findUnique({
      where: { id: dto.studentId },
    });
    if (!student) {
      throw new NotFoundException(`Student ${dto.studentId} not found`);
    }

    // If enrollmentId is supplied, validate enrollment belongs to student
    let enrollment = null;
    if (dto.enrollmentId) {
      enrollment = await this.prisma.studentBatchEnrollment.findUnique({
        where: { id: dto.enrollmentId },
        include: {
          batch: {
            include: { class: true },
          },
          subject: true,
        },
      });

      if (!enrollment) {
        throw new NotFoundException(`Enrollment ${dto.enrollmentId} not found`);
      }
      if (enrollment.studentId !== dto.studentId) {
        throw new BadRequestException(
          `Enrollment ${dto.enrollmentId} does not belong to student ${dto.studentId}`,
        );
      }

      // Check duplicate billing for this specific enrollment and billing period
      const billingPeriod = dto.billingPeriod || 'ANNUAL';
      const existing = await this.prisma.feeInvoice.findFirst({
        where: {
          enrollmentId: dto.enrollmentId,
          billingPeriod,
          status: { not: InvoiceStatus.CANCELLED },
        },
      });

      if (existing) {
        throw new BadRequestException(
          `An active invoice (${existing.invoiceNumber}) already exists for this enrollment and billing period (${billingPeriod})`,
        );
      }
    }

    const invoiceNumber = await this.generateNextInvoiceNumber();

    const resolvedClassId = dto.classId || enrollment?.batch.classId || null;
    const resolvedBatchId = dto.batchId || enrollment?.batchId || null;
    const resolvedSubjectId =
      dto.subjectId !== undefined ? dto.subjectId || null : enrollment?.subjectId || null;

    // Snapshot configuration details
    let configurationSnapshot: any = null;
    if (dto.courseFeeConfigId) {
      const config = await this.prisma.courseFeeConfig.findUnique({
        where: { id: dto.courseFeeConfigId },
        include: { class: true, batch: true, subject: true },
      });
      if (config) {
        configurationSnapshot = {
          configId: config.id,
          configName: config.name,
          standardAmount: config.amount.toString(),
          billingPeriod: config.billingPeriod,
          installmentCount: config.installmentCount,
          installmentsSchedule: config.installmentsSchedule,
          courseName: config.class.name,
          courseCode: config.class.code,
          batchName: config.batch?.name || null,
          subjectName: config.subject?.name || null,
          snapshottedAt: new Date().toISOString(),
        };
      }
    }

    const discount = new Decimal(dto.discountAmount || 0);
    const totalAmount = new Decimal(dto.totalAmount);
    const netPayable = Decimal.max(0, totalAmount.sub(discount));

    const lineItems =
      dto.lines && dto.lines.length > 0
        ? dto.lines.map((l) => ({
            description: l.description,
            amount: new Decimal(l.amount),
            classId: l.classId || resolvedClassId,
            subjectId: l.subjectId || resolvedSubjectId,
          }))
        : [
            {
              description: dto.description,
              amount: totalAmount,
              classId: resolvedClassId,
              subjectId: resolvedSubjectId,
            },
          ];

    return this.prisma.$transaction(async (tx) => {
      const invoice = await tx.feeInvoice.create({
        data: {
          invoiceNumber,
          studentId: dto.studentId,
          enrollmentId: dto.enrollmentId || null,
          classId: resolvedClassId,
          subjectId: resolvedSubjectId,
          batchId: resolvedBatchId,
          courseFeeConfigId: dto.courseFeeConfigId || null,
          billingPeriod: dto.billingPeriod || 'ANNUAL',
          totalAmount: totalAmount,
          discountAmount: discount,
          balanceAmount: netPayable,
          paidAmount: new Decimal(0),
          status: netPayable.lte(0) ? InvoiceStatus.PAID : InvoiceStatus.UNPAID,
          dueDate: new Date(dto.dueDate),
          configurationSnapshot,
          lines: {
            create: lineItems,
          },
        },
        include: {
          student: true,
          class: true,
          subject: true,
          batch: true,
          lines: true,
          courseFeeConfig: true,
        },
      });

      if (discount.gt(0)) {
        await tx.feeAdjustment.create({
          data: {
            invoiceId: invoice.id,
            type: FeeAdjustmentType.DISCOUNT,
            amount: discount,
            reason: 'Initial enrollment discount applied',
            authorizedById: actorId || (await this.getDefaultAdminId()),
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actorId,
          action: 'COURSE_INVOICE_CREATED',
          entityType: 'FeeInvoice',
          entityId: invoice.id,
          details: {
            invoiceNumber,
            studentCode: student.studentCode,
            enrollmentId: dto.enrollmentId,
            classId: resolvedClassId,
            totalAmount: totalAmount.toString(),
            netPayable: netPayable.toString(),
          },
        },
      });

      return invoice;
    });
  }

  async createCourseInvoiceForEnrollment(
    enrollmentId: string,
    billingPeriod: string = 'ANNUAL',
    actorId?: string,
  ) {
    const enrollment = await this.prisma.studentBatchEnrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        student: true,
        batch: {
          include: {
            class: {
              include: { academicYear: true },
            },
          },
        },
        subject: true,
      },
    });

    if (!enrollment) {
      throw new NotFoundException(`Enrollment ${enrollmentId} not found`);
    }

    const studentId = enrollment.studentId;
    const classId = enrollment.batch.classId;

    // Fetch ALL active enrollments for this student in this Standard (classId)
    // so we bill ONE invoice per Standard following the Fee Rule — never once per subject!
    const allClassEnrollments = await this.prisma.studentBatchEnrollment.findMany({
      where: {
        studentId,
        isActive: true,
        batch: { classId },
      },
      include: {
        batch: {
          include: {
            class: { include: { academicYear: true } },
          },
        },
        subject: true,
      },
      orderBy: { startDate: 'asc' },
    });

    const activeEnrollments = allClassEnrollments.length > 0 ? allClassEnrollments : [enrollment];
    const primaryEn = activeEnrollments[0];
    const subjectIds = Array.from(
      new Set(activeEnrollments.map((e) => e.subjectId).filter(Boolean) as string[]),
    );
    const enrolledSubjectNames = Array.from(
      new Set(activeEnrollments.map((e) => e.subject?.name).filter(Boolean) as string[]),
    );

    // Resolve the configured Fee Rule for this Standard and student's enrolled subject count
    const config = await this.resolveFeeForEnrollment({
      classId,
      batchId: primaryEn.batchId,
      subjectId: subjectIds.length === 1 ? subjectIds[0] : undefined,
      academicYearId: primaryEn.batch.class.academicYearId,
      enrolledSubjectCount: subjectIds.length,
    });

    if (!config) {
      this.logger.warn(
        `No active CourseFeeConfig found for course ${enrollment.batch.class.name} (${enrollment.batch.name}). Skipping automatic invoice.`,
      );
      return null;
    }

    const effectiveBillingPeriod = config.billingPeriod || billingPeriod || 'MONTHLY';

    // Extract any configured package discount on the Fee Rule
    let discountAmount = 0;
    if (Array.isArray(config.allowedDiscounts)) {
      const bundleDisc = (config.allowedDiscounts as any[]).find(
        (d: any) =>
          d &&
          (d.type === 'ALL_SUBJECTS_BUNDLE' ||
            d.type === 'TWO_SUBJECTS_BUNDLE' ||
            d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
            d.type === 'SINGLE_SUBJECT' ||
            d.type === 'BUNDLE_OFFER' ||
            d.name?.includes('Discount') ||
            d.name?.includes('Offer') ||
            Number(d.amount) > 0),
      );
      if (bundleDisc?.amount) {
        discountAmount = Number(bundleDisc.amount) || 0;
      }
    }

    // Check existing active invoices for this student + Standard (classId)
    const existingClassInvoices = await this.prisma.feeInvoice.findMany({
      where: {
        studentId,
        classId,
        status: { not: InvoiceStatus.CANCELLED },
      },
      include: { allocations: true },
      orderBy: { createdAt: 'asc' },
    });

    if (existingClassInvoices.length > 0) {
      const hasPaid = existingClassInvoices.some(
        (inv) => inv.paidAmount.gt(0) || inv.allocations.length > 0,
      );
      if (hasPaid) {
        return existingClassInvoices[0];
      }

      const netPayable = Decimal.max(0, config.amount.sub(discountAmount));
      const firstInv = existingClassInvoices[0];
      if (
        existingClassInvoices.length === 1 &&
        firstInv.courseFeeConfigId === config.id &&
        firstInv.totalAmount.eq(config.amount) &&
        firstInv.balanceAmount.eq(netPayable)
      ) {
        return firstInv;
      }

      // Remove duplicate or outdated unpaid invoices for this Standard before creating the single consolidated Standard invoice
      for (const oldInv of existingClassInvoices) {
        await this.prisma.feeAdjustment.deleteMany({ where: { invoiceId: oldInv.id } });
        await this.prisma.feeInvoiceLine.deleteMany({ where: { invoiceId: oldInv.id } });
        await this.prisma.feeInvoice.delete({ where: { id: oldInv.id } });
      }
    }

    const dueDate = getMonthlyDueDate(effectiveBillingPeriod);

    const scopeSuffix =
      enrolledSubjectNames.length > 0
        ? ` (${enrolledSubjectNames.join(', ')})`
        : ' (All Subjects)';
    const description = `${primaryEn.batch.class.name} - ${primaryEn.batch.name}${scopeSuffix} [${effectiveBillingPeriod}]`;

    return this.createCourseInvoice(
      {
        studentId,
        enrollmentId: primaryEn.id,
        classId,
        batchId: primaryEn.batchId,
        subjectId: subjectIds.length === 1 ? subjectIds[0] : null,
        courseFeeConfigId: config.id,
        billingPeriod: effectiveBillingPeriod,
        totalAmount: config.amount.toNumber(),
        discountAmount,
        dueDate: dueDate.toISOString().split('T')[0],
        description,
      },
      actorId,
    );
  }

  // ==========================================
  // 3. FEE ADJUSTMENTS & DISCOUNTS
  // ==========================================

  async applyFeeAdjustment(dto: ApplyFeeAdjustmentDto, actorId: string) {
    const invoice = await this.prisma.feeInvoice.findUnique({
      where: { id: dto.invoiceId },
    });

    if (!invoice) {
      throw new NotFoundException(`Invoice ${dto.invoiceId} not found`);
    }

    if (invoice.status === InvoiceStatus.CANCELLED) {
      throw new BadRequestException('Cannot apply an adjustment to a cancelled invoice');
    }

    const adjAmount = new Decimal(dto.amount);
    if (adjAmount.lte(0)) {
      throw new BadRequestException('Adjustment amount must be positive');
    }

    if (adjAmount.gt(invoice.balanceAmount)) {
      throw new BadRequestException(
        `Adjustment amount (${adjAmount.toString()}) cannot exceed the outstanding balance (${invoice.balanceAmount.toString()})`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const adjustment = await tx.feeAdjustment.create({
        data: {
          invoiceId: dto.invoiceId,
          type: dto.type,
          amount: adjAmount,
          reason: dto.reason.trim(),
          authorizedById: actorId,
        },
        include: {
          authorizedBy: {
            select: { firstName: true, lastName: true, email: true },
          },
        },
      });

      const newTotal = invoice.totalAmount.sub(adjAmount);
      const newBalance = invoice.balanceAmount.sub(adjAmount);
      const newDiscount = invoice.discountAmount.add(adjAmount);
      const newStatus = newBalance.lte(0) ? InvoiceStatus.PAID : invoice.status;

      const updatedInvoice = await tx.feeInvoice.update({
        where: { id: invoice.id },
        data: {
          totalAmount: newTotal,
          balanceAmount: newBalance,
          discountAmount: newDiscount,
          status: newStatus,
        },
        include: {
          lines: true,
          adjustments: true,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId,
          action: 'FEE_ADJUSTMENT_APPLIED',
          entityType: 'FeeAdjustment',
          entityId: adjustment.id,
          details: {
            invoiceNumber: invoice.invoiceNumber,
            type: dto.type,
            amount: adjAmount.toString(),
            reason: dto.reason,
            newBalance: newBalance.toString(),
          },
        },
      });

      return {
        adjustment,
        updatedInvoice,
      };
    });
  }

  // ==========================================
  // 4. PAYMENTS & ALLOCATIONS
  // ==========================================

  async getPayments(query: { studentId?: string; status?: PaymentStatus; billingCycle?: string }) {
    const where: any = {};
    if (query.studentId) where.studentId = query.studentId;
    if (query.status) where.status = query.status;

    const parsedCycle = parseBillingCycle(query.billingCycle);

    const payments = await this.prisma.payment.findMany({
      where,
      orderBy: { paidAt: 'desc' },
      include: {
        student: true,
        recordedBy: {
          select: { firstName: true, lastName: true, email: true },
        },
        allocations: {
          include: {
            invoice: {
              include: {
                class: true,
                subject: true,
                batch: true,
              },
            },
          },
        },
      },
    });

    if (parsedCycle) {
      return payments.filter((p) => isPaymentInBillingCycle(p, parsedCycle));
    }

    return payments;
  }

  async getPaymentById(id: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      include: {
        student: true,
        recordedBy: {
          select: { firstName: true, lastName: true, email: true },
        },
        allocations: {
          include: {
            invoice: {
              include: {
                lines: true,
                class: true,
                subject: true,
                batch: true,
              },
            },
          },
        },
      },
    });

    if (!payment) {
      throw new NotFoundException(`Payment with ID ${id} not found`);
    }

    return payment;
  }

  async recordPayment(dto: RecordPaymentDto, actorId: string) {
    const amountDecimal = new Decimal(dto.amount || 0);
    const advanceDecimal = new Decimal(dto.advanceAmount || 0);
    const totalSettlementAmount = amountDecimal.add(advanceDecimal);

    if (amountDecimal.lt(0) || advanceDecimal.lt(0) || totalSettlementAmount.lte(0)) {
      throw new BadRequestException(
        'Total collection amount (payment + advance applied) must be greater than zero',
      );
    }

    const student = await this.prisma.student.findUnique({
      where: { id: dto.studentId },
    });

    if (!student) {
      throw new NotFoundException(`Student ${dto.studentId} not found`);
    }

    // 1. Idempotency check: if idempotencyKey supplied, return existing payment
    if (dto.idempotencyKey) {
      const existingPayment = await this.prisma.payment.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
        include: {
          student: true,
          recordedBy: {
            select: { firstName: true, lastName: true, email: true },
          },
          allocations: {
            include: {
              invoice: {
                include: { class: true, batch: true },
              },
            },
          },
        },
      });

      if (existingPayment) {
        this.logger.log(`Idempotent retry detected for payment key: ${dto.idempotencyKey}`);
        return {
          payment: existingPayment,
          receiptNumber: existingPayment.receiptNumber,
          isDuplicateRetry: true,
          allocatedAmount: existingPayment.amount.toString(),
          unallocatedAmount: '0',
        };
      }
    }

    return this.prisma.$transaction(async (tx) => {
      // Lock student wallet row & verify advance balance when reusing advance wallet
      let advancePools: Array<{ id: string; receiptNumber: string; available: Decimal }> = [];
      let totalAvailableAdvance = new Decimal(0);

      if (advanceDecimal.gt(0)) {
        if (typeof (tx as any).$queryRawUnsafe === 'function') {
          await (tx as any).$queryRawUnsafe('SELECT id FROM students WHERE id = $1 FOR UPDATE', dto.studentId);
        }
        const studentAdvances: any[] = (tx as any).studentAdvance?.findMany
          ? await (tx as any).studentAdvance.findMany({
              where: { studentId: dto.studentId },
              include: { allocations: true },
              orderBy: { paymentDate: 'asc' },
            })
          : [];
        advancePools = studentAdvances.map((adv: any) => {
          const advTotal = new Decimal(adv.amount || 0);
          const advUsed = (adv.allocations || []).reduce(
            (sum: Decimal, al: any) => sum.add(new Decimal(al.allocatedAmount || 0)),
            new Decimal(0),
          );
          return {
            id: adv.id,
            receiptNumber: adv.receiptNumber,
            available: Decimal.max(0, advTotal.sub(advUsed)),
          };
        });
        totalAvailableAdvance = advancePools.reduce(
          (sum: Decimal, p) => sum.add(p.available),
          new Decimal(0),
        );
        if (advanceDecimal.gt(totalAvailableAdvance)) {
          throw new BadRequestException(
            `Requested advance amount (₹${advanceDecimal.toFixed(2)}) exceeds student's available advance balance (₹${totalAvailableAdvance.toFixed(2)})`,
          );
        }
      }

      // Check instant fee discount if provided
      const discountToApply = dto.discountAmount ? new Decimal(dto.discountAmount) : new Decimal(0);
      const cycleNoteMatch = dto.notes ? dto.notes.match(/\[Cycle:\s*([^\]]+)\]/i) : null;
      const requestedCycleLabel = cycleNoteMatch ? cycleNoteMatch[1].trim() : null;
      const requestedCycleKeys = requestedCycleLabel
        ? resolveCyclePeriodKeys(requestedCycleLabel)
        : null;
      const requestedParsedCycle = requestedCycleKeys?.parsedCycle ?? null;

      if (discountToApply.gt(0)) {
        if (!dto.discountReason || !dto.discountReason.trim()) {
          throw new BadRequestException('Discount reason is mandatory when a discount amount is applied');
        }
      }

      // 2. Validate explicit multi-course allocations if provided
      if (dto.allocations && dto.allocations.length > 0) {
        // Auto-materialize any rule-placeholder allocations into real invoices
        for (const allocItem of dto.allocations) {
          if (allocItem.invoiceId && allocItem.invoiceId.startsWith('rule-')) {
            const activeEnrollments = await tx.studentBatchEnrollment.findMany({
              where: { studentId: dto.studentId, isActive: true },
              include: {
                batch: { include: { class: true } },
                subject: true,
              },
            });

            const parts = allocItem.invoiceId.split('-');
            const targetEnrollmentId = parts.length >= 3 ? parts.slice(2).join('-') : null;
            const targetEnrollment = activeEnrollments.find((e) => e.id === targetEnrollmentId) || activeEnrollments[0];

            if (targetEnrollment) {
              const classId = targetEnrollment.batch.class.id;
              if (requestedParsedCycle) {
                const cycleExistingInvs = await tx.feeInvoice.findMany({
                  where: {
                    studentId: dto.studentId,
                    classId,
                    status: { not: InvoiceStatus.CANCELLED },
                  },
                  include: {
                    lines: true,
                    allocations: { where: { isReversed: false }, include: { payment: true } },
                  },
                });
                const matchingCycleInvs = cycleExistingInvs.filter((inv) =>
                  isInvoiceInBillingCycle(inv, requestedParsedCycle),
                );
                const openMatch = matchingCycleInvs.find((inv) =>
                  ([InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] as InvoiceStatus[]).includes(inv.status),
                );
                if (openMatch) {
                  allocItem.invoiceId = openMatch.id;
                  continue;
                }
                const paidMatch = matchingCycleInvs.find((inv) => inv.status === InvoiceStatus.PAID);
                if (paidMatch) {
                  throw new BadRequestException(
                    `Fees for ${requestedCycleKeys?.cycleLabel || requestedCycleLabel} (${targetEnrollment.batch.class.name}) are already PAID. Please select another Billing Cycle.`,
                  );
                }
              }
              const classEnrollments = activeEnrollments.filter((e) => e.batch.class.id === classId);
              const subjectIds = classEnrollments.map((e) => e.subjectId).filter(Boolean) as string[];

              const config = await this.resolveFeeForEnrollment({
                classId,
                batchId: targetEnrollment.batchId,
                subjectId: subjectIds.length === 1 ? subjectIds[0] : undefined,
                academicYearId: targetEnrollment.batch.class.academicYearId,
                enrolledSubjectCount: subjectIds.length,
              });

              if (config) {
                let discountAmount = 0;
                if (Array.isArray(config.allowedDiscounts)) {
                  const bundleDisc = (config.allowedDiscounts as any[]).find(
                    (d: any) =>
                      d.type === 'ALL_SUBJECTS_BUNDLE' ||
                      d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
                      d.type === 'BUNDLE_OFFER' ||
                      d.name?.includes('Discount') ||
                      d.name?.includes('Offer') ||
                      Number(d.amount) > 0,
                  );
                  if (bundleDisc?.amount) {
                    discountAmount = Number(bundleDisc.amount) || 0;
                  }
                }

                const invoiceNumber = await this.generateNextInvoiceNumber(tx);
                const cycleMatch = dto.notes ? dto.notes.match(/\[Cycle:\s*([^\]]+)\]/i) : null;
                const targetCycle = cycleMatch ? cycleMatch[1].trim() : null;
                const dueDate = getMonthlyDueDate(targetCycle);
                const effectiveBillingPeriod = targetCycle || config.billingPeriod || 'MONTHLY';

                const subNames = classEnrollments.map((e) => e.subject?.name).filter(Boolean).join(', ');
                const scopeDesc = subNames ? ` (${subNames})` : ' (All Subjects)';
                const description = `${targetEnrollment.batch.class.name} - ${targetEnrollment.batch.name}${scopeDesc} [${effectiveBillingPeriod}]`;

                const totalAmount = config.amount;
                const discount = new Decimal(discountAmount);
                const netPayable = Decimal.max(0, totalAmount.sub(discount));

                const createdInv = await tx.feeInvoice.create({
                  data: {
                    invoiceNumber,
                    studentId: dto.studentId,
                    enrollmentId: targetEnrollment.id,
                    classId,
                    batchId: targetEnrollment.batchId,
                    subjectId: subjectIds.length === 1 ? subjectIds[0] : null,
                    courseFeeConfigId: config.id,
                    billingPeriod: effectiveBillingPeriod,
                    totalAmount,
                    discountAmount: discount,
                    paidAmount: new Decimal(0),
                    balanceAmount: netPayable,
                    status: InvoiceStatus.UNPAID,
                    dueDate,
                    configurationSnapshot: {
                      billingCycle: targetCycle,
                      configSnapshot: config,
                    },
                    lines: {
                      create: [
                        {
                          description,
                          amount: totalAmount,
                          classId,
                          subjectId: subjectIds.length === 1 ? subjectIds[0] : null,
                        },
                      ],
                    },
                  },
                });

                allocItem.invoiceId = createdInv.id;
              }
            }
          }
        }

        const totalAllocated = dto.allocations.reduce(
          (sum, a) => sum.add(new Decimal(a.amount)),
          new Decimal(0),
        );

        if (!totalAllocated.equals(totalSettlementAmount)) {
          throw new BadRequestException(
            `Sum of course fee allocations (${totalAllocated.toString()}) must exactly equal total settled amount (${totalSettlementAmount.toString()})`,
          );
        }

        for (const allocItem of dto.allocations) {
          const inv = await tx.feeInvoice.findUnique({
            where: { id: allocItem.invoiceId },
            include: {
              lines: true,
              allocations: { where: { isReversed: false }, include: { payment: true } },
            },
          });

          if (!inv) {
            throw new NotFoundException(`Invoice ${allocItem.invoiceId} not found`);
          }

          if (inv.studentId !== dto.studentId) {
            throw new BadRequestException(
              `Invoice ${inv.invoiceNumber} does not belong to student ${dto.studentId}`,
            );
          }

          if (
            requestedCycleKeys?.parsedCycle &&
            !isInvoiceInBillingCycle(inv, requestedCycleKeys.parsedCycle)
          ) {
            throw new BadRequestException(
              `Invoice ${inv.invoiceNumber} (${inv.billingPeriod}) does not match selected billing cycle "${requestedCycleKeys.cycleLabel}". Please reload and select the matching month.`,
            );
          }

          if (!([InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] as InvoiceStatus[]).includes(inv.status)) {
            throw new BadRequestException(
              `Invoice ${inv.invoiceNumber} is already ${inv.status} and cannot receive further payments`,
            );
          }

          if (new Decimal(allocItem.amount).gt(inv.balanceAmount)) {
            throw new BadRequestException(
              `Allocated amount (${allocItem.amount}) exceeds outstanding balance (${inv.balanceAmount.toString()}) for invoice ${inv.invoiceNumber}`,
            );
          }
        }
      }

      let paymentNotes = dto.notes;
      if (advanceDecimal.gt(0)) {
        const advTag = `[Advance Applied: ₹${advanceDecimal.toString()}]`;
        paymentNotes = paymentNotes ? `${advTag} ${paymentNotes}` : advTag;
      }
      if (discountToApply.gt(0)) {
        const discountTag = `[Discount Applied: ₹${discountToApply.toString()} (Reason: ${dto.discountReason!.trim()})]`;
        paymentNotes = paymentNotes ? `${discountTag} ${paymentNotes}` : discountTag;
      }

      // 3. Create Payment record only when fresh Cash/UPI/Bank/Cheque amount > 0
      let receiptNumber: string | null = null;
      let payment: any = null;
      if (amountDecimal.gt(0)) {
        receiptNumber = await this.generateNextReceiptNumber(tx);
        payment = await tx.payment.create({
          data: {
            receiptNumber,
            idempotencyKey: dto.idempotencyKey || null,
            studentId: dto.studentId,
            amount: amountDecimal,
            paymentMethod: dto.paymentMethod,
            status: PaymentStatus.COMPLETED,
            reference: dto.reference,
            notes: paymentNotes,
            recordedById: actorId,
          },
        });
      }

      const allocatedRecords: any[] = [];
      const allocatedAdvanceRecords: Array<{
        advanceId: string;
        invoiceId: string;
        allocatedAmount: Decimal;
      }> = [];
      let remainingCashToAllocate = new Decimal(amountDecimal);
      let remainingAdvanceToAllocate = new Decimal(advanceDecimal);
      let remainingTotalToAllocate = new Decimal(totalSettlementAmount);
      let totalAdvanceApplied = new Decimal(0);

      const consumeAdvanceForInvoice = async (invId: string, capAmount: Decimal): Promise<Decimal> => {
        let target = Decimal.min(remainingAdvanceToAllocate, capAmount);
        let applied = new Decimal(0);
        if (target.lte(0)) return applied;

        for (const pool of advancePools) {
          if (target.lte(0)) break;
          if (pool.available.lte(0)) continue;
          const chunk = Decimal.min(target, pool.available);
          if (chunk.gt(0) && (tx as any).studentAdvanceAllocation?.create) {
            await (tx as any).studentAdvanceAllocation.create({
              data: {
                advanceId: pool.id,
                invoiceId: invId,
                allocatedAmount: chunk,
                allocatedById: actorId,
                notes: dto.notes
                  ? `Fee collection advance reuse • ${dto.notes}`
                  : 'Fee collection advance reuse',
              },
            });
            pool.available = pool.available.sub(chunk);
            applied = applied.add(chunk);
            target = target.sub(chunk);
            remainingAdvanceToAllocate = remainingAdvanceToAllocate.sub(chunk);
            totalAdvanceApplied = totalAdvanceApplied.add(chunk);
            allocatedAdvanceRecords.push({
              advanceId: pool.id,
              invoiceId: invId,
              allocatedAmount: chunk,
            });
          }
        }
        return applied;
      };

      // Branch A: Explicit multi-course allocations
      if (dto.allocations && dto.allocations.length > 0) {
        if (discountToApply.gt(0)) {
          const targetInvId = dto.invoiceId || dto.allocations[0].invoiceId;
          const invToDiscount = await tx.feeInvoice.findUnique({ where: { id: targetInvId } });
          if (invToDiscount) {
            const actualDiscount = Decimal.min(discountToApply, invToDiscount.balanceAmount);
            if (actualDiscount.gt(0)) {
              await tx.feeAdjustment.create({
                data: {
                  invoiceId: invToDiscount.id,
                  type: FeeAdjustmentType.DISCOUNT,
                  amount: actualDiscount,
                  reason: dto.discountReason!.trim(),
                  authorizedById: actorId,
                },
              });

              await tx.feeInvoice.update({
                where: { id: invToDiscount.id },
                data: {
                  totalAmount: invToDiscount.totalAmount.sub(actualDiscount),
                  balanceAmount: invToDiscount.balanceAmount.sub(actualDiscount),
                  discountAmount: invToDiscount.discountAmount.add(actualDiscount),
                },
              });
            }
          }
        }

        for (const allocItem of dto.allocations) {
          const inv = await tx.feeInvoice.findUniqueOrThrow({
            where: { id: allocItem.invoiceId },
          });
          const allocCap = Decimal.min(new Decimal(allocItem.amount), inv.balanceAmount);
          if (allocCap.lte(0)) continue;

          const advApplied = await consumeAdvanceForInvoice(inv.id, allocCap);
          const cashCap = Decimal.max(0, allocCap.sub(advApplied));
          const cashApplied =
            payment && remainingCashToAllocate.gt(0)
              ? Decimal.min(remainingCashToAllocate, cashCap)
              : new Decimal(0);

          if (cashApplied.gt(0)) {
            const allocation = await tx.paymentAllocation.create({
              data: {
                paymentId: payment.id,
                invoiceId: inv.id,
                allocatedAmount: cashApplied,
              },
            });
            allocatedRecords.push(allocation);
            remainingCashToAllocate = remainingCashToAllocate.sub(cashApplied);
          }

          const totalAppliedToInv = advApplied.add(cashApplied);
          if (totalAppliedToInv.gt(0)) {
            const newPaid = inv.paidAmount.add(totalAppliedToInv);
            const newBalance = Decimal.max(0, inv.balanceAmount.sub(totalAppliedToInv));
            const newStatus = newBalance.lte(0) ? InvoiceStatus.PAID : InvoiceStatus.PARTIAL;

            await tx.feeInvoice.update({
              where: { id: inv.id },
              data: {
                paidAmount: newPaid,
                balanceAmount: newBalance,
                status: newStatus,
              },
            });

            remainingTotalToAllocate = remainingTotalToAllocate.sub(totalAppliedToInv);
          }
        }
      }
      // Branch B: Single targeted invoice or FIFO fallback
      else {
        let targetInvoice: any = null;
        if (dto.invoiceId && !dto.invoiceId.startsWith('rule-')) {
          targetInvoice = await tx.feeInvoice.findFirst({
            where: {
              id: dto.invoiceId,
              studentId: dto.studentId,
              status: { in: [InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] },
            },
            include: {
              lines: true,
              allocations: { where: { isReversed: false }, include: { payment: true } },
            },
          });
          if (
            targetInvoice &&
            requestedCycleKeys?.parsedCycle &&
            !isInvoiceInBillingCycle(targetInvoice, requestedCycleKeys.parsedCycle)
          ) {
            throw new BadRequestException(
              `Selected invoice ${targetInvoice.invoiceNumber} (${targetInvoice.billingPeriod}) does not belong to billing cycle "${requestedCycleKeys.cycleLabel}". Please reload and verify the month.`,
            );
          }
        }

        const allOpenInvoices = await tx.feeInvoice.findMany({
          where: {
            studentId: dto.studentId,
            status: { in: [InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] },
            ...(dto.invoiceId ? { id: { not: dto.invoiceId } } : {}),
          },
          include: {
            enrollment: { select: { id: true, isActive: true } },
            lines: true,
            allocations: { where: { isReversed: false }, include: { payment: true } },
            ...( (tx as any).studentAdvanceAllocation ? { advanceAllocations: { select: { id: true } } } : {}),
          },
          orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
        });

        const allStudentEnrollments = await tx.studentBatchEnrollment.findMany({
          where: { studentId: dto.studentId },
          include: {
            batch: { include: { class: true } },
            subject: true,
          },
        });
        const activeEnrollments = allStudentEnrollments.filter((e: any) => e.isActive);
        const activeClassIdSet = new Set<string>(
          activeEnrollments.map((e: any) => e.batch?.class?.id).filter(Boolean),
        );
        const inactiveClassIdSet = new Set<string>(
          allStudentEnrollments.filter((e: any) => !e.isActive).map((e: any) => e.batch?.class?.id).filter(Boolean),
        );

        const openInvoices = (requestedParsedCycle
          ? allOpenInvoices.filter((inv) =>
              isInvoiceInBillingCycle(inv, requestedParsedCycle),
            )
          : allOpenInvoices
        ).filter((inv) => !isStaleHistoricalUnpaidInvoice(inv, activeClassIdSet, inactiveClassIdSet));

        let queue = targetInvoice ? [targetInvoice, ...openInvoices] : openInvoices;

        // Deduplicate unpaid invoices by Standard (classId) and ensure unpaid invoice amounts match the Standard Fee Rule
        const enrolledClassesMap = new Map<string, typeof activeEnrollments>();
        for (const en of activeEnrollments) {
          const list = enrolledClassesMap.get(en.batch.class.id) || [];
          list.push(en);
          enrolledClassesMap.set(en.batch.class.id, list);
        }

        const syncedQueue: typeof queue = [];
        const seenClassesInQueue = new Set<string>();
        for (const inv of queue) {
          if (inv.paidAmount.gt(0) || !inv.classId) {
            syncedQueue.push(inv);
            if (inv.classId) seenClassesInQueue.add(inv.classId);
            continue;
          }
          if (seenClassesInQueue.has(inv.classId)) {
            // Remove duplicate unpaid per-subject invoice for the same Standard
            await tx.feeAdjustment.deleteMany({ where: { invoiceId: inv.id } });
            await tx.feeInvoiceLine.deleteMany({ where: { invoiceId: inv.id } });
            await tx.feeInvoice.delete({ where: { id: inv.id } });
            continue;
          }
          seenClassesInQueue.add(inv.classId);

          // Sync unpaid invoice amount with the configured Standard Fee Rule if needed
          const classEnrollments = enrolledClassesMap.get(inv.classId) || [];
          const primaryEn = classEnrollments[0];
          const subjectIds = Array.from(
            new Set(classEnrollments.map((e) => e.subjectId).filter(Boolean) as string[]),
          );
          const ruleConfig = await this.resolveFeeForEnrollment({
            classId: inv.classId,
            batchId: inv.batchId || primaryEn?.batchId,
            subjectId: subjectIds.length === 1 ? subjectIds[0] : undefined,
            academicYearId: primaryEn?.batch?.class?.academicYearId,
            enrolledSubjectCount: subjectIds.length,
          });
          if (ruleConfig) {
            let ruleDisc = 0;
            if (Array.isArray(ruleConfig.allowedDiscounts)) {
              const bundleDisc = (ruleConfig.allowedDiscounts as any[]).find(
                (d: any) =>
                  d &&
                  (d.type === 'ALL_SUBJECTS_BUNDLE' ||
                    d.type === 'TWO_SUBJECTS_BUNDLE' ||
                    d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
                    d.type === 'SINGLE_SUBJECT' ||
                    d.type === 'BUNDLE_OFFER' ||
                    d.name?.includes('Discount') ||
                    d.name?.includes('Offer') ||
                    Number(d.amount) > 0),
              );
              if (bundleDisc?.amount) {
                ruleDisc = Number(bundleDisc.amount) || 0;
              }
            }
            const expectedTotal = ruleConfig.amount;
            const expectedDiscount = new Decimal(ruleDisc);
            const expectedBalance = Decimal.max(0, expectedTotal.sub(expectedDiscount));
            if (!inv.totalAmount.eq(expectedTotal) || !inv.balanceAmount.eq(expectedBalance)) {
              const updatedInv = await tx.feeInvoice.update({
                where: { id: inv.id },
                data: {
                  courseFeeConfigId: ruleConfig.id,
                  billingPeriod:
                    requestedCycleKeys?.cycleLabel ||
                    (inv.billingPeriod && inv.billingPeriod.toUpperCase() !== 'MONTHLY'
                      ? inv.billingPeriod
                      : ruleConfig.billingPeriod) ||
                    inv.billingPeriod,
                  totalAmount: expectedTotal,
                  discountAmount: expectedDiscount,
                  balanceAmount: expectedBalance,
                  subjectId: subjectIds.length === 1 ? subjectIds[0] : null,
                },
              });
              syncedQueue.push(updatedInv);
              continue;
            }
          }
          syncedQueue.push(inv);
        }
        queue = syncedQueue;

        // If no pre-created invoice exists or a rule placeholder was targeted, resolve fee rules on the payment!
        let alreadyPaidForCycleCount = 0;
        if (queue.length === 0 || (dto.invoiceId && dto.invoiceId.startsWith('rule-'))) {
          for (const [classId, enrollments] of enrolledClassesMap.entries()) {
            if (remainingTotalToAllocate.lte(0)) break;

            // Don't recreate invoice if one already exists for this class in the selected billing cycle
            let hasExisting = queue.some((inv) => inv.classId === classId);
            if (!hasExisting) {
              const classInvoices = await tx.feeInvoice.findMany({
                where: {
                  studentId: dto.studentId,
                  classId,
                  status: { not: InvoiceStatus.CANCELLED },
                },
                include: {
                  lines: true,
                  allocations: { where: { isReversed: false }, include: { payment: true } },
                },
              });
              const matchingCycleInvs = requestedParsedCycle
                ? classInvoices.filter((inv) =>
                    isInvoiceInBillingCycle(inv, requestedParsedCycle),
                  )
                : classInvoices;

              hasExisting = matchingCycleInvs.some((inv) =>
                ([InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] as InvoiceStatus[]).includes(inv.status),
              );
              if (!hasExisting && requestedCycleKeys?.parsedCycle) {
                const alreadyPaidInCycle = matchingCycleInvs.some(
                  (inv) => inv.status === InvoiceStatus.PAID,
                );
                if (alreadyPaidInCycle) {
                  alreadyPaidForCycleCount += 1;
                  hasExisting = true;
                }
              }
            }
            if (hasExisting) continue;

            const primaryEn = enrollments[0];
            const subjectIds = enrollments.map((e) => e.subjectId).filter(Boolean) as string[];

            const config = await this.resolveFeeForEnrollment({
              classId,
              batchId: primaryEn.batchId,
              subjectId: subjectIds.length === 1 ? subjectIds[0] : undefined,
              academicYearId: primaryEn.batch.class.academicYearId,
              enrolledSubjectCount: subjectIds.length,
            });

            if (config) {
              let discountAmount = 0;
              if (Array.isArray(config.allowedDiscounts)) {
                const bundleDisc = (config.allowedDiscounts as any[]).find(
                  (d: any) =>
                    d.type === 'ALL_SUBJECTS_BUNDLE' ||
                    d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
                    d.type === 'BUNDLE_OFFER' ||
                    d.name?.includes('Discount') ||
                    d.name?.includes('Offer') ||
                    Number(d.amount) > 0,
                );
                if (bundleDisc?.amount) {
                  discountAmount = Number(bundleDisc.amount) || 0;
                }
              }

              const invoiceNumber = await this.generateNextInvoiceNumber(tx);
              const cycleMatch = dto.notes ? dto.notes.match(/\[Cycle:\s*([^\]]+)\]/i) : null;
              const targetCycle = cycleMatch ? cycleMatch[1].trim() : null;
              const dueDate = getMonthlyDueDate(targetCycle);
              const effectiveBillingPeriod = targetCycle || config.billingPeriod || 'MONTHLY';

              const subNames = enrollments.map((e) => e.subject?.name).filter(Boolean).join(', ');
              const scopeDesc = subNames ? ` (${subNames})` : ' (All Subjects)';
              const description = `${primaryEn.batch.class.name} - ${primaryEn.batch.name}${scopeDesc} [${effectiveBillingPeriod}]`;

              const totalAmount = config.amount;
              const discount = new Decimal(discountAmount);
              const netPayable = Decimal.max(0, totalAmount.sub(discount));

              const newInv = await tx.feeInvoice.create({
                data: {
                  invoiceNumber,
                  studentId: dto.studentId,
                  enrollmentId: primaryEn.id,
                  classId,
                  batchId: primaryEn.batchId,
                  subjectId: subjectIds.length === 1 ? subjectIds[0] : null,
                  courseFeeConfigId: config.id,
                  billingPeriod: effectiveBillingPeriod,
                  totalAmount,
                  discountAmount: discount,
                  paidAmount: new Decimal(0),
                  balanceAmount: netPayable,
                  status: InvoiceStatus.UNPAID,
                  dueDate,
                  configurationSnapshot: {
                    billingCycle: targetCycle,
                    configSnapshot: config,
                  },
                  lines: {
                    create: [
                      {
                        description,
                        amount: totalAmount,
                        classId,
                        subjectId: subjectIds.length === 1 ? subjectIds[0] : null,
                      },
                    ],
                  },
                },
                include: { class: true, batch: true, subject: true },
              });

              queue = [newInv, ...queue];
            }
          }
        }

        // If discount requested in single/FIFO mode, apply it to the primary targeted invoice
        if (discountToApply.gt(0) && queue.length > 0) {
          const invToDiscount = queue[0];
          const actualDiscount = Decimal.min(discountToApply, invToDiscount.balanceAmount);
          if (actualDiscount.gt(0)) {
            await tx.feeAdjustment.create({
              data: {
                invoiceId: invToDiscount.id,
                type: FeeAdjustmentType.DISCOUNT,
                amount: actualDiscount,
                reason: dto.discountReason!.trim(),
                authorizedById: actorId,
              },
            });

            const newTotal = invToDiscount.totalAmount.sub(actualDiscount);
            const newBal = invToDiscount.balanceAmount.sub(actualDiscount);
            const newDisc = invToDiscount.discountAmount.add(actualDiscount);
            const newStatus = newBal.lte(0) ? InvoiceStatus.PAID : invToDiscount.status;

            await tx.feeInvoice.update({
              where: { id: invToDiscount.id },
              data: {
                totalAmount: newTotal,
                balanceAmount: newBal,
                discountAmount: newDisc,
                status: newStatus,
              },
            });

            invToDiscount.totalAmount = newTotal;
            invToDiscount.balanceAmount = newBal;
            invToDiscount.discountAmount = newDisc;
            invToDiscount.status = newStatus;
          }
        }

        for (const inv of queue) {
          if (remainingTotalToAllocate.lte(0)) break;

          const invCap = Decimal.min(remainingTotalToAllocate, inv.balanceAmount);
          if (invCap.lte(0)) continue;

          const advApplied = await consumeAdvanceForInvoice(inv.id, invCap);
          const cashCap = Decimal.max(0, invCap.sub(advApplied));
          const cashApplied =
            payment && remainingCashToAllocate.gt(0)
              ? Decimal.min(remainingCashToAllocate, cashCap)
              : new Decimal(0);

          if (cashApplied.gt(0)) {
            const allocation = await tx.paymentAllocation.create({
              data: {
                paymentId: payment.id,
                invoiceId: inv.id,
                allocatedAmount: cashApplied,
              },
            });
            allocatedRecords.push(allocation);
            remainingCashToAllocate = remainingCashToAllocate.sub(cashApplied);
          }

          const totalAppliedToInv = advApplied.add(cashApplied);
          if (totalAppliedToInv.gt(0)) {
            const newPaid = inv.paidAmount.add(totalAppliedToInv);
            const newBalance = Decimal.max(0, inv.balanceAmount.sub(totalAppliedToInv));
            const newStatus = newBalance.lte(0) ? InvoiceStatus.PAID : InvoiceStatus.PARTIAL;

            await tx.feeInvoice.update({
              where: { id: inv.id },
              data: {
                paidAmount: newPaid,
                balanceAmount: newBalance,
                status: newStatus,
              },
            });

            remainingTotalToAllocate = remainingTotalToAllocate.sub(totalAppliedToInv);
          }
        }

        if (
          queue.length === 0 &&
          alreadyPaidForCycleCount > 0 &&
          requestedCycleKeys?.parsedCycle
        ) {
          throw new BadRequestException(
            `Fees for ${requestedCycleKeys.cycleLabel} are already fully PAID for this student. Please select another Billing Cycle.`,
          );
        }
      }

      // 4. Record audit logs
      if (payment) {
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'PAYMENT_RECORDED',
            entityType: 'Payment',
            entityId: payment.id,
            details: {
              receiptNumber,
              amount: dto.amount,
              advanceApplied: totalAdvanceApplied.toNumber(),
              totalSettled: totalSettlementAmount.toNumber(),
              studentCode: student.studentCode,
              allocationsCount: allocatedRecords.length,
              unallocatedAmount: remainingCashToAllocate.toString(),
              explicitAllocations: !!dto.allocations?.length,
            },
          },
        });
      }

      if (totalAdvanceApplied.gt(0)) {
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'ADVANCE_FEE_APPLIED',
            entityType: 'StudentAdvance',
            entityId: allocatedAdvanceRecords[0]?.advanceId || dto.studentId,
            details: {
              studentId: dto.studentId,
              studentCode: student.studentCode,
              advanceApplied: totalAdvanceApplied.toNumber(),
              cashCollected: amountDecimal.toNumber(),
              totalSettled: totalSettlementAmount.toNumber(),
              allocations: allocatedAdvanceRecords.map((a) => ({
                advanceId: a.advanceId,
                invoiceId: a.invoiceId,
                amount: a.allocatedAmount.toNumber(),
              })),
            },
          },
        });
      }

      // 5. Calculate faculty revenue pool & auditable salary ledger (strictly scoped to selected payPeriod)
      if (payment) {
        await this.salaryService.calculatePaymentSalaryRevenue(payment.id, tx);
      }

      const resolveInvoicePayPeriod = async (invId: string, fallback: string) => {
        if (requestedCycleKeys?.payPeriod) return requestedCycleKeys.payPeriod;
        if (!invId) return fallback;
        const allocInv = await tx.feeInvoice.findUnique({
          where: { id: invId },
          select: { billingPeriod: true, configurationSnapshot: true },
        });
        const invCycleRaw =
          (allocInv?.configurationSnapshot && typeof allocInv.configurationSnapshot === 'object'
            ? (allocInv.configurationSnapshot as any).billingCycle
            : null) || allocInv?.billingPeriod;
        const invKeys = invCycleRaw ? resolveCyclePeriodKeys(invCycleRaw) : null;
        return invKeys?.payPeriod || fallback;
      };

      const baseDate = payment?.paidAt ? new Date(payment.paidAt) : new Date();
      const fallbackPaidAtPeriod = `${baseDate.getFullYear()}-${String(baseDate.getMonth() + 1).padStart(2, '0')}`;

      for (const alloc of allocatedRecords) {
        const allocPayPeriod = await resolveInvoicePayPeriod(alloc.invoiceId, fallbackPaidAtPeriod);
        await this.salaryService.accrueForPayment(
          {
            paymentId: payment.id,
            studentId: student.id,
            allocatedAmount: alloc.allocatedAmount,
            invoiceId: alloc.invoiceId,
            payPeriod: allocPayPeriod,
          },
          tx,
        );
      }

      for (const advAlloc of allocatedAdvanceRecords) {
        const allocPayPeriod = await resolveInvoicePayPeriod(advAlloc.invoiceId, fallbackPaidAtPeriod);
        await this.salaryService.accrueForPayment(
          {
            paymentId: advAlloc.advanceId,
            studentId: student.id,
            allocatedAmount: advAlloc.allocatedAmount,
            invoiceId: advAlloc.invoiceId,
            payPeriod: allocPayPeriod,
          },
          tx,
        );
      }

      const remainingAdvanceBalance = advanceDecimal.gt(0)
        ? Decimal.max(0, totalAvailableAdvance.sub(totalAdvanceApplied)).toNumber()
        : undefined;

      return {
        payment,
        receiptNumber:
          receiptNumber ||
          (allocatedAdvanceRecords.length > 0
            ? `ADV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`
            : null),
        allocatedAmount: totalSettlementAmount.sub(remainingTotalToAllocate).toString(),
        unallocatedAmount: remainingTotalToAllocate.toString(),
        amountCollected: amountDecimal.toNumber(),
        advanceUsed: totalAdvanceApplied.toNumber(),
        remainingAdvanceBalance,
      };
    });
  }

  async reversePayment(paymentId: string, dto: ReversePaymentDto, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        include: {
          allocations: {
            where: { isReversed: false },
            include: { invoice: true },
          },
        },
      });

      if (!payment) {
        throw new NotFoundException(`Payment with ID ${paymentId} not found`);
      }

      if (payment.status === PaymentStatus.REVERSED) {
        throw new BadRequestException(`Payment ${payment.receiptNumber} has already been reversed`);
      }

      // 1. Mark allocations as reversed and restore invoice balances
      for (const alloc of payment.allocations) {
        await tx.paymentAllocation.update({
          where: { id: alloc.id },
          data: { isReversed: true },
        });

        const inv = alloc.invoice;
        const restoredPaid = inv.paidAmount.sub(alloc.allocatedAmount);
        const restoredBalance = inv.balanceAmount.add(alloc.allocatedAmount);
        const restoredStatus = restoredBalance.gte(inv.totalAmount)
          ? InvoiceStatus.UNPAID
          : InvoiceStatus.PARTIAL;

        await tx.feeInvoice.update({
          where: { id: inv.id },
          data: {
            paidAmount: Decimal.max(0, restoredPaid),
            balanceAmount: Decimal.min(inv.totalAmount, restoredBalance),
            status: restoredStatus,
          },
        });
      }

      // 2. Mark payment as reversed
      const updatedPayment = await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: PaymentStatus.REVERSED,
          reversedAt: new Date(),
          reversedById: actorId,
          reversalReason: dto.reason,
        },
      });

      // 3. Write AuditLog
      await tx.auditLog.create({
        data: {
          actorId,
          action: 'PAYMENT_REVERSED',
          entityType: 'Payment',
          entityId: paymentId,
          details: {
            receiptNumber: payment.receiptNumber,
            reversalReason: dto.reason,
            reversedAllocationsCount: payment.allocations.length,
          },
        },
      });

      // 4. Traceable salary adjustments and cancellations
      await this.salaryService.reversePaymentSalaryRevenue(paymentId, dto.reason, actorId, tx);
      for (const alloc of payment.allocations) {
        await this.salaryService.accrueForPayment(
          {
            paymentId,
            studentId: payment.studentId,
            allocatedAmount: alloc.allocatedAmount,
            invoiceId: alloc.invoiceId,
            isReversal: true,
            reversalReason: dto.reason,
          },
          tx,
        );
      }

      return {
        payment: updatedPayment,
        message: `Payment ${payment.receiptNumber} successfully reversed`,
      };
    });
  }

  // ==========================================
  // 5. STUDENT CONSOLIDATED FEE ACCOUNT
  // ==========================================

  async skipStudentFee(studentId: string, dto: SkipStudentFeeDto, actorId: string) {
    const cycleKeys = resolveCyclePeriodKeys(dto.billingCycle);
    if (!cycleKeys.parsedCycle || !cycleKeys.payPeriod || !cycleKeys.cycleLabel) {
      throw new BadRequestException(
        'Please select a specific monthly billing cycle (e.g. December 2026) to skip.',
      );
    }

    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        feeInvoices: {
          where: { status: { not: InvoiceStatus.CANCELLED } },
          include: {
            allocations: { where: { isReversed: false }, include: { payment: true } },
            lines: true,
          },
        },
      },
    });
    if (!student) {
      throw new NotFoundException(`Student ${studentId} not found`);
    }

    const cycleInvoices = student.feeInvoices.filter((inv) =>
      isInvoiceInBillingCycle(inv, cycleKeys.parsedCycle!),
    );
    const hasPaymentsInCycle = cycleInvoices.some(
      (inv) => inv.paidAmount.gt(0) || inv.allocations.length > 0,
    );
    if (hasPaymentsInCycle) {
      throw new BadRequestException(
        `Cannot skip ${cycleKeys.cycleLabel} because a fee payment has already been recorded for this cycle.`,
      );
    }

    const normalizedReason = (dto.reason || 'CANNOT_PAY').trim() || 'CANNOT_PAY';

    return this.prisma.$transaction(async (tx) => {
      const unpaidInvIds = cycleInvoices.map((inv) => inv.id);
      if (unpaidInvIds.length > 0) {
        await tx.feeAdjustment.deleteMany({ where: { invoiceId: { in: unpaidInvIds } } });
        await tx.feeInvoiceLine.deleteMany({ where: { invoiceId: { in: unpaidInvIds } } });
        await tx.feeInvoice.deleteMany({ where: { id: { in: unpaidInvIds } } });
      }

      const skipRecord = await (tx as any).studentFeeSkip.upsert({
        where: {
          studentId_payPeriod: {
            studentId,
            payPeriod: cycleKeys.payPeriod!,
          },
        },
        update: {
          cycleLabel: cycleKeys.cycleLabel!,
          reason: normalizedReason,
          notes: dto.notes?.trim() || null,
          skippedById: actorId,
          skippedAt: new Date(),
        },
        create: {
          studentId,
          payPeriod: cycleKeys.payPeriod!,
          cycleLabel: cycleKeys.cycleLabel!,
          reason: normalizedReason,
          notes: dto.notes?.trim() || null,
          skippedById: actorId,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId,
          action: 'STUDENT_FEE_MONTH_SKIPPED',
          entityType: 'StudentFeeSkip',
          entityId: skipRecord.id,
          details: {
            studentId,
            studentName: `${student.firstName} ${student.lastName}`.trim(),
            payPeriod: cycleKeys.payPeriod,
            cycleLabel: cycleKeys.cycleLabel,
            reason: normalizedReason,
            notes: dto.notes?.trim() || null,
          },
        },
      });

      return {
        skipped: true,
        payPeriod: cycleKeys.payPeriod,
        cycleLabel: cycleKeys.cycleLabel,
        skipRecord,
      };
    });
  }

  async restoreSkippedStudentFee(studentId: string, billingCycle: string, actorId: string) {
    const cycleKeys = resolveCyclePeriodKeys(billingCycle);
    if (!cycleKeys.payPeriod || !cycleKeys.cycleLabel) {
      throw new BadRequestException(
        'Please select a valid monthly billing cycle to restore.',
      );
    }

    const result = await (this.prisma as any).studentFeeSkip.deleteMany({
      where: {
        studentId,
        payPeriod: cycleKeys.payPeriod,
      },
    });

    if (result.count > 0) {
      await this.prisma.auditLog.create({
        data: {
          actorId,
          action: 'STUDENT_FEE_MONTH_RESTORED',
          entityType: 'StudentFeeSkip',
          entityId: `${studentId}:${cycleKeys.payPeriod}`,
          details: {
            studentId,
            payPeriod: cycleKeys.payPeriod,
            cycleLabel: cycleKeys.cycleLabel,
          },
        },
      });
    }

    return {
      restored: result.count > 0,
      payPeriod: cycleKeys.payPeriod,
      cycleLabel: cycleKeys.cycleLabel,
    };
  }

  async getStudentFeeAccount(studentId: string, billingCycle?: string) {
    const cycleKeys = resolveCyclePeriodKeys(billingCycle);
    const parsedCycle = cycleKeys.parsedCycle;

    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        batchEnrollments: {
          include: {
            batch: {
              include: { class: true },
            },
            subject: true,
          },
        },
        guardians: {
          include: {
            guardian: true,
          },
        },
        feeInvoices: {
          where: { status: { not: InvoiceStatus.CANCELLED } },
          include: {
            enrollment: { select: { id: true, isActive: true } },
            class: true,
            subject: true,
            batch: true,
            courseFeeConfig: true,
            lines: true,
            adjustments: true,
            allocations: {
              where: { isReversed: false },
              include: {
                payment: {
                  include: {
                    recordedBy: {
                      select: { firstName: true, lastName: true },
                    },
                  },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!student) {
      throw new NotFoundException(`Student ${studentId} not found`);
    }

    let consolidatedBilled = new Decimal(0);
    let consolidatedPaid = new Decimal(0);
    let consolidatedBalance = new Decimal(0);
    let consolidatedDiscounts = new Decimal(0);
    let hasOverdue = false;
    const now = new Date();

    // Group active enrollments by class so we can determine the configured Fee Rule per Standard
    const activeEnrollmentsList = student.batchEnrollments.filter((e) => e.isActive);
    const activeClassIdsSet = new Set<string>(
      activeEnrollmentsList.map((e) => e.batch?.class?.id).filter(Boolean),
    );
    const inactiveClassIdsSet = new Set<string>(
      student.batchEnrollments
        .filter((e) => !e.isActive)
        .map((e) => e.batch?.class?.id)
        .filter(Boolean),
    );

    const enrolledClassesMap = new Map<string, typeof student.batchEnrollments>();
    for (const en of activeEnrollmentsList) {
      const list = enrolledClassesMap.get(en.batch.class.id) || [];
      list.push(en);
      enrolledClassesMap.set(en.batch.class.id, list);
    }

    // Filter student invoices by target billing cycle if specified, and ignore stale unpaid invoices
    // belonging to deactivated/historical enrollments
    const cycleScopedInvoices = (
      parsedCycle
        ? student.feeInvoices.filter((inv) => isInvoiceInBillingCycle(inv, parsedCycle))
        : student.feeInvoices
    ).filter((inv) => !isStaleHistoricalUnpaidInvoice(inv, activeClassIdsSet, inactiveClassIdsSet));

    // Deduplicate unpaid invoices by Standard (classId) so students never get billed multiple times per subject,
    // and ensure any unpaid invoice follows the configured Standard Fee Rule amount
    const effectiveStudentInvoices: typeof student.feeInvoices = [];
    const seenUnpaidClassIds = new Set<string>();
    for (const inv of cycleScopedInvoices) {
      if (inv.paidAmount.gt(0) || inv.allocations.length > 0 || !inv.classId) {
        effectiveStudentInvoices.push(inv);
        if (inv.classId) seenUnpaidClassIds.add(inv.classId);
      } else if (!seenUnpaidClassIds.has(inv.classId)) {
        seenUnpaidClassIds.add(inv.classId);
        effectiveStudentInvoices.push(inv);
      }
    }

    const studentAdvanceAllocations: any[] = (this.prisma as any).studentAdvanceAllocation?.findMany
      ? await (this.prisma as any).studentAdvanceAllocation.findMany({
          where: {
            advance: { studentId },
          },
          include: {
            advance: {
              select: {
                id: true,
                receiptNumber: true,
                amount: true,
                paymentMethod: true,
                paymentDate: true,
                reference: true,
                notes: true,
              },
            },
            allocatedBy: {
              select: { firstName: true, lastName: true, email: true },
            },
            invoice: {
              include: {
                class: true,
                subject: true,
                batch: true,
              },
            },
          },
          orderBy: { allocatedAt: 'desc' },
        })
      : [];

    const courseAccounts = await Promise.all(
      effectiveStudentInvoices.map(async (inv) => {
        let effectiveTotal = inv.totalAmount;
        let effectiveDiscount = inv.discountAmount;
        let effectiveBalance = inv.balanceAmount;
        let effectivePeriod = inv.billingPeriod || 'MONTHLY';
        let effectiveSubjectName = inv.subject?.name || null;

        // If invoice is completely unpaid and belongs to an enrolled Standard, sync with the Standard's Fee Rule
        // so that old per-subject auto-billed invoices follow the exact Fee Rules amount
        if (inv.paidAmount.lte(0) && inv.allocations.length === 0 && inv.classId) {
          const classEnrollments = enrolledClassesMap.get(inv.classId) || [];
          const primaryEn = classEnrollments[0];
          const subjectIds = Array.from(
            new Set(classEnrollments.map((e) => e.subjectId).filter(Boolean) as string[]),
          );
          const subNames = Array.from(
            new Set(classEnrollments.map((e) => e.subject?.name).filter(Boolean) as string[]),
          ).join(', ');
          if (subNames) {
            effectiveSubjectName = subNames;
          }

          const ruleConfig = await this.resolveFeeForEnrollment({
            classId: inv.classId,
            batchId: inv.batchId || primaryEn?.batchId,
            subjectId: subjectIds.length === 1 ? subjectIds[0] : undefined,
            academicYearId: primaryEn?.batch?.class?.academicYearId,
            enrolledSubjectCount: subjectIds.length,
          });

          if (ruleConfig) {
            let ruleDisc = 0;
            if (Array.isArray(ruleConfig.allowedDiscounts)) {
              const bundleDisc = (ruleConfig.allowedDiscounts as any[]).find(
                (d: any) =>
                  d &&
                  (d.type === 'ALL_SUBJECTS_BUNDLE' ||
                    d.type === 'TWO_SUBJECTS_BUNDLE' ||
                    d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
                    d.type === 'SINGLE_SUBJECT' ||
                    d.type === 'BUNDLE_OFFER' ||
                    d.name?.includes('Discount') ||
                    d.name?.includes('Offer') ||
                    Number(d.amount) > 0),
              );
              if (bundleDisc?.amount) {
                ruleDisc = Number(bundleDisc.amount) || 0;
              }
            }
            effectiveTotal = ruleConfig.amount;
            effectiveDiscount = new Decimal(ruleDisc);
            effectiveBalance = Decimal.max(0, effectiveTotal.sub(effectiveDiscount));
            effectivePeriod = ruleConfig.billingPeriod || effectivePeriod;
          }
        }

        consolidatedBilled = consolidatedBilled.add(effectiveTotal);
        consolidatedPaid = consolidatedPaid.add(inv.paidAmount);
        consolidatedBalance = consolidatedBalance.add(effectiveBalance);
        consolidatedDiscounts = consolidatedDiscounts.add(effectiveDiscount);

        const isOverdue =
          inv.dueDate < now &&
          ([InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] as InvoiceStatus[]).includes(inv.status);
        if (isOverdue) hasOverdue = true;

        // Extract next installment due date from configuration snapshot if available
        let nextInstallmentDueDate = null;
        if (inv.configurationSnapshot && typeof inv.configurationSnapshot === 'object') {
          const snap: any = inv.configurationSnapshot;
          if (snap.installmentsSchedule && Array.isArray(snap.installmentsSchedule)) {
            const nextInst = snap.installmentsSchedule[0];
            if (nextInst) {
              nextInstallmentDueDate = inv.dueDate;
            }
          }
        }

        return {
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          courseId: inv.classId,
          courseName: inv.class?.name || 'Standard Course',
          courseCode: inv.class?.code || '',
          subjectId: inv.subjectId,
          subjectName: effectiveSubjectName,
          batchId: inv.batchId,
          batchName: inv.batch?.name || null,
          enrollmentId: inv.enrollmentId,
          billingPeriod: effectivePeriod,
          totalAmount: effectiveTotal.toNumber(),
          discountAmount: effectiveDiscount.toNumber(),
          paidAmount: inv.paidAmount.toNumber(),
          balanceAmount: effectiveBalance.toNumber(),
          status: inv.status,
          dueDate: inv.dueDate.toISOString().split('T')[0],
          nextInstallmentDueDate,
          isOverdue,
          lines: inv.lines.map((l) => ({
            id: l.id,
            description: l.description,
            amount: effectiveTotal.toNumber(),
          })),
          adjustments: inv.adjustments.map((a) => ({
            id: a.id,
            type: a.type,
            amount: a.amount.toNumber(),
            reason: a.reason,
            createdAt: a.createdAt,
          })),
          allocations: [
            ...inv.allocations.map((a) => ({
              allocationId: a.id,
              paymentId: a.payment.id,
              isAdvanceAllocation: false,
              receiptNumber: a.payment.receiptNumber,
              paymentDate: a.payment.paidAt,
              paymentMethod: a.payment.paymentMethod,
              allocatedAmount: a.allocatedAmount.toNumber(),
              recordedBy: a.payment.recordedBy
                ? `${a.payment.recordedBy.firstName} ${a.payment.recordedBy.lastName}`
                : 'System',
            })),
            ...studentAdvanceAllocations
              .filter((advAl) => advAl.invoiceId === inv.id)
              .map((advAl) => ({
                allocationId: advAl.id,
                paymentId: advAl.advanceId,
                isAdvanceAllocation: true,
                receiptNumber: advAl.advance?.receiptNumber || 'ADVANCE',
                paymentDate: advAl.allocatedAt,
                paymentMethod: advAl.advance?.paymentMethod
                  ? `ADVANCE (${advAl.advance.paymentMethod})`
                  : 'ADVANCE_WALLET',
                allocatedAmount: Number(advAl.allocatedAmount || 0),
                recordedBy: advAl.allocatedBy
                  ? `${advAl.allocatedBy.firstName} ${advAl.allocatedBy.lastName}`.trim()
                  : 'Staff / Admin',
              })),
          ],
        };
      }),
    );

    const skipPeriods = [cycleKeys.payPeriod, cycleKeys.prevPayPeriod].filter(Boolean) as string[];
    const studentSkips: any[] =
      skipPeriods.length > 0 && (this.prisma as any).studentFeeSkip?.findMany
        ? await (this.prisma as any).studentFeeSkip.findMany({
            where: { studentId, payPeriod: { in: skipPeriods } },
          })
        : [];
    const currentSkip = cycleKeys.payPeriod
      ? studentSkips.find((sk) => sk.payPeriod === cycleKeys.payPeriod) || null
      : null;
    const prevSkip = cycleKeys.prevPayPeriod
      ? studentSkips.find((sk) => sk.payPeriod === cycleKeys.prevPayPeriod) || null
      : null;
    const isSkippedThisMonth = Boolean(currentSkip) && consolidatedPaid.lte(0);

    if (!isSkippedThisMonth) {
      for (const [classId, enrollments] of enrolledClassesMap.entries()) {
        const hasInvoiceForClass = effectiveStudentInvoices.some((inv) => inv.classId === classId);
        if (!hasInvoiceForClass) {
          const primaryEn = enrollments[0];
          const subjectIds = enrollments.map((e) => e.subjectId).filter(Boolean) as string[];

          const config = await this.resolveFeeForEnrollment({
            classId,
            batchId: primaryEn.batchId,
            subjectId: subjectIds.length === 1 ? subjectIds[0] : undefined,
            academicYearId: primaryEn.batch.class.academicYearId,
            enrolledSubjectCount: subjectIds.length,
          });

          if (config) {
            let discountAmount = 0;
            if (Array.isArray(config.allowedDiscounts)) {
              const bundleDisc = (config.allowedDiscounts as any[]).find(
                (d: any) =>
                  d.type === 'ALL_SUBJECTS_BUNDLE' ||
                  d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
                  d.type === 'BUNDLE_OFFER' ||
                  d.name?.includes('Discount') ||
                  d.name?.includes('Offer') ||
                  Number(d.amount) > 0,
              );
              if (bundleDisc?.amount) {
                discountAmount = Number(bundleDisc.amount) || 0;
              }
            }

            const totalAmount = config.amount;
            const discount = new Decimal(discountAmount);
            const netPayable = Decimal.max(0, totalAmount.sub(discount));

            consolidatedBilled = consolidatedBilled.add(totalAmount);
            consolidatedBalance = consolidatedBalance.add(netPayable);
            consolidatedDiscounts = consolidatedDiscounts.add(discount);

            const subNames = enrollments.map((e) => e.subject?.name).filter(Boolean).join(', ');
            const dueDate = getMonthlyDueDate(parsedCycle ? parsedCycle.startOfMonth : new Date());
            const targetCycleLabel = parsedCycle ? parsedCycle.cycleLabel : config.billingPeriod;
            const isOverdue = dueDate < now && netPayable.gt(0);
            if (isOverdue) hasOverdue = true;

            courseAccounts.push({
              invoiceId: `rule-${config.id}-${primaryEn.id}`,
              invoiceNumber: `RULE-${targetCycleLabel}`,
              courseId: classId,
              courseName: primaryEn.batch.class.name,
              courseCode: primaryEn.batch.class.code,
              subjectId: subjectIds.length === 1 ? subjectIds[0] : null,
              subjectName: subNames || null,
              batchId: primaryEn.batchId,
              batchName: primaryEn.batch.name,
              enrollmentId: primaryEn.id,
              billingPeriod: targetCycleLabel,
              totalAmount: totalAmount.toNumber(),
              discountAmount: discount.toNumber(),
              paidAmount: 0,
              balanceAmount: netPayable.toNumber(),
              status: InvoiceStatus.UNPAID,
              dueDate: dueDate.toISOString().split('T')[0],
              nextInstallmentDueDate: null,
              isOverdue,
              lines: [
                {
                  id: `line-${config.id}`,
                  description: `${primaryEn.batch.class.name} (${subNames || 'All Subjects'}) [${targetCycleLabel}]`,
                  amount: totalAmount.toNumber(),
                },
              ],
              adjustments: [],
              allocations: [],
            });
          }
        }
      }
    }

    if (isSkippedThisMonth) {
      consolidatedBilled = new Decimal(0);
      consolidatedBalance = new Decimal(0);
      consolidatedDiscounts = new Decimal(0);
    }

    let overallStatus: 'PAID' | 'PARTIAL' | 'UNPAID' | 'SKIPPED' = 'UNPAID';
    if (isSkippedThisMonth) {
      overallStatus = 'SKIPPED';
    } else if (consolidatedBalance.lte(0) && consolidatedBilled.gt(0)) {
      overallStatus = 'PAID';
    } else if (consolidatedPaid.gt(0)) {
      overallStatus = 'PARTIAL';
    }

    const activeEnrollments = student.batchEnrollments
      .filter((e) => e.isActive)
      .map((e) => ({
        enrollmentId: e.id,
        courseId: e.batch.class.id,
        courseName: e.batch.class.name,
        courseCode: e.batch.class.code,
        batchId: e.batch.id,
        batchName: e.batch.name,
        subjectId: e.subjectId,
        subjectName: e.subject?.name || null,
        startDate: e.startDate,
      }));

    // Fetch student's comprehensive payment history including proof, transaction references, notes, and cycle
    const studentPayments = await this.prisma.payment.findMany({
      where: { studentId },
      orderBy: { paidAt: 'desc' },
      include: {
        recordedBy: {
          select: { firstName: true, lastName: true, email: true },
        },
        allocations: {
          include: {
            invoice: {
              include: { class: true, batch: true, subject: true },
            },
          },
        },
      },
    });

    const formattedPayments = studentPayments.map((p) => {
      let proofName: string | null = (p as any).proofFileName || null;
      let proofSize: string | null = (p as any).proofFileSize
        ? `${((p as any).proofFileSize / 1024).toFixed(1)} KB`
        : null;
      let cycle: string | null = null;
      if (p.notes) {
        if (!proofName) {
          const proofMatch = p.notes.match(/\[Proof:\s*([^(]+)\s*\(([^)]+)\)\]/);
          if (proofMatch) {
            proofName = proofMatch[1].trim();
            proofSize = proofMatch[2].trim();
          }
        }
        const cycleMatch = p.notes.match(/\[Cycle:\s*([^\]]+)\]/);
        if (cycleMatch) {
          cycle = cycleMatch[1].trim();
        }
      }

      return {
        id: p.id,
        receiptNumber: p.receiptNumber,
        amount: p.amount.toNumber(),
        paymentMethod: p.paymentMethod,
        reference: p.reference,
        notes: p.notes,
        cycle,
        proofName,
        proofSize,
        proofObjectKey: (p as any).proofObjectKey || null,
        proofMimeType: (p as any).proofMimeType || null,
        hasRealProof: !!(p as any).proofObjectKey,
        proofUploadedAt: (p as any).proofUploadedAt ? (p as any).proofUploadedAt.toISOString() : null,
        paidAt: p.paidAt.toISOString(),
        status: p.status,
        recordedBy: p.recordedBy
          ? `${p.recordedBy.firstName} ${p.recordedBy.lastName}`.trim()
          : 'Staff / Admin',
        allocations: p.allocations.map((a) => ({
          allocationId: a.id,
          invoiceId: a.invoiceId,
          invoiceNumber: a.invoice?.invoiceNumber,
          allocatedAmount: a.allocatedAmount.toNumber(),
          courseName: a.invoice?.class?.name,
          subjectName: a.invoice?.subject?.name,
          batchName: a.invoice?.batch?.name,
          isReversed: a.isReversed,
        })),
      };
    });

    const formattedAdvancePayments = studentAdvanceAllocations.map((advAl) => {
      let advCycle: string | null = null;
      if (typeof advAl.notes === 'string') {
        const cycleMatch = advAl.notes.match(/\[Cycle:\s*([^\]]+)\]/i);
        if (cycleMatch) {
          advCycle = cycleMatch[1].trim();
        }
      }
      if (!advCycle && advAl.invoice) {
        const snapCycle =
          advAl.invoice.configurationSnapshot &&
          typeof advAl.invoice.configurationSnapshot === 'object'
            ? (advAl.invoice.configurationSnapshot as any).billingCycle
            : null;
        advCycle = snapCycle || advAl.invoice.billingPeriod || null;
      }

      return {
        id: `adv-alloc-${advAl.id}`,
        advanceId: advAl.advanceId,
        isAdvanceAllocation: true,
        receiptNumber: advAl.advance?.receiptNumber || 'ADVANCE',
        amount: Number(advAl.allocatedAmount || 0),
        paymentMethod: 'ADVANCE_WALLET',
        originalAdvanceMethod: advAl.advance?.paymentMethod || null,
        advanceCollectedDate: advAl.advance?.paymentDate
          ? new Date(advAl.advance.paymentDate).toISOString()
          : null,
        reference: advAl.advance?.reference || null,
        notes: advAl.notes || null,
        cycle: advCycle,
        proofName: null,
        proofSize: null,
        proofObjectKey: null,
        proofMimeType: null,
        hasRealProof: false,
        proofUploadedAt: null,
        paidAt: advAl.allocatedAt
          ? new Date(advAl.allocatedAt).toISOString()
          : new Date().toISOString(),
        status: 'COMPLETED',
        recordedBy: advAl.allocatedBy
          ? `${advAl.allocatedBy.firstName} ${advAl.allocatedBy.lastName}`.trim()
          : 'Staff / Admin',
        allocations: advAl.invoice
          ? [
              {
                allocationId: advAl.id,
                invoiceId: advAl.invoiceId,
                invoiceNumber: advAl.invoice.invoiceNumber,
                allocatedAmount: Number(advAl.allocatedAmount || 0),
                courseName: advAl.invoice.class?.name,
                subjectName: advAl.invoice.subject?.name,
                batchName: advAl.invoice.batch?.name,
                isReversed: false,
              },
            ]
          : [],
      };
    });

    const combinedPayments = [...formattedPayments, ...formattedAdvancePayments].sort(
      (a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime(),
    );

    const advanceRows: any[] = (this.prisma as any).studentAdvance?.findMany
      ? await (this.prisma as any).studentAdvance.findMany({
          where: { studentId },
          include: {
            allocations: true,
            recordedBy: {
              select: { id: true, firstName: true, lastName: true },
            },
          },
          orderBy: { paymentDate: 'desc' },
        })
      : [];
    const formattedAdvances = advanceRows.map((row: any) => {
      const amt = Number(row.amount || 0);
      const utilized = Array.isArray(row.allocations)
        ? row.allocations.reduce((s: number, a: any) => s + Number(a.allocatedAmount || 0), 0)
        : 0;
      const remaining = Math.max(0, Math.round((amt - utilized) * 100) / 100);
      return {
        id: row.id,
        receiptNumber: row.receiptNumber || '',
        amount: amt,
        paymentMethod: row.paymentMethod || 'CASH',
        paymentDate: row.paymentDate
          ? new Date(row.paymentDate).toISOString()
          : new Date().toISOString(),
        reference: row.reference || null,
        notes: row.notes || null,
        utilizedAmount: Math.round(utilized * 100) / 100,
        availableBalance: remaining,
        recordedByName: row.recordedBy
          ? `${row.recordedBy.firstName || ''} ${row.recordedBy.lastName || ''}`.trim()
          : null,
      };
    });
    const totalAdvanceCollected = formattedAdvances.reduce((sum, row) => sum + row.amount, 0);
    const totalAdvanceUtilized = formattedAdvances.reduce(
      (sum, row) => sum + row.utilizedAmount,
      0,
    );
    const availableAdvanceBalance = Math.max(
      0,
      Math.round((totalAdvanceCollected - totalAdvanceUtilized) * 100) / 100,
    );

    return {
      student: {
        id: student.id,
        studentCode: student.studentCode,
        admissionNumber: student.admissionNumber,
        name: `${student.firstName} ${student.lastName}`,
        email: student.email,
        phone: student.phone,
        status: student.status,
        parentName: (student as any).guardians?.[0]?.guardian?.fullName || null,
        parentPhone: (student as any).guardians?.[0]?.guardian?.phone || null,
      },
      advanceSummary: {
        totalCollected: totalAdvanceCollected,
        totalUtilized: totalAdvanceUtilized,
        availableBalance: availableAdvanceBalance,
        advancesCount: formattedAdvances.length,
        advances: formattedAdvances,
      },
      enrolledCourses: activeEnrollments,
      courseFees: courseAccounts,
      payments: combinedPayments,
      consolidatedAccount: {
        totalCoursesEnrolled: activeEnrollments.length,
        consolidatedTotalBilled: consolidatedBilled.toNumber(),
        consolidatedDiscounts: consolidatedDiscounts.toNumber(),
        consolidatedNetPayable: consolidatedBilled.toNumber(),
        consolidatedPaid: consolidatedPaid.toNumber(),
        consolidatedBalance: consolidatedBalance.toNumber(),
        overallStatus,
        skippedInfo: currentSkip
          ? {
              id: currentSkip.id,
              payPeriod: currentSkip.payPeriod,
              cycleLabel: currentSkip.cycleLabel,
              reason: currentSkip.reason,
              notes: currentSkip.notes,
              skippedAt: currentSkip.skippedAt,
            }
          : null,
        previousSkippedInfo: prevSkip
          ? {
              payPeriod: prevSkip.payPeriod,
              cycleLabel: prevSkip.cycleLabel,
              reason: prevSkip.reason,
              notes: prevSkip.notes,
            }
          : null,
      },
    };
  }

  async getConsolidatedStudentAccounts(query: {
    search?: string;
    classId?: string;
    batchId?: string;
    subjectId?: string;
    status?: string;
    billingCycle?: string;
    subjectTier?: string;
    page?: number;
    limit?: number;
  }) {
    const hasExplicitPage = query.page !== undefined && query.page !== null && String(query.page) !== '';
    const page = Math.max(1, Number(query.page) || 1);

    const hasLimit = query.limit !== undefined && query.limit !== null && String(query.limit) !== '';
    const parsedLimit = hasLimit ? Number(query.limit) : null;
    // If limit is not specified or <= 0, do not truncate to 20 or 100 — allow fetching all students (up to 10000)
    const limit = (parsedLimit !== null && parsedLimit > 0) ? Math.min(10000, parsedLimit) : undefined;
    const skip = limit && hasExplicitPage ? (page - 1) * limit : undefined;

    const andConditions: any[] = [];
    if (query.search) {
      andConditions.push({
        OR: [
          { firstName: { contains: query.search, mode: 'insensitive' } },
          { lastName: { contains: query.search, mode: 'insensitive' } },
          { studentCode: { contains: query.search, mode: 'insensitive' } },
          { admissionNumber: { contains: query.search, mode: 'insensitive' } },
        ],
      });
    }

    if (query.subjectId) {
      andConditions.push({
        batchEnrollments: {
          some: {
            subjectId: query.subjectId,
            isActive: true,
            ...(query.classId ? { batch: { classId: query.classId } } : {}),
          },
        },
      });
    } else if (query.batchId) {
      andConditions.push({
        batchEnrollments: {
          some: { batchId: query.batchId, isActive: true },
        },
      });
    } else if (query.classId) {
      andConditions.push({
        OR: [
          { batchEnrollments: { some: { batch: { classId: query.classId }, isActive: true } } },
          {
            feeInvoices: {
              some: {
                classId: query.classId,
                status: { not: InvoiceStatus.CANCELLED },
                OR: [
                  { paidAmount: { gt: 0 } },
                  { enrollment: { isActive: true } },
                  { enrollmentId: null },
                ],
              },
            },
          },
        ],
      });
    }

    const whereStudent: any = andConditions.length > 0 ? { AND: andConditions } : {};

    // If query.status is specified, we must fetch all matching students first because overallStatus
    // is computed dynamically in business logic across invoices and configs.
    const shouldPaginateInDb = !query.status && hasExplicitPage && limit !== undefined;

    const [totalStudentsInDb, students] = await Promise.all([
      this.prisma.student.count({ where: whereStudent }),
      this.prisma.student.findMany({
        where: whereStudent,
        ...(shouldPaginateInDb ? { skip, take: limit } : {}),
        orderBy: { createdAt: 'desc' },
        include: {
          batchEnrollments: {
            include: {
              batch: { include: { class: true } },
              subject: true,
            },
          },
          feeInvoices: {
            where: { status: { not: InvoiceStatus.CANCELLED } },
            include: {
              enrollment: { select: { id: true, isActive: true } },
              class: true,
              subject: true,
              batch: true,
              allocations: {
                where: { isReversed: false },
                include: {
                  payment: true,
                },
              },
            },
          },
        },
      }),
    ]);

    const classIds = new Set<string>();
    for (const s of students) {
      for (const en of s.batchEnrollments.filter((e) => e.isActive !== false)) {
        if (en.batch?.class?.id) {
          classIds.add(en.batch.class.id);
        }
      }
    }

    const configs =
      classIds.size > 0
        ? await this.prisma.courseFeeConfig.findMany({
            where: {
              classId: { in: Array.from(classIds) },
              isActive: true,
            },
            orderBy: [{ subjectId: 'desc' }, { batchId: 'desc' }, { createdAt: 'desc' }],
          })
        : [];

    const cycleKeys = resolveCyclePeriodKeys(query.billingCycle);
    const skipLookupPeriods = [cycleKeys.payPeriod, cycleKeys.prevPayPeriod].filter(Boolean) as string[];
    const allSkipsForCycles: any[] =
      skipLookupPeriods.length > 0 && (this.prisma as any).studentFeeSkip?.findMany
        ? await (this.prisma as any).studentFeeSkip.findMany({
            where: { payPeriod: { in: skipLookupPeriods } },
          })
        : [];
    const currentSkipMap = new Map<string, any>();
    const prevSkipMap = new Map<string, any>();
    for (const sk of allSkipsForCycles) {
      if (cycleKeys.payPeriod && sk.payPeriod === cycleKeys.payPeriod) {
        currentSkipMap.set(sk.studentId, sk);
      } else if (cycleKeys.prevPayPeriod && sk.payPeriod === cycleKeys.prevPayPeriod) {
        prevSkipMap.set(sk.studentId, sk);
      }
    }

    const studentIdsForAdvance = students.map((st) => st.id);
    const allAdvanceRows: any[] =
      studentIdsForAdvance.length > 0 && (this.prisma as any).studentAdvance?.findMany
        ? await (this.prisma as any).studentAdvance.findMany({
            where: { studentId: { in: studentIdsForAdvance } },
            include: { allocations: true },
          })
        : [];
    const advanceBalanceByStudent = new Map<string, number>();
    for (const adv of allAdvanceRows) {
      const total = Number(adv.amount || 0);
      const used = Array.isArray(adv.allocations)
        ? adv.allocations.reduce((sum: number, al: any) => sum + Number(al.allocatedAmount || 0), 0)
        : 0;
      const avail = Math.max(0, total - used);
      advanceBalanceByStudent.set(
        adv.studentId,
        Math.round(((advanceBalanceByStudent.get(adv.studentId) || 0) + avail) * 100) / 100,
      );
    }

    const items = students.map((s) => {
      let billed = new Decimal(0);
      let paid = new Decimal(0);
      let balance = new Decimal(0);
      let discounts = new Decimal(0);
      let hasOverdue = false;
      const now = new Date();

      const activeEnrollments = s.batchEnrollments.filter((e) => e.isActive !== false);
      const activeClassIdsSet = new Set<string>(
        activeEnrollments.map((e) => e.batch?.class?.id).filter(Boolean),
      );
      const inactiveClassIdsSet = new Set<string>(
        s.batchEnrollments
          .filter((e) => e.isActive === false)
          .map((e) => e.batch?.class?.id)
          .filter(Boolean),
      );

      let targetInvoices = s.feeInvoices;
      if (query.billingCycle && query.billingCycle !== 'ALL') {
        const parsedCycle = parseBillingCycle(query.billingCycle);
        if (parsedCycle) {
          targetInvoices = s.feeInvoices.filter((inv) => isInvoiceInBillingCycle(inv, parsedCycle));
        }
      }
      targetInvoices = targetInvoices.filter(
        (inv) => !isStaleHistoricalUnpaidInvoice(inv, activeClassIdsSet, inactiveClassIdsSet),
      );

      // Group active enrollments by class to resolve pricing rules for each Standard
      const enrolledClassesMap = new Map<string, typeof s.batchEnrollments>();
      for (const en of activeEnrollments) {
        const list = enrolledClassesMap.get(en.batch.class.id) || [];
        list.push(en);
        enrolledClassesMap.set(en.batch.class.id, list);
      }

      // Helper to resolve the matching Fee Rule for a given classId and enrollments
      const resolveClassFeeConfig = (classId: string, enrollments: typeof s.batchEnrollments) => {
        const primaryEn = enrollments[0];
        const subjectIds = Array.from(
          new Set(enrollments.map((e) => e.subjectId).filter(Boolean) as string[]),
        );
        const subCount = subjectIds.length;
        const classConfigs = configs.filter((c) => c.classId === classId);
        if (classConfigs.length === 0) return null;

        let config = null;

        // Tier 1: 2-subject package matching
        if (subCount === 2) {
          config = classConfigs.find((c) => {
            if (Array.isArray(c.allowedDiscounts)) {
              const t = (c.allowedDiscounts as any[]).find(
                (d) => d && (d.tier === 'TWO_SUBJECTS' || d.targetSubjectCount === 2 || d.type === 'TWO_SUBJECTS_BUNDLE'),
              );
              if (t) return true;
            }
            return c.name.toLowerCase().includes('2 subject') || c.name.toLowerCase().includes('2 course');
          });
        }

        // Tier 2: 1-subject package matching
        if (!config && subCount === 1) {
          config = classConfigs.find(
            (c) =>
              c.subjectId === subjectIds[0] &&
              (!c.batchId || !primaryEn || c.batchId === primaryEn.batchId),
          );
          if (!config) {
            config = classConfigs.find((c) => {
              if (Array.isArray(c.allowedDiscounts)) {
                const t = (c.allowedDiscounts as any[]).find(
                  (d) => d && (d.tier === 'SINGLE_SUBJECT' || d.targetSubjectCount === 1),
                );
                if (t) return true;
              }
              return c.subjectId !== null || c.name.toLowerCase().includes('1 subject');
            });
          }
        }

        // Tier 3 / Standard General Fee Rule fallback (never multiply by subjects)
        if (!config) {
          config =
            classConfigs.find((c) => {
              if (c.subjectId) return false;
              if (
                c.name.toLowerCase().includes('2 subject') ||
                c.name.toLowerCase().includes('2 course') ||
                c.name.toLowerCase().includes('1 subject')
              ) {
                return false;
              }
              if (Array.isArray(c.allowedDiscounts)) {
                const t = (c.allowedDiscounts as any[]).find(
                  (d) =>
                    d &&
                    (d.tier === 'TWO_SUBJECTS' ||
                      d.targetSubjectCount === 2 ||
                      d.type === 'TWO_SUBJECTS_BUNDLE' ||
                      d.tier === 'SINGLE_SUBJECT' ||
                      d.targetSubjectCount === 1 ||
                      d.type === 'SINGLE_SUBJECT'),
                );
                if (t) return false;
              }
              return !c.batchId || !primaryEn || c.batchId === primaryEn.batchId;
            }) ||
            classConfigs.find((c) => !c.subjectId) ||
            classConfigs[0];
        }

        return config;
      };

      // Deduplicate unpaid invoices by Standard (classId) so duplicate per-subject invoices are never summed
      const deduplicatedInvoices: typeof targetInvoices = [];
      const seenUnpaidClasses = new Set<string>();
      for (const inv of targetInvoices) {
        if (inv.paidAmount.gt(0) || !inv.classId) {
          deduplicatedInvoices.push(inv);
          if (inv.classId) seenUnpaidClasses.add(inv.classId);
        } else if (!seenUnpaidClasses.has(inv.classId)) {
          seenUnpaidClasses.add(inv.classId);
          deduplicatedInvoices.push(inv);
        }
      }

      for (const inv of deduplicatedInvoices) {
        let invTotal = inv.totalAmount;
        let invDiscount = inv.discountAmount;
        let invBalance = inv.balanceAmount;

        // If invoice is completely unpaid and belongs to a Standard with an active Fee Rule,
        // ensure its amount follows the configured Fee Rule amount
        if (inv.paidAmount.lte(0) && inv.classId) {
          const enrollments = enrolledClassesMap.get(inv.classId) || [];
          const config = resolveClassFeeConfig(inv.classId, enrollments);
          if (config) {
            let discountAmount = 0;
            if (Array.isArray(config.allowedDiscounts)) {
              const bundleDisc = (config.allowedDiscounts as any[]).find(
                (d: any) =>
                  d &&
                  (d.type === 'ALL_SUBJECTS_BUNDLE' ||
                    d.type === 'TWO_SUBJECTS_BUNDLE' ||
                    d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
                    d.type === 'SINGLE_SUBJECT' ||
                    d.type === 'BUNDLE_OFFER' ||
                    d.name?.includes('Discount') ||
                    d.name?.includes('Offer') ||
                    Number(d.amount) > 0),
              );
              if (bundleDisc?.amount) {
                discountAmount = Number(bundleDisc.amount) || 0;
              }
            }
            invTotal = config.amount;
            invDiscount = new Decimal(discountAmount);
            invBalance = Decimal.max(0, invTotal.sub(invDiscount));
          }
        }

        billed = billed.add(invTotal);
        paid = paid.add(inv.paidAmount);
        balance = balance.add(invBalance);
        discounts = discounts.add(invDiscount);
        if (
          inv.dueDate < now &&
          ([InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] as InvoiceStatus[]).includes(inv.status)
        ) {
          hasOverdue = true;
        }
      }

      const currentSkip = cycleKeys.payPeriod ? currentSkipMap.get(s.id) || null : null;
      const prevSkip = cycleKeys.prevPayPeriod ? prevSkipMap.get(s.id) || null : null;
      const isSkippedThisCycle = Boolean(currentSkip) && paid.lte(0);

      if (!isSkippedThisCycle) {
        for (const [classId, enrollments] of enrolledClassesMap.entries()) {
          const hasInvoice = deduplicatedInvoices.some((inv) => inv.classId === classId);
          if (!hasInvoice) {
            const config = resolveClassFeeConfig(classId, enrollments);

            if (config) {
              let discountAmount = 0;
              if (Array.isArray(config.allowedDiscounts)) {
                const bundleDisc = (config.allowedDiscounts as any[]).find(
                  (d: any) =>
                    d &&
                    (d.type === 'ALL_SUBJECTS_BUNDLE' ||
                      d.type === 'TWO_SUBJECTS_BUNDLE' ||
                      d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
                      d.type === 'SINGLE_SUBJECT' ||
                      d.type === 'BUNDLE_OFFER' ||
                      d.name?.includes('Discount') ||
                      d.name?.includes('Offer') ||
                      Number(d.amount) > 0),
                );
                if (bundleDisc?.amount) {
                  discountAmount = Number(bundleDisc.amount) || 0;
                }
              }

              const totalAmount = config.amount;
              const discount = new Decimal(discountAmount);
              const netPayable = Decimal.max(0, totalAmount.sub(discount));

              billed = billed.add(totalAmount);
              balance = balance.add(netPayable);
              discounts = discounts.add(discount);
            }
          }
        }
      } else {
        billed = new Decimal(0);
        balance = new Decimal(0);
        discounts = new Decimal(0);
      }

      let overallStatus: 'PAID' | 'PARTIAL' | 'UNPAID' | 'SKIPPED' = 'UNPAID';
      if (isSkippedThisCycle) {
        overallStatus = 'SKIPPED';
      } else if (balance.lte(0) && billed.gt(0)) {
        overallStatus = 'PAID';
      } else if (paid.gt(0)) {
        overallStatus = 'PARTIAL';
      }

      return {
        id: s.id,
        studentCode: s.studentCode,
        admissionNumber: s.admissionNumber,
        name: `${s.firstName} ${s.lastName}`,
        email: s.email,
        phone: s.phone,
        status: s.status,
        enrolledCourses: [
          ...activeEnrollments.map((e) => ({
            courseId: e.batch.class.id,
            courseName: e.batch.class.name,
            courseCode: e.batch.class.code,
            batchId: e.batchId,
            batchName: e.batch.name,
            subjectId: e.subjectId || null,
            subjectName: e.subject?.name || null,
          })),
          ...deduplicatedInvoices
            .filter(
              (inv) =>
                Boolean(inv.class) &&
                !activeEnrollments.some((e) => e.batch?.class?.id === inv.classId) &&
                (inv.paidAmount.gt(0) || activeEnrollments.length === 0),
            )
            .map((inv) => ({
              courseId: inv.class!.id,
              courseName: inv.class!.name,
              courseCode: inv.class!.code,
              batchId: inv.batchId || null,
              batchName: inv.batch?.name || null,
              subjectId: inv.subjectId || null,
              subjectName: inv.subject?.name || null,
            })),
        ],
        courseInvoicesCount: deduplicatedInvoices.length,
        consolidatedBilled: billed.toNumber(),
        consolidatedPaid: paid.toNumber(),
        consolidatedBalance: balance.toNumber(),
        consolidatedDiscounts: discounts.toNumber(),
        availableAdvanceBalance: advanceBalanceByStudent.get(s.id) || 0,
        overallStatus,
        skippedInfo: currentSkip
          ? {
              id: currentSkip.id,
              payPeriod: currentSkip.payPeriod,
              cycleLabel: currentSkip.cycleLabel,
              reason: currentSkip.reason,
              notes: currentSkip.notes,
              skippedAt: currentSkip.skippedAt,
            }
          : null,
        previousSkippedInfo: prevSkip
          ? {
              payPeriod: prevSkip.payPeriod,
              cycleLabel: prevSkip.cycleLabel,
              reason: prevSkip.reason,
              notes: prevSkip.notes,
            }
          : null,
      };
    });

    const normalizedStatus = query.status === 'OVERDUE' ? 'UNPAID' : query.status;
    const filteredItems = normalizedStatus
      ? items.filter((i) => i.overallStatus === normalizedStatus)
      : items;
    const finalTotal = normalizedStatus ? filteredItems.length : totalStudentsInDb;

    let paginatedItems = filteredItems;
    if (!shouldPaginateInDb && hasExplicitPage && limit !== undefined && skip !== undefined) {
      paginatedItems = filteredItems.slice(skip, skip + limit);
    }

    return {
      items: paginatedItems,
      meta: {
        page,
        limit: limit || finalTotal,
        total: finalTotal,
        totalPages: limit ? Math.ceil(finalTotal / limit) : 1,
      },
    };
  }

  // ==========================================
  // 6. FINANCE DASHBOARD & AGGREGATE SUMMARY
  // ==========================================

  async getFinanceDashboardSummary(billingCycle?: string) {
    const cycleKeys = resolveCyclePeriodKeys(billingCycle);
    const parsedCycle = cycleKeys.parsedCycle;

    const skippedStudentRows: any[] =
      cycleKeys.payPeriod && (this.prisma as any).studentFeeSkip?.findMany
        ? await (this.prisma as any).studentFeeSkip.findMany({
            where: { payPeriod: cycleKeys.payPeriod },
            select: { studentId: true },
          })
        : [];
    const skippedStudentIds = new Set(skippedStudentRows.map((r: any) => r.studentId));

    // Fetch payments with allocations and course associations
    const allPayments = await this.prisma.payment.findMany({
      include: {
        allocations: {
          where: { isReversed: false },
          include: { invoice: true },
        },
      },
    });

    // Filter payments by target monthly billing cycle if specified
    const payments = parsedCycle
      ? allPayments.filter((p) => isPaymentInBillingCycle(p, parsedCycle))
      : allPayments;

    let totalCollected = new Decimal(0);
    let totalReversed = new Decimal(0);
    for (const p of payments) {
      if (p.status === PaymentStatus.COMPLETED) {
        totalCollected = totalCollected.add(p.amount);
      } else if (p.status === PaymentStatus.REVERSED) {
        totalReversed = totalReversed.add(p.amount);
      }
    }

    const now = new Date();
    const classes = await this.prisma.class.findMany({
      include: {
        batches: {
          include: {
            _count: {
              select: { enrollments: { where: { isActive: true } } },
            },
            enrollments: {
              where: { isActive: true },
              include: {
                student: {
                  select: { id: true, studentCode: true, firstName: true, lastName: true },
                },
                subject: {
                  select: { id: true, name: true, code: true },
                },
              },
            },
          },
        },
        courseFeeConfigs: {
          where: { isActive: true },
          orderBy: [{ subjectId: 'desc' }, { batchId: 'desc' }, { createdAt: 'desc' }],
        },
        feeInvoices: {
          where: { status: { not: InvoiceStatus.CANCELLED } },
          include: {
            enrollment: { select: { id: true, isActive: true } },
            allocations: {
              where: { isReversed: false },
              include: { payment: true },
            },
            lines: true,
          },
        },
      },
    });

    let totalOverdueForCycle = new Decimal(0);
    let totalOverdueCountForCycle = 0;

    const courseBreakdown = classes.map((c) => {
      let invoiced = new Decimal(0);
      let outstanding = new Decimal(0);

      // Collect unique active student enrollments for fee rule computation
      const studentEnrollmentsMap = new Map<string, Array<{ batchId: string; subjectId: string | null }>>();
      for (const b of c.batches) {
        if (b.enrollments) {
          for (const en of b.enrollments) {
            if (en.student?.id) {
              const list = studentEnrollmentsMap.get(en.student.id) || [];
              list.push({ batchId: en.batchId, subjectId: en.subjectId });
              studentEnrollmentsMap.set(en.student.id, list);
            }
          }
        }
      }

      const enrolledCount = studentEnrollmentsMap.size;

      // Active fee rules for this class
      const feeConfigs = c.courseFeeConfigs || [];
      const hasFeeRule = feeConfigs.length > 0;
      const primaryRule =
        feeConfigs.find((cfg) => {
          if (cfg.subjectId) return false;
          if (
            cfg.name.toLowerCase().includes('2 subject') ||
            cfg.name.toLowerCase().includes('2 course') ||
            cfg.name.toLowerCase().includes('1 subject')
          ) {
            return false;
          }
          return true;
        }) ||
        feeConfigs[0] ||
        null;
      const baseFeeAmount = primaryRule ? Number(primaryRule.amount) : 0;
      const feeRuleName = primaryRule ? primaryRule.name : null;

      // Helper to resolve a student's configured Fee Rule in this class
      const resolveStudentRuleInClass = (studentId: string) => {
        const enrollments = studentEnrollmentsMap.get(studentId) || [];
        const primaryEn = enrollments[0];
        const subjectIds = Array.from(
          new Set(enrollments.map((e) => e.subjectId).filter(Boolean) as string[]),
        );
        const subCount = subjectIds.length;
        let config: any = null;

        if (subCount === 2) {
          config = feeConfigs.find((cfg) => {
            if (Array.isArray(cfg.allowedDiscounts)) {
              const t = (cfg.allowedDiscounts as any[]).find(
                (d) =>
                  d &&
                  (d.tier === 'TWO_SUBJECTS' ||
                    d.targetSubjectCount === 2 ||
                    d.type === 'TWO_SUBJECTS_BUNDLE'),
              );
              if (t) return true;
            }
            return (
              cfg.name.toLowerCase().includes('2 subject') ||
              cfg.name.toLowerCase().includes('2 course')
            );
          });
        }

        if (!config && subCount === 1) {
          config = feeConfigs.find(
            (cfg) =>
              cfg.subjectId === subjectIds[0] &&
              (!cfg.batchId || !primaryEn || cfg.batchId === primaryEn.batchId),
          );
          if (!config) {
            config = feeConfigs.find((cfg) => {
              if (Array.isArray(cfg.allowedDiscounts)) {
                const t = (cfg.allowedDiscounts as any[]).find(
                  (d) => d && (d.tier === 'SINGLE_SUBJECT' || d.targetSubjectCount === 1),
                );
                if (t) return true;
              }
              return cfg.subjectId !== null || cfg.name.toLowerCase().includes('1 subject');
            });
          }
        }

        if (!config) {
          config =
            feeConfigs.find((cfg) => {
              if (cfg.subjectId) return false;
              if (
                cfg.name.toLowerCase().includes('2 subject') ||
                cfg.name.toLowerCase().includes('2 course') ||
                cfg.name.toLowerCase().includes('1 subject')
              ) {
                return false;
              }
              if (Array.isArray(cfg.allowedDiscounts)) {
                const t = (cfg.allowedDiscounts as any[]).find(
                  (d) =>
                    d &&
                    (d.tier === 'TWO_SUBJECTS' ||
                      d.targetSubjectCount === 2 ||
                      d.type === 'TWO_SUBJECTS_BUNDLE' ||
                      d.tier === 'SINGLE_SUBJECT' ||
                      d.targetSubjectCount === 1 ||
                      d.type === 'SINGLE_SUBJECT'),
                );
                if (t) return false;
              }
              return !cfg.batchId || !primaryEn || cfg.batchId === primaryEn.batchId;
            }) || primaryRule;
        }
        return config;
      };

      // Filter class invoices by cycle and exclude stale unpaid invoices from deactivated enrollments
      const activeStudentIdSet = new Set<string>(studentEnrollmentsMap.keys());
      const cycleInvoices = (
        parsedCycle
          ? c.feeInvoices.filter((inv) => isInvoiceInBillingCycle(inv, parsedCycle))
          : c.feeInvoices
      ).filter(
        (inv) =>
          !(
            inv.paidAmount.lte(0) &&
            inv.allocations.length === 0 &&
            inv.status === InvoiceStatus.UNPAID &&
            (inv as any).enrollment?.isActive === false &&
            !activeStudentIdSet.has(inv.studentId)
          ),
      );

      // Calculate payments collected for this specific class in this cycle
      let classCollected = new Decimal(0);
      for (const p of payments) {
        if (p.status === PaymentStatus.COMPLETED) {
          for (const alloc of p.allocations) {
            if (alloc.invoice?.classId === c.id) {
              classCollected = classCollected.add(alloc.allocatedAmount);
            }
          }
        }
      }

      // Check overdue invoices in this class for this cycle
      for (const inv of cycleInvoices) {
        if (inv.dueDate < now && ([InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] as InvoiceStatus[]).includes(inv.status)) {
          totalOverdueForCycle = totalOverdueForCycle.add(inv.balanceAmount);
          totalOverdueCountForCycle++;
        }
      }

      // Deduplicate invoices per student in this class and follow the configured Fee Rule amount
      const seenUnpaidStudentIds = new Set<string>();
      for (const inv of cycleInvoices) {
        if (inv.paidAmount.gt(0) || inv.allocations.length > 0) {
          invoiced = invoiced.add(inv.totalAmount);
          outstanding = outstanding.add(inv.balanceAmount);
          seenUnpaidStudentIds.add(inv.studentId);
        } else if (!seenUnpaidStudentIds.has(inv.studentId)) {
          seenUnpaidStudentIds.add(inv.studentId);
          const matchedRule = resolveStudentRuleInClass(inv.studentId);
          if (matchedRule) {
            let discAmt = 0;
            if (Array.isArray(matchedRule.allowedDiscounts)) {
              const bundleDisc = (matchedRule.allowedDiscounts as any[]).find(
                (d: any) => d && Number(d.amount) > 0,
              );
              if (bundleDisc?.amount) discAmt = Number(bundleDisc.amount) || 0;
            }
            const netAmt = Decimal.max(0, new Decimal(matchedRule.amount).sub(discAmt));
            invoiced = invoiced.add(matchedRule.amount);
            outstanding = outstanding.add(netAmt);
          } else {
            invoiced = invoiced.add(inv.totalAmount);
            outstanding = outstanding.add(inv.balanceAmount);
          }
        }
      }

      // Calculate auto current month base amount across all fee-eligible enrolled students (excluding skipped)
      let autoCurrentMonthBaseAmount = new Decimal(0);
      if (hasFeeRule) {
        if (studentEnrollmentsMap.size > 0) {
          for (const [studentId] of studentEnrollmentsMap.entries()) {
            if (skippedStudentIds.has(studentId)) continue;
            const config = resolveStudentRuleInClass(studentId);
            if (config) {
              let discountAmount = 0;
              if (Array.isArray(config.allowedDiscounts)) {
                const bundleDisc = (config.allowedDiscounts as any[]).find(
                  (d: any) =>
                    d &&
                    (d.type === 'ALL_SUBJECTS_BUNDLE' ||
                      d.type === 'SELECTED_SUBJECTS_BUNDLE' ||
                      d.type === 'BUNDLE_OFFER' ||
                      d.name?.includes('Discount') ||
                      d.name?.includes('Offer') ||
                      Number(d.amount) > 0),
                );
                if (bundleDisc?.amount) {
                  discountAmount = Number(bundleDisc.amount) || 0;
                }
              }
              const netBase = Decimal.max(0, new Decimal(config.amount).sub(discountAmount));
              autoCurrentMonthBaseAmount = autoCurrentMonthBaseAmount.add(netBase);
            }
          }
        } else if (enrolledCount > 0 && primaryRule) {
          autoCurrentMonthBaseAmount = new Decimal(primaryRule.amount).mul(enrolledCount);
        }
      }

      const isAutoBase = invoiced.lte(0) && autoCurrentMonthBaseAmount.gt(0);
      const effectiveInvoiced = autoCurrentMonthBaseAmount.gt(0) ? autoCurrentMonthBaseAmount : invoiced;
      const effectiveOutstanding = Decimal.max(0, effectiveInvoiced.sub(classCollected));

      return {
        courseId: c.id,
        courseName: c.name,
        courseCode: c.code,
        invoiced: invoiced.toNumber(),
        effectiveInvoiced: effectiveInvoiced.toNumber(),
        collected: classCollected.toNumber(),
        outstanding: effectiveOutstanding.toNumber(),
        effectiveOutstanding: effectiveOutstanding.toNumber(),
        collectionRate: effectiveInvoiced.gt(0)
          ? Math.round((classCollected.toNumber() / effectiveInvoiced.toNumber()) * 100)
          : 0,
        enrolledStudentsCount: enrolledCount,
        hasFeeRule,
        feeRuleName,
        baseFeeAmount,
        autoCurrentMonthBaseAmount: autoCurrentMonthBaseAmount.toNumber(),
        isAutoBase,
        activeFeeRulesCount: feeConfigs.length,
      };
    });

    const exceptions = await this.prisma.paymentRevenueException.findMany({
      where: { status: 'PENDING' },
      take: 10,
    });

    const totalAutoBase = courseBreakdown.reduce((acc, c) => acc + c.autoCurrentMonthBaseAmount, 0);
    const totalCourseInvoiced = courseBreakdown.reduce((acc, c) => acc + c.invoiced, 0);
    const totalEffectiveInvoiced = courseBreakdown.reduce((acc, c) => acc + c.effectiveInvoiced, 0);
    const totalEffectiveOutstanding = courseBreakdown.reduce((acc, c) => acc + c.effectiveOutstanding, 0);
    const hasAnyInvoices = totalCourseInvoiced > 0;
    const isAutoBaseActive = !hasAnyInvoices && totalAutoBase > 0;
    const totalActiveFeeRules = classes.reduce((acc, c) => acc + (c.courseFeeConfigs?.length || 0), 0);

    return {
      kpis: {
        totalInvoiced: totalEffectiveInvoiced,
        effectiveTotalInvoiced: totalEffectiveInvoiced,
        totalCollected: totalCollected.toNumber(),
        outstandingReceivables: totalEffectiveOutstanding,
        effectiveOutstandingReceivables: totalEffectiveOutstanding,
        overdueAmount: totalOverdueForCycle.toNumber(),
        totalReversals: totalReversed.toNumber(),
        totalDiscounts: 0,
        totalInvoicesCount: courseBreakdown.reduce((acc, c) => acc + c.enrolledStudentsCount, 0),
        overdueInvoicesCount: totalOverdueCountForCycle,
        totalPaymentsCount: payments.length,
        pendingExceptionsCount: exceptions.length,
        autoCurrentMonthBaseAmount: totalAutoBase,
        isAutoBaseActive,
        activeFeeRulesCount: totalActiveFeeRules,
      },
      courseBreakdown,
      reconciliationExceptions: exceptions,
    };
  }

  // ==========================================
  // 7. INVOICES, RECEIPTS & LEGACY COMPATIBILITY
  // ==========================================

  async getFeePlans(academicYearId?: string) {
    const where: any = {};
    if (academicYearId) where.academicYearId = academicYearId;

    return this.prisma.feePlan.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        academicYear: true,
        _count: {
          select: { invoices: true },
        },
      },
    });
  }

  async createFeePlan(dto: CreateFeePlanDto) {
    const academicYear = await this.prisma.academicYear.findUnique({
      where: { id: dto.academicYearId },
    });
    if (!academicYear) {
      throw new NotFoundException(`Academic year ${dto.academicYearId} not found`);
    }

    return this.prisma.feePlan.create({
      data: {
        name: dto.name,
        academicYearId: dto.academicYearId,
        totalAmount: new Decimal(dto.totalAmount),
      },
      include: {
        academicYear: true,
      },
    });
  }

  async getInvoices(query: { studentId?: string; status?: InvoiceStatus; classId?: string; billingCycle?: string }) {
    const where: any = {};
    if (query.studentId) where.studentId = query.studentId;
    if (query.status) where.status = query.status;
    if (query.classId) where.classId = query.classId;

    const parsedCycle = parseBillingCycle(query.billingCycle);

    const invoices = await this.prisma.feeInvoice.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        student: true,
        feePlan: true,
        class: true,
        subject: true,
        batch: true,
        lines: true,
        adjustments: true,
        allocations: {
          where: { isReversed: false },
          include: {
            payment: true,
          },
        },
      },
    });

    if (parsedCycle) {
      return invoices.filter((inv) => isInvoiceInBillingCycle(inv, parsedCycle));
    }

    return invoices;
  }

  async getInvoiceById(id: string) {
    const invoice = await this.prisma.feeInvoice.findUnique({
      where: { id },
      include: {
        student: true,
        feePlan: true,
        class: true,
        subject: true,
        batch: true,
        courseFeeConfig: true,
        lines: true,
        adjustments: {
          include: {
            authorizedBy: {
              select: { firstName: true, lastName: true, email: true },
            },
          },
        },
        allocations: {
          include: {
            payment: {
              include: {
                recordedBy: {
                  select: { firstName: true, lastName: true, email: true },
                },
              },
            },
          },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException(`Invoice with ID ${id} not found`);
    }

    return invoice;
  }

  async createInvoice(dto: CreateInvoiceDto) {
    return this.createCourseInvoice(
      {
        studentId: dto.studentId,
        totalAmount: dto.totalAmount,
        dueDate: dto.dueDate,
        description: dto.description,
        lines: dto.lines?.map((l) => ({ description: l.description, amount: l.amount })),
      },
      undefined,
    );
  }

  async clearAllInvoices(actorId?: string) {
    // 1. Gather all payment proofs to delete
    const paymentsWithProofs = await this.prisma.payment.findMany({
      where: { proofObjectKey: { not: null } },
      select: { proofObjectKey: true },
    });
    const proofKeysToDelete = paymentsWithProofs
      .map((p) => p.proofObjectKey)
      .filter((k): k is string => Boolean(k));

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.staffSalaryLedger.deleteMany({ where: { paymentId: { not: null } } });
      await tx.paymentRevenueException.deleteMany({});
      await tx.paymentAllocation.deleteMany({});
      const deletedPayments = await tx.payment.deleteMany({});
      const deletedAdjustments = await tx.feeAdjustment.deleteMany({});
      const deletedLines = await tx.feeInvoiceLine.deleteMany({});
      const deletedInvoices = await tx.feeInvoice.deleteMany({});

      this.logger.log(
        `Cleared all invoices by Super Admin ${actorId || ''}: ${deletedInvoices.count} invoices, ${deletedPayments.count} payments, ${deletedAdjustments.count} adjustments, ${proofKeysToDelete.length} proofs`,
      );

      return {
        success: true,
        count: deletedInvoices.count,
        message: `Successfully cleared ${deletedInvoices.count} fee invoice(s), ${deletedPayments.count} payment(s), and ${proofKeysToDelete.length} payment proof(s).`,
      };
    });

    for (const key of proofKeysToDelete) {
      try {
        await this.s3StorageService.deleteFile(key);
      } catch (err: any) {
        this.logger.warn(`Failed to delete proof file ${key}: ${err.message}`);
      }
    }

    return result;
  }

  async deleteInvoiceById(id: string, actorId?: string) {
    const invoice = await this.prisma.feeInvoice.findUnique({
      where: { id },
      include: {
        allocations: {
          include: {
            payment: {
              include: {
                allocations: true,
              },
            },
          },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException(`Invoice with ID ${id} not found`);
    }

    const proofKeysToDelete: string[] = [];
    const paymentIdsToDelete: string[] = [];
    const partialPaymentsToAdjust: { paymentId: string; newAmount: Decimal }[] = [];

    // Analyze allocations and payment proofs linked to this invoice
    for (const alloc of invoice.allocations) {
      const payment = alloc.payment;
      if (!payment) continue;

      const otherAllocations = payment.allocations.filter((a) => a.invoiceId !== id);
      if (otherAllocations.length === 0) {
        // Payment was solely for this invoice; mark payment and proof for complete removal
        if (payment.proofObjectKey) {
          proofKeysToDelete.push(payment.proofObjectKey);
        }
        if (!paymentIdsToDelete.includes(payment.id)) {
          paymentIdsToDelete.push(payment.id);
        }
      } else {
        // Payment was split across multiple invoices; reduce payment amount
        const newAmount = Decimal.max(0, payment.amount.sub(alloc.allocatedAmount));
        partialPaymentsToAdjust.push({ paymentId: payment.id, newAmount });
      }
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Clean up salary ledgers & exceptions for payments being completely deleted
      if (paymentIdsToDelete.length > 0) {
        await tx.staffSalaryLedger.deleteMany({
          where: { paymentId: { in: paymentIdsToDelete } },
        });
        await tx.paymentRevenueException.deleteMany({
          where: { paymentId: { in: paymentIdsToDelete } },
        });
      }

      // 2. Adjust partial payments if any
      for (const adj of partialPaymentsToAdjust) {
        await tx.payment.update({
          where: { id: adj.paymentId },
          data: { amount: adj.newAmount },
        });
      }

      // 3. Delete payment allocations for this invoice
      await tx.paymentAllocation.deleteMany({ where: { invoiceId: id } });

      // 4. Delete payments that were solely for this invoice
      if (paymentIdsToDelete.length > 0) {
        await tx.payment.deleteMany({
          where: { id: { in: paymentIdsToDelete } },
        });
      }

      // 5. Delete adjustments, invoice lines, and the invoice itself
      await tx.feeAdjustment.deleteMany({ where: { invoiceId: id } });
      await tx.feeInvoiceLine.deleteMany({ where: { invoiceId: id } });
      await tx.feeInvoice.delete({ where: { id } });

      this.logger.log(
        `Invoice ${invoice.invoiceNumber} (${id}) deleted by Super Admin ${actorId || ''}. Cleared ${paymentIdsToDelete.length} payment(s), ${invoice.allocations.length} allocation(s), ${proofKeysToDelete.length} proof document(s).`,
      );

      return {
        success: true,
        message: `Invoice ${invoice.invoiceNumber} successfully deleted${paymentIdsToDelete.length > 0 ? ` along with ${paymentIdsToDelete.length} payment record(s) and proof document(s)` : ''}.`,
      };
    });

    // 6. Delete proof files from S3/local storage after the database transaction commits
    for (const proofKey of proofKeysToDelete) {
      try {
        await this.s3StorageService.deleteFile(proofKey);
      } catch (err: any) {
        this.logger.warn(`Could not delete storage file ${proofKey}: ${err.message}`);
      }
    }

    return result;
  }

  async updatePaymentById(id: string, dto: UpdatePaymentDto, actorId?: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      include: {
        allocations: {
          where: { isReversed: false },
          include: { invoice: true },
          orderBy: { id: 'asc' },
        },
      },
    });

    if (!payment) {
      throw new NotFoundException(`Payment with ID ${id} not found`);
    }

    if (payment.status === PaymentStatus.REVERSED) {
      throw new BadRequestException(`Reversed payment ${payment.receiptNumber} cannot be edited`);
    }

    const oldAmount = new Decimal(payment.amount);
    const nextAmount =
      dto.amount !== undefined && dto.amount !== null
        ? new Decimal(dto.amount).toDecimalPlaces(2)
        : oldAmount;

    if (nextAmount.lte(0)) {
      throw new BadRequestException('Payment amount must be greater than zero');
    }

    const amountChanged = !nextAmount.equals(oldAmount);

    let nextPaidAt = payment.paidAt;
    let paidAtChanged = false;
    if (dto.paidAt !== undefined && dto.paidAt.trim() !== '') {
      const parsedDate = new Date(dto.paidAt);
      if (Number.isNaN(parsedDate.getTime())) {
        throw new BadRequestException('Invalid payment date provided');
      }
      paidAtChanged = parsedDate.getTime() !== payment.paidAt.getTime();
      nextPaidAt = parsedDate;
    }

    const oldCycleMatch = payment.notes ? payment.notes.match(/\[Cycle:\s*([^\]]+)\]/i) : null;
    const oldCycleRaw =
      oldCycleMatch?.[1]?.trim() ||
      (payment.allocations[0]?.invoice?.configurationSnapshot as any)?.billingCycle ||
      payment.allocations[0]?.invoice?.billingPeriod ||
      null;
    const oldPayPeriod =
      (oldCycleRaw ? resolveCyclePeriodKeys(oldCycleRaw).payPeriod : null) ||
      `${payment.paidAt.getFullYear()}-${String(payment.paidAt.getMonth() + 1).padStart(2, '0')}`;

    let cycleChanged = false;
    let resolvedNextCycleLabel: string | null = null;
    let resolvedNextPayPeriod = oldPayPeriod;

    if (dto.billingCycle !== undefined && dto.billingCycle.trim() !== '') {
      const cycleKeys = resolveCyclePeriodKeys(dto.billingCycle);
      if (!cycleKeys.parsedCycle || !cycleKeys.payPeriod || !cycleKeys.cycleLabel) {
        throw new BadRequestException(
          'Please select a valid monthly Billing Cycle (e.g. November 2026)',
        );
      }
      resolvedNextCycleLabel = cycleKeys.cycleLabel;
      resolvedNextPayPeriod = cycleKeys.payPeriod;
      cycleChanged = resolvedNextPayPeriod !== oldPayPeriod;
    } else if (paidAtChanged && !oldCycleMatch) {
      resolvedNextPayPeriod = `${nextPaidAt.getFullYear()}-${String(nextPaidAt.getMonth() + 1).padStart(2, '0')}`;
    }

    let nextNotes = dto.notes !== undefined ? dto.notes.trim() : payment.notes || '';
    if (resolvedNextCycleLabel) {
      if (/\[Cycle:\s*[^\]]+\]/i.test(nextNotes)) {
        nextNotes = nextNotes.replace(/\[Cycle:\s*[^\]]+\]/i, `[Cycle: ${resolvedNextCycleLabel}]`);
      } else {
        nextNotes = [`[Cycle: ${resolvedNextCycleLabel}]`, nextNotes].filter(Boolean).join(' ');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      if ((amountChanged || cycleChanged) && (tx as any).staffSalaryLedger?.count) {
        const paidSalaryCount = await (tx as any).staffSalaryLedger.count({
          where: { paymentId: id, status: 'PAID', isReversed: false },
        });
        if (paidSalaryCount > 0) {
          throw new BadRequestException(
            'Cannot edit amount or billing cycle because linked faculty salary payout has already been PAID.',
          );
        }
      }

      const activeAllocs = payment.allocations || [];
      const allocOldSum = activeAllocs.reduce(
        (sum, a) => sum.add(a.allocatedAmount),
        new Decimal(0),
      );

      if (amountChanged && activeAllocs.length > 0) {
        let remainingNew = nextAmount;
        for (let i = 0; i < activeAllocs.length; i++) {
          const alloc = activeAllocs[i];
          const inv = alloc.invoice;
          const oldAllocAmt = new Decimal(alloc.allocatedAmount);

          const targetAllocAmt =
            i === activeAllocs.length - 1
              ? remainingNew
              : allocOldSum.gt(0)
                ? nextAmount.mul(oldAllocAmt).div(allocOldSum).toDecimalPlaces(2)
                : nextAmount.div(activeAllocs.length).toDecimalPlaces(2);

          if (targetAllocAmt.lt(0)) {
            throw new BadRequestException('Calculated allocation amount cannot be negative');
          }

          if (inv) {
            const maxInvAllowed = inv.balanceAmount.add(oldAllocAmt);
            if (targetAllocAmt.gt(maxInvAllowed)) {
              throw new BadRequestException(
                `Updated amount (₹${targetAllocAmt.toString()}) exceeds invoice ${inv.invoiceNumber} payable limit (₹${maxInvAllowed.toString()}).`,
              );
            }

            const newInvPaid = Decimal.max(0, inv.paidAmount.sub(oldAllocAmt).add(targetAllocAmt));
            const newInvBalance = Decimal.max(
              0,
              inv.balanceAmount.add(oldAllocAmt).sub(targetAllocAmt),
            );
            const newInvStatus = newInvBalance.lte(0)
              ? InvoiceStatus.PAID
              : newInvPaid.gt(0)
                ? InvoiceStatus.PARTIAL
                : InvoiceStatus.UNPAID;

            await tx.feeInvoice.update({
              where: { id: inv.id },
              data: {
                paidAmount: newInvPaid,
                balanceAmount: newInvBalance,
                status: newInvStatus,
                ...(resolvedNextCycleLabel
                  ? {
                      billingPeriod: resolvedNextCycleLabel,
                      configurationSnapshot: {
                        ...((inv.configurationSnapshot && typeof inv.configurationSnapshot === 'object'
                          ? (inv.configurationSnapshot as Record<string, any>)
                          : {})),
                        billingCycle: resolvedNextCycleLabel,
                      },
                    }
                  : {}),
              },
            });
          }

          await tx.paymentAllocation.update({
            where: { id: alloc.id },
            data: { allocatedAmount: targetAllocAmt },
          });

          remainingNew = remainingNew.sub(targetAllocAmt);
        }
      } else if (resolvedNextCycleLabel && activeAllocs.length > 0) {
        for (const alloc of activeAllocs) {
          const inv = alloc.invoice;
          if (!inv) continue;
          await tx.feeInvoice.update({
            where: { id: inv.id },
            data: {
              billingPeriod: resolvedNextCycleLabel,
              configurationSnapshot: {
                ...((inv.configurationSnapshot && typeof inv.configurationSnapshot === 'object'
                  ? (inv.configurationSnapshot as Record<string, any>)
                  : {})),
                billingCycle: resolvedNextCycleLabel,
              },
            },
          });
        }
      }

      const updatedPayment = await tx.payment.update({
        where: { id },
        data: {
          amount: nextAmount,
          paymentMethod: dto.paymentMethod ?? payment.paymentMethod,
          reference:
            dto.reference !== undefined ? dto.reference.trim() || null : payment.reference,
          notes: nextNotes || null,
          paidAt: nextPaidAt,
        },
      });

      if (amountChanged || cycleChanged || paidAtChanged) {
        if ((tx as any).staffSalaryLedger?.deleteMany) {
          await (tx as any).staffSalaryLedger.deleteMany({
            where: { paymentId: id, isReversed: false, status: { not: 'PAID' } },
          });
        }
        if ((tx as any).paymentRevenueException?.deleteMany) {
          await (tx as any).paymentRevenueException.deleteMany({ where: { paymentId: id } });
        }
        if (this.salaryService?.calculatePaymentSalaryRevenue) {
          await this.salaryService.calculatePaymentSalaryRevenue(id, tx);
        }

        if ((tx as any).staffAccrualLedger?.findMany) {
          if (cycleChanged || amountChanged) {
            const oldLedgers = await (tx as any).staffAccrualLedger.findMany({
              where: { studentId: payment.studentId, payPeriod: oldPayPeriod, type: 'ACCRUAL' },
            });
            for (const l of oldLedgers) {
              const cur = new Decimal(l.studentFeePaid || 0);
              const updatedPaid = cycleChanged
                ? Decimal.max(0, cur.sub(oldAmount))
                : Decimal.max(0, cur.sub(oldAmount).add(nextAmount));
              await (tx as any).staffAccrualLedger.update({
                where: { id: l.id },
                data: { studentFeePaid: updatedPaid },
              });
            }

            if (cycleChanged) {
              const newLedgers = await (tx as any).staffAccrualLedger.findMany({
                where: {
                  studentId: payment.studentId,
                  payPeriod: resolvedNextPayPeriod,
                  type: 'ACCRUAL',
                },
              });
              for (const l of newLedgers) {
                const cur = new Decimal(l.studentFeePaid || 0);
                await (tx as any).staffAccrualLedger.update({
                  where: { id: l.id },
                  data: { studentFeePaid: cur.add(nextAmount) },
                });
              }
            }
          }
        }
      }

      if ((tx as any).auditLog?.create) {
        await (tx as any).auditLog.create({
          data: {
            actorId: actorId || payment.recordedById,
            action: 'PAYMENT_UPDATED_BY_SUPER_ADMIN',
            entityType: 'Payment',
            entityId: id,
            details: {
              receiptNumber: payment.receiptNumber,
              before: {
                amount: oldAmount.toString(),
                paymentMethod: payment.paymentMethod,
                reference: payment.reference,
                payPeriod: oldPayPeriod,
                paidAt: payment.paidAt.toISOString(),
              },
              after: {
                amount: nextAmount.toString(),
                paymentMethod: updatedPayment.paymentMethod,
                reference: updatedPayment.reference,
                payPeriod: resolvedNextPayPeriod,
                paidAt: updatedPayment.paidAt.toISOString(),
              },
            },
          },
        });
      }

      this.logger.log(
        `Payment ${payment.receiptNumber} (${id}) updated by Super Admin ${actorId || ''}: ₹${oldAmount.toString()} -> ₹${nextAmount.toString()} (${oldPayPeriod} -> ${resolvedNextPayPeriod}).`,
      );

      return {
        success: true,
        payment: updatedPayment,
        message: `Payment ${payment.receiptNumber} updated successfully.`,
      };
    });
  }

  async deletePaymentById(id: string, actorId?: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      include: {
        allocations: {
          include: { invoice: true },
        },
      },
    });

    if (!payment) {
      throw new NotFoundException(`Payment with ID ${id} not found`);
    }

    const proofKeyToDelete = payment.proofObjectKey;
    const cycleMatch = payment.notes ? payment.notes.match(/\[Cycle:\s*([^\]]+)\]/i) : null;
    const cycleRaw =
      cycleMatch?.[1]?.trim() ||
      (payment.allocations[0]?.invoice?.configurationSnapshot as any)?.billingCycle ||
      payment.allocations[0]?.invoice?.billingPeriod ||
      null;
    const targetPayPeriod =
      (cycleRaw ? resolveCyclePeriodKeys(cycleRaw).payPeriod : null) ||
      `${payment.paidAt.getFullYear()}-${String(payment.paidAt.getMonth() + 1).padStart(2, '0')}`;

    const result = await this.prisma.$transaction(async (tx) => {
      if ((tx as any).staffSalaryLedger?.count) {
        const paidSalaryCount = await (tx as any).staffSalaryLedger.count({
          where: { paymentId: id, status: 'PAID', isReversed: false },
        });
        if (paidSalaryCount > 0) {
          throw new BadRequestException(
            `Cannot delete payment ${payment.receiptNumber} because linked faculty salary payout has already been PAID.`,
          );
        }
      }

      // 1. Restore balances on linked invoices for all non-reversed allocations
      for (const alloc of payment.allocations) {
        if (alloc.isReversed || !alloc.invoice) continue;
        const inv = alloc.invoice;
        const restoredPaid = Decimal.max(0, inv.paidAmount.sub(alloc.allocatedAmount));
        const restoredBalance = Decimal.min(
          inv.totalAmount,
          inv.balanceAmount.add(alloc.allocatedAmount),
        );
        const restoredStatus = restoredPaid.lte(0)
          ? InvoiceStatus.UNPAID
          : restoredBalance.lte(0)
            ? InvoiceStatus.PAID
            : InvoiceStatus.PARTIAL;

        await tx.feeInvoice.update({
          where: { id: inv.id },
          data: {
            paidAmount: restoredPaid,
            balanceAmount: restoredBalance,
            status: restoredStatus,
          },
        });
      }

      // 2. Clean up linked salary ledgers & exceptions
      if ((tx as any).staffSalaryLedger?.deleteMany) {
        await (tx as any).staffSalaryLedger.deleteMany({ where: { paymentId: id } });
      }
      if ((tx as any).paymentRevenueException?.deleteMany) {
        await (tx as any).paymentRevenueException.deleteMany({ where: { paymentId: id } });
      }

      // 3. Decrement StaffAccrualLedger studentFeePaid for the payment cycle if active
      if (payment.status === PaymentStatus.COMPLETED && (tx as any).staffAccrualLedger?.findMany) {
        const accrualLedgers = await (tx as any).staffAccrualLedger.findMany({
          where: { studentId: payment.studentId, payPeriod: targetPayPeriod, type: 'ACCRUAL' },
        });
        for (const l of accrualLedgers) {
          const curPaid = new Decimal(l.studentFeePaid || 0);
          await (tx as any).staffAccrualLedger.update({
            where: { id: l.id },
            data: { studentFeePaid: Decimal.max(0, curPaid.sub(payment.amount)) },
          });
        }
      }

      // 4. Delete allocations & payment row
      await tx.paymentAllocation.deleteMany({ where: { paymentId: id } });
      await tx.payment.delete({ where: { id } });

      // 5. Write audit log
      if ((tx as any).auditLog?.create) {
        await (tx as any).auditLog.create({
          data: {
            actorId: actorId || payment.recordedById,
            action: 'PAYMENT_DELETED_BY_SUPER_ADMIN',
            entityType: 'Payment',
            entityId: id,
            details: {
              receiptNumber: payment.receiptNumber,
              studentId: payment.studentId,
              amount: payment.amount.toString(),
              paymentMethod: payment.paymentMethod,
              payPeriod: targetPayPeriod,
              allocationsRestored: payment.allocations.filter((a) => !a.isReversed).length,
            },
          },
        });
      }

      this.logger.log(
        `Payment ${payment.receiptNumber} (${id}, ₹${payment.amount.toString()}) deleted by Super Admin ${actorId || ''}.`,
      );

      return {
        success: true,
        message: `Payment ${payment.receiptNumber} (₹${Number(payment.amount).toLocaleString('en-IN')}) deleted and invoice balance restored.`,
      };
    });

    if (proofKeyToDelete) {
      try {
        await this.s3StorageService.deleteFile(proofKeyToDelete);
      } catch (err: any) {
        this.logger.warn(`Could not delete storage file ${proofKeyToDelete}: ${err.message}`);
      }
    }

    return result;
  }

  async getReceipt(paymentId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        student: {
          include: {
            batchEnrollments: {
              where: { isActive: true },
              include: {
                batch: {
                  include: { class: true },
                },
                subject: true,
              },
            },
          },
        },
        recordedBy: {
          select: { firstName: true, lastName: true, email: true },
        },
        allocations: {
          include: {
            invoice: {
              include: {
                class: true,
                subject: true,
                batch: true,
              },
            },
          },
        },
      },
    });

    if (!payment) {
      throw new NotFoundException(`Payment ${paymentId} not found`);
    }

    const enrolledCourses = payment.student.batchEnrollments.map((e) => ({
      courseName: e.batch.class.name,
      batchName: e.batch.name,
      subjectName: e.subject?.name || null,
    }));

    return {
      academy: {
        name: 'RC Academy',
        tagline: 'Excellence in Education & AI Assessment',
        address: '123 Academy Blvd, Academic District',
        contact: '+91 98765 43210 / info@rcacademy.com',
      },
      receiptNumber: payment.receiptNumber,
      paymentDate: payment.paidAt,
      student: {
        id: payment.student.id,
        name: `${payment.student.firstName} ${payment.student.lastName}`,
        studentCode: payment.student.studentCode,
        admissionNumber: payment.student.admissionNumber,
        enrolledCourses,
      },
      payment: {
        id: payment.id,
        amount: payment.amount.toNumber(),
        paymentMethod: payment.paymentMethod,
        reference: payment.reference,
        notes: payment.notes,
        status: payment.status,
        reversedAt: payment.reversedAt,
        reversalReason: payment.reversalReason,
        recordedBy: `${payment.recordedBy.firstName} ${payment.recordedBy.lastName}`,
        proofObjectKey: (payment as any).proofObjectKey || null,
        proofFileName: (payment as any).proofFileName || null,
        proofFileSize: (payment as any).proofFileSize || null,
        proofMimeType: (payment as any).proofMimeType || null,
        hasProofAttachment: !!(payment as any).proofObjectKey,
      },
      allocations: payment.allocations.map((a) => ({
        invoiceNumber: a.invoice.invoiceNumber,
        courseName: a.invoice.class?.name || 'Standard Course',
        batchName: a.invoice.batch?.name || null,
        subjectName: a.invoice.subject?.name || null,
        allocatedAmount: a.allocatedAmount.toNumber(),
        invoiceTotal: a.invoice.totalAmount.toNumber(),
        invoiceRemainingBalance: a.invoice.balanceAmount.toNumber(),
        isReversed: a.isReversed,
      })),
    };
  }

  async getOutstandingReport() {
    const invoices = await this.prisma.feeInvoice.findMany({
      where: {
        status: { in: [InvoiceStatus.UNPAID, InvoiceStatus.PARTIAL] },
      },
      include: {
        student: true,
        class: true,
      },
      orderBy: { dueDate: 'asc' },
    });

    const now = new Date();
    let totalOutstanding = new Decimal(0);
    let totalOverdue = new Decimal(0);

    const studentMap = new Map<string, any>();

    for (const inv of invoices) {
      totalOutstanding = totalOutstanding.add(inv.balanceAmount);
      const isOverdue = inv.dueDate < now;
      if (isOverdue) {
        totalOverdue = totalOverdue.add(inv.balanceAmount);
      }

      if (!studentMap.has(inv.studentId)) {
        studentMap.set(inv.studentId, {
          studentId: inv.student.id,
          studentName: `${inv.student.firstName} ${inv.student.lastName}`,
          studentCode: inv.student.studentCode,
          totalOutstanding: new Decimal(0),
          overdueAmount: new Decimal(0),
          invoicesCount: 0,
        });
      }

      const rec = studentMap.get(inv.studentId);
      rec.totalOutstanding = rec.totalOutstanding.add(inv.balanceAmount);
      rec.invoicesCount += 1;
      if (isOverdue) {
        rec.overdueAmount = rec.overdueAmount.add(inv.balanceAmount);
      }
    }

    return {
      summary: {
        totalOutstanding: totalOutstanding.toNumber(),
        totalOverdue: totalOverdue.toNumber(),
        totalInvoicesCount: invoices.length,
        studentsCount: studentMap.size,
      },
      students: Array.from(studentMap.values()).map((s) => ({
        ...s,
        totalOutstanding: s.totalOutstanding.toNumber(),
        overdueAmount: s.overdueAmount.toNumber(),
      })),
    };
  }

  async getReconciliationReport(startDate?: string, endDate?: string) {
    const dateFilter: any = {};
    if (startDate) dateFilter.gte = new Date(startDate);
    if (endDate) dateFilter.lte = new Date(endDate);

    const wherePayment: any = {};
    if (startDate || endDate) wherePayment.paidAt = dateFilter;

    const payments = await this.prisma.payment.findMany({
      where: wherePayment,
    });

    let totalCollected = new Decimal(0);
    let totalReversed = new Decimal(0);
    const methodSummary: Record<string, { count: number; total: Decimal }> = {};

    for (const p of payments) {
      if (!methodSummary[p.paymentMethod]) {
        methodSummary[p.paymentMethod] = { count: 0, total: new Decimal(0) };
      }
      methodSummary[p.paymentMethod].count += 1;
      methodSummary[p.paymentMethod].total = methodSummary[p.paymentMethod].total.add(p.amount);

      if (p.status === PaymentStatus.COMPLETED) {
        totalCollected = totalCollected.add(p.amount);
      } else if (p.status === PaymentStatus.REVERSED) {
        totalReversed = totalReversed.add(p.amount);
      }
    }

    const whereInvoice: any = {};
    if (startDate || endDate) whereInvoice.createdAt = dateFilter;

    const invoices = await this.prisma.feeInvoice.findMany({
      where: whereInvoice,
    });

    let totalBilled = new Decimal(0);
    let totalPaidAgainstInvoices = new Decimal(0);
    let totalBalanceAgainstInvoices = new Decimal(0);

    for (const inv of invoices) {
      totalBilled = totalBilled.add(inv.totalAmount);
      totalPaidAgainstInvoices = totalPaidAgainstInvoices.add(inv.paidAmount);
      totalBalanceAgainstInvoices = totalBalanceAgainstInvoices.add(inv.balanceAmount);
    }

    const methodBreakdown: Record<string, { count: number; total: number }> = {};
    for (const [k, v] of Object.entries(methodSummary)) {
      methodBreakdown[k] = { count: v.count, total: v.total.toNumber() };
    }

    return {
      period: {
        startDate: startDate || 'ALL',
        endDate: endDate || 'ALL',
      },
      billing: {
        totalBilled: totalBilled.toNumber(),
        totalPaid: totalPaidAgainstInvoices.toNumber(),
        totalBalance: totalBalanceAgainstInvoices.toNumber(),
        invoicesCount: invoices.length,
      },
      collections: {
        totalCollected: totalCollected.toNumber(),
        totalReversed: totalReversed.toNumber(),
        netCollected: totalCollected.toNumber(),
        totalTransactions: payments.length,
        methodBreakdown,
      },
    };
  }

  private async getDefaultAdminId(): Promise<string> {
    const admin = await this.prisma.user.findFirst();
    return admin?.id || 'system-admin-uuid';
  }

  // ==========================================
  // 8. PAYMENT PROOF S3 STORAGE & RETRIEVAL (Delegated to FeesProofService)
  // ==========================================

  /**
   * Securely uploads proof binary to private S3 and persists object key & metadata in PostgreSQL
   */
  async uploadPaymentProof(
    paymentId: string,
    file: { buffer: Buffer; originalname: string; mimetype: string; size: number },
    actorId: string,
  ) {
    return this.feesProofService.uploadPaymentProof(paymentId, file, actorId);
  }

  /**
   * Generates a short-lived presigned download URL after verifying user authorization
   */
  async getPaymentProofUrl(paymentId: string, user: any) {
    return this.feesProofService.getPaymentProofUrl(paymentId, user);
  }

  async getAuthorizedLocalProofFile(key: string, user: any) {
    return this.feesProofService.getAuthorizedLocalProofFile(key, user);
  }

  getS3StorageService(): S3StorageService {
    return this.feesProofService.getS3StorageService();
  }
}

