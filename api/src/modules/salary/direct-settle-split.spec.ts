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
});
