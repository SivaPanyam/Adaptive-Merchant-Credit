import React, { useEffect, useState } from 'react';
import { CheckCircle2, Download, Play, Search, XCircle } from 'lucide-react';
import { api } from '../lib/api.ts';

interface AuditAndTestsConsoleProps {
  refreshKey: number;
}

const COMPLIANCE_MAP = [
  { id: 'T-C1', principle: 'Lender, not platform, owns credit decision', impl: 'KFS & UI name SuryaFin NBFC Ltd.; decisions store lender_id; no platform override.' },
  { id: 'T-C2', principle: 'Key Fact Statement with APR before commitment', impl: 'POST /v1/draws rejects unless kfs.scrolled_to_end === true in merchant language.' },
  { id: 'T-C3', principle: '72-hour cooling-off / exit period', impl: 'Draw stores cooling_off_until; cancel endpoint reverses principal with ₹0 penalty.' },
  { id: 'T-C4', principle: 'Direct borrower ↔ lender account flow', impl: 'DisbursalCollect adapter rejects third-party payees; no pool-account flow.' },
  { id: 'T-C5', principle: 'Explicit, purpose-limited, revocable consent', impl: 'Unbundled consents (data_use, contact, auto_deduct, restructure); instant revoke.' },
  { id: 'T-C6', principle: 'Data localisation & minimisation (DATA_REGION=IN)', impl: 'Region IN in policy.yaml; masked IDs & aggregates only sent to LLM; account redaction.' },
  { id: 'T-C7', principle: 'Fair collection conduct', impl: '08:00–19:00 contact window, 1/3d & 3/30d caps, multilingual banned-phrase filter.' },
  { id: 'T-C8', principle: 'Explainability & human oversight of AI', impl: 'SHAP + top-3 reason codes per decision; human case queue; model card.' },
  { id: 'T-C9', principle: 'Grievance redressal with SLA timer', impl: 'Grievance Officer on every KFS & message; complaint intake opens 48h SLA case.' },
  { id: 'T-C10', principle: 'Bias testing & release gate', impl: 'Separate synthetic fairness attributes table; <= 5pt gap enforced before release.' },
  { id: 'T-C11', principle: 'Default-guarantee (DLG) cap monitoring', impl: 'dlg_cap_percent=5 monitored in Lender portfolio KPI strip.' },
  { id: 'T-C12', principle: 'Append-only audit trail', impl: 'AppendOnlyStore blocks update/delete on ledger_entries & audit_log with trace_id.' },
];

export function AuditAndTestsConsole({ refreshKey }: AuditAndTestsConsoleProps) {
  const [subTab, setSubTab] = useState<'tests' | 'audit' | 'compliance'>('tests');
  const [testReport, setTestReport] = useState<any>(null);
  const [runningTests, setRunningTests] = useState(false);

  const [auditRows, setAuditRows] = useState<any[]>([]);
  const [chainValid, setChainValid] = useState<boolean>(true);
  const [chainCount, setChainCount] = useState<number>(0);
  const [merchantFilter, setMerchantFilter] = useState('all');
  const [traceFilter, setTraceFilter] = useState('');

  const runTests = async () => {
    setRunningTests(true);
    try {
      const res = await api.runAcceptanceTests();
      setTestReport(res);
    } finally {
      setRunningTests(false);
    }
  };

  const loadAudit = async () => {
    const res = await api.getAudit(merchantFilter, traceFilter);
    setAuditRows(res.audit_log || []);
    setChainValid(Boolean(res.chain_valid ?? true));
    setChainCount(Number(res.chain_count ?? (res.audit_log?.length || 0)));
  };

  useEffect(() => {
    runTests();
  }, []);

  useEffect(() => {
    loadAudit();
  }, [merchantFilter, traceFilter, refreshKey]);

  const handleExportAuditJson = () => {
    const blob = new Blob([JSON.stringify(auditRows, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `adaptive-credit-audit-${merchantFilter}-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">
            Audit Explorer, Acceptance Tests & Compliance Map
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Live verification of Section 18 invariants (including 10,000-scenario ledger property test), append-only trace replay, and Section 13 compliance controls.
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg self-start">
          {[
            { id: 'tests', label: 'Acceptance Tests (Sec 18)' },
            { id: 'audit', label: `Audit Log (${auditRows.length})` },
            { id: 'compliance', label: 'Compliance Map (T-C1–12)' },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setSubTab(tab.id as any)}
              className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                subTab === tab.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: LIVE ACCEPTANCE TESTS */}
      {subTab === 'tests' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between bg-white border border-slate-200 rounded-xl p-4">
            <div className="flex items-center gap-4">
              <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700">
                {testReport ? `${testReport.summary.passed} / ${testReport.summary.total} PASSED` : 'Running...'}
              </div>
              <div className="text-xs text-slate-500">
                Executes live invariant assertions against the running Ledger, Risk, Fraud, Agent Guardrail, and Simulator engines.
              </div>
            </div>
            <button
              onClick={runTests}
              disabled={runningTests}
              className="min-h-[40px] px-4 py-2 rounded-lg bg-[#0B4F6C] hover:bg-[#083A50] text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              {runningTests ? 'Running Suite...' : 'Re-Run All Tests'}
            </button>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4 font-semibold">Test ID</th>
                  <th className="py-3 px-3 font-semibold">Category</th>
                  <th className="py-3 px-3 font-semibold">Acceptance Criterion</th>
                  <th className="py-3 px-3 font-semibold">Verification Proof</th>
                  <th className="py-3 px-4 font-semibold text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(testReport?.tests ?? []).map((t: any) => (
                  <tr key={t.id} className="hover:bg-slate-50">
                    <td className="py-3 px-4 font-mono font-bold text-slate-900">{t.id}</td>
                    <td className="py-3 px-3 text-slate-600 whitespace-nowrap">{t.category}</td>
                    <td className="py-3 px-3 font-medium text-slate-900">{t.name}</td>
                    <td className="py-3 px-3 font-mono text-[11px] text-slate-600">{t.details}</td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      {t.passed ? (
                        <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
                          <CheckCircle2 className="w-4 h-4" /> PASS
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 font-semibold text-red-700">
                          <XCircle className="w-4 h-4" /> FAIL
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: APPEND-ONLY AUDIT LOG EXPLORER */}
      {subTab === 'audit' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <select
                value={merchantFilter}
                onChange={(e) => setMerchantFilter(e.target.value)}
                className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">All Merchants</option>
                <option value="m_ramesh">Ramesh (Tea Stall)</option>
                <option value="m_sunita">Sunita (Tailoring)</option>
                <option value="m_meera">Meera (Pharmacy)</option>
                <option value="m_gopal">Gopal (Sweets)</option>
                <option value="m_merchant_x">Merchant X (Fraud Ring)</option>
                <option value="m_imran">Imran (Online Seller)</option>
              </select>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={traceFilter}
                  onChange={(e) => setTraceFilter(e.target.value)}
                  placeholder="Filter by trace_id..."
                  className="pl-8 pr-3 py-2 text-xs font-mono border border-slate-300 rounded-lg"
                />
              </div>
            </div>

            <div className="flex items-center gap-3">
              <div
                className={`px-3 py-1.5 rounded-lg text-xs font-mono font-semibold border ${
                  chainValid
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-red-50 border-red-200 text-red-800'
                }`}
              >
                SHA-256 Chain: {chainValid ? `VERIFIED (${chainCount} entries)` : 'HASH MISMATCH DETECTED'}
              </div>
              <button
                onClick={handleExportAuditJson}
                className="min-h-[38px] px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Export Audit JSON (L4)
              </button>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="overflow-x-auto max-h-[580px] overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-500 border-b border-slate-200 sticky top-0">
                  <tr>
                    <th className="py-2.5 px-4 font-semibold">Timestamp</th>
                    <th className="py-2.5 px-3 font-semibold">Actor</th>
                    <th className="py-2.5 px-3 font-semibold">Action</th>
                    <th className="py-2.5 px-3 font-semibold">Trace ID</th>
                    <th className="py-2.5 px-4 font-semibold">Payload Snapshot</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                  {auditRows.map((row) => (
                    <tr key={row.id} className="hover:bg-slate-50 align-top">
                      <td className="py-2.5 px-4 text-slate-500 whitespace-nowrap">
                        {row.ts.replace('T', ' ').slice(0, 19)}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                        {row.actor_type}:{row.actor_id}
                      </td>
                      <td
                        className={`py-2.5 px-3 font-semibold whitespace-nowrap ${
                          row.action.includes('blocked') ? 'text-red-700' : 'text-slate-900'
                        }`}
                      >
                        {row.action}
                      </td>
                      <td className="py-2.5 px-3 text-[#0B4F6C] whitespace-nowrap">
                        <button
                          onClick={() => setTraceFilter(row.trace_id)}
                          className="hover:underline"
                        >
                          {row.trace_id}
                        </button>
                      </td>
                      <td className="py-2.5 px-4 text-slate-600 max-w-md break-all">
                        {JSON.stringify(row.after_json).slice(0, 220)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: SECTION 13 COMPLIANCE MAP */}
      {subTab === 'compliance' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-3 px-4 font-semibold">Control</th>
                <th className="py-3 px-4 font-semibold">Regulatory Principle (Section 13)</th>
                <th className="py-3 px-4 font-semibold">Implemented System Enforcement</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {COMPLIANCE_MAP.map((row) => (
                <tr key={row.id} className="hover:bg-slate-50">
                  <td className="py-3 px-4 font-mono font-bold text-[#0B4F6C] whitespace-nowrap">
                    {row.id}
                  </td>
                  <td className="py-3 px-4 font-semibold text-slate-900">{row.principle}</td>
                  <td className="py-3 px-4 text-slate-600">{row.impl}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
