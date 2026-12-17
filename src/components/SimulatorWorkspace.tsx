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
import type { SimulatorResult } from '../shared/types.ts';
import { api } from '../lib/api.ts';

export function SimulatorWorkspace() {
  const [shockDepth, setShockDepth] = useState(65);
  const [shockLength, setShockLength] = useState(7);
  const [merchantCount, setMerchantCount] = useState(200);
  const [seed, setSeed] = useState(42);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SimulatorResult | null>(null);

  const runSim = async (depth = shockDepth, len = shockLength, n = merchantCount, s = seed) => {
    setLoading(true);
    try {
      const res = await api.runSimulation({
        shock_depth_pct: depth,
        shock_length_days: len,
        merchant_count: n,
        seed: s,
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
            Runs identical synthetic merchant sales paths with a local shock week under Fixed Daily Instalments, Adaptive Repayment, and Adaptive + Stress-Watch Agent.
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

      {/* Mandatory Synthetic Data Caveat (Section 15.3) */}
      <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950">
        <strong>Synthetic Data Notice:</strong>{' '}
        {result?.disclaimer ??
          'Results are generated from seeded synthetic merchant cash-flow paths (Section 15) to demonstrate the adaptive repayment mechanism, not real-world lending performance.'}
      </div>

      {/* Parameter Sliders */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 grid grid-cols-1 md:grid-cols-4 gap-5">
        <div>
          <div className="flex justify-between text-xs font-semibold text-slate-700 mb-2">
            <span className="flex items-center gap-1.5">
              <Sliders className="w-3.5 h-3.5 text-[#0B4F6C]" />
              Shock Sales Drop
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
            <span>Synthetic Cohort Size</span>
            <span className="font-mono text-[#0B4F6C]">{merchantCount} merchants</span>
          </div>
          <input
            type="range"
            min={80}
            max={400}
            step={40}
            value={merchantCount}
            onChange={(e) => setMerchantCount(Number(e.target.value))}
            className="w-full accent-[#0B4F6C]"
          />
          <div className="flex justify-between text-[11px] font-mono text-slate-400 mt-1">
            <span>80</span>
            <span>400</span>
          </div>
        </div>

        <div>
          <div className="flex justify-between text-xs font-semibold text-slate-700 mb-2">
            <span>Reproducible Seed</span>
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

      {/* Proof KPI Row */}
      {result && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Missed-Instalment Days Reduction</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1">
                -{result.summary.missed_days_reduction_pct}%
              </div>
              <div className="text-xs text-slate-500 font-mono mt-1">
                {result.summary.fixed_missed_days_avg}d Fixed → {result.summary.adaptive_agent_missed_days_avg}d Adaptive
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Merchants Forced Into Default</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {result.summary.adaptive_agent_default_rate_pct}% vs {result.summary.fixed_default_rate_pct}%
              </div>
              <div className="text-xs text-slate-500 mt-1">
                Adaptive + Agent vs Fixed Daily
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Lender Recovery Rate</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-[#0B4F6C] mt-1">
                {result.summary.adaptive_agent_lender_recovery_pct}%
              </div>
              <div className="text-xs text-slate-500 font-mono mt-1">
                Fixed baseline: {result.summary.fixed_lender_recovery_pct}%
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs text-slate-500">Stress Alert Lead Time</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {result.summary.avg_stress_lead_time_days} days
              </div>
              <div className="text-xs text-slate-500 font-mono mt-1">
                Precision {result.summary.stress_precision_pct}% (Target &ge; 60%)
              </div>
            </div>
          </div>

          {/* 4 Charts from Section 15.3 */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* 1. Survival Curve */}
            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
              <h3 className="text-sm font-bold text-slate-900">
                1. Survival Curve — Share of Merchants Staying Current After Shock Week (%)
              </h3>
              <p className="text-xs text-slate-500">
                Shock begins Day 21 (-{result.params.shock_depth_pct}% sales for {result.params.shock_length_days} days)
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

            {/* 2. Working Capital Days Left Distribution */}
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

            {/* 3. Lender Recovery vs Loss Comparison */}
            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
              <h3 className="text-sm font-bold text-slate-900">
                3. Lender Recovery % vs Loss % Across Modes
              </h3>
              <p className="text-xs text-slate-500">
                Avoiding forced shock defaults raises lender principal recovery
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

            {/* 4. Stress Alert Lead Time */}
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
