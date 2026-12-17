-- CreateTable
CREATE TABLE "academy_message_configs" (
    "id" TEXT NOT NULL,
    "academyName" TEXT NOT NULL DEFAULT 'RC Academy',
    "supportPhone" TEXT NOT NULL DEFAULT '+91 98765 43210',
    "upiId" TEXT NOT NULL DEFAULT 'rcacademy@upi',
    "upiPayLink" TEXT NOT NULL DEFAULT 'upi://pay?pa=rcacademy@upi&pn=RCAcademy',
    "bankDetailsText" TEXT NOT NULL DEFAULT 'Bank: HDFC Bank
A/C No: 50100234567890
IFSC: HDFC0001234
Branch: Main Branch',
    "dueDateNoteText" TEXT NOT NULL DEFAULT '⚠️ *Due Date:* Please clear the dues on or before Friday.',
    "gentleReminderTemplate" TEXT NOT NULL,
    "urgentReminderTemplate" TEXT NOT NULL,
    "detailedStatusTemplate" TEXT NOT NULL,
    "paymentPaidTemplate" TEXT NOT NULL,
    "paymentPartialTemplate" TEXT NOT NULL,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "academy_message_configs_pkey" PRIMARY KEY ("id")
);
