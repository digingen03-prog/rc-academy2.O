'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Sparkles,
  X,
  CreditCard,
  Search,
  ChevronLeft,
  Calendar,
  Upload,
  CheckCircle2,
  AlertCircle,
  FileText,
  Trash2,
  Send,
  BookOpen,
  ArrowRight,
  RefreshCw,
  Minimize2,
} from 'lucide-react';
import { ApiClient } from '@/lib/api/api-client';
import { useAuthUser } from '@/lib/auth/use-role';
import { processPaymentProofFile, formatBytes } from '@/utils/image-compression';

interface EnrolledCourseItem {
  courseId: string;
  courseName: string;
  courseCode?: string;
  batchId?: string | null;
  batchName?: string | null;
  subjectId?: string | null;
  subjectName?: string | null;
}

interface StudentAccountSummary {
  id: string;
  studentCode: string;
  admissionNumber?: string | null;
  name: string;
  phone?: string | null;
  enrolledCourses: EnrolledCourseItem[];
  consolidatedBilled: number;
  consolidatedPaid: number;
  consolidatedBalance: number;
  overallStatus: 'PAID' | 'PARTIAL' | 'UNPAID' | 'SKIPPED';
}

interface CourseFeeObligation {
  invoiceId: string;
  invoiceNumber?: string;
  courseId?: string;
  courseName: string;
  subjectId?: string | null;
  subjectName?: string | null;
  batchName?: string | null;
  billingPeriod?: string | null;
  totalAmount: number;
  paidAmount: number;
  balanceAmount: number;
  status: string;
}

interface PaymentReceiptSummary {
  receiptNumber: string;
  paymentId?: string;
  studentName: string;
  studentCode: string;
  subjectsLabel: string;
  cycleLabel: string;
  amountPaid: number;
  paymentMethod: 'UPI' | 'CASH';
  proofUploaded: boolean;
  proofWarning?: string | null;
}

type AssistantStep = 'home' | 'select_student' | 'payment_form' | 'success';

function getCurrentYearMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function formatYearMonthToCycleLabel(ym: string): string {
  if (!ym) return getCurrentCycleLabel();
  const [yStr, mStr] = ym.split('-');
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10);
  if (!isNaN(y) && !isNaN(m) && m >= 1 && m <= 12) {
    return new Date(y, m - 1, 1).toLocaleString('en-US', {
      month: 'long',
      year: 'numeric',
    });
  }
  return ym;
}

function getCurrentCycleLabel(): string {
  return new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
}

function extractSubjectsAndCourses(courses: EnrolledCourseItem[]): {
  subjects: string[];
  courseNames: string[];
} {
  const subjects = Array.from(
    new Set(courses.map((c) => c.subjectName).filter((v): v is string => Boolean(v && v.trim()))),
  );
  const courseNames = Array.from(
    new Set(courses.map((c) => c.courseName).filter((v): v is string => Boolean(v && v.trim()))),
  );
  return { subjects, courseNames };
}

function getStudentSearchScore(student: StudentAccountSummary, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 1;

  const fullName = student.name.toLowerCase();
  const nameWords = fullName.split(/\s+/);

  if (fullName.startsWith(q)) return 5;
  if (nameWords.some((w) => w.startsWith(q))) return 4;
  if (fullName.includes(q)) return 3;

  const { subjects, courseNames } = extractSubjectsAndCourses(student.enrolledCourses || []);
  if (
    (student.studentCode && student.studentCode.toLowerCase().includes(q)) ||
    (student.admissionNumber && student.admissionNumber.toLowerCase().includes(q)) ||
    (student.phone && student.phone.toLowerCase().includes(q))
  ) {
    return 2;
  }
  if (
    courseNames.some((c) => c.toLowerCase().includes(q)) ||
    subjects.some((sub) => sub.toLowerCase().includes(q))
  ) {
    return 1;
  }

  return 0;
}

function renderHighlightedText(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (q.length < 2) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return text;
  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + q.length);
  const after = text.slice(idx + q.length);
  return (
    <>
      {before}
      <mark className="bg-orange-200/80 text-neutral-950 rounded px-0.5">{match}</mark>
      {after}
    </>
  );
}

export function FloatingAiAssistant() {
  const { user, loading: authLoading } = useAuthUser();
  const isAdminOrSuperAdmin =
    !authLoading &&
    Boolean(
      user?.roles?.includes('SUPER_ADMIN') || user?.roles?.includes('ACADEMY_ADMIN'),
    );

  const [isOpen, setIsOpen] = useState(false);
  const [step, setStep] = useState<AssistantStep>('home');
  const [quickPrompt, setQuickPrompt] = useState('');

  // Step 1: Student Selection
  const [students, setStudents] = useState<StudentAccountSummary[]>([]);
  const [loadingStudents, setLoadingStudents] = useState(false);
  const [studentSearch, setStudentSearch] = useState('');
  const [studentsError, setStudentsError] = useState<string | null>(null);

  // Step 2: Payment Form State
  const [selectedStudent, setSelectedStudent] = useState<StudentAccountSummary | null>(null);
  const [selectedYearMonth, setSelectedYearMonth] = useState<string>(() => getCurrentYearMonth());
  const [studentObligations, setStudentObligations] = useState<CourseFeeObligation[]>([]);
  const [activeEnrollments, setActiveEnrollments] = useState<EnrolledCourseItem[]>([]);
  const [loadingAccountDetail, setLoadingAccountDetail] = useState(false);

  const [paidAmount, setPaidAmount] = useState<string>('');
  const [paymentMethod, setPaymentMethod] = useState<'UPI' | 'CASH'>('UPI');
  const [paymentReference, setPaymentReference] = useState<string>('');
  const [paymentNotes, setPaymentNotes] = useState<string>('');

  // Proof upload states
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [proofPreview, setProofPreview] = useState<string | null>(null);
  const [proofName, setProofName] = useState<string>('');
  const [proofSize, setProofSize] = useState<string>('');
  const [proofCompressionNote, setProofCompressionNote] = useState<string>('');
  const [compressingProof, setCompressingProof] = useState(false);
  const [proofError, setProofError] = useState<string | null>(null);

  const [submittingPayment, setSubmittingPayment] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [receiptSummary, setReceiptSummary] = useState<PaymentReceiptSummary | null>(null);

  const cycleLabel = useMemo(
    () => formatYearMonthToCycleLabel(selectedYearMonth),
    [selectedYearMonth],
  );

  // Preload students directory silently when the AI Assistant opens so 2-letter suggestions work instantly
  useEffect(() => {
    if (isOpen && isAdminOrSuperAdmin && students.length === 0 && !loadingStudents) {
      void fetchStudentsDirectory(cycleLabel);
    }
  }, [isOpen, isAdminOrSuperAdmin]);

  // Clean up object URLs on proof reset
  useEffect(() => {
    return () => {
      if (proofPreview && proofPreview.startsWith('blob:')) {
        URL.revokeObjectURL(proofPreview);
      }
    };
  }, [proofPreview]);

  const clearProofState = () => {
    if (proofPreview && proofPreview.startsWith('blob:')) {
      URL.revokeObjectURL(proofPreview);
    }
    setProofFile(null);
    setProofPreview(null);
    setProofName('');
    setProofSize('');
    setProofCompressionNote('');
    setProofError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const resetToHome = () => {
    setStep('home');
    setQuickPrompt('');
    setStudentSearch('');
    setSelectedStudent(null);
    setStudentObligations([]);
    setActiveEnrollments([]);
    setPaidAmount('');
    setPaymentMethod('UPI');
    setPaymentReference('');
    setPaymentNotes('');
    setSubmitError(null);
    setReceiptSummary(null);
    clearProofState();
  };

  const fetchStudentsDirectory = async (cycle = cycleLabel) => {
    try {
      setLoadingStudents(true);
      setStudentsError(null);
      const params = new URLSearchParams({
        limit: '10000',
        billingCycle: cycle,
      });
      const res: any = await ApiClient.fetch(`/fees/student-accounts?${params.toString()}`);
      if (res && Array.isArray(res.items)) {
        setStudents(res.items);
      } else {
        setStudents([]);
      }
    } catch (err: any) {
      setStudentsError(err.message || 'Failed to load students');
    } finally {
      setLoadingStudents(false);
    }
  };

  const fetchSelectedStudentAccount = async (studentId: string, ym: string) => {
    try {
      setLoadingAccountDetail(true);
      setSubmitError(null);
      const targetCycle = formatYearMonthToCycleLabel(ym);
      const detail: any = await ApiClient.fetch(
        `/fees/students/${studentId}/account?billingCycle=${encodeURIComponent(targetCycle)}`,
      );

      const obligations: CourseFeeObligation[] = Array.isArray(detail?.courseFees)
        ? detail.courseFees
        : [];
      setStudentObligations(obligations);

      if (Array.isArray(detail?.activeEnrollments)) {
        setActiveEnrollments(detail.activeEnrollments);
      }

      const openDue = obligations
        .filter((f) => f.status === 'UNPAID' || f.status === 'PARTIAL')
        .reduce((sum, f) => sum + Number(f.balanceAmount || 0), 0);

      setPaidAmount(openDue > 0 ? String(Math.round(openDue * 100) / 100) : '');
    } catch (err: any) {
      setSubmitError(err.message || 'Could not load student fee details for this month.');
    } finally {
      setLoadingAccountDetail(false);
    }
  };

  const handleStartFeePayment = async (initialSearch = '') => {
    setStep('select_student');
    setStudentSearch(initialSearch);
    setSelectedStudent(null);
    setSubmitError(null);
    await fetchStudentsDirectory(cycleLabel);
  };

  const handleSelectStudent = async (student: StudentAccountSummary) => {
    setSelectedStudent(student);
    setActiveEnrollments(student.enrolledCourses || []);
    setStep('payment_form');
    setPaymentMethod('UPI');
    setPaymentReference('');
    setPaymentNotes('');
    setSubmitError(null);
    clearProofState();
    await fetchSelectedStudentAccount(student.id, selectedYearMonth);
  };

  const handleMonthChange = async (newYm: string) => {
    const resolvedYm = newYm || getCurrentYearMonth();
    setSelectedYearMonth(resolvedYm);
    if (selectedStudent) {
      await fetchSelectedStudentAccount(selectedStudent.id, resolvedYm);
    }
  };

  const handleProofFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      setCompressingProof(true);
      setProofError(null);
      const result = await processPaymentProofFile(file);
      if (proofPreview && proofPreview.startsWith('blob:')) {
        URL.revokeObjectURL(proofPreview);
      }
      setProofFile(result.file);
      setProofName(result.file.name);
      setProofSize(formatBytes(result.compressedSize));
      setProofPreview(result.previewUrl);
      setProofCompressionNote(result.note);
    } catch (err: any) {
      setProofError(err.message || 'Invalid proof document');
      clearProofState();
    } finally {
      setCompressingProof(false);
    }
  };

  const handlePromptSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = quickPrompt.trim();
    if (!q) return;
    const lower = q.toLowerCase();
    const isGenericFeeCommand =
      lower === 'fee' ||
      lower === 'fees' ||
      lower === 'fee payment' ||
      lower === 'pay fee' ||
      lower === 'collect fee';
    setQuickPrompt('');
    await handleStartFeePayment(isGenericFeeCommand ? '' : q);
  };

  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim();
    if (!q) return students;
    return students
      .map((s) => ({ student: s, score: getStudentSearchScore(s, q) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((item) => item.student);
  }, [students, studentSearch]);

  const homeSuggestedStudents = useMemo(() => {
    const q = quickPrompt.trim();
    if (q.length < 2) return [];
    const lower = q.toLowerCase();
    if (['fee', 'fees', 'fee payment', 'pay', 'pay fee', 'collect fee'].includes(lower)) {
      return [];
    }
    return students
      .map((s) => ({ student: s, score: getStudentSearchScore(s, q) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map((item) => item.student);
  }, [students, quickPrompt]);

  const openObligations = useMemo(
    () => studentObligations.filter((f) => f.status === 'UNPAID' || f.status === 'PARTIAL'),
    [studentObligations],
  );

  const totalMonthDue = useMemo(
    () => openObligations.reduce((sum, f) => sum + Number(f.balanceAmount || 0), 0),
    [openObligations],
  );

  const selectedEnrollmentSummary = useMemo(() => {
    const source = activeEnrollments.length > 0 ? activeEnrollments : selectedStudent?.enrolledCourses || [];
    return extractSubjectsAndCourses(source);
  }, [activeEnrollments, selectedStudent]);

  const handleSubmitFeePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStudent) return;

    const amountNum = Number(paidAmount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setSubmitError('Please enter a valid paid amount greater than ₹0.');
      return;
    }

    if (!proofFile) {
      setProofError('Please upload payment proof (receipt image or PDF) before submitting.');
      return;
    }

    try {
      setSubmittingPayment(true);
      setSubmitError(null);
      setProofError(null);

      const roundedAmount = Math.round(amountNum * 100) / 100;
      const monthTag = `[Cycle: ${cycleLabel}]`;
      const methodTag = `[Payment Method: ${paymentMethod}]${paymentReference.trim() ? ` (Ref: ${paymentReference.trim()})` : ''}`;
      const proofTag = proofName ? `[Proof: ${proofName} (${proofSize})]` : '';
      const combinedNotes = [monthTag, methodTag, proofTag, paymentNotes.trim()]
        .filter(Boolean)
        .join(' ');

      const payload: Record<string, any> = {
        studentId: selectedStudent.id,
        amount: roundedAmount,
        paymentMethod,
        reference: paymentReference.trim() || undefined,
        notes: combinedNotes,
        idempotencyKey: `AI-PAY-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      };

      // Attach exact invoice / rule allocations for this monthly cycle when open obligations cover the amount
      if (openObligations.length === 1) {
        const onlyInv = openObligations[0];
        if (onlyInv.invoiceId.startsWith('rule-') && roundedAmount <= Number(onlyInv.balanceAmount) + 0.01) {
          payload.allocations = [{ invoiceId: onlyInv.invoiceId, amount: roundedAmount }];
        } else {
          payload.invoiceId = onlyInv.invoiceId;
        }
      } else if (openObligations.length > 1) {
        if (roundedAmount <= totalMonthDue + 0.01) {
          let remaining = roundedAmount;
          const allocations: Array<{ invoiceId: string; amount: number }> = [];
          for (const inv of openObligations) {
            if (remaining <= 0) break;
            const bal = Number(inv.balanceAmount || 0);
            if (bal <= 0) continue;
            const take = Math.min(remaining, bal);
            allocations.push({
              invoiceId: inv.invoiceId,
              amount: Math.round(take * 100) / 100,
            });
            remaining = Math.round((remaining - take) * 100) / 100;
          }
          if (allocations.length > 0 && remaining <= 0.01) {
            payload.allocations = allocations;
          }
        } else {
          const firstRealInv = openObligations.find((inv) => !inv.invoiceId.startsWith('rule-'));
          if (firstRealInv) {
            payload.invoiceId = firstRealInv.invoiceId;
          }
        }
      }

      const res: any = await ApiClient.fetch('/fees/payments', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      let proofUploaded = false;
      let proofWarning: string | null = null;
      const createdPaymentId: string | undefined = res?.payment?.id;

      if (createdPaymentId && proofFile) {
        try {
          const formData = new FormData();
          formData.append('file', proofFile);
          const uploadRes: any = await ApiClient.fetch(`/fees/payments/${createdPaymentId}/proof`, {
            method: 'POST',
            body: formData,
          });
          proofUploaded = Boolean(uploadRes?.success ?? true);
        } catch (uploadErr: any) {
          proofWarning = uploadErr.message || 'Proof upload failed';
        }
      }

      const subjectsLabel =
        selectedEnrollmentSummary.subjects.length > 0
          ? selectedEnrollmentSummary.subjects.join(', ')
          : selectedEnrollmentSummary.courseNames.join(', ') || 'General Enrollment';

      setReceiptSummary({
        receiptNumber: res?.receiptNumber || res?.payment?.receiptNumber || 'RECORDED',
        paymentId: createdPaymentId,
        studentName: selectedStudent.name,
        studentCode: selectedStudent.studentCode,
        subjectsLabel,
        cycleLabel,
        amountPaid: roundedAmount,
        paymentMethod,
        proofUploaded,
        proofWarning,
      });

      clearProofState();
      setStep('success');

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('rca:fee-payment-updated', {
            detail: {
              studentId: selectedStudent.id,
              paymentId: createdPaymentId,
              receiptNumber: res?.receiptNumber,
            },
          }),
        );
      }
    } catch (err: any) {
      setSubmitError(err.message || 'Failed to submit fee payment');
    } finally {
      setSubmittingPayment(false);
    }
  };

  const renderStudentCard = (s: StudentAccountSummary, highlightQuery: string) => {
    const { subjects, courseNames } = extractSubjectsAndCourses(s.enrolledCourses || []);
    const stdLabel = courseNames.length > 0 ? courseNames.join(', ') : 'No Std';

    return (
      <button
        key={s.id}
        type="button"
        onClick={() => handleSelectStudent(s)}
        className="w-full text-left p-3 bg-white hover:bg-orange-50/60 border border-neutral-200 hover:border-[#FF8500] rounded-xl transition cursor-pointer space-y-1.5 shadow-2xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-bold text-neutral-900 truncate">
                {renderHighlightedText(s.name, highlightQuery)}
              </span>
              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-neutral-900 text-white shrink-0">
                Std: {renderHighlightedText(stdLabel, highlightQuery)}
              </span>
            </div>
            <div className="text-[11px] text-neutral-500 font-mono mt-0.5">
              {renderHighlightedText(s.studentCode, highlightQuery)}
              {s.admissionNumber ? ` • ${s.admissionNumber}` : ''}
            </div>
          </div>
          <div className="text-right shrink-0">
            <div
              className={`text-xs font-mono font-bold ${
                s.consolidatedBalance > 0 ? 'text-[#CC6B00]' : 'text-emerald-700'
              }`}
            >
              {s.consolidatedBalance > 0
                ? `Due ₹${s.consolidatedBalance.toLocaleString('en-IN')}`
                : 'Paid'}
            </div>
            {(() => {
              const displayStatus =
                (s.overallStatus as string) === 'OVERDUE' ? 'UNPAID' : s.overallStatus;
              return (
                <span
                  className={`text-[10px] font-semibold px-1.5 py-0.5 rounded inline-block mt-0.5 ${
                    displayStatus === 'PAID'
                      ? 'bg-emerald-50 text-emerald-700'
                      : displayStatus === 'SKIPPED'
                        ? 'bg-purple-50 text-purple-700'
                        : displayStatus === 'UNPAID'
                          ? 'bg-red-50 text-red-700'
                          : 'bg-amber-50 text-amber-700'
                  }`}
                >
                  {displayStatus}
                </span>
              );
            })()}
          </div>
        </div>

        {/* Enrolled Subjects */}
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {subjects.length > 0 ? (
            subjects.map((sub) => (
              <span
                key={sub}
                className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-orange-50 text-[#CC6B00] border border-orange-200/80 flex items-center gap-1"
              >
                <BookOpen className="w-2.5 h-2.5" />
                {renderHighlightedText(sub, highlightQuery)}
              </span>
            ))
          ) : (
            <span className="text-[10px] text-neutral-400">
              {courseNames.length > 0 ? 'All enrolled subjects' : 'No active subject enrollments'}
            </span>
          )}
        </div>
      </button>
    );
  };

  if (!isAdminOrSuperAdmin) {
    return null;
  }

  return (
    <div className="fixed bottom-20 md:bottom-6 right-4 md:right-6 z-40 flex flex-col items-end">
      {/* Floating AI Assistant Drawer */}
      {isOpen && (
        <div className="mb-3 w-[calc(100vw-2rem)] sm:w-[460px] max-h-[82vh] bg-white rounded-2xl shadow-2xl border border-neutral-200 flex flex-col overflow-hidden animate-in slide-in-from-bottom-4 duration-200">
          {/* Assistant Header */}
          <div className="px-4 py-3 bg-gradient-to-r from-neutral-900 via-neutral-900 to-neutral-800 text-white flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-[#FF8500] flex items-center justify-center shrink-0 shadow-sm">
                <Sparkles className="w-4 h-4 text-white" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold truncate">RCA AI Assistant</h3>
                  <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-white/15 text-orange-200">
                    {user?.roles?.includes('SUPER_ADMIN') ? 'Super Admin' : 'Admin'}
                  </span>
                </div>
                <p className="text-[11px] text-neutral-300 truncate">
                  Smart fee collection & payment proof copilot
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {step !== 'home' && (
                <button
                  type="button"
                  onClick={resetToHome}
                  className="px-2 py-1 text-[11px] font-semibold text-neutral-200 hover:text-white hover:bg-white/10 rounded-lg transition cursor-pointer"
                  title="Restart assistant"
                >
                  Reset
                </button>
              )}
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="p-1.5 text-neutral-300 hover:text-white hover:bg-white/10 rounded-lg transition cursor-pointer"
                aria-label="Minimize AI Assistant"
              >
                <Minimize2 className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Assistant Conversation & Action Body */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3.5 bg-neutral-50/70">
            {/* STEP 0: INITIAL HOME / QUICK CAPABILITIES */}
            {step === 'home' && (
              <div className="space-y-4">
                <div className="flex items-start gap-2.5">
                  <div className="w-7 h-7 rounded-lg bg-orange-100 text-[#FF8500] flex items-center justify-center shrink-0 mt-0.5">
                    <Sparkles className="w-3.5 h-3.5" />
                  </div>
                  <div className="bg-white border border-neutral-200 rounded-2xl rounded-tl-sm p-3.5 text-xs text-neutral-700 shadow-xs space-y-2 flex-1">
                    <p className="font-semibold text-neutral-900">
                      Hello{user?.firstName ? `, ${user.firstName}` : ''}! What would you like to do today?
                    </p>
                    <p className="text-neutral-500 leading-relaxed">
                      Choose an action below or search a student name directly to record monthly fee payments with proof upload.
                    </p>
                  </div>
                </div>

                {/* Primary AI Capability Card: Fee Payment */}
                <div className="space-y-2">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-500 px-1 block">
                    Available AI Actions
                  </span>
                  <button
                    type="button"
                    onClick={() => handleStartFeePayment('')}
                    className="w-full text-left p-3.5 bg-white hover:bg-orange-50/70 border border-neutral-200 hover:border-[#FF8500] rounded-2xl shadow-xs transition group flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-xl bg-orange-100 text-[#FF8500] flex items-center justify-center shrink-0 group-hover:bg-[#FF8500] group-hover:text-white transition">
                        <CreditCard className="w-5 h-5" />
                      </div>
                      <div>
                        <div className="text-sm font-bold text-neutral-900 flex items-center gap-2">
                          <span>Fee Payment</span>
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-orange-100 text-[#CC6B00]">
                            Guided
                          </span>
                        </div>
                        <p className="text-xs text-neutral-500 mt-0.5">
                          Search student & subjects, pick month, enter amount & upload proof
                        </p>
                      </div>
                    </div>
                    <ArrowRight className="w-4 h-4 text-neutral-400 group-hover:text-[#FF8500] group-hover:translate-x-0.5 transition shrink-0" />
                  </button>
                </div>

                {/* Quick Natural Prompt Input with Live 2-Letter Student + Std Suggestions */}
                <div className="space-y-2 pt-1">
                  <form onSubmit={handlePromptSubmit}>
                    <div className="flex items-center gap-2 bg-white border border-neutral-200 rounded-xl px-3 py-1.5 focus-within:border-[#FF8500] shadow-xs">
                      <Search className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                      <input
                        type="text"
                        value={quickPrompt}
                        onChange={(e) => setQuickPrompt(e.target.value)}
                        placeholder='Type 2+ letters of student name or "Fee payment"...'
                        className="flex-1 text-xs bg-transparent focus:outline-none text-neutral-800 py-1.5"
                      />
                      <button
                        type="submit"
                        disabled={!quickPrompt.trim()}
                        className="p-1.5 rounded-lg bg-[#FF8500] text-white disabled:opacity-40 hover:bg-[#e67800] transition cursor-pointer"
                        aria-label="Send prompt"
                      >
                        <Send className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </form>

                  {quickPrompt.trim().length >= 2 && homeSuggestedStudents.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between px-1">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-[#CC6B00]">
                          Suggested Students (Name & Std)
                        </span>
                        <span className="text-[10px] text-neutral-500">
                          Click to collect fee
                        </span>
                      </div>
                      <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                        {homeSuggestedStudents.map((s) => renderStudentCard(s, quickPrompt))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* STEP 1: SEARCH STUDENT & VIEW SUBJECTS */}
            {step === 'select_student' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={resetToHome}
                    className="text-xs font-semibold text-neutral-600 hover:text-black flex items-center gap-1 cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>Back</span>
                  </button>
                  <span className="text-[11px] font-semibold text-[#CC6B00] bg-orange-50 border border-orange-200 px-2 py-0.5 rounded-full">
                    Step 1 of 2 • Select Student
                  </span>
                </div>

                <div className="bg-white border border-neutral-200 rounded-xl p-3 text-xs text-neutral-700">
                  <p className="font-semibold text-neutral-900">
                    Which student is paying fees?
                  </p>
                  <p className="text-[11px] text-neutral-500 mt-0.5">
                    Search by student name, ID code, course, or enrolled subject.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 absolute left-3 top-3 text-neutral-400" />
                    <input
                      type="text"
                      autoFocus
                      value={studentSearch}
                      onChange={(e) => setStudentSearch(e.target.value)}
                      placeholder="Type 2+ letters of student name, Std, code, or subject..."
                      className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-neutral-300 rounded-xl focus:outline-none focus:border-[#FF8500]"
                    />
                  </div>
                  {studentSearch.trim().length >= 2 && !loadingStudents && (
                    <div className="flex items-center justify-between px-1 text-[10px]">
                      <span className="font-bold uppercase tracking-wider text-[#CC6B00]">
                        Suggested Matches ({filteredStudents.length})
                      </span>
                      <span className="text-neutral-500">Showing Name, Std & Subjects</span>
                    </div>
                  )}
                </div>

                {studentsError && (
                  <div className="p-2.5 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{studentsError}</span>
                  </div>
                )}

                {loadingStudents ? (
                  <div className="py-10 text-center text-xs text-neutral-500 space-y-2">
                    <RefreshCw className="w-5 h-5 animate-spin mx-auto text-[#FF8500]" />
                    <p>Loading students and enrolled subjects...</p>
                  </div>
                ) : filteredStudents.length === 0 ? (
                  <div className="py-8 text-center text-xs text-neutral-400 bg-white border border-neutral-200 rounded-xl">
                    No students matched your search.
                  </div>
                ) : (
                  <div className="space-y-2 max-h-[46vh] overflow-y-auto pr-0.5">
                    {filteredStudents
                      .slice(0, 60)
                      .map((s) => renderStudentCard(s, studentSearch))}
                  </div>
                )}
              </div>
            )}

            {/* STEP 2: MONTH, PAID AMOUNT & PROOF UPLOAD */}
            {step === 'payment_form' && selectedStudent && (
              <form onSubmit={handleSubmitFeePayment} className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setStep('select_student')}
                    className="text-xs font-semibold text-neutral-600 hover:text-black flex items-center gap-1 cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>Change Student</span>
                  </button>
                  <span className="text-[11px] font-semibold text-[#CC6B00] bg-orange-50 border border-orange-200 px-2 py-0.5 rounded-full">
                    Step 2 of 2 • Fee Details
                  </span>
                </div>

                {/* Selected Student & Subjects Card */}
                <div className="p-3 bg-white border border-orange-200 rounded-xl space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-neutral-900 truncate">
                        {selectedStudent.name}
                      </div>
                      <div className="text-[11px] text-neutral-500 font-mono">
                        {selectedStudent.studentCode}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <span className="text-[10px] uppercase font-bold text-neutral-500 block">
                        Month Due ({cycleLabel})
                      </span>
                      <span className="text-sm font-mono font-bold text-[#CC6B00]">
                        {loadingAccountDetail
                          ? '...'
                          : `₹${totalMonthDue.toLocaleString('en-IN')}`}
                      </span>
                    </div>
                  </div>

                  {/* Enrolled Courses & Subjects */}
                  <div className="flex flex-wrap items-center gap-1">
                    {selectedEnrollmentSummary.courseNames.map((course) => (
                      <span
                        key={course}
                        className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-neutral-100 text-neutral-700"
                      >
                        {course}
                      </span>
                    ))}
                    {selectedEnrollmentSummary.subjects.map((sub) => (
                      <span
                        key={sub}
                        className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-orange-50 text-[#CC6B00] border border-orange-200 flex items-center gap-1"
                      >
                        <BookOpen className="w-2.5 h-2.5" />
                        {sub}
                      </span>
                    ))}
                  </div>

                  {/* Course/Subject Monthly Obligations Preview */}
                  {!loadingAccountDetail && studentObligations.length > 0 && (
                    <div className="pt-1.5 border-t border-neutral-100 space-y-1">
                      {studentObligations.map((obl) => (
                        <div
                          key={obl.invoiceId}
                          className="flex items-center justify-between text-[11px] text-neutral-600"
                        >
                          <span className="truncate pr-2">
                            {obl.courseName}
                            {obl.subjectName ? ` (${obl.subjectName})` : ''}
                          </span>
                          <span className="font-mono font-semibold shrink-0">
                            {obl.balanceAmount > 0 ? (
                              <span className="text-[#CC6B00]">
                                Due ₹{obl.balanceAmount.toLocaleString('en-IN')}
                              </span>
                            ) : (
                              <span className="text-emerald-700">Paid</span>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Billing Month + Paid Amount */}
                <div className="bg-white border border-neutral-200 rounded-xl p-3 space-y-3">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-[11px] font-bold text-neutral-700 mb-1 flex items-center gap-1">
                        <Calendar className="w-3 h-3 text-[#FF8500]" />
                        Fee Month
                      </label>
                      <input
                        type="month"
                        value={selectedYearMonth}
                        onChange={(e) => handleMonthChange(e.target.value)}
                        disabled={submittingPayment}
                        className="w-full px-2.5 py-2 text-xs font-semibold border border-neutral-300 rounded-xl focus:outline-none focus:border-[#FF8500]"
                        required
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-bold text-neutral-700">
                          Paid Amount (₹)
                        </label>
                        {totalMonthDue > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setPaidAmount(String(Math.round(totalMonthDue * 100) / 100))
                            }
                            className="text-[10px] font-bold text-[#FF8500] hover:underline cursor-pointer"
                          >
                            Fill Due
                          </button>
                        )}
                      </div>
                      <input
                        type="number"
                        step="any"
                        min="1"
                        value={paidAmount}
                        onChange={(e) => setPaidAmount(e.target.value)}
                        placeholder="Enter amount"
                        disabled={submittingPayment}
                        className="w-full px-2.5 py-2 text-xs font-mono font-bold border border-neutral-300 rounded-xl focus:outline-none focus:border-[#FF8500]"
                        required
                      />
                    </div>
                  </div>

                  {/* Payment Method & Optional Ref */}
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-[11px] font-bold text-neutral-700 mb-1 block">
                        Payment Method
                      </label>
                      <div className="grid grid-cols-2 gap-1.5">
                        {(['UPI', 'CASH'] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setPaymentMethod(m)}
                            className={`py-1.5 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                              paymentMethod === m
                                ? 'bg-[#FF8500] text-white border-[#FF8500]'
                                : 'bg-neutral-50 text-neutral-700 border-neutral-200 hover:bg-orange-50'
                            }`}
                          >
                            {m}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="text-[11px] font-bold text-neutral-700 mb-1 block">
                        Ref / UTR (Optional)
                      </label>
                      <input
                        type="text"
                        value={paymentReference}
                        onChange={(e) => setPaymentReference(e.target.value)}
                        placeholder="UTR or receipt ref"
                        disabled={submittingPayment}
                        className="w-full px-2.5 py-1.5 text-xs border border-neutral-300 rounded-xl focus:outline-none focus:border-[#FF8500]"
                      />
                    </div>
                  </div>

                  {/* Notes */}
                  <div>
                    <label className="text-[11px] font-bold text-neutral-700 mb-1 block">
                      Remarks (Optional)
                    </label>
                    <input
                      type="text"
                      value={paymentNotes}
                      onChange={(e) => setPaymentNotes(e.target.value)}
                      placeholder="Optional note..."
                      disabled={submittingPayment}
                      className="w-full px-2.5 py-1.5 text-xs border border-neutral-300 rounded-xl focus:outline-none focus:border-[#FF8500]"
                    />
                  </div>

                  {/* Payment Proof Upload */}
                  <div>
                    <label className="text-[11px] font-bold text-neutral-700 mb-1 block">
                      Payment Proof Upload <span className="text-red-500">*</span>
                    </label>

                    {proofFile ? (
                      <div className="p-2.5 bg-neutral-50 border border-neutral-200 rounded-xl flex items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          {proofPreview ? (
                            <img
                              src={proofPreview}
                              alt="Proof preview"
                              className="w-10 h-10 rounded-lg object-cover border border-neutral-200 shrink-0"
                            />
                          ) : (
                            <div className="w-10 h-10 rounded-lg bg-orange-100 text-[#FF8500] flex items-center justify-center shrink-0">
                              <FileText className="w-5 h-5" />
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-neutral-900 truncate">
                              {proofName}
                            </div>
                            <div className="text-[10px] text-neutral-500 truncate">
                              {proofSize}
                              {proofCompressionNote ? ` • ${proofCompressionNote}` : ''}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={clearProofState}
                          disabled={submittingPayment}
                          className="p-1.5 text-neutral-400 hover:text-red-600 rounded-lg hover:bg-red-50 transition cursor-pointer shrink-0"
                          title="Remove proof"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ) : (
                      <label className="flex items-center justify-center gap-2 p-3 border-2 border-dashed border-neutral-300 hover:border-[#FF8500] rounded-xl bg-neutral-50/60 hover:bg-orange-50/30 transition cursor-pointer">
                        <Upload className="w-4 h-4 text-[#FF8500]" />
                        <span className="text-xs font-semibold text-neutral-700">
                          {compressingProof
                            ? 'Compressing document...'
                            : 'Upload Receipt Image / PDF Proof'}
                        </span>
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept="image/jpeg,image/png,image/webp,application/pdf"
                          onChange={handleProofFileSelect}
                          disabled={compressingProof || submittingPayment}
                          className="hidden"
                        />
                      </label>
                    )}

                    {proofError && (
                      <p className="text-[11px] text-red-600 mt-1 flex items-center gap-1">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                        <span>{proofError}</span>
                      </p>
                    )}
                  </div>
                </div>

                {submitError && (
                  <div className="p-2.5 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{submitError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submittingPayment || compressingProof || loadingAccountDetail}
                  className="w-full py-2.5 px-4 rounded-xl bg-[#FF8500] hover:bg-[#e67800] disabled:opacity-50 text-white text-xs font-bold shadow-sm transition flex items-center justify-center gap-2 cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    {submittingPayment
                      ? 'Updating Student Fee & Uploading Proof...'
                      : 'Submit Payment & Update Student Fee'}
                  </span>
                </button>
              </form>
            )}

            {/* STEP 3: SUCCESS CONFIRMATION */}
            {step === 'success' && receiptSummary && (
              <div className="space-y-3.5">
                <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-2xl space-y-2.5">
                  <div className="flex items-center gap-2 text-emerald-800">
                    <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                    <div>
                      <h4 className="text-sm font-bold">Student Fee Updated!</h4>
                      <p className="text-[11px] font-mono text-emerald-700">
                        Receipt: {receiptSummary.receiptNumber}
                      </p>
                    </div>
                  </div>

                  <div className="bg-white border border-emerald-200/80 rounded-xl p-3 space-y-1.5 text-xs">
                    <div className="flex justify-between gap-2">
                      <span className="text-neutral-500">Student:</span>
                      <span className="font-bold text-neutral-900 text-right">
                        {receiptSummary.studentName} ({receiptSummary.studentCode})
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-neutral-500">Subjects:</span>
                      <span className="font-semibold text-neutral-800 text-right">
                        {receiptSummary.subjectsLabel}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-neutral-500">Fee Month:</span>
                      <span className="font-semibold text-neutral-800">
                        {receiptSummary.cycleLabel}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-neutral-500">Paid Amount:</span>
                      <span className="font-mono font-bold text-emerald-700">
                        ₹{receiptSummary.amountPaid.toLocaleString('en-IN')} ({receiptSummary.paymentMethod})
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-neutral-500">Proof Status:</span>
                      <span
                        className={`font-semibold ${
                          receiptSummary.proofUploaded ? 'text-emerald-700' : 'text-amber-700'
                        }`}
                      >
                        {receiptSummary.proofUploaded
                          ? 'Uploaded & Encrypted'
                          : receiptSummary.proofWarning || 'Pending'}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => handleStartFeePayment('')}
                    className="py-2 px-3 rounded-xl bg-[#FF8500] hover:bg-[#e67800] text-white text-xs font-bold transition cursor-pointer"
                  >
                    Another Fee Payment
                  </button>
                  <Link
                    href="/fees"
                    onClick={() => setIsOpen(false)}
                    className="py-2 px-3 rounded-xl bg-white hover:bg-neutral-50 border border-neutral-300 text-neutral-800 text-xs font-bold text-center transition"
                  >
                    Open Fees Page
                  </Link>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Floating AI Trigger Button */}
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        className="group flex items-center gap-2.5 pl-3.5 pr-4 py-3 rounded-full bg-neutral-900 hover:bg-black text-white shadow-xl border border-neutral-700/80 transition-all hover:scale-[1.03] active:scale-95 cursor-pointer"
        aria-label="Toggle RCA AI Assistant"
      >
        <div className="w-7 h-7 rounded-full bg-[#FF8500] flex items-center justify-center shadow-sm">
          {isOpen ? <X className="w-4 h-4 text-white" /> : <Sparkles className="w-4 h-4 text-white" />}
        </div>
        <div className="text-left">
          <span className="text-xs font-bold block leading-tight">
            {isOpen ? 'Close AI' : 'AI Assistant'}
          </span>
          {!isOpen && (
            <span className="text-[10px] text-orange-300 block leading-tight">
              Fee Payment
            </span>
          )}
        </div>
      </button>
    </div>
  );
}
