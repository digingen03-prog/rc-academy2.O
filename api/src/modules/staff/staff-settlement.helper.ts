import { Decimal } from '@prisma/client/runtime/library';
import { z } from 'zod';

export type StudentTier = 'ALL' | 'TWO_SUBJECTS' | 'SINGLE' | 'SINGLE_SUBJECT' | 'CUSTOM';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export type SettlementRuleMode =
  | 'STUDENT_TIER_BASED'
  | 'PER_STUDENT_FIXED'
  | 'REVENUE_SHARE_PERCENTAGE'
  | 'LEGACY';

export type TierCalculationType = 'PERCENTAGE' | 'FIXED_AMOUNT';

export const TierConfigItemSchema = z.object({
  type: z.enum(['FIXED_AMOUNT', 'PERCENTAGE']),
  value: z.number().min(0),
});

export const CompensationRuleSchema = z.object({
  mode: z.enum(['STUDENT_TIER_BASED', 'PER_STUDENT_FIXED', 'REVENUE_SHARE_PERCENTAGE', 'LEGACY']),
  config: z
    .object({
      allSubjects: TierConfigItemSchema.optional(),
      twoSubjects: TierConfigItemSchema.optional(),
      singleSubject: TierConfigItemSchema.optional(),
      perStudentAmount: z.number().min(0).optional(),
      staffSharePercentage: z.number().min(0).max(100).optional(),
      customFallbackTier: z.enum(['ALL', 'TWO_SUBJECTS', 'SINGLE']).optional(),
      percentageBasis: z.enum(['PAID_AMOUNT', 'BILLED_AMOUNT']).optional(),
      subjectId: z.string().optional(),
      billingPeriod: z.string().optional(),
      settlementTrigger: z.string().optional(),
      marginPct: z.number().min(0).max(100).optional(),
      label: z.string().optional(),
      notes: z.string().optional(),
    })
    .optional(),
});

export type CompensationRule = z.infer<typeof CompensationRuleSchema>;

export interface StaffSettlementTierItem {
  type: TierCalculationType;
  value: number;
}

export interface StaffSettlementConfig {
  mode: SettlementRuleMode;
  allSubjects?: StaffSettlementTierItem;
  singleSubject?: StaffSettlementTierItem;
  twoSubjects?: StaffSettlementTierItem;
  perStudentAmount?: number;
  staffSharePercentage?: number;
  customFallbackTier?: 'ALL' | 'TWO_SUBJECTS' | 'SINGLE';
  percentageBasis?: 'PAID_AMOUNT' | 'BILLED_AMOUNT';
  subjectId?: string;
  billingPeriod?: string;
  settlementTrigger?: string;
  marginPct?: number;
  label?: string;
  notes?: string;
}

export interface ParsedStaffSettlementRule {
  mode: SettlementRuleMode;
  displayText: string;
  badgeText: string;
  config: StaffSettlementConfig | null;
}

/**
 * Parses any staff compensationRule (JSON object, JSON string, or legacy identifier).
 */
export function parseStaffSettlementRule(
  rawRule?: any,
  fallbackShare: number = 70,
): ParsedStaffSettlementRule {
  if (!rawRule) {
    return {
      mode: 'REVENUE_SHARE_PERCENTAGE',
      displayText: `${fallbackShare}% Pool Share`,
      badgeText: `${fallbackShare}% Pool`,
      config: {
        mode: 'REVENUE_SHARE_PERCENTAGE',
        staffSharePercentage: fallbackShare,
      },
    };
  }

  let parsed: any = rawRule;
  if (typeof rawRule === 'string' && rawRule.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(rawRule);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === 'object') {
    const mode = parsed.mode || 'STUDENT_TIER_BASED';
    const cfg = parsed.config || parsed;

    if (mode === 'STUDENT_TIER_BASED') {
      const allDesc = cfg.allSubjects
        ? cfg.allSubjects.type === 'PERCENTAGE'
          ? `${cfg.allSubjects.value}%`
          : `₹${Number(cfg.allSubjects.value).toLocaleString('en-IN')}`
        : 'N/A';
      const singleDesc = cfg.singleSubject
        ? cfg.singleSubject.type === 'PERCENTAGE'
          ? `${cfg.singleSubject.value}%`
          : `₹${Number(cfg.singleSubject.value).toLocaleString('en-IN')}`
        : 'N/A';
      return {
        mode: 'STUDENT_TIER_BASED',
        displayText: `Tiered Rule: All (${allDesc}) | Single (${singleDesc})`,
        badgeText: `All ${allDesc} • Single ${singleDesc}`,
        config: {
          mode: 'STUDENT_TIER_BASED',
          allSubjects: cfg.allSubjects,
          twoSubjects: cfg.twoSubjects,
          singleSubject: cfg.singleSubject,
          customFallbackTier: cfg.customFallbackTier,
          percentageBasis: cfg.percentageBasis,
          billingPeriod: cfg.billingPeriod,
          settlementTrigger: cfg.settlementTrigger,
          marginPct: cfg.marginPct,
        },
      };
    }

    if (mode === 'PER_STUDENT_FIXED') {
      const amt = cfg.perStudentAmount || 0;
      return {
        mode: 'PER_STUDENT_FIXED',
        displayText: `Fixed ₹${amt.toLocaleString('en-IN')} per Student`,
        badgeText: `₹${amt.toLocaleString('en-IN')}/Student`,
        config: {
          mode: 'PER_STUDENT_FIXED',
          perStudentAmount: amt,
          subjectId: cfg.subjectId,
          billingPeriod: cfg.billingPeriod,
          label: cfg.label,
        },
      };
    }

    if (mode === 'REVENUE_SHARE_PERCENTAGE') {
      const share = cfg.staffSharePercentage ?? fallbackShare;
      return {
        mode: 'REVENUE_SHARE_PERCENTAGE',
        displayText: `${share}% Revenue Share`,
        badgeText: `${share}% Pool`,
        config: {
          mode: 'REVENUE_SHARE_PERCENTAGE',
          staffSharePercentage: share,
          percentageBasis: cfg.percentageBasis,
        },
      };
    }
  }

  // Handle legacy string patterns
  if (rawRule === 'REVENUE_SHARE_70_30') {
    return {
      mode: 'REVENUE_SHARE_PERCENTAGE',
      displayText: '70/30 Standard Revenue Share',
      badgeText: '70% Pool',
      config: { mode: 'REVENUE_SHARE_PERCENTAGE', staffSharePercentage: 70 },
    };
  }

  if (rawRule === 'FULL_POOL_100') {
    return {
      mode: 'REVENUE_SHARE_PERCENTAGE',
      displayText: '100% Direct Payout',
      badgeText: '100% Direct',
      config: { mode: 'REVENUE_SHARE_PERCENTAGE', staffSharePercentage: 100 },
    };
  }

  return {
    mode: 'LEGACY',
    displayText: typeof rawRule === 'string' ? rawRule : 'Custom Rule',
    badgeText: 'Custom',
    config: null,
  };
}

export interface SettlementCalculationInput {
  compensationRule: unknown;
  studentTier: StudentTier;
  collectedAmount: Decimal; // actual amount the student paid this event
  defaultStaffRate?: number | Decimal; // legacy fallback only
  studentFee?: Decimal | number; // base student fee for this tier (for realizedAmount calculation)
}

export interface SettlementCalculationOutput {
  staffPoolAmount: Decimal; // = fixed amount for tier (entitlement)
  academyShareAmount: Decimal;
  realizedAmount: Decimal; // = min(staffPoolAmount, collected × ratio) — for display
  ruleApplied: string;
  tierUsed: StudentTier;
  // Backwards-compatibility properties for existing salary calculations
  earnedAmount: Decimal;
  staffPoolRate: Decimal;
  academyShareRate: Decimal;
}

/**
 * Calculates earnings for a faculty assignment based on fixed student tier amount or fallback rule.
 * Entitlement accrues as a fixed rupee amount and is NOT capped by collectedAmount.
 */
export function calculateStaffSettlement(
  input: SettlementCalculationInput,
): SettlementCalculationOutput {
  const { compensationRule, studentTier, collectedAmount, defaultStaffRate = 70, studentFee } = input;
  const numericDefaultRate = Number(defaultStaffRate) || 70;

  // Normalize SINGLE_SUBJECT to SINGLE
  const normalizedTier: StudentTier = studentTier === 'SINGLE_SUBJECT' ? 'SINGLE' : studentTier;

  let parsedRule: any = compensationRule;
  if (typeof compensationRule === 'string') {
    try {
      parsedRule = JSON.parse(compensationRule);
    } catch {
      parsedRule = {
        mode: 'REVENUE_SHARE_PERCENTAGE',
        config: { staffSharePercentage: numericDefaultRate },
      };
    }
  }

  if (!parsedRule) {
    parsedRule = {
      mode: 'REVENUE_SHARE_PERCENTAGE',
      config: { staffSharePercentage: numericDefaultRate },
    };
  }

  // If parsed rule has no nested `config` wrapper but has properties at root, normalize it
  if (parsedRule.mode && !parsedRule.config && (parsedRule.allSubjects || parsedRule.perStudentAmount || parsedRule.staffSharePercentage)) {
    parsedRule = {
      mode: parsedRule.mode,
      config: {
        allSubjects: parsedRule.allSubjects,
        twoSubjects: parsedRule.twoSubjects,
        singleSubject: parsedRule.singleSubject,
        perStudentAmount: parsedRule.perStudentAmount,
        staffSharePercentage: parsedRule.staffSharePercentage,
        customFallbackTier: parsedRule.customFallbackTier,
        percentageBasis: parsedRule.percentageBasis,
      },
    };
  }

  // Validate with zod
  const zodResult = CompensationRuleSchema.safeParse(parsedRule);
  if (!zodResult.success) {
    throw new ValidationError(`MALFORMED_COMPENSATION_RULE: ${zodResult.error.message}`);
  }

  const validRule = zodResult.data;
  const config = validRule.config || {};

  let staffPoolAmount: Decimal = new Decimal(0);
  let effectiveTier: StudentTier = normalizedTier;
  let ruleApplied = '';
  let isPercentageCalculation = false;

  if (validRule.mode === 'STUDENT_TIER_BASED') {
    // Check CUSTOM tier handling
    if (normalizedTier === 'CUSTOM') {
      if (!config.customFallbackTier) {
        throw new ValidationError('CUSTOM_TIER_NOT_SUPPORTED_WITHOUT_FALLBACK');
      }
      effectiveTier = config.customFallbackTier;
    }

    let targetTierConfig: z.infer<typeof TierConfigItemSchema> | undefined;
    if (effectiveTier === 'ALL') {
      targetTierConfig = config.allSubjects;
      if (!targetTierConfig) {
        throw new ValidationError('MISSING_TIER_CONFIG:ALL');
      }
    } else if (effectiveTier === 'TWO_SUBJECTS') {
      targetTierConfig = config.twoSubjects;
      if (!targetTierConfig) {
        throw new ValidationError('MISSING_TIER_CONFIG:TWO_SUBJECTS');
      }
    } else if (effectiveTier === 'SINGLE') {
      targetTierConfig = config.singleSubject;
      if (!targetTierConfig) {
        throw new ValidationError('MISSING_TIER_CONFIG:SINGLE');
      }
    } else {
      throw new ValidationError(`MISSING_TIER_CONFIG:${effectiveTier}`);
    }

    if (targetTierConfig.type === 'FIXED_AMOUNT') {
      // Entitlement is fixed amount — DO NOT cap at collectedAmount
      staffPoolAmount = new Decimal(targetTierConfig.value);
      ruleApplied = `FIXED_AMOUNT_${effectiveTier}_${targetTierConfig.value}`;
    } else {
      // PERCENTAGE mode
      isPercentageCalculation = true;
      const rate = new Decimal(targetTierConfig.value);
      staffPoolAmount = collectedAmount.mul(rate).div(100);
      ruleApplied = `PERCENTAGE_${effectiveTier}_${rate.toFixed(1)}%`;
    }
  } else if (validRule.mode === 'PER_STUDENT_FIXED') {
    if (config.perStudentAmount === undefined) {
      throw new ValidationError('MISSING_CONFIG:perStudentAmount');
    }
    staffPoolAmount = new Decimal(config.perStudentAmount);
    ruleApplied = `PER_STUDENT_FIXED_${config.perStudentAmount}`;
  } else if (validRule.mode === 'REVENUE_SHARE_PERCENTAGE') {
    isPercentageCalculation = true;
    const share = config.staffSharePercentage ?? numericDefaultRate;
    staffPoolAmount = collectedAmount.mul(new Decimal(share)).div(100);
    ruleApplied = `REVENUE_SHARE_${share}%`;
  } else {
    // LEGACY fallback
    isPercentageCalculation = true;
    staffPoolAmount = collectedAmount.mul(new Decimal(numericDefaultRate)).div(100);
    ruleApplied = `LEGACY_${numericDefaultRate}%`;
  }

  // Round staffPoolAmount HALF_UP to 2 decimal places
  staffPoolAmount = staffPoolAmount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  // academyShareAmount = max(0, collectedAmount - staffPoolAmount)
  const academyShareAmount = Decimal.max(
    new Decimal(0),
    collectedAmount.sub(staffPoolAmount),
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  // Calculate effective rates for legacy consumers
  let staffPoolRate = new Decimal(numericDefaultRate);
  if (collectedAmount.gt(0)) {
    staffPoolRate = Decimal.min(new Decimal(100), staffPoolAmount.mul(100).div(collectedAmount));
  }
  staffPoolRate = staffPoolRate.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const academyShareRate = Decimal.max(new Decimal(0), new Decimal(100).sub(staffPoolRate)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  // realizedAmount (display only) = for PAID_AMOUNT % rules, staffPoolAmount is already computed from collectedAmount
  let realizedAmount = new Decimal(0);
  const effectiveStudentFee = studentFee ? new Decimal(studentFee) : null;

  if (isPercentageCalculation && config.percentageBasis !== 'BILLED_AMOUNT') {
    realizedAmount = staffPoolAmount;
  } else if (effectiveStudentFee && effectiveStudentFee.gt(0)) {
    const ratio = collectedAmount.div(effectiveStudentFee);
    realizedAmount = staffPoolAmount.mul(ratio);
  } else {
    realizedAmount = Decimal.min(staffPoolAmount, collectedAmount);
  }

  realizedAmount = Decimal.max(
    new Decimal(0),
    Decimal.min(staffPoolAmount, realizedAmount),
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  return {
    staffPoolAmount,
    academyShareAmount,
    realizedAmount,
    ruleApplied,
    tierUsed: effectiveTier,
    earnedAmount: staffPoolAmount,
    staffPoolRate,
    academyShareRate,
  };
}

export interface SubjectFeeItem {
  subjectId: string;
  catalogFee: Decimal | number;
}

export interface SubjectFeeAllocationInput {
  netPackageFee: Decimal | number;
  subjects: SubjectFeeItem[];
}

export interface SubjectFeeAllocationResult {
  allocations: {
    subjectId: string;
    allocatedFee: Decimal;
    weight: Decimal;
  }[];
  totalAllocated: Decimal;
}

/**
 * Deterministically allocates a net package fee across enrolled subjects using catalog fee weights
 * with exact penny-reconciliation (the sum of allocations equals netPackageFee to the exact cent).
 */
export function allocatePackageFeeToSubjects(
  input: SubjectFeeAllocationInput,
): SubjectFeeAllocationResult {
  const netPkg = new Decimal(input.netPackageFee).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const subjects = input.subjects || [];

  if (subjects.length === 0) {
    return { allocations: [], totalAllocated: new Decimal(0) };
  }

  const totalCatalog = subjects.reduce(
    (sum, s) => sum.add(new Decimal(s.catalogFee)),
    new Decimal(0),
  );

  if (totalCatalog.lte(0)) {
    // Equal distribution with penny reconciliation on last subject
    const equalShare = netPkg.div(subjects.length).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    let runningTotal = new Decimal(0);
    const allocations = subjects.map((s, idx) => {
      let amt = equalShare;
      if (idx === subjects.length - 1) {
        amt = netPkg.sub(runningTotal);
      } else {
        runningTotal = runningTotal.add(amt);
      }
      return {
        subjectId: s.subjectId,
        allocatedFee: amt,
        weight: new Decimal(1).div(subjects.length).toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
      };
    });
    return { allocations, totalAllocated: netPkg };
  }

  let runningAllocated = new Decimal(0);
  const allocations = subjects.map((s, idx) => {
    const catalog = new Decimal(s.catalogFee);
    const weight = catalog.div(totalCatalog);
    let allocatedFee: Decimal;

    if (idx === subjects.length - 1) {
      // Final subject absorbs rounding remainder to ensure exact penny reconciliation
      allocatedFee = netPkg.sub(runningAllocated);
    } else {
      allocatedFee = netPkg.mul(weight).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      runningAllocated = runningAllocated.add(allocatedFee);
    }

    return {
      subjectId: s.subjectId,
      allocatedFee,
      weight: weight.toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
    };
  });

  return { allocations, totalAllocated: netPkg };
}

export interface SalaryProrationResult {
  fullMonthlySalary: number;
  daysInMonth: number;
  daysWorked: number;
  proratedSalary: number;
  isProrated: boolean;
  joiningDate: string;
  month: string;
}

/**
 * Calculates monthly salary entitlement prorated from joining date for fixed salary staff.
 * If joined during the target month: (salary * daysWorked) / daysInMonth.
 * If joined in prior months: full monthly salary.
 * If joined in future months: 0.
 */
export function calculateMonthlySalaryProration(
  fixedSalary: number,
  joiningDateInput: Date | string | null | undefined,
  targetMonth: string,
): SalaryProrationResult {
  const [yearStr, monthStr] = targetMonth.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10); // 1-12
  const daysInMonth = new Date(year, month, 0).getDate();

  if (!joiningDateInput || isNaN(fixedSalary) || fixedSalary <= 0) {
    return {
      fullMonthlySalary: fixedSalary || 0,
      daysInMonth,
      daysWorked: daysInMonth,
      proratedSalary: fixedSalary || 0,
      isProrated: false,
      joiningDate: '',
      month: targetMonth,
    };
  }

  const joinDate = new Date(joiningDateInput);
  const joinYear = joinDate.getFullYear();
  const joinMonth = joinDate.getMonth() + 1; // 1-12
  const joinDay = joinDate.getDate();

  // Joined in a future month: 0 settlement for this past month
  if (joinYear > year || (joinYear === year && joinMonth > month)) {
    return {
      fullMonthlySalary: fixedSalary,
      daysInMonth,
      daysWorked: 0,
      proratedSalary: 0,
      isProrated: true,
      joiningDate: joinDate.toISOString().split('T')[0],
      month: targetMonth,
    };
  }

  // Joined before target month: full monthly salary
  if (joinYear < year || (joinYear === year && joinMonth < month)) {
    return {
      fullMonthlySalary: fixedSalary,
      daysInMonth,
      daysWorked: daysInMonth,
      proratedSalary: fixedSalary,
      isProrated: false,
      joiningDate: joinDate.toISOString().split('T')[0],
      month: targetMonth,
    };
  }

  // Joined during target month: prorate from joinDay to month end
  const daysWorked = Math.max(0, daysInMonth - joinDay + 1);
  const proratedSalary = Math.round((fixedSalary * daysWorked) / daysInMonth);

  return {
    fullMonthlySalary: fixedSalary,
    daysInMonth,
    daysWorked,
    proratedSalary,
    isProrated: daysWorked < daysInMonth,
    joiningDate: joinDate.toISOString().split('T')[0],
    month: targetMonth,
  };
}

/**
 * Resolves the configured net student fee for a given Standard (classId) and StudentTier from active CourseFeeConfigs.
 */
export function resolveStudentFeeForTier(
  feeConfigs: any[],
  classId?: string | null,
  tier?: string | null,
  subjectId?: string | null,
  fallbackAmount: number = 5000,
): number {
  if (!classId || !Array.isArray(feeConfigs) || feeConfigs.length === 0) {
    return fallbackAmount;
  }

  const classConfigs = feeConfigs.filter((c) => c.classId === classId && c.isActive !== false);
  if (classConfigs.length === 0) {
    return fallbackAmount;
  }

  const normalizedTier =
    tier === 'TWO_SUBJECTS'
      ? 'TWO_SUBJECTS'
      : tier === 'SINGLE' || tier === 'SINGLE_SUBJECT' || tier === 'CUSTOM'
      ? 'SINGLE'
      : 'ALL';

  const directTierCfg = classConfigs.find(
    (c) =>
      Number(c.allSubjectsFee || 0) > 0 ||
      Number(c.twoSubjectsFee || 0) > 0 ||
      Number(c.singleSubjectFee || 0) > 0,
  );
  if (directTierCfg) {
    if (normalizedTier === 'ALL' && Number(directTierCfg.allSubjectsFee || 0) > 0) {
      return Number(directTierCfg.allSubjectsFee);
    }
    if (normalizedTier === 'TWO_SUBJECTS' && Number(directTierCfg.twoSubjectsFee || 0) > 0) {
      return Number(directTierCfg.twoSubjectsFee);
    }
    if (normalizedTier === 'SINGLE' && Number(directTierCfg.singleSubjectFee || 0) > 0) {
      return Number(directTierCfg.singleSubjectFee);
    }
  }

  const getConfigTier = (c: any): 'ALL' | 'TWO_SUBJECTS' | 'SINGLE' => {
    const discounts = Array.isArray(c.allowedDiscounts) ? c.allowedDiscounts : [];
    const tierDisc = discounts.find((d: any) => d && (d.tier || d.type));
    if (tierDisc?.tier === 'TWO_SUBJECTS' || tierDisc?.type === 'TWO_SUBJECTS_BUNDLE') {
      return 'TWO_SUBJECTS';
    }
    if (
      tierDisc?.tier === 'SINGLE_SUBJECT' ||
      tierDisc?.tier === 'SINGLE' ||
      tierDisc?.type === 'SINGLE_SUBJECT'
    ) {
      return 'SINGLE';
    }
    if (tierDisc?.tier === 'ALL' || tierDisc?.type === 'ALL_SUBJECTS_BUNDLE') {
      return 'ALL';
    }
    if (c.subjectId) {
      return 'SINGLE';
    }
    const lowerName = (c.name || '').toLowerCase();
    if (lowerName.includes('2 subject') || lowerName.includes('2 course')) {
      return 'TWO_SUBJECTS';
    }
    if (lowerName.includes('1 subject') || lowerName.includes('1 course')) {
      return 'SINGLE';
    }
    return 'ALL';
  };

  const getNetConfigAmount = (c: any): number => {
    if (!c) return fallbackAmount;
    const discounts = Array.isArray(c.allowedDiscounts) ? c.allowedDiscounts : [];
    const disc = discounts.find((d: any) => d && Number(d.amount) > 0);
    return Math.max(0, Number(c.amount || 0) - (disc ? Number(disc.amount) || 0 : 0));
  };

  if (normalizedTier === 'SINGLE' && subjectId) {
    const exactSubCfg = classConfigs.find((c) => c.subjectId === subjectId);
    if (exactSubCfg) return getNetConfigAmount(exactSubCfg);
  }

  const matchingTierCfg = classConfigs.find((c) => getConfigTier(c) === normalizedTier);
  if (matchingTierCfg) {
    return getNetConfigAmount(matchingTierCfg);
  }

  return getNetConfigAmount(classConfigs[0]);
}

export interface AssignmentMatchScope {
  classId?: string | null;
  batchId?: string | null;
  subjectId?: string | null;
}

export interface StudentEnrollmentMatchRow {
  batchId?: string | null;
  subjectId?: string | null;
  classId?: string | null;
  batch?: { classId?: string | null } | null;
}

/**
 * Strictly checks whether a student's active enrollments satisfy a StaffCourseAssignment.
 * - When `assign.subjectId` is set: the student MUST have an active enrollment with that exact `subjectId`
 *   (and matching `batchId` if `assign.batchId` is set). Enrollments with `subjectId = null` or other
 *   subjects NEVER satisfy a subject-specific assignment.
 * - When `assign.subjectId` is null/empty: the student must have an active enrollment in `assign.classId`
 *   (and matching `batchId` if `assign.batchId` is set).
 */
export function doesStudentEnrollmentsMatchAssignment(
  assign: AssignmentMatchScope,
  enrollments: StudentEnrollmentMatchRow[],
): boolean {
  if (!assign || !Array.isArray(enrollments) || enrollments.length === 0) {
    return false;
  }

  return enrollments.some((en) => {
    const enClassId = en.classId ?? en.batch?.classId ?? null;
    if (assign.classId && enClassId && enClassId !== assign.classId) {
      return false;
    }
    if (assign.batchId && en.batchId !== assign.batchId) {
      return false;
    }
    if (assign.subjectId) {
      return en.subjectId === assign.subjectId;
    }
    return true;
  });
}

export interface InvoiceScopeResolutionOptions {
  enrolledSubjectCount?: number;
  classId?: string | null;
  studentTier?: StudentTier | null;
  feeConfigs?: any[];
  hasDistinctSubjectInvoicesInClass?: boolean;
}

/**
 * Resolves true net payable on an invoice whether discounts were subtracted from
 * `totalAmount` on adjustment/collection (`totalAmount = net`) or kept gross (`totalAmount - discountAmount`).
 */
export function getInvoiceNetPayable(
  invoice:
    | {
        totalAmount?: unknown;
        discountAmount?: unknown;
        paidAmount?: unknown;
        balanceAmount?: unknown;
        status?: string | null;
      }
    | null
    | undefined,
): number {
  if (!invoice) return 0;
  const hasPaidAndBalance =
    invoice.paidAmount !== undefined &&
    invoice.paidAmount !== null &&
    invoice.balanceAmount !== undefined &&
    invoice.balanceAmount !== null;

  if (hasPaidAndBalance) {
    const paidPlusBalance = Number(invoice.paidAmount || 0) + Number(invoice.balanceAmount || 0);
    if (paidPlusBalance > 0 || invoice.status === 'PAID') {
      return Math.max(0, paidPlusBalance);
    }
  }

  return Math.max(0, Number(invoice.totalAmount || 0) - Number(invoice.discountAmount || 0));
}

export function getInvoiceGrossAmount(
  invoice:
    | {
        totalAmount?: unknown;
        discountAmount?: unknown;
        paidAmount?: unknown;
        balanceAmount?: unknown;
        status?: string | null;
      }
    | null
    | undefined,
): number {
  if (!invoice) return 0;
  const net = getInvoiceNetPayable(invoice);
  const disc = Math.max(0, Number(invoice.discountAmount || 0));
  return Math.max(Number(invoice.totalAmount || 0), net + disc);
}

/**
 * Extracts explicit single-subject scope from an invoice ONLY when it genuinely targets one
 * standalone subject. Legacy/consolidated multi-subject invoices (whose `subjectId` or single
 * line fell back to the student's first enrollment) return `null` (class-wide across the
 * student's enrolled subjects in that Standard).
 */
export function resolveEffectiveInvoiceSubjectId(
  invoice:
    | {
        classId?: string | null;
        subjectId?: string | null;
        courseFeeConfigId?: string | null;
        totalAmount?: unknown;
        discountAmount?: unknown;
        paidAmount?: unknown;
        balanceAmount?: unknown;
        status?: string | null;
        configurationSnapshot?: any;
        lines?: Array<{ subjectId?: string | null; description?: string | null }>;
      }
    | null
    | undefined,
  options?: InvoiceScopeResolutionOptions,
): string | null {
  if (!invoice) return null;

  const lines = Array.isArray(invoice.lines) ? invoice.lines : [];
  const lineSubjects = Array.from(
    new Set(lines.map((l) => l?.subjectId).filter(Boolean) as string[]),
  );
  if (lineSubjects.length >= 2) {
    return null;
  }

  const rawSubjectId = invoice.subjectId || (lineSubjects.length === 1 ? lineSubjects[0] : null);
  if (!rawSubjectId) {
    return null;
  }

  // 1. Line description explicitly lists "All Subjects" or multiple comma-separated subjects: e.g. "(Chemistry, Mathematics)"
  for (const line of lines) {
    const desc = String(line?.description || '');
    if (!desc) continue;
    if (/all\s+subjects/i.test(desc)) {
      return null;
    }
    const parenGroups = desc.match(/\(([^)]+)\)/g) || [];
    if (parenGroups.some((g) => g.includes(','))) {
      return null;
    }
  }

  // 2. Invoice config snapshot or CourseFeeConfig indicates a class-wide/multi-subject package rule
  const enrolledSubjectCount = options?.enrolledSubjectCount ?? 0;
  const cfgSnap = invoice.configurationSnapshot?.configSnapshot;
  const linkedCfg =
    cfgSnap ||
    (invoice.courseFeeConfigId && Array.isArray(options?.feeConfigs)
      ? options!.feeConfigs!.find((c: any) => c.id === invoice.courseFeeConfigId)
      : null);

  if (linkedCfg && !linkedCfg.subjectId && enrolledSubjectCount >= 2) {
    return null;
  }

  // 3. When a student is enrolled in >= 2 subjects without separate per-subject invoices in that
  // class/cycle, a single invoice whose gross fee meets or exceeds the multi-subject tier fee is
  // consolidated across all enrolled subjects (not restricted to the legacy fallback subjectId).
  if (
    enrolledSubjectCount >= 2 &&
    !options?.hasDistinctSubjectInvoicesInClass &&
    Array.isArray(options?.feeConfigs) &&
    options!.feeConfigs!.length > 0
  ) {
    const classId = invoice.classId || options?.classId;
    const tier: StudentTier =
      options?.studentTier || (enrolledSubjectCount === 2 ? 'TWO_SUBJECTS' : 'ALL');
    const consolidatedFee = resolveStudentFeeForTier(options.feeConfigs, classId, tier, null);
    const singleFee = resolveStudentFeeForTier(options.feeConfigs, classId, 'SINGLE', rawSubjectId);
    const gross = getInvoiceGrossAmount(invoice);
    if (consolidatedFee > singleFee && gross >= consolidatedFee) {
      return null;
    }
  }

  return rawSubjectId;
}

/**
 * Checks whether an invoice's explicit subject scope matches a staff assignment.
 * - If the invoice genuinely targets a single explicit subjectId, it only matches
 *   assignments for that same subjectId (or class-wide assignments with subjectId = null).
 * - Consolidated/multi-subject invoices (or legacy fallback-tagged consolidated invoices)
 *   match any assignment in that class covering the student's enrolled subjects.
 */
export function doesInvoiceScopeMatchAssignment(
  invoice:
    | {
        classId?: string | null;
        subjectId?: string | null;
        courseFeeConfigId?: string | null;
        totalAmount?: unknown;
        discountAmount?: unknown;
        paidAmount?: unknown;
        balanceAmount?: unknown;
        status?: string | null;
        configurationSnapshot?: any;
        lines?: Array<{ subjectId?: string | null; description?: string | null }>;
      }
    | null
    | undefined,
  assignSubjectId?: string | null,
  options?: InvoiceScopeResolutionOptions,
): boolean {
  if (!invoice || !assignSubjectId) {
    return true;
  }

  const effectiveSubjectId = resolveEffectiveInvoiceSubjectId(invoice, options);
  if (effectiveSubjectId) {
    return effectiveSubjectId === assignSubjectId;
  }

  const lineSubjects = Array.from(
    new Set(
      (Array.isArray(invoice.lines) ? invoice.lines : [])
        .map((l) => l?.subjectId)
        .filter(Boolean) as string[],
    ),
  );
  if (lineSubjects.length >= 2) {
    return lineSubjects.includes(assignSubjectId);
  }

  return true;
}
