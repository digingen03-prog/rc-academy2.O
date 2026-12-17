import { Decimal } from '@prisma/client/runtime/library';
import { FinanceAnalyticsService } from './finance-analytics.service';
import { compareClassesNaturally } from './class-collections-report.helper';

describe('Class-Wise & Multi-Class Revenue Report', () => {
  it('sorts classes naturally from 1st Standard through 12th Standard', () => {
    const unordered = [
      { name: '10th Standard', code: 'STD10' },
      { name: '2nd Standard', code: 'STD2' },
      { name: '12th Standard', code: 'STD12' },
      { name: '1st Standard', code: 'STD1' },
      { name: '8th Standard', code: 'STD8' },
    ];
    const sorted = [...unordered].sort(compareClassesNaturally);
    expect(sorted.map((c) => c.name)).toEqual([
      '1st Standard',
      '2nd Standard',
      '8th Standard',
      '10th Standard',
      '12th Standard',
    ]);
  });

  it('computes combined multi-class totals and individual class revenue for selected classes (e.g. 1st to 8th)', async () => {
    const classes = [
      { id: 'cls-10', name: '10th Standard', code: 'STD10', category: 'ACADEMIC', isActive: true, subjects: [{ id: 'sub-10-math', name: 'Maths' }] },
      { id: 'cls-1', name: '1st Standard', code: 'STD1', category: 'ACADEMIC', isActive: true, subjects: [{ id: 'sub-1-all', name: 'General' }] },
      { id: 'cls-8', name: '8th Standard', code: 'STD8', category: 'ACADEMIC', isActive: true, subjects: [{ id: 'sub-8-sci', name: 'Science' }, { id: 'sub-8-math', name: 'Maths' }] },
    ];

    const stu1 = { id: 's1', firstName: 'Asha', lastName: 'R', studentCode: 'S1', status: 'ACTIVE' };
    const stu8 = { id: 's8', firstName: 'Vikram', lastName: 'K', studentCode: 'S8', status: 'ACTIVE' };
    const stu10 = { id: 's10', firstName: 'Nila', lastName: 'M', studentCode: 'S10', status: 'ACTIVE' };

    const enrollments = [
      { studentId: 's1', isActive: true, student: stu1, batch: { id: 'b1', name: 'Morning', classId: 'cls-1' }, subjectId: 'sub-1-all', subject: { id: 'sub-1-all', name: 'General' } },
      { studentId: 's8', isActive: true, student: stu8, batch: { id: 'b8', name: 'Morning', classId: 'cls-8' }, subjectId: 'sub-8-sci', subject: { id: 'sub-8-sci', name: 'Science' } },
      { studentId: 's8', isActive: true, student: stu8, batch: { id: 'b8', name: 'Morning', classId: 'cls-8' }, subjectId: 'sub-8-math', subject: { id: 'sub-8-math', name: 'Maths' } },
      { studentId: 's10', isActive: true, student: stu10, batch: { id: 'b10', name: 'Morning', classId: 'cls-10' }, subjectId: 'sub-10-math', subject: { id: 'sub-10-math', name: 'Maths' } },
    ];

    const inv1 = {
      id: 'inv-1',
      invoiceNumber: 'INV-001',
      studentId: 's1',
      classId: 'cls-1',
      subjectId: 'sub-1-all',
      billingPeriod: 'November 2026',
      totalAmount: new Decimal(1500),
      discountAmount: new Decimal(0),
      paidAmount: new Decimal(1500),
      balanceAmount: new Decimal(0),
      status: 'PAID',
      createdAt: new Date('2026-11-05'),
      student: stu1,
      batch: { id: 'b1', name: 'Morning' },
      lines: [{ classId: 'cls-1', subjectId: 'sub-1-all', amount: new Decimal(1500) }],
      allocations: [],
    };
    const inv8 = {
      id: 'inv-8',
      invoiceNumber: 'INV-008',
      studentId: 's8',
      classId: 'cls-8',
      subjectId: null,
      billingPeriod: 'November 2026',
      totalAmount: new Decimal(2400),
      discountAmount: new Decimal(0),
      paidAmount: new Decimal(2000),
      balanceAmount: new Decimal(400),
      status: 'PARTIAL',
      createdAt: new Date('2026-11-06'),
      student: stu8,
      batch: { id: 'b8', name: 'Morning' },
      lines: [{ classId: 'cls-8', subjectId: null, description: '8th Standard (Science, Maths)', amount: new Decimal(2400) }],
      allocations: [],
    };
    const inv10 = {
      id: 'inv-10',
      invoiceNumber: 'INV-010',
      studentId: 's10',
      classId: 'cls-10',
      subjectId: 'sub-10-math',
      billingPeriod: 'November 2026',
      totalAmount: new Decimal(3000),
      discountAmount: new Decimal(0),
      paidAmount: new Decimal(3000),
      balanceAmount: new Decimal(0),
      status: 'PAID',
      createdAt: new Date('2026-11-07'),
      student: stu10,
      batch: { id: 'b10', name: 'Morning' },
      lines: [{ classId: 'cls-10', subjectId: 'sub-10-math', amount: new Decimal(3000) }],
      allocations: [],
    };

    const payments = [
      {
        id: 'p1',
        studentId: 's1',
        receiptNumber: 'REC-1',
        amount: new Decimal(1500),
        paymentMethod: 'CASH',
        status: 'COMPLETED',
        reversedAt: null,
        paidAt: new Date('2026-11-10T10:00:00Z'),
        notes: '[Cycle: November 2026]',
        student: stu1,
        allocations: [{ id: 'al-1', allocatedAmount: new Decimal(1500), isReversed: false, invoice: inv1 }],
      },
      {
        id: 'p8',
        studentId: 's8',
        receiptNumber: 'REC-8',
        amount: new Decimal(2000),
        paymentMethod: 'UPI',
        status: 'COMPLETED',
        reversedAt: null,
        paidAt: new Date('2026-11-11T10:00:00Z'),
        notes: '[Cycle: November 2026]',
        student: stu8,
        allocations: [{ id: 'al-8', allocatedAmount: new Decimal(2000), isReversed: false, invoice: inv8 }],
      },
      {
        id: 'p10',
        studentId: 's10',
        receiptNumber: 'REC-10',
        amount: new Decimal(3000),
        paymentMethod: 'UPI',
        status: 'COMPLETED',
        reversedAt: null,
        paidAt: new Date('2026-11-12T10:00:00Z'),
        notes: '[Cycle: November 2026]',
        student: stu10,
        allocations: [{ id: 'al-10', allocatedAmount: new Decimal(3000), isReversed: false, invoice: inv10 }],
      },
    ];

    const accruals = [
      {
        id: 'acc-1',
        payPeriod: '2026-11',
        type: 'ACCRUAL',
        tier: 'ALL',
        amount: new Decimal(500),
        studentFeePaid: new Decimal(1500),
        occurredAt: new Date('2026-11-10T10:00:00Z'),
        assignment: { classId: 'cls-1', staffSharePercentage: 50, compensationRule: null },
        invoice: inv1,
      },
      {
        id: 'acc-8',
        payPeriod: '2026-11',
        type: 'ACCRUAL',
        tier: 'TWO_SUBJECTS',
        amount: new Decimal(700),
        studentFeePaid: new Decimal(2000),
        occurredAt: new Date('2026-11-11T10:00:00Z'),
        assignment: {
          classId: 'cls-8',
          staffSharePercentage: 35,
          compensationRule: {
            mode: 'REVENUE_SHARE_PERCENTAGE',
            config: { staffSharePercentage: 35 },
          },
        },
        invoice: inv8,
      },
      {
        id: 'acc-10',
        payPeriod: '2026-11',
        type: 'ACCRUAL',
        tier: 'SINGLE',
        amount: new Decimal(1000),
        studentFeePaid: new Decimal(3000),
        occurredAt: new Date('2026-11-12T10:00:00Z'),
        assignment: { classId: 'cls-10', staffSharePercentage: 50, compensationRule: null },
        invoice: inv10,
      },
    ];

    const mockPrisma: any = {
      class: { findMany: jest.fn().mockResolvedValue(classes) },
      studentBatchEnrollment: { findMany: jest.fn().mockResolvedValue(enrollments) },
      feeInvoice: { findMany: jest.fn().mockResolvedValue([inv1, inv8, inv10]) },
      payment: { findMany: jest.fn().mockResolvedValue(payments) },
      studentAdvanceAllocation: { findMany: jest.fn().mockResolvedValue([]) },
      staffCourseAssignment: { findMany: jest.fn().mockResolvedValue([]) },
      staffAccrualLedger: { findMany: jest.fn().mockResolvedValue(accruals) },
      courseFeeConfig: { findMany: jest.fn().mockResolvedValue([]) },
      studentFeeSkip: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const service = new FinanceAnalyticsService(mockPrisma);

    // Select only 1st & 8th Standard (excluding 10th Standard)
    const report = await service.getClassCollectionsReport({
      classIds: 'cls-1,cls-8',
      month: '2026-11',
    });

    // Available classes sorted naturally (1st, 8th, 10th)
    expect(report.availableClasses.map((c: any) => c.name)).toEqual([
      '1st Standard',
      '8th Standard',
      '10th Standard',
    ]);

    // Only selected classes included in rows & combined summary
    expect(report.classes).toHaveLength(2);
    expect(report.classes[0].className).toBe('1st Standard');
    expect(report.classes[0].totalCollected).toBe(1500);
    expect(report.classes[0].staffRealized).toBe(500);
    expect(report.classes[0].academyNetRevenue).toBe(1000);

    expect(report.classes[1].className).toBe('8th Standard');
    expect(report.classes[1].totalCollected).toBe(2000);
    expect(report.classes[1].totalOutstanding).toBe(400);
    expect(report.classes[1].staffRealized).toBe(700);
    expect(report.classes[1].academyNetRevenue).toBe(1300);
    expect(report.classes[1].subjects).toHaveLength(2);

    expect(report.combinedSummary.selectedClassCount).toBe(2);
    expect(report.combinedSummary.totalBilled).toBe(3900);
    expect(report.combinedSummary.totalCollected).toBe(3500);
    expect(report.combinedSummary.totalOutstanding).toBe(400);
    expect(report.combinedSummary.staffRealized).toBe(1200);
    expect(report.combinedSummary.academyNetRevenue).toBe(2300);
    expect(report.combinedSummary.paymentMethodBreakdown).toEqual({ CASH: 1500, UPI: 2000 });

    expect(report.detailedEntries).toHaveLength(2);
    expect(report.detailedEntries.map((d: any) => d.studentName)).toEqual(['Asha R', 'Vikram K']);
  });
});
