import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  FileCode2,
  Search,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatINRFromPaise } from '../shared/i18n.ts';
import { api } from '../lib/api.ts';

type LenderSubTab = 'portfolio' | 'cases' | 'policy';

interface LenderConsoleProps {
  refreshKey: number;
  onDataMutated: () => void;
}

export function LenderConsole({ refreshKey, onDataMutated }: LenderConsoleProps) {
  const [subTab, setSubTab] = useState<LenderSubTab>('portfolio');
  const [summary, setSummary] = useState<any>(null);
  const [merchants, setMerchants] = useState<any[]>([]);
  const [cases, setCases] = useState<any[]>([]);
  const [policyData, setPolicyData] = useState<any>(null);

  const [bandFilter, setBandFilter] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedMerchantId, setSelectedMerchantId] = useState<string>('m_ramesh');
  const [merchantDetail, setMerchantDetail] = useState<any>(null);

  // Case decision comments
  const [comments, setComments] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Policy Maker-Checker editor
  const [yamlDraft, setYamlDraft] = useState('');
  const [changeSummary, setChangeSummary] = useState('Increase auto-approve holiday cap from 5 to 6 days');
  const [makerActor, setMakerActor] = useState('lender_officer_01');
  const [checkerActor, setCheckerActor] = useState('lender_checker_01');
  const [policyDiff, setPolicyDiff] = useState<{
    from_version: number;
    to_version: number;
    changed_fields: Array<{ path: string; from: string | null; to: string | null }>;
  } | null>(null);

  const loadAll = async () => {
    const [sumRes, mRes, cRes, pRes] = await Promise.all([
      api.getPortfolioSummary(),
      api.listMerchants({ band: bandFilter }),
      api.getCases('all', 'all'),
      api.getPolicy(),
    ]);
    setSummary(sumRes);
    setMerchants(mRes.merchants || []);
    setCases((cRes.cases || []).filter((c: any) => c.kind !== 'fraud_review'));
    setPolicyData(pRes);
    if (!yamlDraft && pRes.versions?.[0]?.yaml) {
      setYamlDraft(pRes.versions[0].yaml);
    }
  };

  useEffect(() => {
    loadAll();
  }, [bandFilter, refreshKey]);

  useEffect(() => {
    if (selectedMerchantId) {
      api.getMerchantDetail(selectedMerchantId).then(setMerchantDetail).catch(() => {});
    }
  }, [selectedMerchantId, refreshKey]);

  const handleCaseDecision = async (caseId: string, decision: 'approved' | 'rejected') => {
    setFeedback(null);
    try {
      await api.switchSession('lender_officer', 'lender_officer_01');
      await api.decideCase(caseId, decision, comments[caseId] || 'Reviewed by lender officer');
      setFeedback({ kind: 'ok', text: `Case ${caseId} marked ${decision} and recorded in audit log.` });
      await loadAll();
      onDataMutated();
    } catch (e: any) {
      setFeedback({ kind: 'err', text: e.message });
    }
  };

  const handleProposePolicy = async () => {
    setFeedback(null);
    try {
      await api.switchSession('lender_officer', makerActor);
      const res = await api.proposePolicy(yamlDraft, changeSummary);
      setFeedback({
        kind: 'ok',
        text: `Policy v${res.proposal.version} proposed by ${makerActor}. Awaiting second approver (maker-checker).`,
      });
      await loadAll();
      onDataMutated();
    } catch (e: any) {
      setFeedback({ kind: 'err', text: e.message });
    }
  };

  const handleApprovePolicy = async (version: number) => {
    setFeedback(null);
    try {
      await api.switchSession('lender_checker', checkerActor);
      await api.approvePolicy(version);
      setFeedback({
        kind: 'ok',
        text: `Policy v${version} approved by ${checkerActor} and is now active across the underwriting engine.`,
      });
      await loadAll();
      onDataMutated();
    } catch (e: any) {
      setFeedback({ kind: 'err', text: e.message });
    }
  };

  const handleViewPolicyDiff = async (fromVer: number, toVer: number) => {
    setFeedback(null);
    try {
      const diffRes = await api.getPolicyDiff(fromVer, toVer);
      setPolicyDiff(diffRes);
    } catch (e: any) {
      setFeedback({ kind: 'err', text: e.message });
    }
  };

  const handleRollbackPolicy = async (targetVer: number) => {
    setFeedback(null);
    try {
      await api.switchSession('lender_officer', makerActor);
      const res = await api.rollbackPolicy(targetVer, `Maker-initiated rollback to v${targetVer}`);
      setFeedback({
        kind: 'ok',
        text: `Rollback proposal v${res.proposal.version} (from v${targetVer}) created by ${makerActor}. Awaiting checker approval.`,
      });
      await loadAll();
      onDataMutated();
    } catch (e: any) {
      setFeedback({ kind: 'err', text: e.message });
    }
  };

  const filteredMerchants = merchants.filter(
    (m) =>
      m.name_masked.toLowerCase().includes(searchTerm.toLowerCase()) ||
      m.shop_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      m.city.toLowerCase().includes(searchTerm.toLowerCase())
  );

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
      {/* Sub-navigation & Lender Ownership Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Lender Credit Console</h1>
          <div className="text-sm text-slate-500 mt-0.5">
            {summary?.lender_name ?? 'SuryaFin NBFC Ltd.'} · Lender ID{' '}
            <span className="font-mono">{summary?.lender_id ?? 'LND_SURYAFIN_NBFC_01'}</span> · Policy v
            {summary?.policy_version ?? 1}
            {summary?.collection_mode ? ` · ${summary.collection_mode}` : ''}
            {typeof summary?.max_apr_cap === 'number' ? ` · APR cap ${Math.round(summary.max_apr_cap * 100)}%` : ''}
          </div>
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg self-start">
          {[
            { id: 'portfolio', label: 'Portfolio & Detail' },
            { id: 'cases', label: `Case Queue (${cases.filter((c) => c.status === 'open').length})` },
            { id: 'policy', label: 'Policy Maker-Checker' },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setSubTab(tab.id as LenderSubTab)}
              className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                subTab === tab.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-sm ${
            feedback.kind === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* PORTFOLIO KPI STRIP */}
      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="text-xs text-slate-500">Portfolio Exposure</div>
            <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
              ₹{summary.total_exposure_inr.toLocaleString('en-IN')}
            </div>
            <div className="text-xs text-slate-500 font-mono mt-1">
              Limit ₹{summary.total_limit_inr.toLocaleString('en-IN')}
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="text-xs text-slate-500">Line Utilisation</div>
            <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
              {summary.utilisation_pct}%
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {summary.merchant_count} synthetic merchants
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="text-xs text-slate-500">Line Status Split</div>
            <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
              {summary.status_counts.active} Active
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {summary.status_counts.holiday} Holiday · {summary.status_counts.frozen} Frozen
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="text-xs text-slate-500">Review Queues</div>
            <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
              {summary.open_lender_cases} Lender
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {summary.open_fraud_queue} Fraud Ops open
              {summary.collections_summary
                ? ` · ${summary.collections_summary.pending} sweeps pending, ${summary.collections_summary.failed} failed`
                : ''}
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="text-xs text-slate-500">DLG Cap Monitor (T-C11)</div>
            <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1">
              {summary.dlg_utilised_percent}% / {summary.dlg_cap_percent}%
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {summary.dlg_breach ? 'BREACH ALERT' : 'Within regulatory cap'}
            </div>
          </div>
        </div>
      )}

      {/* TAB 1: PORTFOLIO & MERCHANT DETAIL */}
      {subTab === 'portfolio' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left 5 cols: Filterable Merchant Directory */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="p-4 border-b border-slate-200 space-y-3">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Search merchant, shop, or city..."
                  className="w-full pl-9 pr-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-[#0B4F6C]"
                />
              </div>
              <div className="flex items-center gap-1 flex-wrap">
                {['all', 'A', 'B', 'C', 'D', 'E'].map((b) => (
                  <button
                    key={b}
                    onClick={() => setBandFilter(b)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                      bandFilter === b
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                    }`}
                  >
                    {b === 'all' ? 'All Bands' : `Band ${b}`}
                  </button>
                ))}
              </div>
            </div>

            <div className="divide-y divide-slate-100 max-h-[620px] overflow-y-auto">
              {filteredMerchants.slice(0, 40).map((m) => {
                const selected = m.id === selectedMerchantId;
                return (
                  <button
                    key={m.id}
                    onClick={() => setSelectedMerchantId(m.id)}
                    className={`w-full px-4 py-3 text-left flex items-center justify-between gap-3 transition-colors ${
                      selected ? 'bg-sky-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 truncate">
                        {m.name_masked} · {m.shop_name}
                      </div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {m.business_type} · {m.city} · Status: {m.line?.status}
                      </div>
                    </div>
                    <div className="text-right font-mono tabular-nums shrink-0">
                      <div className="text-sm font-bold text-slate-900">
                        {formatINRFromPaise(m.line?.limit ?? 0)}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Band {m.decision?.band} · PD {((m.decision?.pd ?? 0) * 100).toFixed(1)}%
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right 7 cols: Merchant Deep Detail (Settlement Chart + SHAP + Double-Entry Ledger) */}
          <div className="lg:col-span-7 space-y-5">
            {merchantDetail && (
              <>
                <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-bold text-slate-900">
                        {merchantDetail.merchant.shop_name} ({merchantDetail.merchant.name_masked})
                      </h2>
                      <div className="text-xs text-slate-500 mt-0.5">
                        Ref {merchantDetail.merchant.merchant_ref} · {merchantDetail.merchant.city},{' '}
                        {merchantDetail.merchant.state} · Bank{' '}
                        <span className="font-mono">{merchantDetail.merchant.own_bank_account_masked}</span>
                      </div>
                    </div>
                    <div className="text-right font-mono tabular-nums">
                      <div className="text-lg font-bold text-slate-900">
                        Limit {formatINRFromPaise(merchantDetail.line?.limit ?? 0)}
                      </div>
                      <div className="text-xs text-slate-500">
                        Outstanding{' '}
                        {formatINRFromPaise(
                          (merchantDetail.line?.outstanding_principal ?? 0) +
                            (merchantDetail.line?.accrued_interest ?? 0)
                        )}{' '}
                        · Fraud {merchantDetail.fraud?.score ?? 0}/100
                      </div>
                      {merchantDetail.leakage && (
                        <div className="text-[11px] text-slate-600 mt-0.5">
                          QR Retention {merchantDetail.leakage.retained_share_pct}% · Step-down -{merchantDetail.line?.rate_stepdown_bps ?? 0} bps
                          {merchantDetail.leakage.mandate_fallback_recommended
                            ? ` · Mandate Fallback: ${merchantDetail.leakage.mandate_type}`
                            : ''}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 90-Day Settlement Chart with Baseline & 60% Stress Threshold */}
                  <div>
                    <div className="text-xs font-semibold text-slate-700 mb-2">
                      90-Day Net QR Settlement vs Baseline Band (INR)
                    </div>
                    <div className="h-52 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart
                          data={merchantDetail.chart_series}
                          margin={{ top: 8, right: 8, left: -12, bottom: 0 }}
                        >
                          <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                          <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#64748B' }} interval={14} />
                          <YAxis tick={{ fontSize: 10, fill: '#64748B' }} />
                          <Tooltip
                            formatter={(v: any, name: any) => [
                              `₹${Number(v).toLocaleString('en-IN')}`,
                              name === 'net_inr' ? 'Net Settlement' : 'Baseline',
                            ]}
                          />
                          <ReferenceLine
                            y={merchantDetail.chart_series?.[0]?.baseline_inr ?? 0}
                            stroke="#0B4F6C"
                            strokeDasharray="4 4"
                          />
                          <ReferenceLine
                            y={merchantDetail.chart_series?.[0]?.stress_band_inr ?? 0}
                            stroke="#D97706"
                            strokeDasharray="3 3"
                          />
                          <Area
                            type="monotone"
                            dataKey="net_inr"
                            stroke="#0B4F6C"
                            fill="#0B4F6C"
                            fillOpacity={0.12}
                            strokeWidth={1.75}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                </div>

                {/* SHAP Feature Attribution Chart */}
                {merchantDetail.decisions?.[0]?.shap_json && (
                  <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-bold text-slate-900">
                        Decision Explainability (SHAP Log-Odds Contributions)
                      </h3>
                      <span className="text-xs font-mono text-slate-500">
                        PD {(merchantDetail.decisions[0].pd * 100).toFixed(2)}%
                        {merchantDetail.decisions[0].pd_conformal_interval
                          ? ` [80% CI ${(merchantDetail.decisions[0].pd_conformal_interval[0] * 100).toFixed(1)}–${(merchantDetail.decisions[0].pd_conformal_interval[1] * 100).toFixed(1)}%]`
                          : ''}{' '}
                        · Band {merchantDetail.decisions[0].band}
                      </span>
                    </div>
                    <div className="h-52 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart
                          data={merchantDetail.decisions[0].shap_json.slice(0, 6)}
                          layout="vertical"
                          margin={{ top: 4, right: 20, left: 20, bottom: 4 }}
                        >
                          <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                          <XAxis type="number" tick={{ fontSize: 10, fill: '#64748B' }} />
                          <YAxis
                            type="category"
                            dataKey="label"
                            width={145}
                            tick={{ fontSize: 11, fill: '#334155' }}
                          />
                          <Tooltip
                            formatter={(v: any) => [
                              `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(3)} log-odds`,
                              'SHAP Impact',
                            ]}
                          />
                          <ReferenceLine x={0} stroke="#475569" />
                          <Bar dataKey="shap_log_odds" radius={[3, 3, 3, 3]}>
                            {merchantDetail.decisions[0].shap_json
                              .slice(0, 6)
                              .map((entry: any, i: number) => (
                                <Cell
                                  key={i}
                                  fill={entry.shap_log_odds > 0 ? '#DC2626' : '#047857'}
                                />
                              ))}
                          </Bar>
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                    <div className="text-xs text-slate-500">
                      Red bars increase default probability (PD); green bars lower PD. Protected attributes excluded from model.
                    </div>
                  </div>
                )}

                {/* Append-Only Double-Entry Ledger Table */}
                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-900">
                      Append-Only Credit Ledger (Integer Paise)
                    </h3>
                    <span className="text-xs font-mono text-slate-500">
                      {merchantDetail.ledger?.length ?? 0} entries
                    </span>
                  </div>
                  <div className="overflow-x-auto max-h-64 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                        <tr>
                          <th className="py-2.5 px-4 font-semibold">Date</th>
                          <th className="py-2.5 px-3 font-semibold">Type</th>
                          <th className="py-2.5 px-3 font-semibold">Direct Flow Rail</th>
                          <th className="py-2.5 px-3 font-semibold text-right">Amount</th>
                          <th className="py-2.5 px-4 font-semibold text-right">Balance After</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                        {(merchantDetail.ledger ?? []).slice(0, 18).map((row: any) => (
                          <tr key={row.id} className="hover:bg-slate-50">
                            <td className="py-2.5 px-4 text-slate-600">{row.value_date}</td>
                            <td className="py-2.5 px-3 font-sans font-medium text-slate-900">
                              {row.type}
                            </td>
                            <td className="py-2.5 px-3 font-sans text-slate-500">
                              {row.flow_rail.replace(/_/g, ' ')}
                            </td>
                            <td className="py-2.5 px-3 text-right font-semibold text-slate-900">
                              {formatINRFromPaise(row.amount)}
                            </td>
                            <td className="py-2.5 px-4 text-right text-slate-700">
                              {formatINRFromPaise(row.balance_after)}
                            </td>
                          </tr>
                        ))}
                        {(merchantDetail.ledger ?? []).length === 0 && (
                          <tr>
                            <td colSpan={5} className="py-6 text-center font-sans text-slate-500">
                              No ledger movements yet for this merchant.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: HUMAN CASE APPROVAL QUEUE (L2) */}
      {subTab === 'cases' && (
        <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
          {cases.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">
              No holiday, restructure, or grievance cases currently in queue.
            </div>
          ) : (
            cases.map((c) => (
              <div key={c.id} className="p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="space-y-1.5 max-w-2xl">
                  <div className="flex items-center gap-2 text-xs text-slate-500 font-mono">
                    <span className="font-sans font-bold text-slate-900 text-sm">
                      {c.merchant?.shop_name ?? c.merchant_id}
                    </span>
                    <span>·</span>
                    <span>Kind: {c.kind}</span>
                    <span>·</span>
                    <span>Proposed by: {c.proposed_by}</span>
                    {c.confidence && (
                      <>
                        <span>·</span>
                        <span>Conf {(c.confidence * 100).toFixed(0)}%</span>
                      </>
                    )}
                    <span>·</span>
                    <span
                      className={
                        c.status === 'open'
                          ? 'text-amber-700 font-semibold'
                          : c.status === 'approved'
                          ? 'text-emerald-700 font-semibold'
                          : 'text-slate-600'
                      }
                    >
                      {c.status}
                    </span>
                  </div>
                  <p className="text-sm text-slate-700 leading-relaxed">{c.rationale}</p>
                  {c.intervention_estimates && (
                    <div className="grid grid-cols-3 gap-2 pt-1 text-[11px] font-mono">
                      {c.intervention_estimates.map((est: any) => (
                        <div key={est.action} className="p-2 rounded-lg bg-slate-50 border border-slate-200">
                          <div className="font-semibold text-slate-800 uppercase">{est.action}</div>
                          <div className="text-slate-600">
                            Rec {est.expected_lender_recovery_pct}% · Surv {est.expected_merchant_survival_pct}%
                          </div>
                          <div className="text-[#0B4F6C] font-semibold">
                            Uplift {est.expected_net_benefit_inr >= 0 ? '+' : ''}₹{est.expected_net_benefit_inr}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="text-xs font-mono text-slate-500">
                    Payload: {JSON.stringify(c.payload_json)} · Trace {c.trace_id}
                  </div>
                </div>

                {c.status === 'open' ? (
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 shrink-0">
                    <input
                      type="text"
                      value={comments[c.id] || ''}
                      onChange={(e) => setComments((p) => ({ ...p, [c.id]: e.target.value }))}
                      placeholder="Decision comment..."
                      className="px-3 py-2 text-xs border border-slate-300 rounded-lg min-w-[180px]"
                    />
                    <button
                      onClick={() => handleCaseDecision(c.id, 'approved')}
                      className="min-h-[40px] px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      Approve
                    </button>
                    <button
                      onClick={() => handleCaseDecision(c.id, 'rejected')}
                      className="min-h-[40px] px-3.5 py-2 rounded-lg border border-red-300 text-red-700 hover:bg-red-50 text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap"
                    >
                      <XCircle className="w-4 h-4" />
                      Reject
                    </button>
                  </div>
                ) : (
                  <div className="text-xs font-mono text-slate-500 text-right">
                    <div>Decided by {c.decided_by}</div>
                    <div>{c.decision_comment}</div>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* TAB 3: MAKER-CHECKER POLICY EDITOR (L3) */}
      {subTab === 'policy' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <FileCode2 className="w-4 h-4 text-[#0B4F6C]" />
                Versioned policy.yaml Editor (Maker-Checker Enforced)
              </h3>
              <span className="text-xs font-mono text-slate-500">
                Active: v{policyData?.active_policy?.version}
              </span>
            </div>

            <textarea
              value={yamlDraft}
              onChange={(e) => setYamlDraft(e.target.value)}
              rows={20}
              className="w-full p-3.5 rounded-xl bg-slate-950 text-slate-100 font-mono text-xs leading-relaxed focus:outline-none"
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Change Summary</label>
                <input
                  type="text"
                  value={changeSummary}
                  onChange={(e) => setChangeSummary(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Maker Officer ID</label>
                <input
                  type="text"
                  value={makerActor}
                  onChange={(e) => setMakerActor(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
              </div>
            </div>

            <button
              onClick={handleProposePolicy}
              className="min-h-[44px] px-4 py-2.5 rounded-lg bg-[#0B4F6C] hover:bg-[#083A50] text-white text-sm font-semibold"
            >
              Propose New Policy Version (Maker Step)
            </button>
          </div>

          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">Policy Versions & Checker Approval</h3>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Second Approver (Checker ID — must differ from Maker)
              </label>
              <input
                type="text"
                value={checkerActor}
                onChange={(e) => setCheckerActor(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
              />
            </div>

            <div className="divide-y divide-slate-100">
              {(policyData?.versions ?? []).map((v: any) => (
                <div key={v.id} className="py-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-sm font-bold text-slate-900">
                      Version {v.version} · {v.status}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {policyData?.active_policy?.version && v.version !== policyData.active_policy.version && (
                        <button
                          onClick={() => handleViewPolicyDiff(policyData.active_policy.version, v.version)}
                          className="px-2.5 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold"
                        >
                          Diff vs Active
                        </button>
                      )}
                      {v.status === 'superseded' && (
                        <button
                          onClick={() => handleRollbackPolicy(v.version)}
                          className="px-2.5 py-1.5 rounded-lg border border-amber-300 hover:bg-amber-50 text-amber-800 text-xs font-semibold"
                        >
                          Propose Rollback
                        </button>
                      )}
                      {v.status === 'pending_approval' && (
                        <button
                          onClick={() => handleApprovePolicy(v.version)}
                          className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          Approve as Checker
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-slate-600">{v.change_summary}</p>
                  <div className="text-[11px] font-mono text-slate-500">
                    Maker: {v.created_by} · Checker: {v.approved_by ?? 'Pending'}
                    {v.active_from ? ` · Active from: ${v.active_from.slice(0, 16)}` : ''}
                  </div>
                </div>
              ))}
            </div>

            {policyDiff && (
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
                <div className="font-semibold text-slate-900">
                  Policy Diff: v{policyDiff.from_version} → v{policyDiff.to_version} ({policyDiff.changed_fields.length} changed)
                </div>
                {policyDiff.changed_fields.length === 0 ? (
                  <div className="text-slate-500">No parameter differences detected.</div>
                ) : (
                  <div className="space-y-1 font-mono text-[11px] max-h-40 overflow-y-auto">
                    {policyDiff.changed_fields.map((f) => (
                      <div key={f.path} className="text-slate-700">
                        <span className="font-semibold">{f.path}</span>: {f.from ?? 'null'} → {f.to ?? 'null'}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
