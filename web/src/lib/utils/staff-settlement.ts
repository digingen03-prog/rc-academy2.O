export type SettlementRuleMode =
  | 'STUDENT_TIER_BASED'
  | 'PER_STUDENT_FIXED'
  | 'REVENUE_SHARE_PERCENTAGE';

export type TierCalculationType = 'PERCENTAGE' | 'FIXED_AMOUNT';
export type PercentageBasis = 'PAID_AMOUNT' | 'BILLED_AMOUNT';

export interface StaffSettlementTierItem {
  type: TierCalculationType;
  value: number; // e.g. 25 (%) or 112 (₹)
}

export interface StaffSettlementConfig {
  mode: SettlementRuleMode;
  allSubjects?: StaffSettlementTierItem;
  singleSubject?: StaffSettlementTierItem;
  twoSubjects?: StaffSettlementTierItem;
  perStudentAmount?: number;
  staffSharePercentage?: number;
  percentageBasis?: PercentageBasis;
  billingPeriod?: string;
  settlementTrigger?: string;
  marginPct?: number;
  label?: string;
  notes?: string;
}

export interface SettlementFormState {
  mode: SettlementRuleMode;
  // Student tier fields (mirrors fee config tiers: ALL, SINGLE_SUBJECT, TWO_SUBJECTS)
  allSubjectsType: TierCalculationType;
  allSubjectsValue: number;
  singleSubjectType: TierCalculationType;
  singleSubjectValue: number;
  twoSubjectsType: TierCalculationType;
  twoSubjectsValue: number;
  includeTwoSubjects: boolean;
  percentageBasis?: PercentageBasis;
  // Flat per-student amount
  perStudentAmount: number;
  // Standard percentage share
  staffSharePercentage: number;
  billingPeriod?: string;
  settlementTrigger?: string;
  marginPct?: number;
}

export const defaultSettlementState: SettlementFormState = {
  mode: 'STUDENT_TIER_BASED',
  allSubjectsType: 'FIXED_AMOUNT',
  allSubjectsValue: 1000,
  singleSubjectType: 'FIXED_AMOUNT',
  singleSubjectValue: 500,
  twoSubjectsType: 'FIXED_AMOUNT',
  twoSubjectsValue: 700,
  includeTwoSubjects: true,
  percentageBasis: 'PAID_AMOUNT',
  perStudentAmount: 1000,
  staffSharePercentage: 70,
  billingPeriod: 'MONTHLY',
  settlementTrigger: 'ACCRUAL_REALIZED',
  marginPct: 30,
};

export function formatTierRate(type: TierCalculationType | undefined, value: number | undefined): string {
  const num = Number(value) || 0;
  if (type === 'PERCENTAGE') {
    return `${num}%`;
  }
  return `₹${num.toLocaleString('en-IN')}`;
}

export function computeTierPayoutAmount(
  type: TierCalculationType | undefined,
  value: number | undefined,
  studentFee: number,
): number {
  const num = Math.max(0, Number(value) || 0);
  if (type === 'PERCENTAGE') {
    const rate = Math.min(100, num);
    const fee = Math.max(0, Number(studentFee) || 0);
    return Math.round(((fee * rate) / 100) * 100) / 100;
  }
  return Math.round(num * 100) / 100;
}

function sanitizeTierValue(type: TierCalculationType, value: number): number {
  const num = Math.max(0, Number(value) || 0);
  return type === 'PERCENTAGE' ? Math.min(100, num) : num;
}

/**
 * Builds API payload from form state
 */
export function buildSettlementPayload(state: SettlementFormState): {
  compensationRule: string;
  staffSharePercentage: number;
  settlementConfig: StaffSettlementConfig;
} {
  if (state.mode === 'STUDENT_TIER_BASED') {
    const allType: TierCalculationType = state.allSubjectsType === 'PERCENTAGE' ? 'PERCENTAGE' : 'FIXED_AMOUNT';
    const twoType: TierCalculationType = state.twoSubjectsType === 'PERCENTAGE' ? 'PERCENTAGE' : 'FIXED_AMOUNT';
    const singleType: TierCalculationType = state.singleSubjectType === 'PERCENTAGE' ? 'PERCENTAGE' : 'FIXED_AMOUNT';

    const safeAllVal = sanitizeTierValue(allType, state.allSubjectsValue);
    const safeTwoVal = sanitizeTierValue(twoType, state.twoSubjectsValue);
    const safeSingleVal = sanitizeTierValue(singleType, state.singleSubjectValue);

    const allDesc = formatTierRate(allType, safeAllVal);
    const twoDesc = formatTierRate(twoType, safeTwoVal);
    const singleDesc = formatTierRate(singleType, safeSingleVal);

    const hasPercentageTier =
      allType === 'PERCENTAGE' || twoType === 'PERCENTAGE' || singleType === 'PERCENTAGE';

    const config: StaffSettlementConfig = {
      mode: 'STUDENT_TIER_BASED',
      allSubjects: {
        type: allType,
        value: safeAllVal,
      },
      singleSubject: {
        type: singleType,
        value: safeSingleVal,
      },
      ...(state.includeTwoSubjects !== false && {
        twoSubjects: {
          type: twoType,
          value: safeTwoVal,
        },
      }),
      ...(hasPercentageTier && {
        percentageBasis: state.percentageBasis === 'BILLED_AMOUNT' ? 'BILLED_AMOUNT' : 'PAID_AMOUNT',
      }),
      ...(state.billingPeriod ? { billingPeriod: state.billingPeriod } : {}),
      ...(state.settlementTrigger ? { settlementTrigger: state.settlementTrigger } : {}),
      ...(state.marginPct !== undefined ? { marginPct: Number(state.marginPct) } : {}),
      label: `All: ${allDesc} | 2-Sub: ${twoDesc} | 1-Sub: ${singleDesc}`,
    };

    const effectiveShare =
      singleType === 'PERCENTAGE'
        ? safeSingleVal
        : allType === 'PERCENTAGE'
        ? safeAllVal
        : 70;

    return {
      compensationRule: JSON.stringify(config),
      staffSharePercentage: effectiveShare,
      settlementConfig: config,
    };
  }

  if (state.mode === 'PER_STUDENT_FIXED') {
    const amt = Math.max(0, Number(state.perStudentAmount) || 0);
    const config: StaffSettlementConfig = {
      mode: 'PER_STUDENT_FIXED',
      perStudentAmount: amt,
      ...(state.billingPeriod ? { billingPeriod: state.billingPeriod } : {}),
      label: `₹${amt.toLocaleString('en-IN')}/Student`,
    };
    return {
      compensationRule: JSON.stringify(config),
      staffSharePercentage: 70,
      settlementConfig: config,
    };
  }

  // REVENUE_SHARE_PERCENTAGE
  const share = Math.min(100, Math.max(0, Number(state.staffSharePercentage) || 70));
  const basis = state.percentageBasis === 'BILLED_AMOUNT' ? 'BILLED_AMOUNT' : 'PAID_AMOUNT';
  const config: StaffSettlementConfig = {
    mode: 'REVENUE_SHARE_PERCENTAGE',
    staffSharePercentage: share,
    percentageBasis: basis,
    ...(state.billingPeriod ? { billingPeriod: state.billingPeriod } : {}),
    label: `${share}% Revenue Share`,
  };
  return {
    compensationRule: JSON.stringify(config),
    staffSharePercentage: share,
    settlementConfig: config,
  };
}

function parseTierObject(parsed: StaffSettlementConfig, fallbackShare: number): SettlementFormState {
  if (parsed.mode === 'STUDENT_TIER_BASED') {
    const allType: TierCalculationType = parsed.allSubjects?.type === 'PERCENTAGE' ? 'PERCENTAGE' : 'FIXED_AMOUNT';
    const twoType: TierCalculationType = parsed.twoSubjects?.type === 'PERCENTAGE' ? 'PERCENTAGE' : 'FIXED_AMOUNT';
    const singleType: TierCalculationType = parsed.singleSubject?.type === 'PERCENTAGE' ? 'PERCENTAGE' : 'FIXED_AMOUNT';

    const allVal = Number(parsed.allSubjects?.value ?? (allType === 'PERCENTAGE' ? 25 : 1000));
    const twoVal = Number(parsed.twoSubjects?.value ?? (twoType === 'PERCENTAGE' ? 35 : 700));
    const singleVal = Number(parsed.singleSubject?.value ?? (singleType === 'PERCENTAGE' ? 70 : 500));

    return {
      ...defaultSettlementState,
      mode: 'STUDENT_TIER_BASED',
      allSubjectsType: allType,
      allSubjectsValue: allVal,
      singleSubjectType: singleType,
      singleSubjectValue: singleVal,
      twoSubjectsType: twoType,
      twoSubjectsValue: twoVal,
      includeTwoSubjects: parsed.twoSubjects !== undefined ? true : true,
      percentageBasis: parsed.percentageBasis === 'BILLED_AMOUNT' ? 'BILLED_AMOUNT' : 'PAID_AMOUNT',
      perStudentAmount: allVal,
      staffSharePercentage: fallbackShare,
      billingPeriod: parsed.billingPeriod || defaultSettlementState.billingPeriod,
      settlementTrigger: parsed.settlementTrigger || defaultSettlementState.settlementTrigger,
      marginPct: parsed.marginPct ?? defaultSettlementState.marginPct,
    };
  }

  if (parsed.mode === 'PER_STUDENT_FIXED') {
    const base = Number(parsed.perStudentAmount ?? 1000);
    return {
      ...defaultSettlementState,
      mode: 'PER_STUDENT_FIXED',
      allSubjectsType: 'FIXED_AMOUNT',
      allSubjectsValue: base,
      twoSubjectsType: 'FIXED_AMOUNT',
      twoSubjectsValue: base,
      singleSubjectType: 'FIXED_AMOUNT',
      singleSubjectValue: base,
      includeTwoSubjects: true,
      perStudentAmount: base,
      staffSharePercentage: fallbackShare,
      billingPeriod: parsed.billingPeriod || defaultSettlementState.billingPeriod,
      settlementTrigger: parsed.settlementTrigger || defaultSettlementState.settlementTrigger,
      marginPct: parsed.marginPct ?? defaultSettlementState.marginPct,
    };
  }

  // REVENUE_SHARE_PERCENTAGE
  const share = parsed.staffSharePercentage ?? fallbackShare;
  return {
    ...defaultSettlementState,
    mode: 'REVENUE_SHARE_PERCENTAGE',
    allSubjectsType: 'PERCENTAGE',
    allSubjectsValue: share,
    twoSubjectsType: 'PERCENTAGE',
    twoSubjectsValue: share,
    singleSubjectType: 'PERCENTAGE',
    singleSubjectValue: share,
    percentageBasis: parsed.percentageBasis === 'BILLED_AMOUNT' ? 'BILLED_AMOUNT' : 'PAID_AMOUNT',
    staffSharePercentage: share,
    billingPeriod: parsed.billingPeriod || defaultSettlementState.billingPeriod,
    settlementTrigger: parsed.settlementTrigger || defaultSettlementState.settlementTrigger,
    marginPct: parsed.marginPct ?? defaultSettlementState.marginPct,
  };
}

/**
 * Initializes form state from existing assignment rule string or object
 */
export function parseSettlementToForm(
  rawRule?: any,
  fallbackShare: number = 70,
): SettlementFormState {
  if (!rawRule) {
    return {
      ...defaultSettlementState,
      staffSharePercentage: fallbackShare,
    };
  }

  if (typeof rawRule === 'object' && rawRule !== null) {
    return parseTierObject(rawRule as StaffSettlementConfig, fallbackShare);
  }

  const strRule = typeof rawRule === 'string' ? rawRule.trim() : String(rawRule || '').trim();

  if (strRule.startsWith('{')) {
    try {
      const parsed: StaffSettlementConfig = JSON.parse(strRule);
      return parseTierObject(parsed, fallbackShare);
    } catch {
      // ignore JSON parse error
    }
  }

  if (strRule === 'FULL_POOL_100') {
    return {
      ...defaultSettlementState,
      mode: 'REVENUE_SHARE_PERCENTAGE',
      allSubjectsType: 'PERCENTAGE',
      allSubjectsValue: 100,
      twoSubjectsType: 'PERCENTAGE',
      twoSubjectsValue: 100,
      singleSubjectType: 'PERCENTAGE',
      singleSubjectValue: 100,
      staffSharePercentage: 100,
    };
  }

  return {
    ...defaultSettlementState,
    mode: 'STUDENT_TIER_BASED',
    staffSharePercentage: fallbackShare,
  };
}

export interface SettlementBadgeDisplay {
  text: string;
  badgeClass: string;
  tooltip: string;
  mode: SettlementRuleMode | 'LEGACY';
}

function formatTieredBadge(parsed: StaffSettlementConfig): SettlementBadgeDisplay {
  const allDesc = formatTierRate(parsed.allSubjects?.type, parsed.allSubjects?.value);
  const twoDesc = formatTierRate(parsed.twoSubjects?.type, parsed.twoSubjects?.value);
  const singleDesc = formatTierRate(parsed.singleSubject?.type, parsed.singleSubject?.value);

  return {
    text: `All ${allDesc} • 2-Sub ${twoDesc} • 1-Sub ${singleDesc}`,
    badgeClass: 'bg-purple-50 text-purple-700 border-purple-200',
    tooltip: `Tiered: All-Sub ${allDesc} | 2-Sub ${twoDesc} | 1-Sub ${singleDesc}`,
    mode: 'STUDENT_TIER_BASED',
  };
}

/**
 * Determines badge label and styling for an assignment card
 */
export function getSettlementBadgeDisplay(as: {
  compensationRule?: any;
  staffSharePercentage?: number;
  settlementRuleBadge?: string;
  settlementRuleSummary?: string;
  settlementRuleMode?: string;
}): SettlementBadgeDisplay {
  const rawRule = as.compensationRule;
  let parsedObj: StaffSettlementConfig | null = null;

  if (typeof rawRule === 'object' && rawRule !== null) {
    parsedObj = rawRule as StaffSettlementConfig;
  } else if (typeof rawRule === 'string' && rawRule.trim().startsWith('{')) {
    try {
      parsedObj = JSON.parse(rawRule.trim()) as StaffSettlementConfig;
    } catch {
      parsedObj = null;
    }
  }

  if (parsedObj) {
    if (parsedObj.mode === 'STUDENT_TIER_BASED') {
      return formatTieredBadge(parsedObj);
    }

    if (parsedObj.mode === 'PER_STUDENT_FIXED') {
      const amt = (parsedObj.perStudentAmount || 0).toLocaleString('en-IN');
      return {
        text: `₹${amt}/Student`,
        badgeClass: 'bg-teal-50 text-teal-700 border-teal-200',
        tooltip: `Fixed ₹${amt} per enrolled student payment`,
        mode: 'PER_STUDENT_FIXED',
      };
    }

    if (parsedObj.mode === 'REVENUE_SHARE_PERCENTAGE') {
      const share = parsedObj.staffSharePercentage ?? as.staffSharePercentage ?? 70;
      return {
        text: `${share}% Pool`,
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
        tooltip: `${share}% of collected fee revenue`,
        mode: 'REVENUE_SHARE_PERCENTAGE',
      };
    }
  }

  if (as.settlementRuleBadge) {
    const mode = (as.settlementRuleMode || 'REVENUE_SHARE_PERCENTAGE') as SettlementRuleMode;
    return {
      text: as.settlementRuleBadge,
      badgeClass:
        mode === 'STUDENT_TIER_BASED'
          ? 'bg-purple-50 text-purple-700 border-purple-200'
          : mode === 'PER_STUDENT_FIXED'
          ? 'bg-teal-50 text-teal-700 border-teal-200'
          : 'bg-emerald-50 text-emerald-700 border-emerald-200',
      tooltip: as.settlementRuleSummary || as.settlementRuleBadge,
      mode,
    };
  }

  const share = as.staffSharePercentage || 70;
  return {
    text: `${share}% Pool`,
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    tooltip: `${share}% pool share standard`,
    mode: 'REVENUE_SHARE_PERCENTAGE',
  };
}
