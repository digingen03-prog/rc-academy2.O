import { BadRequestException } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { SalaryService } from './salary.service';

describe('SalaryService directSettleStaff (Split & Accrual Sync)', () => {
  let salaryService: SalaryService;
  let ledgerStore: any[];
  let accrualStore: any[];
  let payoutStore: any[];
  let auditStore: any[];
  let mockPrisma: any;

  const staffId = 'staff-abdul';
  const actorId = 'admin-1';

  beforeEach(() => {
    ledgerStore = [];
    accrualStore = [];
    payoutStore = [];
    auditStore = [];

    const mockTx: any = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: staffId,
          firstName: 'Abdul',
          lastName: 'K',
          compensationModel: 'REVENUE_SHARING',
          fixedSalaryAmount: null,
          dateOfJoining: new Date('2026-01-01'),
          compensationEffectiveDate: new Date('2026-01-01'),
          createdAt: new Date('2026-01-01'),
        }),
      },
      staffSalaryLedger: {
        findMany: jest.fn().mockImplementation((args: any) => {
          let rows = [...ledgerStore];
          if (args?.where?.userId) rows = rows.filter((r) => r.userId === args.where.userId);
          if (args?.where?.isReversed !== undefined) {
            rows = rows.filter((r) => Boolean(r.isReversed) === args.where.isReversed);
          }
          if (args?.where?.status) rows = rows.filter((r) => r.status === args.where.status);
          if (args?.where?.id?.in) rows = rows.filter((r) => args.where.id.in.includes(r.id));
          return Promise.resolve(rows);
        }),
        count: jest.fn().mockImplementation((args: any) => {
          let rows = [...ledgerStore];
          if (args?.where?.userId) rows = rows.filter((r) => r.userId === args.where.userId);
          if (args?.where?.isReversed !== undefined) {
            rows = rows.filter((r) => Boolean(r.isReversed) === args.where.isReversed);
          }
          if (args?.where?.status) rows = rows.filter((r) => r.status === args.where.status);
          return Promise.resolve(rows.length);
        }),
        create: jest.fn().mockImplementation((args: any) => {
          const row = {
            id: `sl-${ledgerStore.length + 1}`,
            createdAt: new Date(Date.now() + ledgerStore.length),
            isReversed: false,
            ...args.data,
          };
          ledgerStore.push(row);
          return Promise.resolve(row);
        }),
        update: jest.fn().mockImplementation((args: any) => {
          const idx = ledgerStore.findIndex((r) => r.id === args.where.id);
          if (idx === -1) throw new Error('Not found');
          ledgerStore[idx] = { ...ledgerStore[idx], ...args.data };
          return Promise.resolve(ledgerStore[idx]);
        }),
        updateMany: jest.fn().mockImplementation((args: any) => {
          const ids: string[] = args.where?.id?.in || [];
          let count = 0;
          for (let i = 0; i < ledgerStore.length; i++) {
            if (ids.includes(ledgerStore[i].id)) {
              ledgerStore[i] = { ...ledgerStore[i], ...args.data };
              count++;
            }
          }
          return Promise.resolve({ count });
        }),
      },
      staffAccrualLedger: {
        findMany: jest.fn().mockImplementation((args: any) => {
          let rows = [...accrualStore];
          if (args?.where?.staffId) rows = rows.filter((r) => r.staffId === args.where.staffId);
          if (args?.where?.type) rows = rows.filter((r) => r.type === args.where.type);
          if (args?.where?.payPeriod) rows = rows.filter((r) => r.payPeriod === args.where.payPeriod);
          return Promise.resolve(rows);
        }),
      },
      staffSalaryPayout: {
        findMany: jest.fn().mockImplementation((args: any) => {
          let rows = [...payoutStore];
          const prefix = args?.where?.payoutNumber?.startsWith;
          if (prefix) rows = rows.filter((p) => p.payoutNumber.startsWith(prefix));
          return Promise.resolve(rows);
        }),
        create: jest.fn().mockImplementation((args: any) => {
          if (payoutStore.some((p) => p.payoutNumber === args.data.payoutNumber)) {
            throw new Error('Unique constraint failed on payoutNumber');
          }
          const payout = {
            id: `pay-${payoutStore.length + 1}`,
            ...args.data,
          };
          payoutStore.push(payout);
          return Promise.resolve(payout);
        }),
      },
      auditLog: {
        create: jest.fn().mockImplementation((args: any) => {
          auditStore.push(args.data);
          return Promise.resolve({ id: `audit-${auditStore.length}`, ...args.data });
        }),
      },
    };

    mockPrisma = {
      ...mockTx,
      $transaction: jest.fn().mockImplementation((cb: any) => cb(mockTx)),
    };

    salaryService = new SalaryService(mockPrisma);
  });

  it('supports sequential split payments from StaffAccrualLedger until fully settled', async () => {
    accrualStore.push({
      id: 'accr-1',
      staffId,
      payPeriod: '2026-12',
      type: 'ACCRUAL',
      amount: new Decimal(97650),
    });

    // Split #1: ₹30,000
    const res1 = await salaryService.directSettleStaff(
      {
        staffId,
        amount: 30000,
        month: '2026-12',
        paymentMethod: 'BANK_TRANSFER',
        reference: 'UTR-SPLIT-1',
        notes: 'Split 1',
      },
      actorId,
    );

    expect(res1.settledAmount).toBe(30000);
    expect(res1.remainingPending).toBe(67650);
    expect(res1.isPartial).toBe(true);
    expect(payoutStore).toHaveLength(1);
    expect(payoutStore[0].status).toBe('PAID');

    // Split #2: ₹40,000
    const res2 = await salaryService.directSettleStaff(
      {
        staffId,
        amount: 40000,
        month: '2026-12',
        paymentMethod: 'UPI',
        reference: 'UPI-SPLIT-2',
      },
      actorId,
    );

    expect(res2.settledAmount).toBe(40000);
    expect(res2.remainingPending).toBe(27650);
    expect(res2.isPartial).toBe(true);

    // Overpayment attempt should fail cleanly
    await expect(
      salaryService.directSettleStaff(
        { staffId, amount: 30000, month: '2026-12' },
        actorId,
      ),
    ).rejects.toThrow(BadRequestException);

    // Final settlement (omitting amount settles remaining ₹27,650)
    const res3 = await salaryService.directSettleStaff(
      { staffId, month: '2026-12', paymentMethod: 'CASH' },
      actorId,
    );

    expect(res3.settledAmount).toBe(27650);
    expect(res3.remainingPending).toBe(0);
    expect(res3.isPartial).toBe(false);
    expect(payoutStore).toHaveLength(3);
    expect(payoutStore.map((p) => p.payoutNumber)).toEqual([
      `PAY-${new Date().getFullYear()}-00001`,
      `PAY-${new Date().getFullYear()}-00002`,
      `PAY-${new Date().getFullYear()}-00003`,
    ]);

    const totalPaid = ledgerStore
      .filter((l) => l.status === 'PAID')
      .reduce((s, l) => s + Number(l.earnedAmount), 0);
    const totalAccruedRemaining = ledgerStore
      .filter((l) => l.status === 'ACCRUED')
      .reduce((s, l) => s + Number(l.earnedAmount), 0);

    expect(totalPaid).toBe(97650);
    expect(totalAccruedRemaining).toBe(0);
  });

  it('splits FIFO ledger rows proportionally without distorting collected or academy share totals', async () => {
    ledgerStore.push(
      {
        id: 'sl-a',
        userId: staffId,
        compensationModel: 'REVENUE_SHARING',
        collectedAmount: new Decimal(10000),
        staffPoolRate: new Decimal(70),
        academyShareRate: new Decimal(30),
        staffPoolAmount: new Decimal(7000),
        academyShareAmount: new Decimal(3000),
        earnedAmount: new Decimal(7000),
        ruleApplied: 'REVENUE_SHARE_70_30',
        status: 'ACCRUED',
        isReversed: false,
        createdAt: new Date('2026-12-01T10:00:00Z'),
      },
      {
        id: 'sl-b',
        userId: staffId,
        compensationModel: 'REVENUE_SHARING',
        collectedAmount: new Decimal(20000),
        staffPoolRate: new Decimal(70),
        academyShareRate: new Decimal(30),
        staffPoolAmount: new Decimal(14000),
        academyShareAmount: new Decimal(6000),
        earnedAmount: new Decimal(14000),
        ruleApplied: 'REVENUE_SHARE_70_30',
        status: 'ACCRUED',
        isReversed: false,
        createdAt: new Date('2026-12-01T11:00:00Z'),
      },
    );

    const res = await salaryService.directSettleStaff(
      { staffId, amount: 14000, month: '2026-12', paymentMethod: 'BANK_TRANSFER' },
      actorId,
    );

    expect(res.settledAmount).toBe(14000);
    expect(res.remainingPending).toBe(7000);

    const paidSum = ledgerStore
      .filter((l) => l.status === 'PAID')
      .reduce((s, l) => s + Number(l.earnedAmount), 0);
    const remainingSum = ledgerStore
      .filter((l) => l.status === 'ACCRUED')
      .reduce((s, l) => s + Number(l.earnedAmount), 0);
    const totalCollectedAfterSplit = ledgerStore.reduce(
      (s, l) => s + Number(l.collectedAmount),
      0,
    );
    const totalAcademyShareAfterSplit = ledgerStore.reduce(
      (s, l) => s + Number(l.academyShareAmount),
      0,
    );

    expect(paidSum).toBe(14000);
    expect(remainingSum).toBe(7000);
    expect(totalCollectedAfterSplit).toBe(30000);
    expect(totalAcademyShareAfterSplit).toBe(9000);
  });

  it('allows settling new month accruals even when prior months have higher settled payouts', async () => {
    // Prior month (Nov) settled payout of ₹10,000
    ledgerStore.push({
      id: 'sl-nov-1',
      userId: staffId,
      compensationModel: 'REVENUE_SHARING',
      payPeriod: '2026-11',
      earnedAmount: new Decimal(10000),
      collectedAmount: new Decimal(10000),
      staffPoolAmount: new Decimal(10000),
      academyShareAmount: new Decimal(0),
      status: 'PAID',
      isReversed: false,
      createdAt: new Date('2026-11-28T10:00:00Z'),
    });

    // Current month (Dec) half-month paid accrual of ₹625
    accrualStore.push({
      id: 'accr-dec-1',
      staffId,
      payPeriod: '2026-12',
      type: 'ACCRUAL',
      amount: new Decimal(625),
      studentFeePaid: new Decimal(2500),
    });

    const decRes = await salaryService.directSettleStaff(
      { staffId, amount: 625, month: '2026-12', paymentMethod: 'UPI' },
      actorId,
    );

    expect(decRes.settledAmount).toBe(625);
    expect(decRes.remainingPending).toBe(0);
  });

  it('calculatePaymentSalaryRevenue splits % directly on student half-month paid amount across subject faculty', async () => {
    const paymentRecord: any = {
      id: 'pay-half-1',
      receiptNumber: 'RCP-HALF-001',
      status: 'COMPLETED',
      amount: new Decimal(2500),
      paidAt: new Date('2026-12-10T10:00:00Z'),
      student: {
        id: 'stu-1',
        batchEnrollments: [
          { isActive: true, batchId: 'b-12', subjectId: 'sub-phy', batch: { classId: 'cls-12' } },
          { isActive: true, batchId: 'b-12', subjectId: 'sub-chem', batch: { classId: 'cls-12' } },
          { isActive: true, batchId: 'b-12', subjectId: 'sub-math', batch: { classId: 'cls-12' } },
        ],
      },
      allocations: [
        {
          id: 'alloc-1',
          allocatedAmount: new Decimal(2500),
          invoice: {
            id: 'inv-1',
            classId: 'cls-12',
            billingPeriod: 'December 2026',
            totalAmount: new Decimal(5000),
            discountAmount: new Decimal(0),
            lines: [
              { classId: 'cls-12', subjectId: 'sub-phy', amount: new Decimal(1666.67) },
              { classId: 'cls-12', subjectId: 'sub-chem', amount: new Decimal(1666.67) },
              { classId: 'cls-12', subjectId: 'sub-math', amount: new Decimal(1666.66) },
            ],
          },
        },
      ],
    };

    const tiered25Rule = JSON.stringify({
      mode: 'STUDENT_TIER_BASED',
      config: {
        allSubjects: { type: 'PERCENTAGE', value: 25 },
        twoSubjects: { type: 'PERCENTAGE', value: 35 },
        singleSubject: { type: 'PERCENTAGE', value: 70 },
        percentageBasis: 'PAID_AMOUNT',
      },
    });

    mockPrisma.academySalaryConfig = {
      findFirst: jest.fn().mockResolvedValue({
        defaultStaffPoolRate: new Decimal(70),
        defaultAcademyShareRate: new Decimal(30),
      }),
    };
    mockPrisma.staffSalaryLedger.findFirst = jest.fn().mockResolvedValue(null);
    mockPrisma.payment = {
      findUnique: jest.fn().mockResolvedValue(paymentRecord),
    };
    mockPrisma.subject = {
      count: jest.fn().mockResolvedValue(3),
    };
    mockPrisma.staffCourseAssignment = {
      findMany: jest.fn().mockResolvedValue([
        { id: 'as-phy', userId: 't-phy', classId: 'cls-12', subjectId: 'sub-phy', batchId: null, compensationRule: tiered25Rule, staffSharePercentage: new Decimal(25) },
        { id: 'as-chem', userId: 't-chem', classId: 'cls-12', subjectId: 'sub-chem', batchId: null, compensationRule: tiered25Rule, staffSharePercentage: new Decimal(25) },
        { id: 'as-math', userId: 't-math', classId: 'cls-12', subjectId: 'sub-math', batchId: null, compensationRule: tiered25Rule, staffSharePercentage: new Decimal(25) },
      ]),
    };

    const result = await salaryService.calculatePaymentSalaryRevenue('pay-half-1');
    expect(result.createdLedgerEntries).toHaveLength(3);

    // Each of the 3 teachers receives 25% of the ₹2,500 half-month paid amount = ₹625
    expect(ledgerStore.map((l) => ({ userId: l.userId, earned: Number(l.earnedAmount), payPeriod: l.payPeriod }))).toEqual([
      { userId: 't-phy', earned: 625, payPeriod: '2026-12' },
      { userId: 't-chem', earned: 625, payPeriod: '2026-12' },
      { userId: 't-math', earned: 625, payPeriod: '2026-12' },
    ]);
  });

  it('calculatePaymentSalaryRevenue anchors payPeriod strictly to [Cycle: Month Year] even when paid in next month', async () => {
    const novFeePaidInDec: any = {
      id: 'pay-nov-in-dec',
      receiptNumber: 'RCP-NOV-LATE-01',
      status: 'COMPLETED',
      amount: new Decimal(2400),
      paidAt: new Date('2026-12-05T14:00:00Z'), // Paid in December
      notes: '[Cycle: November 2026] [Payment Method: UPI]', // Selected month is November 2026
      student: {
        id: 'stu-nov-late',
        batchEnrollments: [
          { isActive: true, batchId: 'b-10', subjectId: 'sub-math', batch: { classId: 'cls-10' } },
          { isActive: true, batchId: 'b-10', subjectId: 'sub-sci', batch: { classId: 'cls-10' } },
        ],
      },
      allocations: [
        {
          id: 'alloc-nov-late',
          allocatedAmount: new Decimal(2400),
          invoice: {
            id: 'inv-nov-1',
            classId: 'cls-10',
            billingPeriod: 'MONTHLY', // Generic invoice billingPeriod; payment note specifies November 2026
            totalAmount: new Decimal(2400),
            discountAmount: new Decimal(0),
            lines: [],
          },
        },
      ],
    };

    const twoSub35Rule = JSON.stringify({
      mode: 'STUDENT_TIER_BASED',
      config: {
        allSubjects: { type: 'PERCENTAGE', value: 25 },
        twoSubjects: { type: 'PERCENTAGE', value: 35 },
        singleSubject: { type: 'PERCENTAGE', value: 70 },
        percentageBasis: 'PAID_AMOUNT',
      },
    });

    mockPrisma.academySalaryConfig = {
      findFirst: jest.fn().mockResolvedValue({
        defaultStaffPoolRate: new Decimal(70),
        defaultAcademyShareRate: new Decimal(30),
      }),
    };
    mockPrisma.staffSalaryLedger.findFirst = jest.fn().mockResolvedValue(null);
    mockPrisma.payment = {
      findUnique: jest.fn().mockResolvedValue(novFeePaidInDec),
    };
    mockPrisma.subject = {
      count: jest.fn().mockResolvedValue(3),
    };
    mockPrisma.staffCourseAssignment = {
      findMany: jest.fn().mockResolvedValue([
        { id: 'as-jag', userId: 't-jagadeesh', classId: 'cls-10', subjectId: 'sub-math', batchId: null, compensationRule: twoSub35Rule, staffSharePercentage: new Decimal(35) },
      ]),
    };

    const result = await salaryService.calculatePaymentSalaryRevenue('pay-nov-in-dec');
    expect(result.createdLedgerEntries).toHaveLength(1);
    expect(Number(ledgerStore[0].earnedAmount)).toBe(840);
    // Must stay in November 2026 (2026-11), NOT December 2026 (paidAt month)
    expect(ledgerStore[0].payPeriod).toBe('2026-11');
  });
});
