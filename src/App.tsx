/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { X } from 'lucide-react';
import type { LanguageCode } from './shared/types.ts';
import { api } from './lib/api.ts';
import { MerchantPwaWorkspace } from './components/MerchantPwaWorkspace.tsx';
import { LenderConsole } from './components/LenderConsole.tsx';
import { OpsFraudConsole } from './components/OpsFraudConsole.tsx';
import { SimulatorWorkspace } from './components/SimulatorWorkspace.tsx';
import { AuditAndTestsConsole } from './components/AuditAndTestsConsole.tsx';

type WorkspaceTab = 'merchant' | 'lender' | 'ops' | 'simulator' | 'audit';

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('merchant');
  const [selectedMerchantId, setSelectedMerchantId] = useState<string>('m_ramesh');
  const [language, setLanguage] = useState<LanguageCode>('hi');
  const [refreshKey, setRefreshKey] = useState(0);
  const [showDemoGuide, setShowDemoGuide] = useState(false);

  const bumpRefresh = () => setRefreshKey((k) => k + 1);

  const switchRoleForTab = async (tab: WorkspaceTab, merchantId = selectedMerchantId) => {
    if (tab === 'merchant') {
      await api.switchSession('merchant', merchantId, merchantId);
    } else if (tab === 'lender') {
      await api.switchSession('lender_officer', 'lender_officer_01');
    } else if (tab === 'ops') {
      await api.switchSession('ops_analyst', 'ops_analyst_01');
    } else if (tab === 'audit') {
      await api.switchSession('compliance_reader', 'compliance_reader_01');
    } else {
      await api.switchSession('lender_officer', 'lender_officer_01');
    }
  };

  const handleSelectTab = async (tab: WorkspaceTab) => {
    await switchRoleForTab(tab).catch(() => {});
    setActiveTab(tab);
  };

  const handleSelectMerchant = async (id: string) => {
    if (activeTab === 'merchant') {
      await api.switchSession('merchant', id, id).catch(() => {});
    }
    setSelectedMerchantId(id);
  };

  const jumpToDemoStep = async (tab: WorkspaceTab, merchantId?: string, lang?: LanguageCode) => {
    const targetM = merchantId ?? selectedMerchantId;
    await switchRoleForTab(tab, targetM).catch(() => {});
    if (merchantId) setSelectedMerchantId(merchantId);
    if (lang) setLanguage(lang);
    setActiveTab(tab);
    setShowDemoGuide(false);
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-40 bg-white/95 backdrop-blur-sm border-b border-slate-200">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-8">
          {/* Zone 1: Single-element Brand Wordmark */}
          <button
            onClick={() => handleSelectTab('merchant')}
            className="font-display text-lg font-extrabold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            Adaptive Credit
          </button>

          {/* Zone 2: 5 Concise Single-Line Navigation Links */}
          <nav className="flex items-center gap-5 sm:gap-6 overflow-x-auto no-scrollbar">
            {[
              { id: 'merchant', label: 'Merchant App' },
              { id: 'lender', label: 'Lender Console' },
              { id: 'ops', label: 'Ops & Fraud' },
              { id: 'simulator', label: 'Simulator' },
              { id: 'audit', label: 'Audit & Tests' },
            ].map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => handleSelectTab(item.id as WorkspaceTab)}
                  className={`py-5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'border-[#0B4F6C] text-slate-900 font-semibold'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Single Primary Action */}
          <div className="shrink-0">
            <button
              onClick={() => setShowDemoGuide(true)}
              className="min-h-[38px] px-4 py-2 rounded-lg bg-[#0B4F6C] hover:bg-[#083A50] text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
            >
              5-Min Demo
            </button>
          </div>
        </div>
      </header>

      {/* Main Active Workspace */}
      <main className="flex-1">
        {activeTab === 'merchant' && (
          <MerchantPwaWorkspace
            selectedMerchantId={selectedMerchantId}
            onSelectMerchant={handleSelectMerchant}
            language={language}
            onChangeLanguage={setLanguage}
            onDataMutated={bumpRefresh}
          />
        )}
        {activeTab === 'lender' && (
          <LenderConsole refreshKey={refreshKey} onDataMutated={bumpRefresh} />
        )}
        {activeTab === 'ops' && (
          <OpsFraudConsole refreshKey={refreshKey} onDataMutated={bumpRefresh} />
        )}
        {activeTab === 'simulator' && <SimulatorWorkspace />}
        {activeTab === 'audit' && <AuditAndTestsConsole refreshKey={refreshKey} />}
      </main>

      {/* Quiet Footer */}
      <footer className="border-t border-slate-200 bg-white mt-12">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <span>
            Adaptive Merchant Credit Prototype · Synthetic Data Only · No Real Money Moves · Regulated Lender Partner: SuryaFin NBFC Ltd.
          </span>
          <span>Data Region: IN · Scoped HMAC Auth Active</span>
        </div>
      </footer>

      {/* 5-Minute Hackathon Demo Script Drawer */}
      {showDemoGuide && (
        <div className="fixed inset-0 z-50 bg-slate-950/40 backdrop-blur-xs flex justify-end">
          <div className="w-full max-w-md bg-white h-full shadow-2xl border-l border-slate-200 p-6 flex flex-col overflow-y-auto">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200">
              <div>
                <h2 className="text-lg font-bold text-slate-900">5-Minute Demo Walkthrough</h2>
                <p className="text-xs text-slate-500">Jump directly to any test scenario</p>
              </div>
              <button
                onClick={() => setShowDemoGuide(false)}
                aria-label="Close demo guide"
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="divide-y divide-slate-100 mt-2 flex-1">
              {[
                {
                  step: '01. Offer in Hindi (45s)',
                  desc: 'Open Ramesh (Tea Stall) in Hindi, inspect limit formula, 80% Conformal PD interval, SHAP drivers, and Listen read-aloud.',
                  action: () => jumpToDemoStep('merchant', 'm_ramesh', 'hi'),
                },
                {
                  step: '02. Draw + Scroll-Gated KFS (60s)',
                  desc: 'Tap Get Money, inspect empirical weekday-bootstrapped P10/P50/P90 scenarios, scroll KFS to bottom, consent & confirm.',
                  action: () => jumpToDemoStep('merchant', 'm_ramesh', 'hi'),
                },
                {
                  step: '03. Rain Week Shock + Stress Agent (60s)',
                  desc: 'Click Trigger Rain Week Shock on Ramesh. Multi-turn Stress-Watch Agent investigates, runs counterfactual NPV uplift, and activates 5d pause.',
                  action: () => jumpToDemoStep('merchant', 'm_ramesh', 'hi'),
                },
                {
                  step: '04. Planned Closure Suppression (G4)',
                  desc: 'Switch to Gopal (Sweets) to verify post-Diwali declared closure suppresses false stress alerts.',
                  action: () => jumpToDemoStep('merchant', 'm_gopal', 'hi'),
                },
                {
                  step: '05. Thin History Decline in Telugu',
                  desc: 'Switch to Sunita (Tailoring, 135d history) in Telugu to see plain-language decline reasons & improvement steps.',
                  action: () => jumpToDemoStep('merchant', 'm_sunita', 'te'),
                },
                {
                  step: '06. Fixed vs Adaptive Simulator (45s)',
                  desc: 'Compare survival curves, unified defaults, Lender NPV, Cure Rate %, and P95 correlated geo-tail loss.',
                  action: () => jumpToDemoStep('simulator'),
                },
                {
                  step: '07. Union-Find Fraud Graph & Holdout AUC (30s)',
                  desc: 'Inspect dynamically computed transaction ring graph and real holdout Monotonic GBDT metrics in Ops Console.',
                  action: () => jumpToDemoStep('ops'),
                },
                {
                  step: '08. Hash-Chained Audit & Property Tests',
                  desc: 'Verify all Section 18 + OOD Fraud + Security tests and SHA-256 hash-chained audit trail.',
                  action: () => jumpToDemoStep('audit'),
                },
              ].map((item) => (
                <button
                  key={item.step}
                  onClick={item.action}
                  className="w-full py-3.5 text-left hover:bg-slate-50 px-2 rounded-lg transition-colors"
                >
                  <div className="text-sm font-bold text-[#0B4F6C]">{item.step}</div>
                  <p className="text-xs text-slate-600 mt-1 leading-relaxed">{item.desc}</p>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
