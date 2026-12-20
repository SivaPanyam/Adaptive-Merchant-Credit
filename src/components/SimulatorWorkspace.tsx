import React, { useEffect, useState } from 'react';
import { Play, Sliders } from 'lucide-react';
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
import type { SimulatorResult, SimulatorScenario } from '../shared/types.ts';
import { api } from '../lib/api.ts';

export function SimulatorWorkspace() {
  const [scenario, setScenario] = useState<SimulatorScenario>('mixed_shock');
  const [shockDepth, setShockDepth] = useState(65);
  const [shockLength, setShockLength] = useState(7);
  const [merchantCount, setMerchantCount] = useState(200);
  const [geoCorrelation, setGeoCorrelation] = useState(35);
  const [seed, setSeed] = useState(42);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SimulatorResult | null>(null);

  const runSim = async (
    depth = shockDepth,
    len = shockLength,
    n = merchantCount,
    geo = geoCorrelation,
    s = seed,
    sc = scenario
  ) => {
    setLoading(true);
    try {
      const res = await api.runSimulation({
        shock_depth_pct: depth,
        shock_length_days: len,
        merchant_count: n,
        geo_correlation: geo / 100,
        seed: s,
        scenario: sc,
      });
      setResult(res.simulation);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    runSim();
  }, []);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">
            Fixed vs Adaptive Repayment Simulator
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Runs identical synthetic merchant cash-flow paths across Fixed Daily Instalments, Adaptive Repayment, and Adaptive + Stress-Watch Agent under a single unified default threshold.
          </p>
        </div>
        <button
          onClick={() => runSim()}
          disabled={loading}
          className="min-h-[44px] px-5 py-2.5 rounded-lg bg-[#0B4F6C] hover:bg-[#083A50] text-white text-sm font-semibold flex items-center gap-2 self-start sm:self-auto whitespace-nowrap shrink-0"
        >
          <Play className="w-4 h-4" />
          <span>{loading ? 'Simulating...' : 'Run Simulation'}</span>
        </button>
      </div>

      {/* Unified Default Definition & Synthetic Data Caveat */}
      <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 space-y-1">
        <div>
          <strong>Synthetic Data &amp; Unified Default Rule:</strong>{' '}
          {result?.disclaimer ??
            'All three arms share an identical default definition (5+ consecutive missed/partial days OR 10+ cumulative shortfall days) on seeded synthetic cash flows.'}
          {result?.pricing_applied &&
            ` · Mode: ${result.pricing_applied.collection_mode} (${result.pricing_applied.notification_lag_hours}h notice, ${result.pricing_applied.horizon_days}d horizon, APR ${(result.pricing_applied.apr * 100).toFixed(0)}%)`}
        </div>
      </div>

      {/* Parameter Sliders */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 grid grid-cols-1 md:grid-cols-6 gap-4">
        <div>
          <div className="flex justify-between text-xs font-semibold text-slate-700 mb-2">
            <span>Regime Scenario</span>
          </div>
          <select
            value={scenario}
            onChange={(e) => setScenario(e.target.value as SimulatorScenario)}
            className="w-full px-2.5 py-2 text-xs font-medium border border-slate-300 rounded-lg bg-white"
          >
            <option value="mixed_shock">Mixed Shocks (Default)</option>
            <option value="idiosyncratic_shock">Idiosyncratic Shocks</option>
            <option value="monsoon_correlated">Monsoon Geo-Correlated</option>
            <option value="upi_outage">UPI Rail Outage (3d)</option>
            <option value="structural_decline">Structural Decline</option>
            <option value="strategic_leakage">Strategic QR Leakage (Adversarial)</option>
          </select>
        </div>

        <div>
          <div className="flex justify-between text-xs font-semibold text-slate-700 mb-2">
            <span className="flex items-center gap-1.5">
              <Sliders className="w-3.5 h-3.5 text-[#0B4F6C]" />
              Shock Drop
            </span>
            <span className="font-mono text-[#0B4F6C]">-{shockDepth}%</span>
          </div>
          <input
            type="range"
            min={40}
            max={80}
            step={5}
            value={shockDepth}
            onChange={(e) => setShockDepth(Number(e.target.value))}
            className="w-full accent-[#0B4F6C]"
          />
          <div className="flex justify-between text-[11px] font-mono text-slate-400 mt-1">
            <span>-40%</span>
            <span>-80%</span>
          </div>
        </div>

        <div>
          <div className="flex justify-between text-xs font-semibold text-slate-700 mb-2">
            <span>Shock Duration</span>
            <span className="font-mono text-[#0B4F6C]">{shockLength} days</span>
          </div>
          <input
            type="range"
            min={3}
            max={14}
            step={1}
            value={shockLength}
            onChange={(e) => setShockLength(Number(e.target.value))}
            className="w-full accent-[#0B4F6C]"
          />
          <div className="flex justify-between text-[11px] font-mono text-slate-400 mt-1">
            <span>3d</span>
            <span>14d</span>
          </div>
        </div>

        <div>
          <div className="flex justify-between text-xs font-semibold text-slate-700 mb-2">
            <span>Geo Correlation</span>
            <span className="font-mono text-[#0B4F6C]">{geoCorrelation}%</span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={geoCorrelation}
            onChange={(e) => setGeoCorrelation(Number(e.target.value))}
            className="w-full accent-[#0B4F6C]"
          />
          <div className="flex justify-between text-[11px] font-mono text-slate-400 mt-1">
            <span>Idiosyncratic</span>
            <span>Citywide</span>
          </div>
        </div>

        <div>
          <div className="flex justify-between text-xs font-semibold text-slate-700 mb-2">
            <span>Cohort Size</span>
            <span className="font-mono text-[#0B4F6C]">{merchantCount}</span>
          </div>
          <input
            type="range"
            min={100}
            max={2000}
            step={100}
            value={merchantCount}
            onChange={(e) => setMerchantCount(Number(e.target.value))}
            className="w-full accent-[#0B4F6C]"
          />
          <div className="flex justify-between text-[11px] font-mono text-slate-400 mt-1">
            <span>100</span>
            <span>2000</span>
          </div>
        </div>

        <div>
          <div className="flex justify-between text-xs font-semibold text-slate-700 mb-2">
            <span>Seed</span>
            <span className="font-mono text-slate-600">#{seed}</span>
          </div>
          <input
            type="number"
            value={seed}
            onChange={(e) => setSeed(Number(e.target.value) || 42)}
            className="w-full px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg"
          />
        </div>
      </div>

      {/* Proof KPI Row + Portfolio Economics */}
      {result && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Contribution Margin / Merchant</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-[#0B4F6C] mt-1">
                ₹{result.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')}
              </div>
              <div className="text-xs text-slate-500 font-mono mt-1">
                {result.summary.confidence_intervals_95
                  ? `95% CI [₹${result.summary.confidence_intervals_95.adaptive_agent_cm_inr[0].toLocaleString('en-IN')}, ₹${result.summary.confidence_intervals_95.adaptive_agent_cm_inr[1].toLocaleString('en-IN')}] · `
                  : ''}
                {result.summary.confidence_intervals_95?.agent_vs_fixed_cm_diff_inr
                  ? `ΔCM [₹${result.summary.confidence_intervals_95.agent_vs_fixed_cm_diff_inr[0].toLocaleString('en-IN')}, ₹${result.summary.confidence_intervals_95.agent_vs_fixed_cm_diff_inr[1].toLocaleString('en-IN')}] · `
                  : ''}
                Fixed ₹{result.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Credit Loss Rate (LGD × EAD)</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {result.summary.adaptive_agent_credit_loss_pct}% vs {result.summary.fixed_credit_loss_pct}%
              </div>
              <div className="text-xs text-slate-500 font-mono mt-1">
                {result.summary.confidence_intervals_95
                  ? `95% CI [${result.summary.confidence_intervals_95.adaptive_agent_loss_pct[0]}%, ${result.summary.confidence_intervals_95.adaptive_agent_loss_pct[1]}%] · `
                  : ''}
                Cure: {result.summary.adaptive_agent_cure_rate_pct}% vs {result.summary.fixed_cure_rate_pct}%
                {result.sweep_metrics
                  ? ` · Sweep fail ${result.sweep_metrics.failure_rate_pct}% (${result.sweep_metrics.drain_failures} drain, ${result.sweep_metrics.cap_hit_days} cap d)`
                  : ''}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Default Rate &amp; Gross NPV (Secondary)</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {result.summary.adaptive_agent_default_rate_pct}% vs {result.summary.fixed_default_rate_pct}%
              </div>
              <div className="text-xs text-slate-500 font-mono mt-1">
                Gross NPV ₹{result.summary.adaptive_agent_lender_npv_inr.toLocaleString('en-IN')} (Fixed ₹{result.summary.fixed_lender_npv_inr.toLocaleString('en-IN')}) · Declined: {result.summary.underwriting_declined_count}, Step-down: {result.summary.underwriting_stepped_down_count}, Fast leak: {result.summary.fast_leakage_triggers} ({result.summary.avg_leakage_detection_lag_days}d)
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Merchant Cost &amp; Info Metrics</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                ₹{result.summary.adaptive_agent_merchant_cost_inr.toLocaleString('en-IN')}
              </div>
              <div className="text-xs text-slate-500 font-mono mt-1">
                All-in APR {result.summary.adaptive_agent_effective_apr_pct}% · Cost share {result.summary.adaptive_agent_cost_of_credit_share_pct}% · P95 Loss {result.summary.p95_correlated_loss_pct}% · Info missed Δ -{result.summary.missed_days_reduction_pct}%
              </div>
            </div>
          </div>

          {/* 4 Charts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
              <h3 className="text-sm font-bold text-slate-900">
                1. Survival Curve — Share of Merchants Staying Current (%)
              </h3>
              <p className="text-xs text-slate-500">
                Unified default rule across all arms · Geo-clustered shock Day 21 (-{result.params.shock_depth_pct}% for {result.params.shock_length_days}d)
              </p>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={result.survival_curve}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="day" tick={{ fontSize: 11, fill: '#64748B' }} label={{ value: 'Day', position: 'insideBottomRight', offset: -4, fontSize: 11 }} />
                    <YAxis domain={[0, 100]} tick={{ fontSize: 11, fill: '#64748B' }} />
                    <Tooltip formatter={(v: any) => [`${v}%`, '']} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Line type="monotone" dataKey="adaptive_agent_current_pct" name="Adaptive + Stress Agent" stroke="#047857" strokeWidth={2.5} dot={false} />
                    <Line type="monotone" dataKey="adaptive_current_pct" name="Adaptive Only" stroke="#0B4F6C" strokeWidth={2} dot={false} />
                    <Line type="monotone" dataKey="fixed_current_pct" name="Fixed Daily Instalment" stroke="#DC2626" strokeWidth={2} strokeDasharray="5 5" dot={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
              <h3 className="text-sm font-bold text-slate-900">
                2. Merchant Working-Capital Days Left After Repayment
              </h3>
              <p className="text-xs text-slate-500">
                Adaptive deductions preserve shop inventory cash buffer during slow weeks
              </p>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={result.working_capital_dist}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="bucket" tick={{ fontSize: 11, fill: '#64748B' }} />
                    <YAxis tick={{ fontSize: 11, fill: '#64748B' }} />
                    <Tooltip />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey="fixed_count" name="Fixed Daily" fill="#CBD5E1" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="adaptive_count" name="Adaptive" fill="#0B4F6C" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
              <h3 className="text-sm font-bold text-slate-900">
                3. Lender Recovery % vs Loss % Across Modes
              </h3>
              <p className="text-xs text-slate-500">
                Precision {result.summary.stress_precision_pct}% · Mean merchant interest cost ₹{result.summary.fixed_merchant_cost_inr.toLocaleString('en-IN')} Fixed vs ₹{result.summary.adaptive_agent_merchant_cost_inr.toLocaleString('en-IN')} Adaptive
              </p>
              <div className="h-60 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={result.lender_loss_comparison}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="mode" tick={{ fontSize: 11, fill: '#64748B' }} />
                    <YAxis domain={[0, 100]} tick={{ fontSize: 11, fill: '#64748B' }} />
                    <Tooltip formatter={(v: any) => [`${v}%`, '']} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey="recovery_pct" name="Principal Recovery %" fill="#047857" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="loss_pct" name="Loss Rate %" fill="#DC2626" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
              <h3 className="text-sm font-bold text-slate-900">
                4. Stress Alert Lead Time (Days Before Would-Be Fixed Default)
              </h3>
              <p className="text-xs text-slate-500">
                Early detection gives merchants a 5-day holiday window before arrears spiral
              </p>
              <div className="h-60 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={result.lead_time_dist}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="days_before" tick={{ fontSize: 11, fill: '#64748B' }} />
                    <YAxis tick={{ fontSize: 11, fill: '#64748B' }} />
                    <Tooltip />
                    <Bar dataKey="alerts" name="Merchants Alerted Early" fill="#D97706" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
