import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadDefaultPolicyYaml, parsePolicyYaml } from '../src/server/policyEngine.ts';
import { runCreditBehaviourSimulation } from '../src/server/simulator.ts';
import type { CollectionMode, SimulatorScenario } from '../src/shared/types.ts';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapMeanCi95(values: number[], seed: number, rounds = 200): [number, number] {
  if (values.length === 0) return [0, 0];
  const rng = mulberry32(seed);
  const n = values.length;
  const boot: number[] = [];
  for (let b = 0; b < rounds; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += values[Math.floor(rng() * n)];
    boot.push(sum / n);
  }
  boot.sort((a, b) => a - b);
  return [Math.round(boot[Math.floor(0.025 * boot.length)]), Math.round(boot[Math.floor(0.975 * boot.length)])];
}

interface GridResult {
  apr: number;
  share: number;
  cover_days: number;
  stepdown_bps: number;
  mean_cm_inr: number;
  ci95: [number, number];
  mean_loss_pct: number;
  mean_gross_npv_inr: number;
  mean_effective_apr_pct: number;
  mean_cost_of_credit_share_pct: number;
  mean_p90_cost_share_pct: number;
  mean_buffer_depleted_pct: number;
  positive_ci95: boolean;
  welfare_eligible: boolean;
  welfare_rejection_reasons: string[];
  per_scenario_cm: Record<string, number>;
}

function evaluateTuple(params: {
  policy: ReturnType<typeof parsePolicyYaml>;
  apr: number;
  share: number;
  cover_days: number;
  stepdown_bps: number;
  scenarios: SimulatorScenario[];
  merchantCount: number;
  seeds: number[];
  operating_cost_ratio?: number;
  collection_mode_override?: CollectionMode;
  origination_fee_pct?: number;
  enable_underwriting_trend_gate?: boolean;
  enable_fast_leakage_fallback?: boolean;
  pre_draw_decline_onset_mode?: 'staggered' | 'post_draw_only';
}): GridResult {
  const {
    policy,
    apr,
    share,
    cover_days,
    stepdown_bps,
    scenarios,
    merchantCount,
    seeds,
    operating_cost_ratio,
    collection_mode_override,
    origination_fee_pct,
    enable_underwriting_trend_gate,
    enable_fast_leakage_fallback,
    pre_draw_decline_onset_mode,
  } = params;

  const cms: number[] = [];
  const losses: number[] = [];
  const npvs: number[] = [];
  const effAprs: number[] = [];
  const costShares: number[] = [];
  const p90Shares: number[] = [];
  const bufDepleteds: number[] = [];
  const perScenarioCm: Record<string, number> = {};

  for (let scIdx = 0; scIdx < scenarios.length; scIdx++) {
    const scenario = scenarios[scIdx];
    const scCms: number[] = [];
    for (const seed of seeds) {
      const sim = runCreditBehaviourSimulation(
        {
          shock_depth_pct: 65,
          shock_length_days: 7,
          merchant_count: merchantCount,
          geo_correlation: scenario === 'monsoon_correlated' ? 0.78 : scenario === 'idiosyncratic_shock' ? 0 : 0.35,
          seed: seed + scIdx * 100,
          scenario,
          operating_cost_ratio,
          enable_underwriting_trend_gate,
          enable_fast_leakage_fallback,
          pre_draw_decline_onset_mode,
          pricing_override: {
            apr,
            share,
            cover_days,
            stepdown_bps,
            collection_mode_override,
            origination_fee_pct,
          },
        },
        policy
      );
      const agentArm = sim.unit_economics[2];
      cms.push(sim.summary.adaptive_agent_contribution_margin_inr);
      losses.push(sim.summary.adaptive_agent_credit_loss_pct);
      npvs.push(sim.summary.adaptive_agent_lender_npv_inr);
      effAprs.push(agentArm.effective_all_in_apr_pct);
      costShares.push(agentArm.cost_of_credit_share_pct);
      p90Shares.push(agentArm.p90_cost_of_credit_share_pct);
      bufDepleteds.push(agentArm.merchant_buffer_depleted_pct);
      scCms.push(sim.summary.adaptive_agent_contribution_margin_inr);
    }
    perScenarioCm[scenario] = Math.round(scCms.reduce((a, b) => a + b, 0) / scCms.length);
  }

  const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
  const meanCm = Math.round(avg(cms));
  const meanLoss = Number(avg(losses).toFixed(2));
  const meanNpv = Math.round(avg(npvs));
  const meanEffApr = Number(avg(effAprs).toFixed(2));
  const meanCostShare = Number(avg(costShares).toFixed(2));
  const meanP90CostShare = Number(avg(p90Shares).toFixed(2));
  const meanBufDepleted = Number(avg(bufDepleteds).toFixed(1));
  const ci95 = bootstrapMeanCi95(cms, 991 + Math.round(apr * 1000 + share * 100 + cover_days * 10));

  const w = policy.welfare;
  const rejectionReasons: string[] = [];
  if (apr > w.max_apr_cap) rejectionReasons.push(`APR ${(apr * 100).toFixed(0)}% > cap ${(w.max_apr_cap * 100).toFixed(0)}%`);
  if (share > w.max_repayment_share) rejectionReasons.push(`share ${(share * 100).toFixed(0)}% > cap ${(w.max_repayment_share * 100).toFixed(0)}%`);
  if (meanCostShare > w.max_cost_of_credit_share_pct * 100) {
    rejectionReasons.push(`cost_share ${meanCostShare}% > ${(w.max_cost_of_credit_share_pct * 100).toFixed(1)}%`);
  }
  if (meanBufDepleted > w.max_buffer_depleted_pct) {
    rejectionReasons.push(`buffer_depleted ${meanBufDepleted}% > ${w.max_buffer_depleted_pct}%`);
  }

  return {
    apr,
    share,
    cover_days,
    stepdown_bps,
    mean_cm_inr: meanCm,
    ci95,
    mean_loss_pct: meanLoss,
    mean_gross_npv_inr: meanNpv,
    mean_effective_apr_pct: meanEffApr,
    mean_cost_of_credit_share_pct: meanCostShare,
    mean_p90_cost_share_pct: meanP90CostShare,
    mean_buffer_depleted_pct: meanBufDepleted,
    positive_ci95: ci95[0] > 0,
    welfare_eligible: rejectionReasons.length === 0,
    welfare_rejection_reasons: rejectionReasons,
    per_scenario_cm: perScenarioCm,
  };
}

function computeParetoFrontier(eligible: GridResult[]): GridResult[] {
  const frontier: GridResult[] = [];
  for (const cand of eligible) {
    const dominated = eligible.some(
      (other) =>
        other !== cand &&
        other.mean_cm_inr >= cand.mean_cm_inr &&
        other.mean_cost_of_credit_share_pct <= cand.mean_cost_of_credit_share_pct &&
        other.mean_buffer_depleted_pct <= cand.mean_buffer_depleted_pct &&
        (other.mean_cm_inr > cand.mean_cm_inr ||
          other.mean_cost_of_credit_share_pct < cand.mean_cost_of_credit_share_pct ||
          other.mean_buffer_depleted_pct < cand.mean_buffer_depleted_pct)
    );
    if (!dominated) frontier.push(cand);
  }
  return frontier.sort((a, b) => b.mean_cm_inr - a.mean_cm_inr);
}

function main() {
  const t0 = Date.now();
  const policy = parsePolicyYaml(loadDefaultPolicyYaml());
  const econ = policy.economics;
  const welfare = policy.welfare;

  const nonAdversarial: SimulatorScenario[] = [
    'idiosyncratic_shock',
    'monsoon_correlated',
    'upi_outage',
  ];
  const mixedOnly: SimulatorScenario[] = ['mixed_shock'];

  const aprs = [0.20, 0.22, 0.24, 0.26, 0.28, 0.30];
  const shares = [0.12, 0.15, 0.20, 0.25];
  const coverDaysList = [7, 10, 14];
  const stepdowns = [0, 100, 200];

  const seeds = [1001, 1002, 1003, 1004, 1005];
  const merchantCount = 240;

  // 1. Default policy baseline across all scenarios
  const allScenarios: SimulatorScenario[] = [
    'mixed_shock',
    'idiosyncratic_shock',
    'monsoon_correlated',
    'upi_outage',
    'structural_decline',
    'strategic_leakage',
  ];
  const baselineRows = allScenarios.map((scenario, idx) => {
    const fCms: number[] = [];
    const gCms: number[] = [];
    const fLosses: number[] = [];
    const gLosses: number[] = [];
    const gCostShares: number[] = [];
    const gEffAprs: number[] = [];
    const gDeclined: number[] = [];
    const gLeakLag: number[] = [];
    for (const s of seeds) {
      const sim = runCreditBehaviourSimulation(
        {
          shock_depth_pct: 65,
          shock_length_days: 7,
          merchant_count: merchantCount,
          geo_correlation: scenario === 'monsoon_correlated' ? 0.78 : scenario === 'idiosyncratic_shock' ? 0 : 0.35,
          seed: s + idx * 100,
          scenario,
        },
        policy
      );
      fCms.push(sim.summary.fixed_contribution_margin_inr);
      gCms.push(sim.summary.adaptive_agent_contribution_margin_inr);
      fLosses.push(sim.summary.fixed_credit_loss_pct);
      gLosses.push(sim.summary.adaptive_agent_credit_loss_pct);
      gCostShares.push(sim.summary.adaptive_agent_cost_of_credit_share_pct);
      gEffAprs.push(sim.summary.adaptive_agent_effective_apr_pct);
      gDeclined.push(sim.summary.underwriting_declined_count);
      if (sim.summary.avg_leakage_detection_lag_days > 0) {
        gLeakLag.push(sim.summary.avg_leakage_detection_lag_days);
      }
    }
    const avg = (a: number[]) => (a.length > 0 ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    return {
      scenario,
      fixed_cm: Math.round(avg(fCms)),
      fixed_ci: bootstrapMeanCi95(fCms, 200 + idx),
      agent_cm: Math.round(avg(gCms)),
      agent_ci: bootstrapMeanCi95(gCms, 300 + idx),
      fixed_loss: Number(avg(fLosses).toFixed(2)),
      agent_loss: Number(avg(gLosses).toFixed(2)),
      agent_cost_share: Number(avg(gCostShares).toFixed(2)),
      agent_eff_apr: Number(avg(gEffAprs).toFixed(2)),
      declined_avg: Number(avg(gDeclined).toFixed(1)),
      leak_lag_avg: gLeakLag.length > 0 ? Number(avg(gLeakLag).toFixed(2)) : 0,
    };
  });

  // 2. Welfare-Constrained Grid Search (216 capped tuples)
  const gridResults: GridResult[] = [];
  for (const apr of aprs) {
    for (const share of shares) {
      for (const cover_days of coverDaysList) {
        for (const stepdown_bps of stepdowns) {
          gridResults.push(
            evaluateTuple({
              policy,
              apr,
              share,
              cover_days,
              stepdown_bps,
              scenarios: nonAdversarial,
              merchantCount: 160,
              seeds: [2001, 2002, 2003],
            })
          );
        }
      }
    }
  }

  // Out-of-cap sentinel tuples (explicitly rejected by policy.welfare.max_apr_cap)
  const sentinelResults: GridResult[] = [];
  for (const apr of [0.32, 0.36]) {
    for (const share of [0.15, 0.25]) {
      for (const cover_days of [10, 14]) {
        sentinelResults.push(
          evaluateTuple({
            policy,
            apr,
            share,
            cover_days,
            stepdown_bps: 0,
            scenarios: nonAdversarial,
            merchantCount: 160,
            seeds: [2001, 2002, 2003],
          })
        );
      }
    }
  }

  const eligibleTuples = gridResults
    .filter((r) => r.welfare_eligible)
    .sort((a, b) => b.mean_cm_inr - a.mean_cm_inr);
  const profitableEligible = eligibleTuples.filter((r) => r.positive_ci95);
  const paretoFrontier = computeParetoFrontier(eligibleTuples);

  assert.ok(eligibleTuples.length > 0, 'At least one tuple must satisfy policy.welfare constraints');
  const bestEligible = eligibleTuples[0];
  assert.ok(
    bestEligible.apr <= welfare.max_apr_cap,
    `Best eligible APR (${bestEligible.apr}) exceeded welfare.max_apr_cap (${welfare.max_apr_cap})`
  );

  const bestOnMixed = evaluateTuple({
    policy,
    apr: bestEligible.apr,
    share: bestEligible.share,
    cover_days: bestEligible.cover_days,
    stepdown_bps: bestEligible.stepdown_bps,
    scenarios: mixedOnly,
    merchantCount: 240,
    seeds,
  });

  // 3. A/B Ablation: Gates ON vs Gates OFF + post_draw_only stress test
  const ablationMixedOn = runCreditBehaviourSimulation(
    { shock_depth_pct: 60, shock_length_days: 7, merchant_count: 200, geo_correlation: 0.35, seed: 42, scenario: 'mixed_shock' },
    policy
  );
  const ablationMixedOff = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 60,
      shock_length_days: 7,
      merchant_count: 200,
      geo_correlation: 0.35,
      seed: 42,
      scenario: 'mixed_shock',
      enable_underwriting_trend_gate: false,
      enable_fast_leakage_fallback: false,
    },
    policy
  );
  const ablationMixedPostDrawOnly = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 60,
      shock_length_days: 7,
      merchant_count: 200,
      geo_correlation: 0.35,
      seed: 42,
      scenario: 'mixed_shock',
      pre_draw_decline_onset_mode: 'post_draw_only',
    },
    policy
  );

  // 4. Retained Failure Cases: strategic_leakage & 60% operating cost
  const leakBase = runCreditBehaviourSimulation(
    { shock_depth_pct: 65, shock_length_days: 7, merchant_count: 300, geo_correlation: 0.35, seed: 9101, scenario: 'strategic_leakage' },
    policy
  );
  const leakDeductSource = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 300,
      geo_correlation: 0.35,
      seed: 9101,
      scenario: 'strategic_leakage',
      pricing_override: {
        apr: bestEligible.apr,
        share: bestEligible.share,
        cover_days: bestEligible.cover_days,
        stepdown_bps: bestEligible.stepdown_bps,
        collection_mode_override: 'deduct_at_source',
      },
    },
    policy
  );
  const op60Base = runCreditBehaviourSimulation(
    { shock_depth_pct: 65, shock_length_days: 7, merchant_count: 300, geo_correlation: 0.35, seed: 9202, scenario: 'mixed_shock', operating_cost_ratio: 0.60 },
    policy
  );
  const op60Best = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 300,
      geo_correlation: 0.35,
      seed: 9202,
      scenario: 'mixed_shock',
      operating_cost_ratio: 0.60,
      pricing_override: {
        apr: bestEligible.apr,
        share: bestEligible.share,
        cover_days: bestEligible.cover_days,
        stepdown_bps: bestEligible.stepdown_bps,
      },
    },
    policy
  );

  const elapsedMs = Date.now() - t0;

  const lines: string[] = [
    '# Adaptive Merchant Credit — Welfare-Constrained Unit Economics & Pricing Search Report',
    '',
    `Generated: ${new Date().toISOString()} (${gridResults.length} capped tuples + ${sentinelResults.length} out-of-cap sentinel tuples evaluated across ${nonAdversarial.length} non-adversarial scenarios × 3 seeds × 160 merchants; baseline across ${allScenarios.length} scenarios × 5 seeds × ${merchantCount} merchants; computed in ${elapsedMs} ms)`,
    '',
    '> **Synthetic Data Caveat**: Every figure below is computed by `src/server/simulator.ts` and `scripts/pricing-search.ts` using seeded synthetic cash-flow paths and synthetic NBFC unit-economics assumptions (`config/policy.yaml -> economics` & `welfare`). These are NOT real portfolio results or legal/pricing advice. Confirm all cost-of-funds, fee, and LSP-share inputs with lender finance and compliance (`[CONFIRM]`).',
    '',
    '## 1. Merchant Welfare Constraints (`config/policy.yaml -> welfare`) & Unit-Economics Assumptions',
    '',
    '| Constraint / Assumption | Value | Purpose |',
    '|---|---:|---|',
    `| Contractual APR cap (\`welfare.max_apr_cap\`) | ${(welfare.max_apr_cap * 100).toFixed(0)}% | Hard policy ceiling on all active band APRs & eligible pricing search |`,
    `| Max cost-of-credit share (\`welfare.max_cost_of_credit_share_pct\`) | ${(welfare.max_cost_of_credit_share_pct * 100).toFixed(1)}% | Caps mean total credit cost (interest + fee) as % of merchant net income |`,
    `| Max daily repayment share (\`welfare.max_repayment_share\`) | ${(welfare.max_repayment_share * 100).toFixed(0)}% | Prevents excessive daily collection squeeze |`,
    `| Max buffer depletion rate (\`welfare.max_buffer_depleted_pct\`) | ${welfare.max_buffer_depleted_pct}% | Caps % of funded merchants hitting ₹0 working capital buffer |`,
    `| Cost of funds / LGD / Origination fee | ${(econ.cost_of_funds_annual * 100).toFixed(1)}% / ${(econ.lgd * 100).toFixed(0)}% / ${(econ.origination_fee_pct * 100).toFixed(1)}% | Applied symmetrically across all 3 arms \`[CONFIRM]\` |`,
    `| Collection mode & rail | \`${policy.collection_mode}\` (${policy.collection.rail}) | ${policy.collection.notification_lag_hours}h notice lag, ₹${(policy.collection.max_debit_per_attempt_paise / 100).toLocaleString('en-IN')}/attempt cap \`[CONFIRM]\` |`,
    '',
    '## 2. Default Policy Baseline Across All Scenarios (Band B: APR 24%, Share 15%, Cover 10d, Step-down 200 bps)',
    '',
    '| Scenario | Fixed CM Mean [95% CI] | Adaptive+Agent CM Mean [95% CI] | Fixed Loss % | Adaptive+Agent Loss % | Cost Share % | Effective All-In APR % | Declined / Leak Lag |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];

  for (const r of baselineRows) {
    lines.push(
      `| \`${r.scenario}\` | ₹${r.fixed_cm.toLocaleString('en-IN')} [${r.fixed_ci[0].toLocaleString('en-IN')}, ${r.fixed_ci[1].toLocaleString('en-IN')}] | ₹${r.agent_cm.toLocaleString('en-IN')} [${r.agent_ci[0].toLocaleString('en-IN')}, ${r.agent_ci[1].toLocaleString('en-IN')}] | ${r.fixed_loss}% | ${r.agent_loss}% | ${r.agent_cost_share}% | ${r.agent_eff_apr}% | ${r.declined_avg} / ${r.leak_lag_avg > 0 ? `${r.leak_lag_avg}d` : '—'} |`
    );
  }

  lines.push(
    '',
    '## 3. Welfare-Adjusted Pareto Frontier (`APR <= 30%`, Non-Adversarial Scenarios)',
    '',
    `- Capped grid evaluated: **${gridResults.length}** tuples (\`APR ∈ {20%, 22%, 24%, 26%, 28%, 30%}\`, \`share ∈ {12%, 15%, 20%, 25%}\`, \`cover_days ∈ {7, 10, 14}\`, \`stepdown_bps ∈ {0, 100, 200}\`).`,
    `- Welfare-eligible tuples: **${eligibleTuples.length} / ${gridResults.length}**; profitable eligible (**95% CI > ₹0**): **${profitableEligible.length} / ${eligibleTuples.length}**.`,
    `- Best eligible tuple: **APR ${(bestEligible.apr * 100).toFixed(0)}%, Share ${(bestEligible.share * 100).toFixed(0)}%, Cover ${bestEligible.cover_days}d, Step-down ${bestEligible.stepdown_bps} bps** → Mean CM **₹${bestEligible.mean_cm_inr.toLocaleString('en-IN')}** [95% CI: ₹${bestEligible.ci95[0].toLocaleString('en-IN')}, ₹${bestEligible.ci95[1].toLocaleString('en-IN')}], Effective All-In APR **${bestEligible.mean_effective_apr_pct}%**, Cost-of-Credit Share **${bestEligible.mean_cost_of_credit_share_pct}%**, Buffer Depleted **${bestEligible.mean_buffer_depleted_pct}%**.`,
    `- That same best eligible tuple on \`mixed_shock\` (with \`staggered\` pre-draw trend gate & fast \`< 5d\` leakage fallback): Mean CM **₹${bestOnMixed.mean_cm_inr.toLocaleString('en-IN')}** [95% CI: ₹${bestOnMixed.ci95[0].toLocaleString('en-IN')}, ₹${bestOnMixed.ci95[1].toLocaleString('en-IN')}], Mean Loss **${bestOnMixed.mean_loss_pct}%**.`,
    '',
    '| APR | Share | Cover Days | Step-down (bps) | Mean CM (INR) | 95% Bootstrap CI | Effective APR % | Cost Share % (P90 %) | Buffer Depleted % | Mean Loss % |',
    '|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
  );

  for (const r of paretoFrontier) {
    lines.push(
      `| ${(r.apr * 100).toFixed(0)}% | ${(r.share * 100).toFixed(0)}% | ${r.cover_days}d | ${r.stepdown_bps} | ₹${r.mean_cm_inr.toLocaleString('en-IN')} | [₹${r.ci95[0].toLocaleString('en-IN')}, ₹${r.ci95[1].toLocaleString('en-IN')}] | ${r.mean_effective_apr_pct}% | ${r.mean_cost_of_credit_share_pct}% (${r.mean_p90_cost_share_pct}%) | ${r.mean_buffer_depleted_pct}% | ${r.mean_loss_pct}% |`
    );
  }

  lines.push(
    '',
    '### Out-of-Cap Sentinel Tuples (Blocked by `welfare.max_apr_cap = 30%`)',
    '',
    '| APR | Share | Cover Days | Mean CM (INR) | Effective APR % | Cost Share % | Rejection Reason |',
    '|---:|---:|---:|---:|---:|---:|---|'
  );
  for (const s of sentinelResults) {
    lines.push(
      `| ${(s.apr * 100).toFixed(0)}% | ${(s.share * 100).toFixed(0)}% | ${s.cover_days}d | ₹${s.mean_cm_inr.toLocaleString('en-IN')} | ${s.mean_effective_apr_pct}% | ${s.mean_cost_of_credit_share_pct}% | ${s.welfare_rejection_reasons.join('; ')} |`
    );
  }

  lines.push(
    '',
    '## 4. Gates A/B Ablation & Retained Failure Cases (`mixed_shock`, `post_draw_only`, `strategic_leakage`, `60%` Op-Cost)',
    '',
    '| Variant (`seed=42, n=200, shock=60%` unless noted) | Fixed CM (INR) | Adaptive+Agent CM (INR) | Fixed Loss % | Adaptive+Agent Loss % | Declined | Fast Leak Lag |',
    '|---|---:|---:|---:|---:|---:|---:|',
    `| Gates ON (\`staggered\` pre-draw trend + fast \`<5d\` leakage) | ₹${ablationMixedOn.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${ablationMixedOn.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${ablationMixedOn.summary.fixed_credit_loss_pct}% | ${ablationMixedOn.summary.adaptive_agent_credit_loss_pct}% | ${ablationMixedOn.summary.underwriting_declined_count} | ${ablationMixedOn.summary.avg_leakage_detection_lag_days}d |`,
    `| Gates OFF (ablation) | ₹${ablationMixedOff.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${ablationMixedOff.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${ablationMixedOff.summary.fixed_credit_loss_pct}% | ${ablationMixedOff.summary.adaptive_agent_credit_loss_pct}% | ${ablationMixedOff.summary.underwriting_declined_count} | — |`,
    `| Failure Case: \`post_draw_only\` (decline begins only after draw) | ₹${ablationMixedPostDrawOnly.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${ablationMixedPostDrawOnly.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${ablationMixedPostDrawOnly.summary.fixed_credit_loss_pct}% | ${ablationMixedPostDrawOnly.summary.adaptive_agent_credit_loss_pct}% | ${ablationMixedPostDrawOnly.summary.underwriting_declined_count} | ${ablationMixedPostDrawOnly.summary.avg_leakage_detection_lag_days}d |`,
    `| Failure Case: \`strategic_leakage\` (\`n=300, seed=9101\`, \`${policy.collection_mode}\`) | ₹${leakBase.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${leakBase.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${leakBase.summary.fixed_credit_loss_pct}% | ${leakBase.summary.adaptive_agent_credit_loss_pct}% | ${leakBase.summary.underwriting_declined_count} | ${leakBase.summary.avg_leakage_detection_lag_days}d |`,
    `| \`strategic_leakage\` + \`deduct_at_source\` [CONFIRM: may not be permitted] | ₹${leakDeductSource.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${leakDeductSource.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${leakDeductSource.summary.fixed_credit_loss_pct}% | ${leakDeductSource.summary.adaptive_agent_credit_loss_pct}% | ${leakDeductSource.summary.underwriting_declined_count} | ${leakDeductSource.summary.avg_leakage_detection_lag_days}d |`,
    `| Failure Case: 60% operating-cost ratio (\`mixed_shock, n=300, seed=9202\`) | ₹${op60Base.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${op60Base.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${op60Base.summary.fixed_credit_loss_pct}% | ${op60Base.summary.adaptive_agent_credit_loss_pct}% | ${op60Base.summary.underwriting_declined_count} | ${op60Base.summary.avg_leakage_detection_lag_days}d |`,
    `| 60% operating-cost + best eligible pricing | ₹${op60Best.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${op60Best.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${op60Best.summary.fixed_credit_loss_pct}% | ${op60Best.summary.adaptive_agent_credit_loss_pct}% | ${op60Best.summary.underwriting_declined_count} | ${op60Best.summary.avg_leakage_detection_lag_days}d |`,
    '',
    `**Honest diagnosis**: Under \`post_draw_only\` (when structural decline begins only after funds are disbursed), the pre-draw underwriting trend gate catches \`0\` merchants and Adaptive+Agent CM drops to **₹${ablationMixedPostDrawOnly.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')}** (${ablationMixedPostDrawOnly.summary.adaptive_agent_credit_loss_pct}% loss). Under \`strategic_leakage\` with \`${policy.collection_mode}\`, fast AA detection triggers in **${leakBase.summary.avg_leakage_detection_lag_days} days** (< 5d target), but \`85%\` strategic drain before the 24h-lagged sweep still leaves Adaptive+Agent at **₹${leakBase.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')}** CM vs Fixed **₹${leakBase.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')}**.`,
    ''
  );

  const outPath = path.resolve(process.cwd(), 'docs', 'pricing_report.md');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n'), 'utf-8');
  console.log(
    JSON.stringify(
      {
        generated: outPath,
        tuples_evaluated: gridResults.length,
        sentinel_tuples: sentinelResults.length,
        welfare_eligible_count: eligibleTuples.length,
        profitable_eligible_count: profitableEligible.length,
        pareto_frontier_count: paretoFrontier.length,
        best_eligible: bestEligible,
        best_on_mixed: bestOnMixed,
        elapsed_ms: elapsedMs,
      },
      null,
      2
    )
  );
}

main();
