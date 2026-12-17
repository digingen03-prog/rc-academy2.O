export const DEFAULT_MESSAGE_CONFIG = {
  academyName: 'RC Academy',
  supportPhone: '+91 98765 43210',
  upiId: 'rcacademy@upi',
  upiPayLink: 'upi://pay?pa=rcacademy@upi&pn=RCAcademy',
  bankDetailsText:
    'Bank: HDFC Bank\nA/C No: 50100234567890\nIFSC: HDFC0001234\nBranch: Main Branch',
  dueDateNoteText: '⚠️ *Due Date:* Please clear the dues on or before Friday.',
  gentleReminderTemplate: `*{academy_name} – FEE PAYMENT REMINDER*

Dear Parent / Guardian of *{student_name}* ({student_code}),

Greetings from {academy_name}! 🌟

This is a friendly reminder regarding the pending tuition fee for *{courses}* ({billing_cycle}).

💰 *Outstanding Balance:* *{balance_amount}*
📌 *Status:* {status}

Kindly arrange to clear the outstanding dues at your earliest convenience.

💳 *Payment Options:*
• Pay at Academy Desk (Cash / Cheque / Card)
• UPI: {upi_id}

_If you have already processed the payment, please disregard this message._

Thank you for your cooperation!

Warm regards,
*Accounts Department*
*{academy_name}*`,
  urgentReminderTemplate: `⚠️ *URGENT FEE PAYMENT REMINDER – {academy_name}*

Dear Parent / Guardian of *{student_name}* ({student_code}),

This is an urgent notice that tuition fees of *{balance_amount}* for *{courses}* ({billing_cycle}) are currently *{status}*.

📌 *Account Summary:*
• Student: *{student_name}* (Adm: {admission_number})
• Pending Balance: *{balance_amount}*
• Status: *{status}*

Kindly clear the pending dues immediately to ensure uninterrupted class attendance and exam privileges.

💳 *Payment Modes:*
• Academy Counter: Cash, Card, or Cheque
• Online UPI: {upi_id}

_If already paid in the last 24 hours, kindly ignore this message and share the transaction slip._

For assistance: {support_phone}
*{academy_name} Accounts Office*`,
  detailedStatusTemplate: `*{academy_name} – DETAILED FEE STATEMENT & PAYMENT STATUS*

Dear Parent / Guardian,

Please find the fee status summary for *{student_name}* ({student_code}) for *{billing_cycle}*:

📚 *Enrolled Course(s):* {courses}
💵 *Total Billed:* {billed_amount}
✅ *Paid to Date:* {paid_amount}
🔴 *Outstanding Balance:* *{balance_amount}*
📌 *Account Status:* {status}

Kindly arrange to clear the balance amount at your earliest convenience.

💳 *Payment Methods:*
• Academy Front Desk: Cash / Cheque / POS Card
• UPI ID: {upi_id}

_Please disregard this reminder if payment has already been completed._

*{academy_name} Administration*`,
  paymentPaidTemplate: `✅ *{academy_name} – PAYMENT STATUS CONFIRMATION*

Dear Parent / Guardian of *{student_name}* ({student_code}),

Thank you! We confirm that the tuition fee for *{courses}* ({billing_cycle}) has been received in full.

📌 *Payment Status Summary:*
• Student: *{student_name}* (Adm: {admission_number})
• Total Billed: {billed_amount}
• Amount Paid: *{paid_amount}*
• Outstanding Balance: *₹0*
• Status: *PAID*

We appreciate your timely payment and support!

For queries: {support_phone}
*{academy_name} Accounts Office*`,
  paymentPartialTemplate: `🔔 *{academy_name} – PARTIAL PAYMENT STATUS & BALANCE REMINDER*

Dear Parent / Guardian of *{student_name}* ({student_code}),

Thank you for your partial fee payment for *{courses}* ({billing_cycle}). Below is your updated fee status:

💵 *Total Billed:* {billed_amount}
✅ *Paid So Far:* {paid_amount}
🟠 *Remaining Balance:* *{balance_amount}*
📌 *Current Status:* *PARTIAL*

Kindly arrange to clear the remaining balance at your earliest convenience.

💳 *UPI ID:* {upi_id}
For assistance: {support_phone}

Warm regards,
*{academy_name} Accounts Office*`,
};
