'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Header } from '@/components/layout/header';
import { ResponsivePageContainer } from '@/components/layout/responsive-container';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ApiClient } from '@/lib/api/api-client';
import { useAuthUser } from '@/lib/auth/use-role';
import {
  AcademyMessageConfig,
  DEFAULT_MESSAGE_CONFIG,
  MESSAGE_PLACEHOLDERS,
  MessageTemplateKind,
  renderMessageTemplate,
} from '@/lib/message-templates';
import {
  MessageSquare,
  Save,
  RotateCcw,
  RefreshCw,
  ShieldCheck,
  AlertCircle,
  CheckCircle2,
  Eye,
  Sparkles,
  Phone,
  CreditCard,
  Building2,
  ArrowRight,
  Copy,
} from 'lucide-react';

interface TemplateTabMeta {
  kind: MessageTemplateKind;
  field: keyof AcademyMessageConfig;
  label: string;
  badge: string;
  description: string;
  sampleStatus: string;
  samplePaid: string;
  sampleBalance: string;
}

const TEMPLATE_TABS: TemplateTabMeta[] = [
  {
    kind: 'GENTLE',
    field: 'gentleReminderTemplate',
    label: 'Gentle Reminder',
    badge: 'Default Unpaid',
    description: 'Used as the default polite monthly reminder for unpaid / upcoming fee balances in /fees Student Accounts.',
    sampleStatus: 'UNPAID',
    samplePaid: '₹0',
    sampleBalance: '₹3,600',
  },
  {
    kind: 'URGENT',
    field: 'urgentReminderTemplate',
    label: 'Urgent Reminder',
    badge: 'Overdue / Strict',
    description: 'High-priority notice for overdue or pending tuition fees requiring immediate settlement.',
    sampleStatus: 'UNPAID',
    samplePaid: '₹0',
    sampleBalance: '₹3,600',
  },
  {
    kind: 'DETAILED',
    field: 'detailedStatusTemplate',
    label: 'Payment Status & Statement',
    badge: 'Detailed Breakdown',
    description: 'Full itemised statement showing total billed, paid to date, remaining balance, and payment status.',
    sampleStatus: 'PARTIAL',
    samplePaid: '₹1,800',
    sampleBalance: '₹1,800',
  },
  {
    kind: 'PAID',
    field: 'paymentPaidTemplate',
    label: 'Paid Confirmation',
    badge: 'Paid Status',
    description: 'Automatically selected on /fees when messaging a PAID student to share payment status confirmation.',
    sampleStatus: 'PAID',
    samplePaid: '₹3,600',
    sampleBalance: '₹0',
  },
  {
    kind: 'PARTIAL',
    field: 'paymentPartialTemplate',
    label: 'Partial Payment Status',
    badge: 'Partial Status',
    description: 'Automatically selected on /fees when messaging a PARTIAL student showing paid amount and balance due.',
    sampleStatus: 'PARTIAL',
    samplePaid: '₹1,800',
    sampleBalance: '₹1,800',
  },
];

export default function MessageConfigurationPage() {
  const router = useRouter();
  const { user, role, loading: authLoading } = useAuthUser();

  const isSuperAdmin =
    user?.roles?.includes('SUPER_ADMIN') || role === 'SUPER_ADMIN';

  const [config, setConfig] = useState<AcademyMessageConfig>(DEFAULT_MESSAGE_CONFIG);
  const [activeTab, setActiveTab] = useState<MessageTemplateKind>('GENTLE');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [previewCopied, setPreviewCopied] = useState(false);

  const loadConfig = async () => {
    try {
      setLoading(true);
      setErrorMsg(null);
      const res = await ApiClient.fetch<AcademyMessageConfig>('/message-config');
      if (res) {
        setConfig({
          ...DEFAULT_MESSAGE_CONFIG,
          ...res,
        });
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load message configuration');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!authLoading && isSuperAdmin) {
      loadConfig();
    } else if (!authLoading) {
      setLoading(false);
    }
  }, [authLoading, isSuperAdmin]);

  const activeMeta = useMemo(
    () => TEMPLATE_TABS.find((t) => t.kind === activeTab) || TEMPLATE_TABS[0],
    [activeTab],
  );

  const activeTemplateValue = String(config[activeMeta.field] || '');

  const livePreview = useMemo(() => {
    return renderMessageTemplate(activeTemplateValue, config, {
      studentName: 'S.Gousik',
      studentCode: 'STU-72408940',
      admissionNumber: 'ADM-72408940',
      courses: '12th Standard (Chemistry, Mathematics)',
      billingCycle: 'November 2026',
      billedAmount: '₹3,600',
      paidAmount: activeMeta.samplePaid,
      balanceAmount: activeMeta.sampleBalance,
      status: activeMeta.sampleStatus,
    });
  }, [activeTemplateValue, config, activeMeta]);

  const handleSave = async () => {
    try {
      setSaving(true);
      setErrorMsg(null);
      setSuccessMsg(null);
      const updated = await ApiClient.fetch<AcademyMessageConfig>('/message-config', {
        method: 'PUT',
        body: JSON.stringify({
          academyName: config.academyName,
          supportPhone: config.supportPhone,
          upiId: config.upiId,
          upiPayLink: config.upiPayLink,
          bankDetailsText: config.bankDetailsText,
          dueDateNoteText: config.dueDateNoteText,
          gentleReminderTemplate: config.gentleReminderTemplate,
          urgentReminderTemplate: config.urgentReminderTemplate,
          detailedStatusTemplate: config.detailedStatusTemplate,
          paymentPaidTemplate: config.paymentPaidTemplate,
          paymentPartialTemplate: config.paymentPartialTemplate,
        }),
      });
      if (updated) {
        setConfig({ ...DEFAULT_MESSAGE_CONFIG, ...updated });
      }
      setSuccessMsg('Default message templates saved! /fees Student Accounts will now reuse these defaults.');
      setTimeout(() => setSuccessMsg(null), 5000);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save message configuration');
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = async () => {
    if (!confirm('Reset all message templates and payment details back to factory defaults?')) {
      return;
    }
    try {
      setResetting(true);
      setErrorMsg(null);
      setSuccessMsg(null);
      const res = await ApiClient.fetch<AcademyMessageConfig>('/message-config/reset', {
        method: 'POST',
      });
      if (res) {
        setConfig({ ...DEFAULT_MESSAGE_CONFIG, ...res });
      }
      setSuccessMsg('All message templates have been restored to factory defaults.');
      setTimeout(() => setSuccessMsg(null), 5000);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to reset message configuration');
    } finally {
      setResetting(false);
    }
  };

  const handleInsertPlaceholder = (token: string) => {
    setConfig((prev) => ({
      ...prev,
      [activeMeta.field]: `${String(prev[activeMeta.field] || '')}${token}`,
    }));
  };

  const handleCopyPreview = async () => {
    try {
      await navigator.clipboard.writeText(livePreview);
      setPreviewCopied(true);
      setTimeout(() => setPreviewCopied(false), 2500);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  if (!authLoading && !isSuperAdmin) {
    return (
      <ResponsivePageContainer>
        <div className="py-20 flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center border border-rose-200">
            <ShieldCheck className="w-7 h-7" />
          </div>
          <h2 className="text-xl font-bold text-black">Super Admin Access Required</h2>
          <p className="text-xs text-neutral-600 leading-relaxed">
            Message Configuration sets default payment status and fee reminder templates across the entire academy and is restricted strictly to the Super Admin.
          </p>
          <Button variant="primary" onClick={() => router.push('/dashboard')}>
            Return to Dashboard
          </Button>
        </div>
      </ResponsivePageContainer>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-screen bg-neutral-50/50">
      <Header
        title="Message Configuration"
        subtitle="Configure default payment status, fee reminder, and WhatsApp message templates reused across Student Accounts"
      />

      <ResponsivePageContainer className="p-4 sm:p-6 space-y-6 max-w-7xl mx-auto w-full">
        {/* Top Action Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-neutral-200 pb-5">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-bold tracking-tight text-neutral-900">
                Message Configuration Studio
              </h1>
              <Badge variant="primary" className="text-[11px] font-bold">
                Super Admin Defaults
              </Badge>
            </div>
            <p className="text-xs text-neutral-500">
              Set your default reminder &amp; payment status templates once. Every staff/admin sending reminders from{' '}
              <Link href="/fees" className="text-[#CC6B00] font-semibold hover:underline">
                /fees → Student Accounts
              </Link>{' '}
              will automatically reuse these templates.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/fees"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-200 bg-white hover:bg-neutral-50 text-xs font-semibold text-neutral-700"
            >
              <span>Open /fees Student Accounts</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>

            <Button
              variant="outline"
              size="sm"
              onClick={handleResetDefaults}
              disabled={resetting || loading}
              className="text-xs"
            >
              <RotateCcw className={`w-3.5 h-3.5 mr-1 ${resetting ? 'animate-spin' : ''}`} />
              <span>Reset Defaults</span>
            </Button>

            <Button
              variant="primary"
              size="sm"
              onClick={handleSave}
              disabled={saving || loading}
              className="text-xs bg-[#FF8500] hover:bg-[#e67700] text-white font-semibold shadow-sm"
            >
              <Save className="w-3.5 h-3.5 mr-1" />
              <span>{saving ? 'Saving...' : 'Save Configuration'}</span>
            </Button>
          </div>
        </div>

        {/* Alerts */}
        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
        {successMsg && (
          <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="font-medium">{successMsg}</span>
          </div>
        )}

        {loading ? (
          <div className="bg-white rounded-2xl border border-neutral-200 p-16 text-center text-xs text-neutral-500">
            <RefreshCw className="w-5 h-5 animate-spin text-[#FF8500] mx-auto mb-2" />
            Loading saved message templates...
          </div>
        ) : (
          <>
            {/* 1. SHARED PAYMENT METADATA & CONTACT DETAILS */}
            <div className="bg-white rounded-2xl border border-neutral-200 shadow-subtle p-5 space-y-4">
              <div className="flex items-center justify-between border-b border-neutral-100 pb-3">
                <div>
                  <h2 className="text-sm font-bold text-neutral-900 flex items-center gap-2">
                    <Building2 className="w-4 h-4 text-[#FF8500]" />
                    <span>Academy &amp; Payment Details (Shared Variables)</span>
                  </h2>
                  <p className="text-[11px] text-neutral-500 mt-0.5">
                    These values fill placeholders like {'{academy_name}'}, {'{upi_id}'}, {'{bank_details}'}, and the quick-add chips inside /fees.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                <div>
                  <label className="block font-semibold text-neutral-700 mb-1">
                    Academy Name ({'{academy_name}'})
                  </label>
                  <input
                    type="text"
                    value={config.academyName}
                    onChange={(e) => setConfig({ ...config, academyName: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-neutral-200 bg-neutral-50/70 focus:outline-none focus:border-[#FF8500] focus:bg-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-neutral-700 mb-1 flex items-center gap-1">
                    <Phone className="w-3 h-3 text-neutral-500" />
                    <span>Support Phone ({'{support_phone}'})</span>
                  </label>
                  <input
                    type="text"
                    value={config.supportPhone}
                    onChange={(e) => setConfig({ ...config, supportPhone: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-neutral-200 bg-neutral-50/70 focus:outline-none focus:border-[#FF8500] focus:bg-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-neutral-700 mb-1 flex items-center gap-1">
                    <CreditCard className="w-3 h-3 text-neutral-500" />
                    <span>UPI ID ({'{upi_id}'})</span>
                  </label>
                  <input
                    type="text"
                    value={config.upiId}
                    onChange={(e) => setConfig({ ...config, upiId: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-neutral-200 bg-neutral-50/70 focus:outline-none focus:border-[#FF8500] focus:bg-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-neutral-700 mb-1">
                    UPI Payment Link ({'{upi_link}'})
                  </label>
                  <input
                    type="text"
                    value={config.upiPayLink}
                    onChange={(e) => setConfig({ ...config, upiPayLink: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-neutral-200 bg-neutral-50/70 focus:outline-none focus:border-[#FF8500] focus:bg-white font-mono text-[11px]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div>
                  <label className="block font-semibold text-neutral-700 mb-1">
                    Bank Account Details ({'{bank_details}'})
                  </label>
                  <textarea
                    rows={3}
                    value={config.bankDetailsText}
                    onChange={(e) => setConfig({ ...config, bankDetailsText: e.target.value })}
                    className="w-full p-2.5 rounded-xl border border-neutral-200 bg-neutral-50/70 focus:outline-none focus:border-[#FF8500] focus:bg-white font-mono text-[11px]"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-neutral-700 mb-1">
                    Quick Due Date Note ({'{due_note}'})
                  </label>
                  <textarea
                    rows={3}
                    value={config.dueDateNoteText}
                    onChange={(e) => setConfig({ ...config, dueDateNoteText: e.target.value })}
                    className="w-full p-2.5 rounded-xl border border-neutral-200 bg-neutral-50/70 focus:outline-none focus:border-[#FF8500] focus:bg-white font-mono text-[11px]"
                  />
                </div>
              </div>
            </div>

            {/* 2. DEFAULT MESSAGE TEMPLATES STUDIO */}
            <div className="bg-white rounded-2xl border border-neutral-200 shadow-card overflow-hidden">
              {/* Template Tabs */}
              <div className="px-4 sm:px-5 py-3 bg-neutral-50/80 border-b border-neutral-200 flex flex-wrap items-center gap-2">
                {TEMPLATE_TABS.map((tab) => {
                  const isActive = tab.kind === activeTab;
                  return (
                    <button
                      key={tab.kind}
                      type="button"
                      onClick={() => setActiveTab(tab.kind)}
                      className={`px-3 py-2 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center gap-2 border ${
                        isActive
                          ? 'bg-[#FFF4E5] text-[#CC6B00] border-[#FF8500] shadow-2xs'
                          : 'bg-white text-neutral-600 border-neutral-200 hover:bg-neutral-100'
                      }`}
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>{tab.label}</span>
                      <span
                        className={`text-[9.5px] px-1.5 py-0.2 rounded-full font-bold ${
                          isActive ? 'bg-[#FF8500] text-white' : 'bg-neutral-100 text-neutral-500'
                        }`}
                      >
                        {tab.badge}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="p-5 grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Left Column: Template Editor + Placeholder Chips */}
                <div className="space-y-3">
                  <div>
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-bold text-neutral-900">{activeMeta.label}</h3>
                      <span className="text-[11px] font-mono text-neutral-400">
                        {activeTemplateValue.length} chars
                      </span>
                    </div>
                    <p className="text-[11px] text-neutral-500 mt-0.5">{activeMeta.description}</p>
                  </div>

                  <textarea
                    rows={15}
                    value={activeTemplateValue}
                    onChange={(e) =>
                      setConfig((prev) => ({
                        ...prev,
                        [activeMeta.field]: e.target.value,
                      }))
                    }
                    className="w-full p-3.5 rounded-xl border border-neutral-200 bg-neutral-50/70 focus:outline-none focus:ring-2 focus:ring-[#FF8500]/20 focus:border-[#FF8500] focus:bg-white font-mono text-xs text-neutral-900 leading-relaxed resize-y"
                  />

                  <div className="space-y-1.5">
                    <div className="text-[10.5px] font-bold uppercase tracking-wider text-neutral-500 flex items-center gap-1">
                      <Sparkles className="w-3 h-3 text-[#FF8500]" />
                      <span>Click placeholder to append to template:</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {MESSAGE_PLACEHOLDERS.map((p) => (
                        <button
                          key={p.key}
                          type="button"
                          onClick={() => handleInsertPlaceholder(p.key)}
                          title={`Insert ${p.label}`}
                          className="px-2 py-1 rounded-lg bg-neutral-100 hover:bg-[#FFF4E5] hover:text-[#CC6B00] border border-neutral-200 text-[11px] font-mono font-medium text-neutral-700 transition cursor-pointer"
                        >
                          {p.key}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Right Column: Live Student WhatsApp Preview */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-bold text-neutral-900 flex items-center gap-1.5">
                        <Eye className="w-4 h-4 text-emerald-600" />
                        <span>Live Sample Preview (WhatsApp Output)</span>
                      </h3>
                      <p className="text-[11px] text-neutral-500 mt-0.5">
                        Preview using sample student S.Gousik • 12th Standard • November 2026 ({activeMeta.sampleStatus}).
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleCopyPreview}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-neutral-100 hover:bg-neutral-200 text-[11px] font-semibold text-neutral-700 cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{previewCopied ? 'Copied' : 'Copy Preview'}</span>
                    </button>
                  </div>

                  <div className="rounded-2xl border border-emerald-200/80 bg-[#ECE5DD] p-4 min-h-[340px]">
                    <div className="bg-white rounded-xl p-4 shadow-sm border border-neutral-200/80 whitespace-pre-wrap font-sans text-xs text-neutral-900 leading-relaxed max-w-lg">
                      {livePreview}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </ResponsivePageContainer>
    </div>
  );
}
