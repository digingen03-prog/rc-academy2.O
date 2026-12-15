import { Decimal } from '@prisma/client/runtime/library';
import { ValidationPipe } from '@nestjs/common';
import { UpdateStaffDto } from './dto/staff.dto';
import {
  calculateStaffSettlement,
  ValidationError,
  CompensationRule,
  getInvoiceNetPayable,
  resolveEffectiveInvoiceSubjectId,
} from './staff-settlement.helper';

describe('StaffSettlementHelper Unit Tests', () => {
  const sureshCompensationRule: CompensationRule = {
    mode: 'STUDENT_TIER_BASED',
    config: {
      allSubjects: { type: 'FIXED_AMOUNT', value: 1166 },
      twoSubjects: { type: 'FIXED_AMOUNT', value: 1260 },
      singleSubject: { type: 'FIXED_AMOUNT', value: 1260 },
    },
  };

  // T1. 10 ALL + 5 TWO + 8 SINGLE, config 1166/1260/1260 -> 28,040 exactly.
  it('T1: calculates 10 ALL + 5 TWO + 8 SINGLE as 28,040 exactly', () => {
    let totalEntitlement = new Decimal(0);

    // 10 ALL
    for (let i = 0; i < 10; i++) {
      const res = calculateStaffSettlement({
        compensationRule: sureshCompensationRule,
        studentTier: 'ALL',
        collectedAmount: new Decimal(5000),
      });
      totalEntitlement = totalEntitlement.add(res.staffPoolAmount);
      expect(res.staffPoolAmount.toNumber()).toBe(1166);
    }

    // 5 TWO
    for (let i = 0; i < 5; i++) {
      const res = calculateStaffSettlement({
        compensationRule: sureshCompensationRule,
        studentTier: 'TWO_SUBJECTS',
        collectedAmount: new Decimal(3600),
      });
      totalEntitlement = totalEntitlement.add(res.staffPoolAmount);
      expect(res.staffPoolAmount.toNumber()).toBe(1260);
    }

    // 8 SINGLE
    for (let i = 0; i < 8; i++) {
      const res = calculateStaffSettlement({
        compensationRule: sureshCompensationRule,
        studentTier: 'SINGLE',
        collectedAmount: new Decimal(1800),
      });
      totalEntitlement = totalEntitlement.add(res.staffPoolAmount);
      expect(res.staffPoolAmount.toNumber()).toBe(1260);
    }

    // (10 * 1166) + (5 * 1260) + (8 * 1260) = 11,660 + 6,300 + 10,080 = 28,040
    expect(totalEntitlement.toNumber()).toBe(28040);
  });

  // T2. collectedAmount = 0 -> staffPoolAmount still = 1166 (no cap).
  it('T2: entitlement is not capped at collectedAmount when collectedAmount = 0', () => {
    const res = calculateStaffSettlement({
      compensationRule: sureshCompensationRule,
      studentTier: 'ALL',
      collectedAmount: new Decimal(0),
    });

    expect(res.staffPoolAmount.toNumber()).toBe(1166);
    expect(res.academyShareAmount.toNumber()).toBe(0);
    expect(res.realizedAmount.toNumber()).toBe(0);
  });

  // T3. Missing singleSubject config -> throws MISSING_TIER_CONFIG:SINGLE.
  it('T3: throws MISSING_TIER_CONFIG:SINGLE if singleSubject tier config is omitted', () => {
    const incompleteRule = {
      mode: 'STUDENT_TIER_BASED',
      config: {
        allSubjects: { type: 'FIXED_AMOUNT', value: 1166 },
        twoSubjects: { type: 'FIXED_AMOUNT', value: 1260 },
      },
    };

    expect(() => {
      calculateStaffSettlement({
        compensationRule: incompleteRule,
        studentTier: 'SINGLE',
        collectedAmount: new Decimal(1800),
      });
    }).toThrow(ValidationError);

    expect(() => {
      calculateStaffSettlement({
        compensationRule: incompleteRule,
        studentTier: 'SINGLE',
        collectedAmount: new Decimal(1800),
      });
    }).toThrow('MISSING_TIER_CONFIG:SINGLE');
  });

  // T4. CUSTOM tier without customFallbackTier -> throws.
  it('T4: throws error when studentTier is CUSTOM without customFallbackTier', () => {
    expect(() => {
      calculateStaffSettlement({
        compensationRule: sureshCompensationRule,
        studentTier: 'CUSTOM',
        collectedAmount: new Decimal(2000),
      });
    }).toThrow(ValidationError);

    expect(() => {
      calculateStaffSettlement({
        compensationRule: sureshCompensationRule,
        studentTier: 'CUSTOM',
        collectedAmount: new Decimal(2000),
      });
    }).toThrow('CUSTOM_TIER_NOT_SUPPORTED_WITHOUT_FALLBACK');

    // With explicit customFallbackTier
    const ruleWithFallback = {
      mode: 'STUDENT_TIER_BASED',
      config: {
        ...sureshCompensationRule.config,
        customFallbackTier: 'SINGLE' as const,
      },
    };

    const res = calculateStaffSettlement({
      compensationRule: ruleWithFallback,
      studentTier: 'CUSTOM',
      collectedAmount: new Decimal(2000),
    });
    expect(res.staffPoolAmount.toNumber()).toBe(1260);
    expect(res.tierUsed).toBe('SINGLE');
  });

  // T5. Decimal precision: value 1166.335 rounds to 1166.34 (HALF_UP).
  it('T5: rounds 1166.335 to 1166.34 using HALF_UP precision', () => {
    const fractionalRule = {
      mode: 'STUDENT_TIER_BASED',
      config: {
        allSubjects: { type: 'FIXED_AMOUNT', value: 1166.335 },
      },
    };

    const res = calculateStaffSettlement({
      compensationRule: fractionalRule,
      studentTier: 'ALL',
      collectedAmount: new Decimal(5000),
    });

    expect(res.staffPoolAmount.toString()).toBe('1166.34');
  });

  // T6 (AT-1): One eligible student creates one subject-specific entitlement of ₹500
  it('T6 (AT-1): 1 eligible student with PER_STUDENT_FIXED creates exact entitlement of ₹500', () => {
    const fixedRule = {
      mode: 'PER_STUDENT_FIXED' as const,
      config: {
        perStudentAmount: 500,
        subjectId: 'sub-physics-101',
      },
    };

    const res = calculateStaffSettlement({
      compensationRule: fixedRule,
      studentTier: 'SINGLE',
      collectedAmount: new Decimal(0),
      studentFee: new Decimal(2000),
    });

    expect(res.staffPoolAmount.toNumber()).toBe(500);
    expect(res.realizedAmount.toNumber()).toBe(0);
    expect(res.ruleApplied).toBe('PER_STUDENT_FIXED_500');
  });

  // T7 (AT-2): 10 eligible students at ₹500 create ₹5,000 entitlement
  it('T7 (AT-2): 10 eligible students at ₹500 create ₹5,000 total entitlement', () => {
    const fixedRule = {
      mode: 'PER_STUDENT_FIXED' as const,
      config: {
        perStudentAmount: 500,
        subjectId: 'sub-physics-101',
      },
    };

    let totalEntitlement = new Decimal(0);
    for (let i = 0; i < 10; i++) {
      const res = calculateStaffSettlement({
        compensationRule: fixedRule,
        studentTier: 'ALL',
        collectedAmount: new Decimal(0),
        studentFee: new Decimal(2000),
      });
      totalEntitlement = totalEntitlement.add(res.staffPoolAmount);
    }

    expect(totalEntitlement.toNumber()).toBe(5000);
  });

  // T8 (AT-3): Partial fee payment produces proportional realization
  it('T8 (AT-3): partial fee payment of ₹1,000 on ₹2,000 fee produces proportional realization of ₹250', () => {
    const fixedRule = {
      mode: 'PER_STUDENT_FIXED' as const,
      config: {
        perStudentAmount: 500,
        subjectId: 'sub-physics-101',
      },
    };

    const res = calculateStaffSettlement({
      compensationRule: fixedRule,
      studentTier: 'SINGLE',
      collectedAmount: new Decimal(1000), // 50% paid
      studentFee: new Decimal(2000),
    });

    expect(res.staffPoolAmount.toNumber()).toBe(500); // Entitlement intact
    expect(res.realizedAmount.toNumber()).toBe(250); // 50% of 500
  });

  // T9 (AT-4): Exact penny-reconciliation for bundle package allocations
  it('T9: allocatePackageFeeToSubjects deterministically reconciles to netPackageFee with zero rounding drift', () => {
    const { allocatePackageFeeToSubjects } = require('./staff-settlement.helper');

    // ₹5,000 package split across 3 equal catalog subjects of ₹1,800 each
    const result = allocatePackageFeeToSubjects({
      netPackageFee: 5000,
      subjects: [
        { subjectId: 'sub-phy', catalogFee: 1800 },
        { subjectId: 'sub-chem', catalogFee: 1800 },
        { subjectId: 'sub-math', catalogFee: 1800 },
      ],
    });

    expect(result.allocations.length).toBe(3);
    const sum = result.allocations.reduce(
      (acc: any, cur: any) => acc.add(cur.allocatedFee),
      new Decimal(0),
    );

    expect(sum.toNumber()).toBe(5000);
    expect(result.allocations[0].allocatedFee.toNumber()).toBe(1666.67);
    expect(result.allocations[1].allocatedFee.toNumber()).toBe(1666.67);
    expect(result.allocations[2].allocatedFee.toNumber()).toBe(1666.66); // Remainder absorbs 1 cent
  });

  // T10 (AT-TierMirroring): Class 12 Fee Rules mirroring with 1000/700/500 rates
  it('T10 (AT-TierMirroring): Class 12 Fee Rules mirroring yields ₹17,500 for (10 ALL + 5 TWO + 8 SINGLE)', () => {
    const class12FeeRule: CompensationRule = {
      mode: 'STUDENT_TIER_BASED',
      config: {
        allSubjects: { type: 'FIXED_AMOUNT', value: 1000 },
        twoSubjects: { type: 'FIXED_AMOUNT', value: 700 },
        singleSubject: { type: 'FIXED_AMOUNT', value: 500 },
      },
    };

    let totalEntitlement = new Decimal(0);

    // 10 ALL-Subject students @ ₹1,000
    for (let i = 0; i < 10; i++) {
      const res = calculateStaffSettlement({
        compensationRule: class12FeeRule,
        studentTier: 'ALL',
        studentFee: new Decimal(5000),
        collectedAmount: new Decimal(5000),
      });
      totalEntitlement = totalEntitlement.add(res.staffPoolAmount);
      expect(res.staffPoolAmount.toNumber()).toBe(1000);
      expect(res.academyShareAmount.toNumber()).toBe(4000);
    }

    // 5 TWO-Subject students @ ₹700
    for (let i = 0; i < 5; i++) {
      const res = calculateStaffSettlement({
        compensationRule: class12FeeRule,
        studentTier: 'TWO_SUBJECTS',
        studentFee: new Decimal(3500),
        collectedAmount: new Decimal(3500),
      });
      totalEntitlement = totalEntitlement.add(res.staffPoolAmount);
      expect(res.staffPoolAmount.toNumber()).toBe(700);
      expect(res.academyShareAmount.toNumber()).toBe(2800);
    }

    // 8 SINGLE-Subject students @ ₹500
    for (let i = 0; i < 8; i++) {
      const res = calculateStaffSettlement({
        compensationRule: class12FeeRule,
        studentTier: 'SINGLE',
        studentFee: new Decimal(1800),
        collectedAmount: new Decimal(1800),
      });
      totalEntitlement = totalEntitlement.add(res.staffPoolAmount);
      expect(res.staffPoolAmount.toNumber()).toBe(500);
      expect(res.academyShareAmount.toNumber()).toBe(1300);
    }

    // (10 * 1000) + (5 * 700) + (8 * 500) = 10,000 + 3,500 + 4,000 = 17,500
    expect(totalEntitlement.toNumber()).toBe(17500);
  });

  // T11 (AT-TierAcademyMargin): Verifies academy retained margin per tier
  it('T11 (AT-TierAcademyMargin): Verifies academy retained margins on mirrored fee rules', () => {
    const class12FeeRule: CompensationRule = {
      mode: 'STUDENT_TIER_BASED',
      config: {
        allSubjects: { type: 'FIXED_AMOUNT', value: 1000 },
        twoSubjects: { type: 'FIXED_AMOUNT', value: 700 },
        singleSubject: { type: 'FIXED_AMOUNT', value: 500 },
      },
    };

    const allRes = calculateStaffSettlement({
      compensationRule: class12FeeRule,
      studentTier: 'ALL',
      studentFee: new Decimal(5000),
      collectedAmount: new Decimal(5000),
    });
    expect(allRes.academyShareAmount.toNumber()).toBe(4000); // 80% margin

    const twoRes = calculateStaffSettlement({
      compensationRule: class12FeeRule,
      studentTier: 'TWO_SUBJECTS',
      studentFee: new Decimal(3500),
      collectedAmount: new Decimal(3500),
    });
    expect(twoRes.academyShareAmount.toNumber()).toBe(2800); // 80% margin

    const singleRes = calculateStaffSettlement({
      compensationRule: class12FeeRule,
      studentTier: 'SINGLE',
      studentFee: new Decimal(1800),
      collectedAmount: new Decimal(1800),
    });
    expect(singleRes.academyShareAmount.toNumber()).toBe(1300); // ~72.2% margin
  });

  // T12: Arbitrary non-rounded fixed amounts (112, 66, 255) & PERCENTAGE tiers
  it('T12: supports arbitrary fixed rupee amounts (112, 66, 255) and percentage tier calculations', () => {
    const customAndPctRule: CompensationRule = {
      mode: 'STUDENT_TIER_BASED',
      config: {
        allSubjects: { type: 'FIXED_AMOUNT', value: 112 },
        twoSubjects: { type: 'FIXED_AMOUNT', value: 255 },
        singleSubject: { type: 'PERCENTAGE', value: 66 },
      },
    };

    const allRes = calculateStaffSettlement({
      compensationRule: customAndPctRule,
      studentTier: 'ALL',
      studentFee: new Decimal(5000),
      collectedAmount: new Decimal(5000),
    });
    expect(allRes.staffPoolAmount.toNumber()).toBe(112);

    const twoRes = calculateStaffSettlement({
      compensationRule: customAndPctRule,
      studentTier: 'TWO_SUBJECTS',
      studentFee: new Decimal(3500),
      collectedAmount: new Decimal(3500),
    });
    expect(twoRes.staffPoolAmount.toNumber()).toBe(255);

    const singleRes = calculateStaffSettlement({
      compensationRule: customAndPctRule,
      studentTier: 'SINGLE',
      studentFee: new Decimal(1000),
      collectedAmount: new Decimal(1000),
    });
    expect(singleRes.staffPoolAmount.toNumber()).toBe(660);
    expect(singleRes.ruleApplied).toBe('PERCENTAGE_SINGLE_66.0%');
  });

  // T13: Half-month partial payment (₹2,500 of ₹5,000) splits directly based on paid amount %
  it('T13: half-month partial payment with PAID_AMOUNT % splits on student paid amount with full realization', () => {
    const paidPctRule: CompensationRule = {
      mode: 'STUDENT_TIER_BASED',
      config: {
        allSubjects: { type: 'PERCENTAGE', value: 25 },
        twoSubjects: { type: 'PERCENTAGE', value: 35 },
        singleSubject: { type: 'PERCENTAGE', value: 70 },
        percentageBasis: 'PAID_AMOUNT',
      },
    };

    const halfMonthRes = calculateStaffSettlement({
      compensationRule: paidPctRule,
      studentTier: 'ALL',
      studentFee: new Decimal(5000),
      collectedAmount: new Decimal(2500),
    });

    // 25% of ₹2,500 paid = ₹625, already fully realized on the paid portion
    expect(halfMonthRes.staffPoolAmount.toNumber()).toBe(625);
    expect(halfMonthRes.realizedAmount.toNumber()).toBe(625);
    expect(halfMonthRes.academyShareAmount.toNumber()).toBe(1875);

    const revShareRes = calculateStaffSettlement({
      compensationRule: {
        mode: 'REVENUE_SHARE_PERCENTAGE',
        config: { staffSharePercentage: 70, percentageBasis: 'PAID_AMOUNT' },
      },
      studentTier: 'SINGLE',
      studentFee: new Decimal(1800),
      collectedAmount: new Decimal(900),
    });

    // 70% of ₹900 paid = ₹630
    expect(revShareRes.staffPoolAmount.toNumber()).toBe(630);
    expect(revShareRes.realizedAmount.toNumber()).toBe(630);
    expect(revShareRes.academyShareAmount.toNumber()).toBe(270);
  });

  it('T14: UpdateStaffDto passes strict NestJS ValidationPipe when courseAssignments includes assignment id and subjectId', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true },
    });

    const payload = {
      name: 'Vanitha',
      firstName: 'Vanitha',
      lastName: '.',
      email: 'staff_9345549785@rcacademy.local',
      phone: '9345549785',
      role: 'TEACHER',
      staffCategory: 'FACULTY',
      compensationModel: 'REVENUE_SHARING',
      fixedSalaryAmount: 0,
      payFrequency: 'MONTHLY',
      courseAssignments: [
        {
          id: 'assign-uuid-1',
          courseId: 'class-uuid-12',
          subjectId: 'subject-uuid-phy',
          role: 'TEACHER',
          staffSharePercentage: 70,
          compensationRule: 'REVENUE_SHARE_70_30',
          isActive: true,
        },
      ],
    };

    const validated = await pipe.transform(payload, {
      type: 'body',
      metatype: UpdateStaffDto,
    });

    expect(validated.courseAssignments).toHaveLength(1);
    expect(validated.courseAssignments[0].subjectId).toBe('subject-uuid-phy');
  });

  it('T15: treats consolidated multi-subject invoices with legacy single subjectId fallback as class-wide and resolves net payable after fee adjustments', () => {
    const feeConfigs = [
      { id: 'cfg-all', classId: 'cls-12', subjectId: null, name: '12th All Subjects', amount: 5000, allowedDiscounts: [{ tier: 'ALL', type: 'ALL_SUBJECTS_BUNDLE', amount: 0 }] },
      { id: 'cfg-two', classId: 'cls-12', subjectId: null, name: '12th 2 Subjects', amount: 3600, allowedDiscounts: [{ tier: 'TWO_SUBJECTS', type: 'TWO_SUBJECTS_BUNDLE', amount: 0 }] },
      { id: 'cfg-one', classId: 'cls-12', subjectId: 'sub-che', name: 'Chemistry Only', amount: 1800, allowedDiscounts: [] },
    ];

    // Consolidated "(All Subjects Standard)" invoice erroneously tagged with sub-che
    expect(
      resolveEffectiveInvoiceSubjectId(
        {
          classId: 'cls-12',
          subjectId: 'sub-che',
          totalAmount: 5000,
          discountAmount: 0,
          paidAmount: 5000,
          balanceAmount: 0,
          lines: [{ subjectId: 'sub-che', description: '12th Standard (All Subjects Standard) [MONTHLY]' }],
        },
        { enrolledSubjectCount: 3, classId: 'cls-12', studentTier: 'ALL', feeConfigs },
      ),
    ).toBeNull();

    // Consolidated 2-subject invoice paid for ₹3,600 whose single line only mentions Chemistry
    expect(
      resolveEffectiveInvoiceSubjectId(
        {
          classId: 'cls-12',
          subjectId: null,
          totalAmount: 3600,
          discountAmount: 0,
          paidAmount: 3600,
          balanceAmount: 0,
          lines: [{ subjectId: 'sub-che', description: '12th Standard - Batch A 2025-2026 (Chemistry) [November 2026]' }],
        },
        {
          enrolledSubjectCount: 2,
          classId: 'cls-12',
          studentTier: 'TWO_SUBJECTS',
          feeConfigs,
          hasDistinctSubjectInvoicesInClass: false,
        },
      ),
    ).toBeNull();

    // Discounted invoice where discount was already deducted from totalAmount (₹3600 - ₹1800 = ₹1800)
    expect(
      getInvoiceNetPayable({
        totalAmount: 1800,
        discountAmount: 1800,
        paidAmount: 1800,
        balanceAmount: 0,
        status: 'PAID',
      }),
    ).toBe(1800);

    // Genuine standalone single-subject invoice stays scoped to that single subject
    expect(
      resolveEffectiveInvoiceSubjectId(
        {
          classId: 'cls-12',
          subjectId: 'sub-che',
          totalAmount: 1800,
          discountAmount: 0,
          paidAmount: 1800,
          balanceAmount: 0,
          lines: [{ subjectId: 'sub-che', description: '12th Standard (Chemistry) [November 2026]' }],
        },
        {
          enrolledSubjectCount: 2,
          classId: 'cls-12',
          studentTier: 'TWO_SUBJECTS',
          feeConfigs,
          hasDistinctSubjectInvoicesInClass: true,
        },
      ),
    ).toBe('sub-che');
  });
});

