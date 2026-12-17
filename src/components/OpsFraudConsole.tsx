import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Network, ShieldAlert } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '../lib/api.ts';

interface OpsFraudConsoleProps {
  refreshKey: number;
  onDataMutated: () => void;
}

export function OpsFraudConsole({ refreshKey, onDataMutated }: OpsFraudConsoleProps) {
  const [subTab, setSubTab] = useState<'fraud' | 'monitoring'>('fraud');
  const [fraudCases, setFraudCases] = useState<any[]>([]);
  const [selectedMerchantId, setSelectedMerchantId] = useState('m_merchant_x');
  const [graphData, setGraphData] = useState<any>(null);
  const [monitoring, setMonitoring] = useState<any>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadData = async () => {
    const [cRes, gRes, mRes] = await Promise.all([
      api.getCases('all', 'fraud_review'),
      api.getFraudGraph(selectedMerchantId),
      api.getModelMonitoring(),
    ]);
    setFraudCases(cRes.cases || []);
    setGraphData(gRes);
    setMonitoring(mRes);
  };

  useEffect(() => {
    loadData();
  }, [selectedMerchantId, refreshKey]);

  const handleFraudDecision = async (caseId: string, action: 'confirm' | 'clear') => {
    await api.decideCase(
      caseId,
      action === 'confirm' ? 'approved' : 'rejected',
      action === 'confirm'
        ? 'Confirmed circular ring fraud. Draws remain frozen; existing balance untouched.'
        : 'Cleared after ops review. Draws re-enabled.'
    );
    setStatusMsg(
      action === 'confirm'
        ? `Confirmed fraud hold on case ${caseId}. Existing outstanding balance untouched.`
        : `Cleared merchant on case ${caseId}.`
    );
    await loadData();
    onDataMutated();
  };

  // Compute dynamic layout coordinates for all transaction-graph nodes by kind
  const nodeCoords: Record<string, { x: number; y: number }> = {};
  if (graphData?.graph?.nodes) {
    const nodes = graphData.graph.nodes as Array<{ id: string; kind: string }>;
    const merchants = nodes.filter((n) => n.kind === 'merchant');
    const devices = nodes.filter((n) => n.kind === 'device');
    const vpas = nodes.filter((n) => n.kind === 'payer_vpa');

    merchants.forEach((n, idx) => {
      if (n.id === selectedMerchantId) {
        nodeCoords[n.id] = { x: 260, y: 145 };
      } else {
        const yStep = merchants.length <= 2 ? 145 : 70 + ((idx * 150) / Math.max(1, merchants.length - 1));
        nodeCoords[n.id] = { x: 455, y: Math.round(yStep) };
      }
    });
    devices.forEach((n, idx) => {
      const x = devices.length === 1 ? 355 : 220 + idx * 140;
      nodeCoords[n.id] = { x, y: 42 };
    });
    vpas.forEach((n, idx) => {
      const y = vpas.length === 1 ? 145 : 65 + Math.round((idx * 175) / Math.max(1, vpas.length - 1));
      const x = idx % 2 === 0 ? 95 : 155;
      nodeCoords[n.id] = { x, y };
    });
  }

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Ops Risk, Fraud Ring & Model Health</h1>
          <div className="text-sm text-slate-500 mt-0.5">
            Circular-volume resistance · Isolation Forest + Rules + Graph Connectivity · Fairness & Drift Monitoring
          </div>
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg self-start">
          <button
            onClick={() => setSubTab('fraud')}
            className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
              subTab === 'fraud' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Fraud Queue & Ring Graph ({fraudCases.filter((c) => c.status === 'open').length})
          </button>
          <button
            onClick={() => setSubTab('monitoring')}
            className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
              subTab === 'monitoring' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Model Monitoring & Fairness Gate
          </button>
        </div>
      </div>

      {statusMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-900">
          {statusMsg}
        </div>
      )}

      {subTab === 'fraud' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left 5 cols: Fraud Review Queue */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
            <div className="p-4 flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900">Fraud Review Queue</h2>
              <span className="text-xs font-mono text-slate-500">Freeze threshold &gt; 70</span>
            </div>
            {fraudCases.map((c) => {
              const active = c.merchant_id === selectedMerchantId;
              return (
                <div
                  key={c.id}
                  onClick={() => setSelectedMerchantId(c.merchant_id)}
                  className={`p-4 space-y-3 cursor-pointer transition-colors ${
                    active ? 'bg-red-50/40' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-bold text-slate-900">
                        {c.merchant?.name_masked ?? c.merchant_id} · {c.merchant?.shop_name}
                      </div>
                      <div className="text-xs text-slate-500">
                        {c.merchant?.city} · Status: {c.status} · Line: {c.line?.status}
                      </div>
                    </div>
                    <div className="text-right font-mono tabular-nums">
                      <div className="text-base font-bold text-red-700">
                        {c.fraud?.score ?? c.payload_json?.fraud_score}/100
                      </div>
                      <div className="text-[11px] text-slate-500">Fraud score</div>
                    </div>
                  </div>

                  <div className="text-xs font-mono text-slate-700 space-y-1">
                    {(c.fraud?.flags ?? c.payload_json?.flags ?? []).map((f: string) => (
                      <div key={f} className="flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                        <span>{f}</span>
                      </div>
                    ))}
                  </div>

                  {c.status === 'open' && (
                    <div className="flex gap-2 pt-1">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleFraudDecision(c.id, 'confirm');
                        }}
                        className="flex-1 min-h-[38px] px-3 py-1.5 rounded-lg bg-red-700 hover:bg-red-800 text-white text-xs font-semibold"
                      >
                        Confirm Fraud Freeze
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleFraudDecision(c.id, 'clear');
                        }}
                        className="flex-1 min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold"
                      >
                        Clear Merchant
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Right 7 cols: Interactive Fraud Ring Network Graph */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Network className="w-4 h-4 text-red-700" />
                  Circular Payment & Shared-Device Ring Graph
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Connected component analysis linking merchants, salted IMEI device hashes, and payer VPA hashes (Section 8.2).
                </p>
              </div>
              <span className="text-xs font-mono text-slate-500 shrink-0">
                Salted Hashes Only (Zero PII)
              </span>
            </div>

            {graphData?.graph && (
              <div className="border border-slate-200 rounded-xl bg-slate-50 p-3 overflow-x-auto">
                <svg viewBox="0 0 560 290" className="w-full h-72 min-w-[460px]">
                  <defs>
                    <marker
                      id="arrow"
                      viewBox="0 0 10 10"
                      refX="18"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 0 L 10 5 L 0 10 z" fill="#94A3B8" />
                    </marker>
                  </defs>

                  {graphData.graph.edges.map((edge: any, idx: number) => {
                    const a = nodeCoords[edge.source];
                    const b = nodeCoords[edge.target];
                    if (!a || !b) return null;
                    const mx = (a.x + b.x) / 2;
                    const my = (a.y + b.y) / 2;
                    return (
                      <g key={idx}>
                        <line
                          x1={a.x}
                          y1={a.y}
                          x2={b.x}
                          y2={b.y}
                          stroke="#CBD5E1"
                          strokeWidth={1.8}
                          markerEnd="url(#arrow)"
                        />
                        <text
                          x={mx}
                          y={my - 5}
                          textAnchor="middle"
                          fontSize="9"
                          fill="#475569"
                          className="font-mono"
                        >
                          {edge.relation}
                        </text>
                      </g>
                    );
                  })}

                  {graphData.graph.nodes.map((node: any) => {
                    const pos = nodeCoords[node.id];
                    if (!pos) return null;
                    const fill =
                      node.kind === 'merchant'
                        ? node.risk === 'high'
                          ? '#991B1B'
                          : '#B45309'
                        : node.kind === 'device'
                        ? '#0F172A'
                        : '#0B4F6C';
                    return (
                      <g key={node.id} transform={`translate(${pos.x}, ${pos.y})`}>
                        <circle r={node.id === selectedMerchantId ? 22 : 16} fill={fill} />
                        <text
                          y={node.id === selectedMerchantId ? 35 : 29}
                          textAnchor="middle"
                          fontSize="10.5"
                          fontWeight="600"
                          fill="#0F172A"
                        >
                          {node.label}
                        </text>
                        <text
                          y={4}
                          textAnchor="middle"
                          fontSize="9"
                          fill="#FFFFFF"
                          className="font-mono"
                        >
                          {node.kind === 'merchant' ? 'MRC' : node.kind === 'device' ? 'DEV' : 'VPA'}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}

            {/* Internal Score Decomposition & Guardrail F3 Note */}
            {graphData?.fraud && (
              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="p-3 rounded-lg border border-slate-200">
                  <div className="text-xs text-slate-500">Hard Rules Score</div>
                  <div className="text-lg font-bold font-mono tabular-nums text-slate-900 mt-0.5">
                    {graphData.fraud.rule_score}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-slate-200">
                  <div className="text-xs text-slate-500">Isolation Forest Anomaly</div>
                  <div className="text-lg font-bold font-mono tabular-nums text-slate-900 mt-0.5">
                    {graphData.fraud.anomaly_score}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-slate-200">
                  <div className="text-xs text-slate-500">Graph Ring Score</div>
                  <div className="text-lg font-bold font-mono tabular-nums text-slate-900 mt-0.5">
                    {graphData.fraud.graph_score}
                  </div>
                </div>
              </div>
            )}

            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700 flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-[#0B4F6C] shrink-0 mt-0.5" />
              <div>
                <strong>Guardrail F2 & F3 Active:</strong> Merchant X sees only{' '}
                <em>"We are reviewing your account and will update you."</em> Zero fraud signal details are disclosed, no accusing outreach is sent, and existing balances are never altered.
              </div>
            </div>
          </div>
        </div>
      )}

      {subTab === 'monitoring' && monitoring && (
        <div className="space-y-6">
          {/* Model KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">
                Primary Holdout AUC ({monitoring.primary_model === 'gbdt_monotone_depth2' ? 'GBDT' : 'Monotonic LR'})
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1">
                {monitoring.metrics.auc_primary}
              </div>
              <div className="text-[11px] text-slate-500 font-mono mt-1">
                GBDT {monitoring.metrics.auc_gbdt} · LR {monitoring.metrics.auc_logistic_baseline}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">KS &amp; Venn-Abers Coverage</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {monitoring.metrics.ks_statistic}
              </div>
              <div className="text-[11px] text-slate-500 font-mono mt-1">
                VA {monitoring.metrics.venn_abers_empirical_coverage_pct}% (width {(monitoring.metrics.venn_abers_median_width * 100).toFixed(1)}%)
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Brier Score / ECE</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {monitoring.metrics.brier_score}
              </div>
              <div className="text-[11px] text-slate-500 font-mono mt-1">
                ECE {monitoring.metrics.calibration_error_ece} (&lt; {monitoring.metrics.calibration_threshold})
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Fairness &amp; Eq. Opp. Gap</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1">
                {monitoring.max_protected_gap_pts} pts
              </div>
              <div className="text-[11px] text-slate-500 font-mono mt-1">
                EqOpp {monitoring.equal_opportunity_gap_pts} pts (&le; {monitoring.fairness_threshold_pts})
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Release Gate (T-C10)</div>
              <div className={`text-xl font-bold mt-1 flex items-center gap-1.5 ${monitoring.release_gate_passed ? 'text-emerald-700' : 'text-red-700'}`}>
                <CheckCircle2 className="w-5 h-5" />
                {monitoring.release_gate_passed ? 'PASSED' : 'BLOCKED'}
              </div>
              <div className="text-[11px] font-mono text-slate-500 mt-1">
                Proxy leak: {monitoring.proxy_analysis?.proxy_leakage_flag ? 'FLAG' : 'CLEAN'}
              </div>
            </div>
          </div>

          {/* Charts: AUC Over Time & Approval Rate by Band */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">
                Holdout Chunk AUC — Depth-2 GBDT vs Monotonic Logistic Scorecard
              </h3>
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={monitoring.auc_over_time}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="week" tick={{ fontSize: 11, fill: '#64748B' }} />
                    <YAxis domain={[0.5, 1.0]} tick={{ fontSize: 11, fill: '#64748B' }} />
                    <Tooltip />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    <Line type="monotone" dataKey="gbdt_auc" name="Depth-2 GBDT" stroke="#0B4F6C" strokeWidth={2.5} />
                    <Line type="monotone" dataKey="baseline_auc" name="Monotonic LR" stroke="#94A3B8" strokeWidth={2} strokeDasharray="4 4" />
                  </LineChart>
                </ResponsiveContainer>
              </div>
              {monitoring.metrics.auc_diff_ci && (
                <div className="text-[11px] font-mono text-slate-500">
                  95% Bootstrap CIs — GBDT [{monitoring.metrics.auc_gbdt_ci.ci_low}, {monitoring.metrics.auc_gbdt_ci.ci_high}] · LR [{monitoring.metrics.auc_logistic_ci.ci_low}, {monitoring.metrics.auc_logistic_ci.ci_high}] · ΔAUC [{monitoring.metrics.auc_diff_ci.ci_low}, {monitoring.metrics.auc_diff_ci.ci_high}]
                </div>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">
                Approval Rate (%) &amp; Average Limit by Risk Band
              </h3>
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={monitoring.approval_by_band}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="band" tick={{ fontSize: 11, fill: '#64748B' }} />
                    <YAxis domain={[0, 100]} tick={{ fontSize: 11, fill: '#64748B' }} />
                    <Tooltip />
                    <Bar dataKey="approval_rate_pct" name="Approval Rate (%)" fill="#0B4F6C" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {/* Fairness Gap Table & Weekly PSI Drift */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-slate-900">
                  Fairness Audit (Approval, Equal-Opportunity TPR &amp; Proxy R²)
                </h3>
                {monitoring.proxy_analysis && (
                  <span className="text-[11px] font-mono text-slate-500">
                    Tier→Gender R²={monitoring.proxy_analysis.city_tier_predicts_gender_r2} · Biz→Gender R²={monitoring.proxy_analysis.business_type_predicts_gender_r2}
                  </span>
                )}
              </div>
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-4 font-semibold">Dimension</th>
                    <th className="py-2.5 px-3 font-semibold">Group</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Approval %</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Eq. Opp TPR</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Avg Limit</th>
                    <th className="py-2.5 px-4 font-semibold text-right">Gap vs Mean</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                  {monitoring.fairness_report.map((row: any, i: number) => (
                    <tr key={i}>
                      <td className="py-2.5 px-4 font-sans text-slate-600">{row.dimension}</td>
                      <td className="py-2.5 px-3 font-sans font-semibold text-slate-900">{row.group}</td>
                      <td className="py-2.5 px-3 text-right">{row.approval_rate_pct}%</td>
                      <td className="py-2.5 px-3 text-right">{row.equal_opportunity_tpr_pct}%</td>
                      <td className="py-2.5 px-3 text-right">₹{row.avg_limit_inr.toLocaleString('en-IN')}</td>
                      <td
                        className={`py-2.5 px-4 text-right font-semibold ${
                          row.within_threshold ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {row.gap_vs_mean_pts > 0 ? '+' : ''}
                        {row.gap_vs_mean_pts} pts ({row.within_threshold ? 'OK' : 'FLAG'})
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              <h3 className="text-sm font-bold text-slate-900">Holdout Drift (PSI) &amp; Model Card</h3>
              <div className="divide-y divide-slate-100 text-xs">
                {monitoring.psi_drift.map((p: any) => (
                  <div key={p.feature} className="py-2 flex items-center justify-between font-mono">
                    <span className="text-slate-700">{p.feature}</span>
                    <span className={p.psi < 0.08 ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                      PSI {p.psi} ({p.status})
                    </span>
                  </div>
                ))}
              </div>
              <div className="pt-3 border-t border-slate-200 text-xs text-slate-600 space-y-1.5">
                <div>
                  <strong className="text-slate-900">Algorithm:</strong> {monitoring.model_card.algorithm}
                </div>
                <div>
                  <strong className="text-slate-900">Split:</strong> {monitoring.trained_split}
                </div>
                <div>
                  <strong className="text-slate-900">Monotonic Constraints:</strong>{' '}
                  <span className="font-mono text-[11px]">
                    {monitoring.model_card.monotonic_constraints.join(', ')}
                  </span>
                </div>
                <div>
                  <strong className="text-slate-900">Excluded Features:</strong>{' '}
                  <span className="font-mono text-[11px]">
                    {monitoring.model_card.prohibited_features.join(', ')}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
