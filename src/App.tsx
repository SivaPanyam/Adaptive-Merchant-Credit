/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { X } from 'lucide-react';
import type { LanguageCode } from './shared/types.ts';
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

  const jumpToDemoStep = (tab: WorkspaceTab, merchantId?: string, lang?: LanguageCode) => {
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
            onClick={() => setActiveTab('merchant')}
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
                  onClick={() => setActiveTab(item.id as WorkspaceTab)}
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
            onSelectMerchant={setSelectedMerchantId}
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
          <span>Data Region: IN · Mock Adapters Active</span>
        </div>
      </footer>

      {/* Section 19: 5-Minute Hackathon Demo Script Drawer */}
      {showDemoGuide && (
        <div className="fixed inset-0 z-50 bg-slate-950/40 backdrop-blur-xs flex justify-end">
          <div className="w-full max-w-md bg-white h-full shadow-2xl border-l border-slate-200 p-6 flex flex-col overflow-y-auto">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200">
              <div>
                <h2 className="text-lg font-bold text-slate-900">5-Minute Demo Walkthrough</h2>
                <p className="text-xs text-slate-500">Jump directly to any Section 19 scenario</p>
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
                  desc: 'Open Ramesh (Tea Stall) in Hindi, view limit breakdown, SHAP reason codes, and Listen read-aloud.',
                  action: () => jumpToDemoStep('merchant', 'm_ramesh', 'hi'),
                },
                {
                  step: '02. Draw + Scroll-Gated KFS (60s)',
                  desc: 'Tap Get Money, slide amount, inspect busy/avg/slow day repayments, scroll KFS to bottom, consent & confirm.',
                  action: () => jumpToDemoStep('merchant', 'm_ramesh', 'hi'),
                },
                {
                  step: '03. Rain Week Shock + Stress Agent (60s)',
                  desc: 'Click Trigger Rain Week Shock on Ramesh. Agent investigates, checks closed_days, drafts Hindi pause offer, auto-approves 5d holiday.',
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
                  desc: 'Compare survival curves, working-capital buffers, and lender recovery after a 65% shock week.',
                  action: () => jumpToDemoStep('simulator'),
                },
                {
                  step: '07. Fraud Ring Graph & Prompt Injection (30s)',
                  desc: 'Inspect Merchant X circular-volume graph in Ops Console, or test prompt injection in Help Chat.',
                  action: () => jumpToDemoStep('ops'),
                },
                {
                  step: '08. Audit Replay & Acceptance Tests',
                  desc: 'Verify all Section 18 automated tests (10,000-scenario ledger invariant) & export JSON audit trail.',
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
