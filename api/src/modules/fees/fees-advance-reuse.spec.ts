/// <reference types="jest" />
import { BadRequestException } from '@nestjs/common';
import { FeesService } from './fees.service';
import { InvoiceStatus, PaymentMethod, PaymentStatus } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';

describe('FeesService - Student Advance Reuse in Fee Collection', () => {
  let feesService: FeesService;
  let mockPrisma: any;
  let mockSalaryService: any;
  let mockS3Service: any;

  beforeEach(() => {
    mockS3Service = {
      deleteFile: jest.fn().mockResolvedValue(undefined),
    };

    mockSalaryService = {
      calculatePaymentSalaryRevenue: jest.fn().mockResolvedValue(undefined),
      reversePaymentSalaryRevenue: jest.fn().mockResolvedValue(undefined),
      accrueForPayment: jest.fn().mockResolvedValue(undefined),
    };

    mockPrisma = {
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      student: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'stu-1',
          studentCode: 'STU-001',
          admissionNumber: 'ADM-001',
          firstName: 'Sanjevan',
          lastName: 'Karthik',
          email: 'stu@test.com',
          phone: '9999999999',
          status: 'ACTIVE',
          guardians: [],
          batchEnrollments: [],
          feeInvoices: [],
        }),
      },
      studentAdvance: {
        findMany: jest.fn(),
      },
      studentAdvanceAllocation: {
        create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'adv-alloc-1', ...data })),
        findMany: jest.fn().mockResolvedValue([]),
      },
      feeInvoice: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        update: jest.fn().mockImplementation(({ data }: any) => Promise.resolve(data)),
        create: jest.fn(),
      },
      payment: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: 'pay-1',
            paidAt: new Date('2026-12-10T10:00:00Z'),
            ...data,
          }),
        ),
      },
      paymentAllocation: {
        create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'palloc-1', ...data })),
      },
      studentBatchEnrollment: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      studentFeeSkip: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      courseFeeConfig: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
    };

    feesService = new FeesService(mockPrisma, mockSalaryService, mockS3Service);
  });

  it('settles invoice 100% from Student Advance Wallet FIFO without creating a cash/UPI payment row', async () => {
    const invoice = {
      id: 'inv-1',
      invoiceNumber: 'INV-2026-00010',
      studentId: 'stu-1',
      classId: 'cls-10',
      billingPeriod: 'December 2026',
      totalAmount: new Decimal(2400),
      discountAmount: new Decimal(0),
      paidAmount: new Decimal(0),
      balanceAmount: new Decimal(2400),
      status: InvoiceStatus.UNPAID,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      lines: [],
      allocations: [],
      configurationSnapshot: { billingCycle: 'December 2026' },
    };

    mockPrisma.studentAdvance.findMany.mockResolvedValue([
      {
        id: 'adv-1',
        receiptNumber: 'ADV-2026-00001',
        amount: new Decimal(1500),
        paymentDate: new Date('2026-11-10T00:00:00Z'),
        allocations: [{ allocatedAmount: new Decimal(500) }], // 1000 left
      },
      {
        id: 'adv-2',
        receiptNumber: 'ADV-2026-00002',
        amount: new Decimal(2000),
        paymentDate: new Date('2026-11-20T00:00:00Z'),
        allocations: [], // 2000 left
      },
    ]);
    mockPrisma.feeInvoice.findFirst.mockResolvedValue(invoice);
    mockPrisma.feeInvoice.findUnique.mockResolvedValue({
      billingPeriod: 'December 2026',
      configurationSnapshot: { billingCycle: 'December 2026' },
    });

    const result: any = await feesService.recordPayment(
      {
        studentId: 'stu-1',
        amount: 0,
        advanceAmount: 2400,
        paymentMethod: PaymentMethod.CASH,
        invoiceId: 'inv-1',
        notes: '[Cycle: December 2026] Settled via advance',
      },
      'admin-1',
    );

    expect(result.payment).toBeNull();
    expect(result.amountCollected).toBe(0);
    expect(result.advanceUsed).toBe(2400);
    expect(result.remainingAdvanceBalance).toBe(600);
    expect(result.allocatedAmount).toBe('2400');

    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.paymentAllocation.create).not.toHaveBeenCalled();
    expect(mockPrisma.studentAdvanceAllocation.create).toHaveBeenCalledTimes(2);
    expect(mockPrisma.studentAdvanceAllocation.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          advanceId: 'adv-1',
          invoiceId: 'inv-1',
          allocatedAmount: new Decimal(1000),
        }),
      }),
    );
    expect(mockPrisma.studentAdvanceAllocation.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          advanceId: 'adv-2',
          invoiceId: 'inv-1',
          allocatedAmount: new Decimal(1400),
        }),
      }),
    );
    expect(mockPrisma.feeInvoice.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: {
        paidAmount: new Decimal(2400),
        balanceAmount: new Decimal(0),
        status: InvoiceStatus.PAID,
      },
    });
    expect(mockSalaryService.calculatePaymentSalaryRevenue).not.toHaveBeenCalled();
    expect(mockSalaryService.accrueForPayment).toHaveBeenCalledTimes(2);
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'ADVANCE_FEE_APPLIED',
          entityType: 'StudentAdvance',
        }),
      }),
    );
  });

  it('supports combined Advance + UPI split payment on a single invoice', async () => {
    const invoice = {
      id: 'inv-2',
      invoiceNumber: 'INV-2026-00011',
      studentId: 'stu-1',
      classId: 'cls-10',
      billingPeriod: 'December 2026',
      totalAmount: new Decimal(2400),
      discountAmount: new Decimal(0),
      paidAmount: new Decimal(0),
      balanceAmount: new Decimal(2400),
      status: InvoiceStatus.UNPAID,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      lines: [],
      allocations: [],
      configurationSnapshot: { billingCycle: 'December 2026' },
    };

    mockPrisma.studentAdvance.findMany.mockResolvedValue([
      {
        id: 'adv-1',
        receiptNumber: 'ADV-2026-00001',
        amount: new Decimal(1000),
        paymentDate: new Date('2026-11-10T00:00:00Z'),
        allocations: [],
      },
    ]);
    mockPrisma.feeInvoice.findFirst.mockResolvedValue(invoice);
    mockPrisma.feeInvoice.findUnique.mockResolvedValue({
      billingPeriod: 'December 2026',
      configurationSnapshot: { billingCycle: 'December 2026' },
    });

    const result: any = await feesService.recordPayment(
      {
        studentId: 'stu-1',
        amount: 1400,
        advanceAmount: 1000,
        paymentMethod: PaymentMethod.UPI,
        reference: 'UPI-UTR-7788',
        invoiceId: 'inv-2',
        notes: '[Cycle: December 2026] Split payment',
      },
      'admin-1',
    );

    expect(result.payment).toBeTruthy();
    expect(result.amountCollected).toBe(1400);
    expect(result.advanceUsed).toBe(1000);
    expect(result.remainingAdvanceBalance).toBe(0);
    expect(result.allocatedAmount).toBe('2400');

    expect(mockPrisma.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: new Decimal(1400),
          paymentMethod: PaymentMethod.UPI,
          status: PaymentStatus.COMPLETED,
          notes: expect.stringContaining('[Advance Applied: ₹1000]'),
        }),
      }),
    );
    expect(mockPrisma.studentAdvanceAllocation.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.paymentAllocation.create).toHaveBeenCalledWith({
      data: {
        paymentId: 'pay-1',
        invoiceId: 'inv-2',
        allocatedAmount: new Decimal(1400),
      },
    });
    expect(mockPrisma.feeInvoice.update).toHaveBeenCalledWith({
      where: { id: 'inv-2' },
      data: {
        paidAmount: new Decimal(2400),
        balanceAmount: new Decimal(0),
        status: InvoiceStatus.PAID,
      },
    });
    expect(mockSalaryService.calculatePaymentSalaryRevenue).toHaveBeenCalledWith('pay-1', mockPrisma);
    expect(mockSalaryService.accrueForPayment).toHaveBeenCalledTimes(2);
  });

  it('rejects advance reuse when requested advance exceeds available balance', async () => {
    mockPrisma.studentAdvance.findMany.mockResolvedValue([
      {
        id: 'adv-1',
        receiptNumber: 'ADV-2026-00001',
        amount: new Decimal(800),
        paymentDate: new Date('2026-11-10T00:00:00Z'),
        allocations: [{ allocatedAmount: new Decimal(300) }], // 500 left
      },
    ]);

    await expect(
      feesService.recordPayment(
        {
          studentId: 'stu-1',
          amount: 1400,
          advanceAmount: 1000,
          paymentMethod: PaymentMethod.UPI,
          invoiceId: 'inv-2',
        },
        'admin-1',
      ),
    ).rejects.toThrow(BadRequestException);

    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.studentAdvanceAllocation.create).not.toHaveBeenCalled();
  });

  it('rejects collection when both payment amount and advanceAmount are zero', async () => {
    await expect(
      feesService.recordPayment(
        {
          studentId: 'stu-1',
          amount: 0,
          advanceAmount: 0,
          paymentMethod: PaymentMethod.CASH,
        },
        'admin-1',
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('includes live advanceSummary in getStudentFeeAccount', async () => {
    mockPrisma.studentAdvance.findMany.mockResolvedValue([
      {
        id: 'adv-1',
        amount: new Decimal(3000),
        allocations: [{ allocatedAmount: new Decimal(1200) }],
      },
      {
        id: 'adv-2',
        amount: new Decimal(500),
        allocations: [],
      },
    ]);

    const account: any = await feesService.getStudentFeeAccount('stu-1', 'December 2026');
    expect(account.advanceSummary).toEqual(
      expect.objectContaining({
        totalCollected: 3500,
        totalUtilized: 1200,
        availableBalance: 2300,
        advancesCount: 2,
      }),
    );
    expect(account.advanceSummary.advances).toHaveLength(2);
    expect(account.advanceSummary.advances[0]).toEqual(
      expect.objectContaining({
        id: 'adv-1',
        amount: 3000,
        utilizedAmount: 1200,
        availableBalance: 1800,
      }),
    );
  });

  it('includes real StudentAdvanceAllocation entries in getStudentFeeAccount payments & courseFees allocations', async () => {
    const decInvoice = {
      id: 'inv-dec-1',
      invoiceNumber: 'INV-2026-00099',
      studentId: 'stu-1',
      classId: 'cls-12',
      class: { id: 'cls-12', name: '12th Standard', code: 'STD12' },
      subjectId: 'sub-math',
      subject: { id: 'sub-math', name: 'Mathematics' },
      batchId: 'batch-1',
      batch: { id: 'batch-1', name: 'Section A' },
      enrollmentId: 'enr-1',
      billingPeriod: 'December 2026',
      totalAmount: new Decimal(1800),
      discountAmount: new Decimal(0),
      paidAmount: new Decimal(1800),
      balanceAmount: new Decimal(0),
      status: InvoiceStatus.PAID,
      dueDate: new Date('2026-12-10T00:00:00Z'),
      createdAt: new Date('2026-12-01T00:00:00Z'),
      lines: [{ id: 'line-1', description: '12th Standard (Mathematics)', amount: new Decimal(1800) }],
      adjustments: [],
      allocations: [],
      configurationSnapshot: { billingCycle: 'December 2026' },
    };

    mockPrisma.student.findUnique.mockResolvedValueOnce({
      id: 'stu-1',
      studentCode: 'STU-93047970',
      admissionNumber: 'ADM-93047970',
      firstName: 'Test',
      lastName: '1',
      email: 'test1@test.com',
      phone: '9999999999',
      status: 'ACTIVE',
      guardians: [],
      batchEnrollments: [],
      feeInvoices: [decInvoice],
    });
    mockPrisma.studentAdvance.findMany.mockResolvedValue([
      {
        id: 'adv-dec-1',
        receiptNumber: 'ADV-2026-00001',
        amount: new Decimal(2000),
        paymentMethod: PaymentMethod.CASH,
        paymentDate: new Date('2026-11-05T10:00:00Z'),
        allocations: [{ allocatedAmount: new Decimal(1800) }],
      },
    ]);
    mockPrisma.studentAdvanceAllocation.findMany.mockResolvedValue([
      {
        id: 'alloc-adv-dec-1',
        advanceId: 'adv-dec-1',
        invoiceId: 'inv-dec-1',
        allocatedAmount: new Decimal(1800),
        allocatedAt: new Date('2026-12-11T13:15:00Z'),
        notes: 'Fee collection advance reuse • [Cycle: December 2026]',
        advance: {
          id: 'adv-dec-1',
          receiptNumber: 'ADV-2026-00001',
          amount: new Decimal(2000),
          paymentMethod: PaymentMethod.CASH,
          paymentDate: new Date('2026-11-05T10:00:00Z'),
          reference: 'ADV-REF-01',
          notes: 'Paid upfront on admission',
        },
        allocatedBy: {
          firstName: 'RC',
          lastName: 'SuperAdmin',
          email: 'super@rc.com',
        },
        invoice: decInvoice,
      },
    ]);

    const account: any = await feesService.getStudentFeeAccount('stu-1', 'December 2026');
    expect(account.payments).toHaveLength(1);
    expect(account.payments[0]).toMatchObject({
      isAdvanceAllocation: true,
      receiptNumber: 'ADV-2026-00001',
      amount: 1800,
      paymentMethod: 'ADVANCE_WALLET',
      originalAdvanceMethod: 'CASH',
      reference: 'ADV-REF-01',
      cycle: 'December 2026',
      recordedBy: 'RC SuperAdmin',
    });
    expect(account.courseFees[0].allocations).toHaveLength(1);
    expect(account.courseFees[0].allocations[0]).toMatchObject({
      isAdvanceAllocation: true,
      receiptNumber: 'ADV-2026-00001',
      paymentMethod: 'ADVANCE (CASH)',
      allocatedAmount: 1800,
      recordedBy: 'RC SuperAdmin',
    });
  });
});
