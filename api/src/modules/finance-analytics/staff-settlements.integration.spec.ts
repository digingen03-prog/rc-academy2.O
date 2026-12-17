import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../database/prisma.service';
import { SalaryService } from '../salary/salary.service';
import { FinanceAnalyticsService } from './finance-analytics.service';
import { Decimal } from '@prisma/client/runtime/library';

describe('Staff Settlements Integration Suite (I1 - I4)', () => {
  let salaryService: SalaryService;
  let analyticsService: FinanceAnalyticsService;
  let mockPrisma: any;

  beforeEach(async () => {
    // In-memory mock store for StaffAccrualLedger, AuditLog, etc.
    const accrualStore: any[] = [];
    const auditLogs: any[] = [];

    mockPrisma = {
      staffAccrualLedger: {
        findMany: jest.fn().mockImplementation((args: any) => {
          let list = [...accrualStore];
          if (args?.where?.studentId) {
            list = list.filter((x) => x.studentId === args.where.studentId);
          }
          if (args?.where?.staffId) {
            list = list.filter((x) => x.staffId === args.where.staffId);
          }
          if (args?.where?.payPeriod) {
            list = list.filter((x) => x.payPeriod === args.where.payPeriod);
          }
          if (args?.where?.type) {
            list = list.filter((x) => x.type === args.where.type);
          }
          return Promise.resolve(list);
        }),
        create: jest.fn().mockImplementation((args: any) => {
          const { staffId, studentId, payPeriod, type, invoiceId } = args.data;
          // Emulate unique constraint @@unique([staffId, studentId, payPeriod, type, invoiceId])
          const duplicate = accrualStore.find(
            (x) =>
              x.staffId === staffId &&
              x.studentId === studentId &&
              x.payPeriod === payPeriod &&
              x.type === type &&
              (x.invoiceId === (invoiceId || null) || (!x.invoiceId && !invoiceId)),
          );

          if (duplicate) {
            const error: any = new Error('Unique constraint failed on the fields: (`staffId`,`studentId`,`payPeriod`,`type`,`invoiceId`)');
            error.code = 'P2002';
            return Promise.reject(error);
          }

          const created = {
            id: `ledger-${accrualStore.length + 1}`,
            ...args.data,
            occurredAt: args.data.occurredAt || new Date(),
            studentFeePaid: args.data.studentFeePaid || new Decimal(0),
            staff: { id: staffId, firstName: 'Suresh', lastName: 'Raman' },
            student: { id: studentId, firstName: 'Rahul', lastName: 'Verma' },
            assignment: {
              id: args.data.assignmentId,
              classId: 'course-bio-12',
              class: { id: 'course-bio-12', name: 'Class 12 - Biology' },
            },
          };
          accrualStore.push(created);
          return Promise.resolve(created);
        }),
        update: jest.fn().mockImplementation((args: any) => {
          const idx = accrualStore.findIndex((x) => x.id === args.where.id);
          if (idx !== -1) {
            accrualStore[idx] = { ...accrualStore[idx], ...args.data };
            return Promise.resolve(accrualStore[idx]);
          }
          return Promise.reject(new Error('Not found'));
        }),
      },
      auditLog: {
        create: jest.fn().mockImplementation((args: any) => {
          auditLogs.push(args.data);
          return Promise.resolve({ id: `log-${auditLogs.length}`, ...args.data });
        }),
        findMany: jest.fn().mockImplementation(() => Promise.resolve([...auditLogs])),
      },
      staffCourseAssignment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'assign-suresh-1',
            userId: 'staff-suresh',
            classId: 'course-bio-12',
            isActive: true,
            compensationRule: {
              mode: 'STUDENT_TIER_BASED',
              config: {
                allSubjects: { type: 'FIXED_AMOUNT', value: 1166 },
                twoSubjects: { type: 'FIXED_AMOUNT', value: 1260 },
                singleSubject: { type: 'FIXED_AMOUNT', value: 1260 },
              },
            },
            class: { id: 'course-bio-12', name: 'Class 12 - Biology' },
            user: { id: 'staff-suresh', firstName: 'Suresh', lastName: 'Raman' },
          },
        ]),
      },
      studentBatchEnrollment: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      courseFeeConfig: {
        findMany: jest.fn().mockResolvedValue([
          {
            classId: 'course-bio-12',
            amount: new Decimal(5000),
            allSubjectsFee: new Decimal(5000),
            twoSubjectsFee: new Decimal(3600),
            singleSubjectFee: new Decimal(1800),
            isActive: true,
          },
        ]),
      },
      user: {
        findUnique: jest.fn().mockImplementation((args: any) => {
          if (args.where.id === 'staff-suresh') {
            return Promise.resolve({
              id: 'staff-suresh',
              firstName: 'Suresh',
              lastName: 'Raman',
              name: 'Suresh Raman',
              staffAssignments: [
                {
                  id: 'assign-suresh-1',
                  class: { id: 'course-bio-12', name: 'Class 12 - Biology' },
                },
              ],
            });
          }
          return Promise.resolve(null);
        }),
      },
      $transaction: jest.fn().mockImplementation(async (callback: any) => {
        return callback(mockPrisma);
      }),
    };

    salaryService = new SalaryService(mockPrisma);
    analyticsService = new FinanceAnalyticsService(mockPrisma);
  });

  // I1. Two concurrent enrollment requests for same student -> exactly ONE StaffAccrualLedger row (unique constraint works).
  it('I1: concurrent enrollment requests produce exactly ONE StaffAccrualLedger row due to P2002 handling', async () => {
    const studentId = 'student-rahul-1';
    const classId = 'course-bio-12';
    const payPeriod = '2026-11';

    // Fire two concurrent enrollment accrual calls
    const [res1, res2] = await Promise.all([
      salaryService.accrueForEnrollment({
        studentId,
        classId,
        studentTier: 'ALL',
        payPeriod,
      }),
      salaryService.accrueForEnrollment({
        studentId,
        classId,
        studentTier: 'ALL',
        payPeriod,
      }),
    ]);

    const totalCreatedCount = (res1.length || 0) + (res2.length || 0);
    expect(totalCreatedCount).toBe(1);

    const rows = await mockPrisma.staffAccrualLedger.findMany({
      where: { studentId, payPeriod, type: 'ACCRUAL' },
    });
    expect(rows.length).toBe(1);
    expect(Number(rows[0].amount)).toBe(1166);
  });

  // I2. Bounced payment -> REVERSAL row created, entitlement unchanged, AuditLog written.
  it('I2: bounced payment creates REVERSAL row with amount=0, leaves entitlement unchanged, and writes AuditLog', async () => {
    const studentId = 'student-rahul-2';
    const classId = 'course-bio-12';
    const payPeriod = '2026-11';

    // 1. Initial enrollment
    await salaryService.accrueForEnrollment({
      studentId,
      classId,
      studentTier: 'ALL',
      payPeriod,
    });

    const initialLedgers = await mockPrisma.staffAccrualLedger.findMany({
      where: { studentId, payPeriod },
    });
    expect(initialLedgers.length).toBe(1);
    expect(Number(initialLedgers[0].amount)).toBe(1166);

    // 2. Bounced payment event
    await salaryService.accrueForPayment({
      paymentId: 'payment-bounced-99',
      studentId,
      allocatedAmount: 0,
      isReversal: true,
      reversalReason: 'Cheque bounced NSF',
      payPeriod,
    });

    const allLedgers = await mockPrisma.staffAccrualLedger.findMany({
      where: { studentId, payPeriod },
    });
    // Should have 1 ACCRUAL and 1 REVERSAL
    expect(allLedgers.length).toBe(2);

    const reversalRow = allLedgers.find((x: any) => x.type === 'REVERSAL');
    expect(reversalRow).toBeDefined();
    expect(Number(reversalRow.amount)).toBe(0); // Business Rule: amount = 0, entitlement unchanged

    const accrualRow = allLedgers.find((x: any) => x.type === 'ACCRUAL');
    expect(Number(accrualRow.amount)).toBe(1166); // Staff entitlement preserved

    // Verify AuditLog written
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'REVERSAL_LOGGED',
          entityType: 'StaffAccrualLedger',
        }),
      }),
    );
  });

  // I3. GET /staff-settlements returns realizedAmount that increases as student payments are added.
  it('I3: GET /staff-settlements returns realizedAmount that increases as student payments are added', async () => {
    const studentId = 'student-rahul-3';
    const classId = 'course-bio-12';
    const payPeriod = '2026-11';

    // 1. Enroll student in ALL subjects (Entitlement = 1166, Course Fee = 5000)
    await salaryService.accrueForEnrollment({
      studentId,
      classId,
      studentTier: 'ALL',
      payPeriod,
    });

    // Baseline: 0 payments
    let settlements = await analyticsService.getStaffSettlements(payPeriod);
    const sureshBefore = settlements.find((s: any) => s.staffId === 'staff-suresh');
    expect(sureshBefore.totalEntitlement).toBe(1166);
    expect(sureshBefore.realizedAmount).toBe(0);
    expect(sureshBefore.pendingAmount).toBe(1166);

    // 2. Student pays 50% (₹2,500 of ₹5,000)
    await salaryService.accrueForPayment({
      paymentId: 'pay-part-1',
      studentId,
      allocatedAmount: 2500,
      payPeriod,
    });

    settlements = await analyticsService.getStaffSettlements(payPeriod);
    const sureshMid = settlements.find((s: any) => s.staffId === 'staff-suresh');
    // Realized should be ~50% of 1166 = 583
    expect(sureshMid.realizedAmount).toBe(583);
    expect(sureshMid.pendingAmount).toBe(1166 - 583);

    // 3. Student pays remaining ₹2,500 (total ₹5,000 paid)
    await salaryService.accrueForPayment({
      paymentId: 'pay-part-2',
      studentId,
      allocatedAmount: 2500,
      payPeriod,
    });

    settlements = await analyticsService.getStaffSettlements(payPeriod);
    const sureshFull = settlements.find((s: any) => s.staffId === 'staff-suresh');
    // 100% realized
    expect(sureshFull.realizedAmount).toBe(1166);
    expect(sureshFull.pendingAmount).toBe(0);
  });

  // I4. GET /staff-settlements/:id/history runningTotal is monotonic and matches sum(accrualLedger where type=ACCRUAL).
  it('I4: history runningTotal is monotonic and matches sum of ACCRUAL ledger entries', async () => {
    const classId = 'course-bio-12';
    const payPeriod = '2026-11';

    // Enroll 3 students sequentially
    await salaryService.accrueForEnrollment({
      studentId: 'student-A',
      classId,
      studentTier: 'ALL', // 1166
      enrollmentDate: new Date('2026-11-01T10:00:00Z'),
      payPeriod,
    });

    await salaryService.accrueForEnrollment({
      studentId: 'student-B',
      classId,
      studentTier: 'TWO_SUBJECTS', // 1260
      enrollmentDate: new Date('2026-11-02T10:00:00Z'),
      payPeriod,
    });

    await salaryService.accrueForEnrollment({
      studentId: 'student-C',
      classId,
      studentTier: 'SINGLE', // 1260
      enrollmentDate: new Date('2026-11-03T10:00:00Z'),
      payPeriod,
    });

    const history = await analyticsService.getStaffSettlementHistory('staff-suresh', payPeriod);

    expect(history.summary.totalEntitlement).toBe(1166 + 1260 + 1260); // 3686

    const running = history.runningTotal;
    expect(running.length).toBe(3);

    // Verify monotonic increase
    for (let i = 1; i < running.length; i++) {
      expect(running[i].cumulative).toBeGreaterThanOrEqual(running[i - 1].cumulative);
    }

    expect(running[0].cumulative).toBe(1166);
    expect(running[1].cumulative).toBe(1166 + 1260); // 2426
    expect(running[2].cumulative).toBe(1166 + 1260 + 1260); // 3686

    const accrualSum = history.accrualLedger
      .filter((x: any) => x.type === 'ACCRUAL')
      .reduce((sum: number, x: any) => sum + x.amount, 0);

    expect(running[running.length - 1].cumulative).toBe(accrualSum);
  });

  describe('Strict Student-Subject <-> Staff-Subject Matching (I5 - I7)', () => {
    it('I5: strictly matches only students enrolled in the staff subject and purges stale mismatched accruals', async () => {
      const accrualRows: any[] = [
        // Pre-existing stale/wrong accrual: Biology teacher credited for student-1 (who only takes Phy/Chem/Math)
        {
          id: 'stale-bio-stu1',
          staffId: 'staff-bio',
          assignmentId: 'as-bio',
          studentId: 'stu-1',
          invoiceId: null,
          payPeriod: '2026-12',
          type: 'ACCRUAL',
          tier: 'ALL',
          amount: new Decimal(1200),
          studentFeePaid: new Decimal(0),
          occurredAt: new Date('2026-12-01T10:00:00Z'),
        },
      ];

      const assignments = [
        {
          id: 'as-phy',
          userId: 'staff-phy',
          classId: 'cls-12',
          batchId: null,
          subjectId: 'sub-phy',
          isActive: true,
          effectiveFrom: new Date('2026-01-01'),
          effectiveTo: null,
          user: { id: 'staff-phy', firstName: 'Physics', lastName: 'Sir', compensationModel: 'REVENUE_SHARING' },
          class: { id: 'cls-12', name: '12th Standard' },
          subject: { id: 'sub-phy', name: 'Physics' },
          compensationRule: {
            mode: 'STUDENT_TIER_BASED',
            config: {
              allSubjects: { type: 'FIXED_AMOUNT', value: 1200 },
              twoSubjects: { type: 'FIXED_AMOUNT', value: 1250 },
              singleSubject: { type: 'FIXED_AMOUNT', value: 1300 },
            },
          },
        },
        {
          id: 'as-bio',
          userId: 'staff-bio',
          classId: 'cls-12',
          batchId: null,
          subjectId: 'sub-bio',
          isActive: true,
          effectiveFrom: new Date('2026-01-01'),
          effectiveTo: null,
          user: { id: 'staff-bio', firstName: 'Biology', lastName: 'Maam', compensationModel: 'REVENUE_SHARING' },
          class: { id: 'cls-12', name: '12th Standard' },
          subject: { id: 'sub-bio', name: 'Biology' },
          compensationRule: {
            mode: 'STUDENT_TIER_BASED',
            config: {
              allSubjects: { type: 'FIXED_AMOUNT', value: 1200 },
              twoSubjects: { type: 'FIXED_AMOUNT', value: 1250 },
              singleSubject: { type: 'FIXED_AMOUNT', value: 1300 },
            },
          },
        },
      ];

      const studentsById: Record<string, any> = {
        'stu-1': { id: 'stu-1', firstName: 'Aarav', lastName: 'PhyChemMath', status: 'ACTIVE', studentCode: 'S1' },
        'stu-2': { id: 'stu-2', firstName: 'Diya', lastName: 'BioOnly', status: 'ACTIVE', studentCode: 'S2' },
        'stu-3': { id: 'stu-3', firstName: 'Kiran', lastName: 'NoSubject', status: 'ACTIVE', studentCode: 'S3' },
      };

      const enrollments = [
        // stu-1 has 3 subjects (ALL tier) -> Phy, Chem, Math (NOT Biology!)
        { studentId: 'stu-1', isActive: true, batchId: 'b-12', subjectId: 'sub-phy', student: studentsById['stu-1'], batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-phy', name: 'Physics' } },
        { studentId: 'stu-1', isActive: true, batchId: 'b-12', subjectId: 'sub-chem', student: studentsById['stu-1'], batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-chem', name: 'Chemistry' } },
        { studentId: 'stu-1', isActive: true, batchId: 'b-12', subjectId: 'sub-math', student: studentsById['stu-1'], batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-math', name: 'Maths' } },
        // stu-2 has ONLY Biology
        { studentId: 'stu-2', isActive: true, batchId: 'b-12', subjectId: 'sub-bio', student: studentsById['stu-2'], batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-bio', name: 'Biology' } },
        // stu-3 has subjectId = null (must NOT randomly match subject-specific staff)
        { studentId: 'stu-3', isActive: true, batchId: 'b-12', subjectId: null, student: studentsById['stu-3'], batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: null },
      ];

      const strictPrisma: any = {
        staffCourseAssignment: {
          findMany: jest.fn().mockImplementation((args: any) => {
            const uid = args?.where?.userId;
            return Promise.resolve(uid ? assignments.filter((a) => a.userId === uid) : assignments);
          }),
        },
        studentBatchEnrollment: {
          findMany: jest.fn().mockImplementation((args: any) => {
            const sids: string[] | undefined = args?.where?.studentId?.in;
            return Promise.resolve(sids ? enrollments.filter((e) => sids.includes(e.studentId)) : enrollments);
          }),
        },
        courseFeeConfig: {
          findMany: jest.fn().mockResolvedValue([
            { classId: 'cls-12', allSubjectsFee: new Decimal(5000), twoSubjectsFee: new Decimal(3600), singleSubjectFee: new Decimal(1800), isActive: true },
          ]),
        },
        studentFeeSkip: { findMany: jest.fn().mockResolvedValue([]) },
        payment: { findMany: jest.fn().mockResolvedValue([]) },
        feeInvoice: { findMany: jest.fn().mockResolvedValue([]) },
        studentAdvanceAllocation: { findMany: jest.fn().mockResolvedValue([]) },
        staffSalaryLedger: { findMany: jest.fn().mockResolvedValue([]) },
        user: {
          findMany: jest.fn().mockResolvedValue([]),
          findUnique: jest.fn().mockImplementation((args: any) => {
            const assign = assignments.find((a) => a.userId === args.where.id);
            if (!assign) return Promise.resolve(null);
            return Promise.resolve({
              ...assign.user,
              staffAssignments: [assign],
            });
          }),
        },
        auditLog: { create: jest.fn().mockResolvedValue({ id: 'log-1' }) },
        staffAccrualLedger: {
          findMany: jest.fn().mockImplementation((args: any) => {
            let list = [...accrualRows];
            if (args?.where?.staffId) list = list.filter((x) => x.staffId === args.where.staffId);
            if (args?.where?.studentId) list = list.filter((x) => x.studentId === args.where.studentId);
            if (args?.where?.payPeriod) list = list.filter((x) => x.payPeriod === args.where.payPeriod);
            if (args?.where?.type) list = list.filter((x) => x.type === args.where.type);
            return Promise.resolve(
              list.map((row) => {
                const assign = assignments.find((a) => a.id === row.assignmentId);
                return {
                  ...row,
                  staff: assign?.user || null,
                  assignment: assign || null,
                  student: studentsById[row.studentId] || null,
                  invoice: null,
                };
              }),
            );
          }),
          create: jest.fn().mockImplementation((args: any) => {
            const created = { id: `acc-${accrualRows.length + 1}`, ...args.data };
            accrualRows.push(created);
            return Promise.resolve(created);
          }),
          update: jest.fn().mockImplementation((args: any) => {
            const idx = accrualRows.findIndex((x) => x.id === args.where.id);
            if (idx >= 0) accrualRows[idx] = { ...accrualRows[idx], ...args.data };
            return Promise.resolve(accrualRows[idx]);
          }),
          deleteMany: jest.fn().mockImplementation((args: any) => {
            const notIn: string[] = args?.where?.id?.notIn || [];
            const staffFilter: string | undefined = args?.where?.staffId;
            for (let i = accrualRows.length - 1; i >= 0; i--) {
              const r = accrualRows[i];
              if (staffFilter && r.staffId !== staffFilter) continue;
              if (args?.where?.payPeriod && r.payPeriod !== args.where.payPeriod) continue;
              if (notIn.length === 0 || !notIn.includes(r.id)) {
                accrualRows.splice(i, 1);
              }
            }
            return Promise.resolve({ count: 1 });
          }),
        },
      };

      const strictAnalytics = new FinanceAnalyticsService(strictPrisma);
      const settlements = await strictAnalytics.getStaffSettlements('2026-12');

      const phyRow = settlements.find((s) => s.staffId === 'staff-phy');
      const bioRow = settlements.find((s) => s.staffId === 'staff-bio');

      expect(phyRow.totalStudents).toBe(1);
      expect(phyRow.totalEntitlement).toBe(1200);

      expect(bioRow.totalStudents).toBe(1);
      expect(bioRow.totalEntitlement).toBe(1300);

      // Verify stale Biology accrual for stu-1 was purged
      expect(accrualRows.some((r) => r.id === 'stale-bio-stu1')).toBe(false);

      const bioHistory = await strictAnalytics.getStaffSettlementHistory('staff-bio', '2026-12');
      expect(bioHistory.students).toHaveLength(1);
      expect(bioHistory.students[0].studentId).toBe('stu-2');
      expect(bioHistory.students[0].matchedSubjectName).toBe('Biology');

      const phyHistory = await strictAnalytics.getStaffSettlementHistory('staff-phy', '2026-12');
      expect(phyHistory.students).toHaveLength(1);
      expect(phyHistory.students[0].studentId).toBe('stu-1');
      expect(phyHistory.students[0].matchedSubjectName).toBe('Physics');
    });

    it('I6: isolates subject-specific payments/invoices and preserves multi-subject entries for same staff', async () => {
      const accrualRows: any[] = [];
      const assignments = [
        {
          id: 'as-phy',
          userId: 'staff-dual',
          classId: 'cls-12',
          batchId: null,
          subjectId: 'sub-phy',
          isActive: true,
          effectiveFrom: new Date('2026-01-01'),
          effectiveTo: null,
          user: { id: 'staff-dual', firstName: 'Dual', lastName: 'Teacher', compensationModel: 'REVENUE_SHARING' },
          class: { id: 'cls-12', name: '12th Standard' },
          subject: { id: 'sub-phy', name: 'Physics' },
          compensationRule: {
            mode: 'STUDENT_TIER_BASED',
            config: {
              allSubjects: { type: 'FIXED_AMOUNT', value: 1000 },
              twoSubjects: { type: 'FIXED_AMOUNT', value: 1200 },
              singleSubject: { type: 'FIXED_AMOUNT', value: 1200 },
            },
          },
        },
        {
          id: 'as-chem',
          userId: 'staff-dual',
          classId: 'cls-12',
          batchId: null,
          subjectId: 'sub-chem',
          isActive: true,
          effectiveFrom: new Date('2026-01-01'),
          effectiveTo: null,
          user: { id: 'staff-dual', firstName: 'Dual', lastName: 'Teacher', compensationModel: 'REVENUE_SHARING' },
          class: { id: 'cls-12', name: '12th Standard' },
          subject: { id: 'sub-chem', name: 'Chemistry' },
          compensationRule: {
            mode: 'STUDENT_TIER_BASED',
            config: {
              allSubjects: { type: 'FIXED_AMOUNT', value: 1000 },
              twoSubjects: { type: 'FIXED_AMOUNT', value: 1200 },
              singleSubject: { type: 'FIXED_AMOUNT', value: 1200 },
            },
          },
        },
      ];
      const stu = { id: 'stu-x', firstName: 'Meera', lastName: 'Nair', status: 'ACTIVE', studentCode: 'SX' };
      const enrollments = [
        { studentId: 'stu-x', isActive: true, batchId: 'b-12', subjectId: 'sub-phy', student: stu, batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-phy', name: 'Physics' } },
        { studentId: 'stu-x', isActive: true, batchId: 'b-12', subjectId: 'sub-chem', student: stu, batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-chem', name: 'Chemistry' } },
      ];
      const invPhy = {
        id: 'inv-phy',
        invoiceNumber: 'INV-PHY-01',
        studentId: 'stu-x',
        classId: 'cls-12',
        subjectId: 'sub-phy',
        billingPeriod: 'December 2026',
        totalAmount: new Decimal(2000),
        discountAmount: new Decimal(0),
        status: 'PAID',
        lines: [{ classId: 'cls-12', subjectId: 'sub-phy', amount: new Decimal(2000) }],
      };
      const invChem = {
        id: 'inv-chem',
        invoiceNumber: 'INV-CHEM-01',
        studentId: 'stu-x',
        classId: 'cls-12',
        subjectId: 'sub-chem',
        billingPeriod: 'December 2026',
        totalAmount: new Decimal(2000),
        discountAmount: new Decimal(0),
        status: 'UNPAID',
        lines: [{ classId: 'cls-12', subjectId: 'sub-chem', amount: new Decimal(2000) }],
      };
      const payments = [
        {
          id: 'pay-phy-1',
          studentId: 'stu-x',
          receiptNumber: 'REC-PHY-1',
          status: 'COMPLETED',
          reversedAt: null,
          amount: new Decimal(2000),
          paymentMethod: 'UPI',
          paidAt: new Date('2026-12-05T10:00:00Z'),
          notes: '[Cycle: December 2026]',
          allocations: [{ id: 'al-1', invoiceId: 'inv-phy', allocatedAmount: new Decimal(2000), isReversed: false, invoice: invPhy }],
        },
      ];

      const dualPrisma: any = {
        staffCourseAssignment: { findMany: jest.fn().mockResolvedValue(assignments) },
        studentBatchEnrollment: { findMany: jest.fn().mockResolvedValue(enrollments) },
        courseFeeConfig: { findMany: jest.fn().mockResolvedValue([]) },
        studentFeeSkip: { findMany: jest.fn().mockResolvedValue([]) },
        payment: { findMany: jest.fn().mockResolvedValue(payments) },
        feeInvoice: { findMany: jest.fn().mockResolvedValue([invPhy, invChem]) },
        studentAdvanceAllocation: { findMany: jest.fn().mockResolvedValue([]) },
        staffSalaryLedger: { findMany: jest.fn().mockResolvedValue([]) },
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'staff-dual',
            firstName: 'Dual',
            lastName: 'Teacher',
            staffAssignments: assignments,
          }),
        },
        auditLog: { create: jest.fn().mockResolvedValue({ id: 'log-1' }) },
        staffAccrualLedger: {
          findMany: jest.fn().mockImplementation(() =>
            Promise.resolve(
              accrualRows.map((row) => {
                const assign = assignments.find((a) => a.id === row.assignmentId);
                const inv = row.invoiceId === 'inv-phy' ? invPhy : row.invoiceId === 'inv-chem' ? invChem : null;
                return { ...row, staff: assign?.user, assignment: assign, student: stu, invoice: inv };
              }),
            ),
          ),
          create: jest.fn().mockImplementation((args: any) => {
            const created = { id: `acc-${accrualRows.length + 1}`, ...args.data };
            accrualRows.push(created);
            return Promise.resolve(created);
          }),
          update: jest.fn(),
          deleteMany: jest.fn(),
        },
      };

      const dualAnalytics = new FinanceAnalyticsService(dualPrisma);
      const history = await dualAnalytics.getStaffSettlementHistory('staff-dual', '2026-12');

      expect(history.students).toHaveLength(2);
      const phyEntry = history.students.find((s: any) => s.subjectId === 'sub-phy');
      const chemEntry = history.students.find((s: any) => s.subjectId === 'sub-chem');

      expect(phyEntry).toBeDefined();
      expect(phyEntry.matchedSubjectName).toBe('Physics');
      expect(phyEntry.staffRealized).toBe(1200);
      expect(phyEntry.payments).toHaveLength(1);

      expect(chemEntry).toBeDefined();
      expect(chemEntry.matchedSubjectName).toBe('Chemistry');
      expect(chemEntry.staffRealized).toBe(0);
      expect(chemEntry.payments).toHaveLength(0);
    });

    it('I7: SalaryService.accrueForEnrollment & accrueForPayment enforce strict subject and invoice matching', async () => {
      const store: any[] = [];
      const enrollments = [
        { batchId: 'b-12', subjectId: 'sub-phy' },
        { batchId: 'b-12', subjectId: 'sub-chem' },
        { batchId: 'b-12', subjectId: 'sub-math' },
      ];
      const assignments = [
        { id: 'as-phy', userId: 't-phy', classId: 'cls-12', subjectId: 'sub-phy', batchId: null, compensationRule: { mode: 'PER_STUDENT_FIXED', config: { perStudentAmount: 1000 } } },
        { id: 'as-chem', userId: 't-chem', classId: 'cls-12', subjectId: 'sub-chem', batchId: null, compensationRule: { mode: 'PER_STUDENT_FIXED', config: { perStudentAmount: 1000 } } },
        { id: 'as-bio', userId: 't-bio', classId: 'cls-12', subjectId: 'sub-bio', batchId: null, compensationRule: { mode: 'PER_STUDENT_FIXED', config: { perStudentAmount: 1000 } } },
      ];
      const db: any = {
        student: { findUnique: jest.fn().mockResolvedValue({ id: 'stu-1', status: 'ACTIVE' }) },
        studentBatchEnrollment: { findMany: jest.fn().mockResolvedValue(enrollments) },
        staffCourseAssignment: { findMany: jest.fn().mockResolvedValue(assignments) },
        courseFeeConfig: { findMany: jest.fn().mockResolvedValue([]) },
        feeInvoice: {
          findFirst: jest.fn().mockResolvedValue(null),
          findUnique: jest.fn().mockResolvedValue({
            id: 'inv-phy-only',
            classId: 'cls-12',
            subjectId: 'sub-phy',
            lines: [{ classId: 'cls-12', subjectId: 'sub-phy', amount: new Decimal(2000) }],
          }),
        },
        staffAccrualLedger: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockImplementation(() =>
            Promise.resolve(
              store.map((r) => ({
                ...r,
                assignment: assignments.find((a) => a.id === r.assignmentId),
              })),
            ),
          ),
          create: jest.fn().mockImplementation((args: any) => {
            const row = { id: `l-${store.length + 1}`, ...args.data };
            store.push(row);
            return Promise.resolve(row);
          }),
          update: jest.fn().mockImplementation((args: any) => {
            const idx = store.findIndex((r) => r.id === args.where.id);
            if (idx >= 0) store[idx] = { ...store[idx], ...args.data };
            return Promise.resolve(store[idx]);
          }),
        },
        auditLog: { create: jest.fn().mockResolvedValue({ id: 'a-1' }) },
        $transaction: jest.fn().mockImplementation((cb: any) => cb(db)),
      };

      const strictSalary = new SalaryService(db);
      const created = await strictSalary.accrueForEnrollment({
        studentId: 'stu-1',
        classId: 'cls-12',
        studentTier: 'ALL',
        payPeriod: '2026-12',
      });

      // Only Physics and Chemistry teachers accrue; Biology teacher MUST NOT match stu-1
      expect(created.map((c: any) => c.staffId)).toEqual(['t-phy', 't-chem']);

      // Paying inv-phy-only must update ONLY Physics teacher's studentFeePaid
      await strictSalary.accrueForPayment({
        paymentId: 'pay-1',
        studentId: 'stu-1',
        allocatedAmount: 2000,
        invoiceId: 'inv-phy-only',
        payPeriod: '2026-12',
      });

      const phyLedger = store.find((r) => r.staffId === 't-phy');
      const chemLedger = store.find((r) => r.staffId === 't-chem');
      expect(Number(phyLedger.studentFeePaid)).toBe(2000);
      expect(Number(chemLedger.studentFeePaid)).toBe(0);
    });

    it('I8: credits all enrolled subject teachers for consolidated November payments even when legacy invoices carry one subjectId or mid-payment discount', async () => {
      const accrualRows: any[] = [];
      const feeConfigs = [
        {
          id: 'cfg-two',
          classId: 'cls-12',
          subjectId: null,
          name: '12th 2 Subjects',
          amount: new Decimal(3600),
          allowedDiscounts: [{ tier: 'TWO_SUBJECTS', type: 'TWO_SUBJECTS_BUNDLE', amount: 0 }],
          isActive: true,
        },
        {
          id: 'cfg-che',
          classId: 'cls-12',
          subjectId: 'sub-che',
          name: 'Chemistry Single',
          amount: new Decimal(1800),
          allowedDiscounts: [],
          isActive: true,
        },
      ];

      const adbulAssign = {
        id: 'assign-adbul-math',
        userId: 'staff-adbul',
        classId: 'cls-12',
        subjectId: 'sub-math',
        batchId: null,
        isActive: true,
        staffSharePercentage: 35,
        compensationRule: {
          mode: 'STUDENT_TIER_BASED',
          config: {
            allSubjects: { type: 'FIXED_AMOUNT', value: 1166 },
            twoSubjects: { type: 'PERCENTAGE', value: 35, percentageBasis: 'PAID_AMOUNT' },
            singleSubject: { type: 'FIXED_AMOUNT', value: 600 },
          },
        },
        user: { id: 'staff-adbul', firstName: 'Adbul', lastName: '.', compensationModel: 'REVENUE_SHARING' },
        class: { id: 'cls-12', name: '12th Standard' },
        subject: { id: 'sub-math', name: 'Mathematics' },
      };

      const stuGousik = { id: 'stu-gousik', firstName: 'S.Gousik', lastName: '-', status: 'ACTIVE', studentCode: 'STU-1' };
      const stuHarini = { id: 'stu-harini', firstName: 'Harini', lastName: 'D', status: 'ACTIVE', studentCode: 'STU-2' };

      const enrollments = [
        { studentId: 'stu-gousik', isActive: true, batchId: 'b-12', subjectId: 'sub-che', student: stuGousik, batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-che', name: 'Chemistry' } },
        { studentId: 'stu-gousik', isActive: true, batchId: 'b-12', subjectId: 'sub-math', student: stuGousik, batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-math', name: 'Mathematics' } },
        { studentId: 'stu-harini', isActive: true, batchId: 'b-12', subjectId: 'sub-che', student: stuHarini, batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-che', name: 'Chemistry' } },
        { studentId: 'stu-harini', isActive: true, batchId: 'b-12', subjectId: 'sub-math', student: stuHarini, batch: { id: 'b-12', classId: 'cls-12', class: { id: 'cls-12', name: '12th Standard' } }, subject: { id: 'sub-math', name: 'Mathematics' } },
      ];

      // Gousik: consolidated ₹3,600 invoice whose line only mentions Chemistry; paid in Dec for [Cycle: November 2026]
      const invGousik = {
        id: 'inv-gousik',
        invoiceNumber: 'INV-2026-00083',
        studentId: 'stu-gousik',
        classId: 'cls-12',
        subjectId: null,
        billingPeriod: 'November 2026',
        totalAmount: new Decimal(3600),
        discountAmount: new Decimal(0),
        paidAmount: new Decimal(3600),
        balanceAmount: new Decimal(0),
        status: 'PAID',
        lines: [{ classId: 'cls-12', subjectId: 'sub-che', description: '12th Standard - Batch A (Chemistry) [November 2026]', amount: new Decimal(3600) }],
      };

      // Harini: consolidated ₹3,600 invoice discounted ₹1,800 -> totalAmount=1800, discountAmount=1800, paidAmount=1800
      const invHarini = {
        id: 'inv-harini',
        invoiceNumber: 'INV-2026-00145',
        studentId: 'stu-harini',
        classId: 'cls-12',
        subjectId: 'sub-che',
        billingPeriod: 'MONTHLY',
        totalAmount: new Decimal(1800),
        discountAmount: new Decimal(1800),
        paidAmount: new Decimal(1800),
        balanceAmount: new Decimal(0),
        status: 'PAID',
        lines: [{ classId: 'cls-12', subjectId: 'sub-che', description: '12th Standard - Batch A (Chemistry, Mathematics) [MONTHLY]', amount: new Decimal(3600) }],
      };

      const payments = [
        {
          id: 'pay-gousik',
          studentId: 'stu-gousik',
          receiptNumber: 'REC-2026-00220',
          status: 'COMPLETED',
          reversedAt: null,
          amount: new Decimal(3600),
          paymentMethod: 'UPI',
          paidAt: new Date('2026-12-15T13:24:31Z'),
          notes: '[Cycle: November 2026]',
          allocations: [{ id: 'al-g', invoiceId: 'inv-gousik', allocatedAmount: new Decimal(3600), isReversed: false, invoice: invGousik }],
        },
        {
          id: 'pay-harini',
          studentId: 'stu-harini',
          receiptNumber: 'REC-2026-00131',
          status: 'COMPLETED',
          reversedAt: null,
          amount: new Decimal(1800),
          paymentMethod: 'UPI',
          paidAt: new Date('2026-11-28T13:24:01Z'),
          notes: '[Discount Applied: ₹1800] [Cycle: November 2026]',
          allocations: [{ id: 'al-h', invoiceId: 'inv-harini', allocatedAmount: new Decimal(1800), isReversed: false, invoice: invHarini }],
        },
      ];

      const novPrisma: any = {
        staffCourseAssignment: { findMany: jest.fn().mockResolvedValue([adbulAssign]) },
        studentBatchEnrollment: { findMany: jest.fn().mockResolvedValue(enrollments) },
        courseFeeConfig: { findMany: jest.fn().mockResolvedValue(feeConfigs) },
        studentFeeSkip: { findMany: jest.fn().mockResolvedValue([]) },
        payment: { findMany: jest.fn().mockResolvedValue(payments) },
        feeInvoice: { findMany: jest.fn().mockResolvedValue([invGousik, invHarini]) },
        studentAdvanceAllocation: { findMany: jest.fn().mockResolvedValue([]) },
        staffSalaryLedger: { findMany: jest.fn().mockResolvedValue([]) },
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'staff-adbul',
            firstName: 'Adbul',
            lastName: '.',
            staffAssignments: [adbulAssign],
          }),
        },
        auditLog: { create: jest.fn().mockResolvedValue({ id: 'log-1' }) },
        staffAccrualLedger: {
          findMany: jest.fn().mockImplementation((args?: any) =>
            Promise.resolve(
              accrualRows
                .filter((row) => !args?.where?.studentId || row.studentId === args.where.studentId)
                .filter((row) => !args?.where?.staffId || row.staffId === args.where.staffId)
                .map((row) => ({
                  ...row,
                  staff: adbulAssign.user,
                  assignment: adbulAssign,
                  student: row.studentId === 'stu-gousik' ? stuGousik : stuHarini,
                  invoice: row.invoiceId === 'inv-gousik' ? invGousik : invHarini,
                })),
            ),
          ),
          create: jest.fn().mockImplementation((args: any) => {
            const created = { id: `acc-nov-${accrualRows.length + 1}`, ...args.data };
            accrualRows.push(created);
            return Promise.resolve(created);
          }),
          update: jest.fn(),
          deleteMany: jest.fn(),
        },
      };

      const analytics = new FinanceAnalyticsService(novPrisma);
      const history = await analytics.getStaffSettlementHistory('staff-adbul', '2026-11');

      expect(history.students).toHaveLength(2);
      const gousikRow = history.students.find((s: any) => s.studentId === 'stu-gousik');
      const hariniRow = history.students.find((s: any) => s.studentId === 'stu-harini');

      expect(gousikRow.studentFee).toBe(3600);
      expect(gousikRow.staffRealized).toBe(1260);
      expect(gousikRow.payments).toHaveLength(1);
      expect(gousikRow.payments[0].amountPaid).toBe(3600);

      expect(hariniRow.studentFee).toBe(1800);
      expect(hariniRow.staffRealized).toBe(630);
      expect(hariniRow.payments).toHaveLength(1);
      expect(hariniRow.payments[0].amountPaid).toBe(1800);
      expect(hariniRow.payments[0].status).toBe('PAID');
    });

    it('I9: includes November settlements for pay rules configured in December when faculty effective/joining date was on or before November', async () => {
      const accrualRows: any[] = [];
      const createdAtDec = new Date('2026-12-16T13:26:07.779Z');
      const khadharUser = {
        id: 'staff-khadhar',
        firstName: 'Khadhar',
        lastName: '.',
        compensationModel: 'REVENUE_SHARING',
        compensationEffectiveDate: new Date('2026-11-30T00:00:00Z'),
        dateOfJoining: new Date('2026-11-30T00:00:00Z'),
        createdAt: new Date('2026-11-30T14:16:52Z'),
      };

      const assign11Che = {
        id: 'assign-khadhar-11che',
        userId: 'staff-khadhar',
        classId: 'cls-11',
        subjectId: 'sub-11che',
        batchId: 'b-11-2526',
        isActive: true,
        effectiveFrom: createdAtDec,
        createdAt: createdAtDec,
        effectiveTo: null,
        staffSharePercentage: 70,
        compensationRule: {
          mode: 'STUDENT_TIER_BASED',
          config: {
            allSubjects: { type: 'PERCENTAGE', value: 23.25 },
            twoSubjects: { type: 'PERCENTAGE', value: 35 },
            singleSubject: { type: 'PERCENTAGE', value: 70 },
            percentageBasis: 'PAID_AMOUNT',
          },
        },
        user: khadharUser,
        class: { id: 'cls-11', name: '11th Standard' },
        subject: { id: 'sub-11che', name: 'Chemistry' },
      };

      // Explicit future assignment (intentionally scheduled for Jan 2027) must remain excluded from 2026-11
      const assignFuture = {
        ...assign11Che,
        id: 'assign-future',
        classId: 'cls-10',
        effectiveFrom: new Date('2027-01-01T00:00:00Z'),
        createdAt: createdAtDec,
        class: { id: 'cls-10', name: '10th Standard' },
      };

      const stu = { id: 'stu-prasanth', firstName: 'Prasanth', lastName: '-', status: 'ACTIVE', studentCode: 'STU-P1' };
      const enrollments = [
        {
          studentId: 'stu-prasanth',
          isActive: true,
          batchId: 'b-11-2526',
          subjectId: 'sub-11che',
          student: stu,
          batch: { id: 'b-11-2526', classId: 'cls-11', class: { id: 'cls-11', name: '11th Standard' } },
          subject: { id: 'sub-11che', name: 'Chemistry' },
        },
      ];
      const inv = {
        id: 'inv-11-1',
        invoiceNumber: 'INV-11-1',
        studentId: 'stu-prasanth',
        classId: 'cls-11',
        subjectId: 'sub-11che',
        billingPeriod: 'November 2026',
        totalAmount: new Decimal(1500),
        discountAmount: new Decimal(0),
        paidAmount: new Decimal(1500),
        balanceAmount: new Decimal(0),
        status: 'PAID',
        lines: [{ classId: 'cls-11', subjectId: 'sub-11che', amount: new Decimal(1500) }],
      };
      const payments = [
        {
          id: 'pay-11-1',
          studentId: 'stu-prasanth',
          receiptNumber: 'REC-11-1',
          status: 'COMPLETED',
          reversedAt: null,
          amount: new Decimal(1500),
          paymentMethod: 'UPI',
          paidAt: new Date('2026-11-28T10:00:00Z'),
          notes: '[Cycle: November 2026]',
          allocations: [{ id: 'al-11-1', invoiceId: 'inv-11-1', allocatedAmount: new Decimal(1500), isReversed: false, invoice: inv }],
        },
      ];

      const mockDb: any = {
        staffCourseAssignment: { findMany: jest.fn().mockResolvedValue([assign11Che, assignFuture]) },
        studentBatchEnrollment: { findMany: jest.fn().mockResolvedValue(enrollments) },
        courseFeeConfig: { findMany: jest.fn().mockResolvedValue([]) },
        studentFeeSkip: { findMany: jest.fn().mockResolvedValue([]) },
        payment: { findMany: jest.fn().mockResolvedValue(payments) },
        feeInvoice: { findMany: jest.fn().mockResolvedValue([inv]) },
        studentAdvanceAllocation: { findMany: jest.fn().mockResolvedValue([]) },
        staffSalaryLedger: { findMany: jest.fn().mockResolvedValue([]) },
        user: {
          findUnique: jest.fn().mockResolvedValue({
            ...khadharUser,
            staffAssignments: [assign11Che],
          }),
        },
        auditLog: { create: jest.fn().mockResolvedValue({ id: 'log-1' }) },
        staffAccrualLedger: {
          findMany: jest.fn().mockImplementation(() =>
            Promise.resolve(
              accrualRows.map((row) => ({
                ...row,
                staff: khadharUser,
                assignment: assign11Che,
                student: stu,
                invoice: inv,
              })),
            ),
          ),
          create: jest.fn().mockImplementation((args: any) => {
            const created = { id: `acc-k-${accrualRows.length + 1}`, ...args.data };
            accrualRows.push(created);
            return Promise.resolve(created);
          }),
          update: jest.fn(),
          deleteMany: jest.fn(),
        },
      };

      const analytics = new FinanceAnalyticsService(mockDb);
      const history = await analytics.getStaffSettlementHistory('staff-khadhar', '2026-11');

      expect(history.students).toHaveLength(1);
      expect(history.students[0].courseName).toBe('11th Standard');
      expect(history.students[0].matchedSubjectName).toBe('Chemistry');
      expect(history.students[0].staffRealized).toBe(1050); // 70% of ₹1,500
    });
  });
});

