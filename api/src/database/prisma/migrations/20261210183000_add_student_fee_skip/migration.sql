-- CreateTable
CREATE TABLE "student_fee_skips" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "payPeriod" TEXT NOT NULL,
    "cycleLabel" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT 'CANNOT_PAY',
    "notes" TEXT,
    "skippedById" TEXT NOT NULL,
    "skippedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_fee_skips_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "student_fee_skips_payPeriod_idx" ON "student_fee_skips"("payPeriod");

-- CreateIndex
CREATE INDEX "student_fee_skips_studentId_idx" ON "student_fee_skips"("studentId");

-- CreateIndex
CREATE UNIQUE INDEX "student_fee_skips_studentId_payPeriod_key" ON "student_fee_skips"("studentId", "payPeriod");

-- AddForeignKey
ALTER TABLE "student_fee_skips" ADD CONSTRAINT "student_fee_skips_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_fee_skips" ADD CONSTRAINT "student_fee_skips_skippedById_fkey" FOREIGN KEY ("skippedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
