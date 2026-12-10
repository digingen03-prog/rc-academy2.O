import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { FeesService, resolveCyclePeriodKeys } from './fees.service';

describe('FeesService Monthly Skip Workflow', () => {
  let feesService: FeesService;
  let skipStore: any[];
  let invoiceStore: any[];
  let auditStore: any[];
  let mockPrisma: any;

  const studentId = 'student-joel-1';
  const actorId = 'admin-1';

  beforeEach(() => {
    skipStore = [];
    invoiceStore = [];
    auditStore = [];

    const mockTx: any = {
      feeAdjustment: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      feeInvoiceLine: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      feeInvoice: {
        deleteMany: jest.fn().mockImplementation((args: any) => {
          const ids: string[] = args?.where?.id?.in || [];
          const before = invoiceStore.length;
          invoiceStore = invoiceStore.filter((i) => !ids.includes(i.id));
          return Promise.resolve({ count: before - invoiceStore.length });
        }),
      },
      studentFeeSkip: {
        upsert: jest.fn().mockImplementation((args: any) => {
          const { studentId: sId, payPeriod } = args.where.studentId_payPeriod;
          const idx = skipStore.findIndex(
            (r) => r.studentId === sId && r.payPeriod === payPeriod,
          );
          if (idx >= 0) {
            skipStore[idx] = { ...skipStore[idx], ...args.update };
            return Promise.resolve(skipStore[idx]);
          }
          const created = { id: `skip-${skipStore.length + 1}`, ...args.create };
          skipStore.push(created);
          return Promise.resolve(created);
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
      student: {
        findUnique: jest.fn().mockImplementation((args: any) => {
          if (args.where.id !== studentId) return Promise.resolve(null);
          return Promise.resolve({
            id: studentId,
            firstName: 'Joel',
            lastName: 'Krish',
            feeInvoices: invoiceStore,
          });
        }),
      },
      studentFeeSkip: {
        ...mockTx.studentFeeSkip,
        deleteMany: jest.fn().mockImplementation((args: any) => {
          const { studentId: sId, payPeriod } = args.where;
          const before = skipStore.length;
          skipStore = skipStore.filter(
            (r) => !(r.studentId === sId && r.payPeriod === payPeriod),
          );
          return Promise.resolve({ count: before - skipStore.length });
        }),
      },
      $transaction: jest.fn().mockImplementation((cb: any) => cb(mockTx)),
    };

    feesService = new FeesService(mockPrisma, {} as any, {} as any, {} as any);
  });

  it('resolves current and previous monthly cycle keys properly across year boundaries', () => {
    const janKeys = resolveCyclePeriodKeys('January 2027');
    expect(janKeys.payPeriod).toBe('2027-01');
    expect(janKeys.cycleLabel).toBe('January 2027');
    expect(janKeys.prevPayPeriod).toBe('2026-12');
    expect(janKeys.prevCycleLabel).toBe('December 2026');
  });

  it('skips an unpaid month, removes unpaid cycle invoices, and allows restoring', async () => {
    invoiceStore.push({
      id: 'inv-dec-1',
      billingPeriod: 'December 2026',
      paidAmount: new Decimal(0),
      allocations: [],
      lines: [],
      dueDate: new Date('2026-12-10'),
    });

    const skipRes = await feesService.skipStudentFee(
      studentId,
      { billingCycle: 'December 2026', reason: 'WITHOUT_FEE', notes: 'Approved exemption' },
      actorId,
    );

    expect(skipRes.skipped).toBe(true);
    expect(skipRes.payPeriod).toBe('2026-12');
    expect(skipStore).toHaveLength(1);
    expect(invoiceStore).toHaveLength(0);

    const restoreRes = await feesService.restoreSkippedStudentFee(
      studentId,
      'December 2026',
      actorId,
    );
    expect(restoreRes.restored).toBe(true);
    expect(skipStore).toHaveLength(0);
  });

  it('rejects skipping a month that already has paid invoices', async () => {
    invoiceStore.push({
      id: 'inv-dec-paid',
      billingPeriod: 'December 2026',
      paidAmount: new Decimal(2500),
      allocations: [{ id: 'alloc-1', payment: { notes: '[Cycle: December 2026]' } }],
      lines: [],
      dueDate: new Date('2026-12-10'),
    });

    await expect(
      feesService.skipStudentFee(
        studentId,
        { billingCycle: 'December 2026', reason: 'CANNOT_PAY' },
        actorId,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('throws NotFoundException when student does not exist', async () => {
    await expect(
      feesService.skipStudentFee(
        'missing-student',
        { billingCycle: 'December 2026', reason: 'CANNOT_PAY' },
        actorId,
      ),
    ).rejects.toThrow(NotFoundException);
  });
});
