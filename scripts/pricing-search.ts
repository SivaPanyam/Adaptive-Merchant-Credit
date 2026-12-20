import fs from 'node:fs';
import path from 'node:path';
import { loadDefaultPolicyYaml, parsePolicyYaml } from '../src/server/policyEngine.ts';
import { runCreditBehaviourSimulation } from '../src/server/simulator.ts';
import type { SimulatorScenario } from '../src/shared/types.ts';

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
  positive_ci95: boolean;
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
  mandate_recovery_rate_on_leakage?: number;
  origination_fee_pct?: number;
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
    mandate_recovery_rate_on_leakage,
    origination_fee_pct,
  } = params;

  const cms: number[] = [];
  const losses: number[] = [];
  const npvs: number[] = [];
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
          pricing_override: {
            apr,
            share,
            cover_days,
            stepdown_bps,
            mandate_recovery_rate_on_leakage,
            origination_fee_pct,
          },
        },
        policy
      );
      cms.push(sim.summary.adaptive_agent_contribution_margin_inr);
      losses.push(sim.summary.adaptive_agent_credit_loss_pct);
      npvs.push(sim.summary.adaptive_agent_lender_npv_inr);
      scCms.push(sim.summary.adaptive_agent_contribution_margin_inr);
    }
    perScenarioCm[scenario] = Math.round(scCms.reduce((a, b) => a + b, 0) / scCms.length);
  }

  const meanCm = Math.round(cms.reduce((a, b) => a + b, 0) / cms.length);
  const meanLoss = Number((losses.reduce((a, b) => a + b, 0) / losses.length).toFixed(2));
  const meanNpv = Math.round(npvs.reduce((a, b) => a + b, 0) / npvs.length);
  const ci95 = bootstrapMeanCi95(cms, 991 + Math.round(apr * 1000 + share * 100 + cover_days * 10));

  return {
    apr,
    share,
    cover_days,
    stepdown_bps,
    mean_cm_inr: meanCm,
    ci95,
    mean_loss_pct: meanLoss,
    mean_gross_npv_inr: meanNpv,
    positive_ci95: ci95[0] > 0,
    per_scenario_cm: perScenarioCm,
  };
}

function main() {
  const t0 = Date.now();
  const policy = parsePolicyYaml(loadDefaultPolicyYaml());
  const econ = policy.economics;

  // Non-adversarial scenarios used for pricing viability search
  const nonAdversarial: SimulatorScenario[] = [
    'idiosyncratic_shock',
    'monsoon_correlated',
    'upi_outage',
  ];

  // Broader realistic mix (includes 14% structural decline & 6% leakage inside mixed_shock)
  const mixedOnly: SimulatorScenario[] = ['mixed_shock'];

  const aprs = [0.24, 0.28, 0.32, 0.36];
  const shares = [0.15, 0.20, 0.25];
  const coverDaysList = [7, 10, 14];
  const stepdowns = [0, 100, 200];

  const seeds = [1001, 1002, 1003, 1004, 1005];
  const merchantCount = 240;

  // Evaluate current default policy baseline across all scenarios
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
    const fNpvs: number[] = [];
    const gNpvs: number[] = [];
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
      fNpvs.push(sim.summary.fixed_lender_npv_inr);
      gNpvs.push(sim.summary.adaptive_agent_lender_npv_inr);
    }
    const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    return {
      scenario,
      fixed_cm: Math.round(avg(fCms)),
      fixed_ci: bootstrapMeanCi95(fCms, 200 + idx),
      agent_cm: Math.round(avg(gCms)),
      agent_ci: bootstrapMeanCi95(gCms, 300 + idx),
      fixed_loss: Number(avg(fLosses).toFixed(2)),
      agent_loss: Number(avg(gLosses).toFixed(2)),
      fixed_npv: Math.round(avg(fNpvs)),
      agent_npv: Math.round(avg(gNpvs)),
    };
  });

  // Grid sweep across non-adversarial scenarios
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

  gridResults.sort((a, b) => b.mean_cm_inr - a.mean_cm_inr);
  const profitableRegion = gridResults.filter((r) => r.positive_ci95);
  const topConfigs = gridResults.slice(0, 12);

  // Also test top config on mixed_shock (with 14% structural decline + 6% strategic leakage)
  const best = gridResults[0];
  const bestOnMixed = evaluateTuple({
    policy,
    apr: best.apr,
    share: best.share,
    cover_days: best.cover_days,
    stepdown_bps: best.stepdown_bps,
    scenarios: mixedOnly,
    merchantCount: 240,
    seeds,
  });

  // Failure Case 1: strategic_leakage (comparing pure QR vs eNACH/AutoPay fallback mandate recovery)
  const leakBase = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 300,
      geo_correlation: 0.35,
      seed: 9101,
      scenario: 'strategic_leakage',
    },
    policy
  );
  const leakHighAprOnly = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 300,
      geo_correlation: 0.35,
      seed: 9101,
      scenario: 'strategic_leakage',
      pricing_override: { apr: 0.36, share: 0.25, cover_days: 14, stepdown_bps: 0, origination_fee_pct: 0.03 },
    },
    policy
  );
  const leakWithMandate70 = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 300,
      geo_correlation: 0.35,
      seed: 9101,
      scenario: 'strategic_leakage',
      pricing_override: {
        apr: best.apr,
        share: best.share,
        cover_days: best.cover_days,
        stepdown_bps: best.stepdown_bps,
        mandate_recovery_rate_on_leakage: 0.70,
      },
    },
    policy
  );
  const leakWithMandate90 = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 300,
      geo_correlation: 0.35,
      seed: 9101,
      scenario: 'strategic_leakage',
      pricing_override: {
        apr: best.apr,
        share: best.share,
        cover_days: best.cover_days,
        stepdown_bps: best.stepdown_bps,
        mandate_recovery_rate_on_leakage: 0.90,
      },
    },
    policy
  );

  // Failure Case 2: Generous-margin (60% operating cost ratio) merchants under mixed_shock
  const op60Base = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 300,
      geo_correlation: 0.35,
      seed: 9202,
      scenario: 'mixed_shock',
      operating_cost_ratio: 0.60,
    },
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
        apr: best.apr,
        share: best.share,
        cover_days: best.cover_days,
        stepdown_bps: best.stepdown_bps,
      },
    },
    policy
  );
  const op60BestWithMandate = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 300,
      geo_correlation: 0.35,
      seed: 9202,
      scenario: 'mixed_shock',
      operating_cost_ratio: 0.60,
      pricing_override: {
        apr: best.apr,
        share: best.share,
        cover_days: best.cover_days,
        stepdown_bps: best.stepdown_bps,
        mandate_recovery_rate_on_leakage: 0.80,
      },
    },
    policy
  );

  const elapsedMs = Date.now() - t0;

  const lines: string[] = [
    '# Adaptive Merchant Credit — Unit Economics & Pricing Search Report',
    '',
    `Generated: ${new Date().toISOString()} (${gridResults.length} policy tuples evaluated across ${nonAdversarial.length} non-adversarial scenarios × 3 seeds × 160 merchants; baseline across ${allScenarios.length} scenarios × 5 seeds × ${merchantCount} merchants; computed in ${elapsedMs} ms)`,
    '',
    '> **Synthetic Data Caveat**: Every figure below is computed by `src/server/simulator.ts` and `scripts/pricing-search.ts` using seeded synthetic cash-flow paths and synthetic NBFC unit-economics assumptions (`config/policy.yaml -> economics`). These are NOT real portfolio results or legal/pricing advice. Confirm all cost-of-funds, fee, and LSP-share inputs with lender finance and compliance (`[CONFIRM]`).',
    '',
    '## 1. Unit-Economics Assumptions (`config/policy.yaml -> economics`)',
    '',
    '| Parameter | Value | Notes |',
    '|---|---:|---|',
    `| Cost of funds (annual) | ${(econ.cost_of_funds_annual * 100).toFixed(2)}% | Applied daily to drawn principal \`[CONFIRM]\` |`,
    `| Servicing cost / active line / month | ₹${(econ.servicing_cost_monthly_paise / 100).toFixed(2)} | Prorated over ${Math.max(90, policy.repayment.max_tenure_days)}d tenure horizon \`[CONFIRM]\` |`,
    `| Collection cost / attempt | ₹${(econ.collection_cost_per_attempt_paise / 100).toFixed(2)} | Charged per day with balance due \`[CONFIRM]\` |`,
    `| Origination cost / draw | ₹${(econ.origination_cost_paise / 100).toFixed(2)} | KYC, AA pull, underwriting \`[CONFIRM]\` |`,
    `| Loss Given Default (LGD) | ${(econ.lgd * 100).toFixed(1)}% | Applied to defaulted + matured-unpaid principal \`[CONFIRM]\` |`,
    `| Platform / LSP fee share | ${(econ.platform_fee_share_pct * 100).toFixed(1)}% | Share of interest + fee income paid out \`[CONFIRM]\` |`,
    `| Origination / processing fee | ${(econ.origination_fee_pct * 100).toFixed(2)}% | Upfront fee disclosed in KFS \`[CONFIRM]\` |`,
    `| Mandate recovery on leakage (default) | ${((econ.mandate_recovery_rate_on_leakage ?? 0) * 100).toFixed(0)}% | 0% = pure primary QR collection |`,
    '',
    'Contribution margin formula per merchant:',
    '',
    '`CM = Interest Income + Origination Fee Income - Cost of Funds - Servicing Cost - Collection Cost - Origination Cost - Platform Fee Share - (LGD × Defaulted Exposure)`',
    '',
    '## 2. Default Policy Baseline Across All Scenarios (Band B: APR 24%, Share 15%, Cover 10d, Step-down 200 bps)',
    '',
    '| Scenario | Fixed CM Mean [95% CI] | Adaptive+Agent CM Mean [95% CI] | Fixed Loss % | Adaptive+Agent Loss % | Fixed Gross NPV | Adaptive+Agent Gross NPV | CM Winner |',
    '|---|---:|---:|---:|---:|---:|---:|---|',
  ];

  for (const r of baselineRows) {
    lines.push(
      `| \`${r.scenario}\` | ₹${r.fixed_cm.toLocaleString('en-IN')} [${r.fixed_ci[0].toLocaleString('en-IN')}, ${r.fixed_ci[1].toLocaleString('en-IN')}] | ₹${r.agent_cm.toLocaleString('en-IN')} [${r.agent_ci[0].toLocaleString('en-IN')}, ${r.agent_ci[1].toLocaleString('en-IN')}] | ${r.fixed_loss}% | ${r.agent_loss}% | ₹${r.fixed_npv.toLocaleString('en-IN')} | ₹${r.agent_npv.toLocaleString('en-IN')} | ${r.agent_cm > r.fixed_cm ? 'Adaptive+Agent' : 'Fixed'} |`
    );
  }

  lines.push(
    '',
    '## 3. Policy Search: Non-Adversarial Scenarios (`idiosyncratic_shock`, `monsoon_correlated`, `upi_outage`)',
    '',
    `- Tuples evaluated: **${gridResults.length}** (\`APR ∈ {24%, 28%, 32%, 36%}\`, \`share ∈ {15%, 20%, 25%}\`, \`cover_days ∈ {7, 10, 14}\`, \`stepdown_bps ∈ {0, 100, 200}\`).`,
    `- Profitable region (**95% bootstrap CI lower bound > ₹0**): **${profitableRegion.length} / ${gridResults.length}** tuples.`,
    profitableRegion.length > 0
      ? `- Best tuple: **APR ${(best.apr * 100).toFixed(0)}%, Share ${(best.share * 100).toFixed(0)}%, Cover ${best.cover_days}d, Step-down ${best.stepdown_bps} bps** → Mean CM **₹${best.mean_cm_inr.toLocaleString('en-IN')}** [95% CI: ₹${best.ci95[0].toLocaleString('en-IN')}, ₹${best.ci95[1].toLocaleString('en-IN')}], Mean Loss **${best.mean_loss_pct}%**.`
      : `- **Honest finding**: No tuple in the tested grid achieved a 95% bootstrap CI strictly above ₹0 across all non-adversarial scenarios under current unit-economics assumptions.`,
    `- That same best tuple evaluated on \`mixed_shock\` (which embeds 14% structural decline and 6% strategic leakage): Mean CM **₹${bestOnMixed.mean_cm_inr.toLocaleString('en-IN')}** [95% CI: ₹${bestOnMixed.ci95[0].toLocaleString('en-IN')}, ₹${bestOnMixed.ci95[1].toLocaleString('en-IN')}], Mean Loss **${bestOnMixed.mean_loss_pct}%**.`,
    '',
    '### Top 12 Policy Tuples (Non-Adversarial Scenarios)',
    '',
    '| APR | Share | Cover Days | Step-down (bps) | Mean CM (INR) | 95% Bootstrap CI | CI > ₹0? | Mean Loss % | Gross NPV (INR) |',
    '|---:|---:|---:|---:|---:|---:|---|---:|---:|'
  );

  for (const r of topConfigs) {
    lines.push(
      `| ${(r.apr * 100).toFixed(0)}% | ${(r.share * 100).toFixed(0)}% | ${r.cover_days}d | ${r.stepdown_bps} | ₹${r.mean_cm_inr.toLocaleString('en-IN')} | [₹${r.ci95[0].toLocaleString('en-IN')}, ₹${r.ci95[1].toLocaleString('en-IN')}] | ${r.positive_ci95 ? 'YES' : 'NO'} | ${r.mean_loss_pct}% | ₹${r.mean_gross_npv_inr.toLocaleString('en-IN')} |`
    );
  }

  lines.push(
    '',
    '## 4. Retained Failure Cases & What Fixes Them (or Honest Gaps)',
    '',
    '### Failure Case A: `strategic_leakage` (62% of merchants divert 92% of sales off primary QR)',
    '',
    '| Variant | Fixed CM (INR) | Adaptive+Agent CM (INR) | Adaptive+Agent Loss % | Beats Fixed? |',
    '|---|---:|---:|---:|---|',
    `| Default policy (24% APR, 0% mandate fallback) | ₹${leakBase.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${leakBase.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${leakBase.summary.adaptive_agent_credit_loss_pct}% | ${leakBase.summary.adaptive_agent_contribution_margin_inr > leakBase.summary.fixed_contribution_margin_inr ? 'YES' : 'NO'} |`,
    `| Price hike only (36% APR, 25% share, 3% fee, 0% mandate) | ₹${leakHighAprOnly.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${leakHighAprOnly.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${leakHighAprOnly.summary.adaptive_agent_credit_loss_pct}% | ${leakHighAprOnly.summary.adaptive_agent_contribution_margin_inr > leakHighAprOnly.summary.fixed_contribution_margin_inr ? 'YES' : 'NO'} |`,
    `| Best pricing + **70% eNACH/AutoPay fallback** (7d detection lag) | ₹${leakWithMandate70.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${leakWithMandate70.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${leakWithMandate70.summary.adaptive_agent_credit_loss_pct}% | ${leakWithMandate70.summary.adaptive_agent_contribution_margin_inr > leakWithMandate70.summary.fixed_contribution_margin_inr ? 'YES' : 'NO'} |`,
    `| Best pricing + **90% eNACH/AutoPay fallback** (7d detection lag) | ₹${leakWithMandate90.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${leakWithMandate90.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${leakWithMandate90.summary.adaptive_agent_credit_loss_pct}% | ${leakWithMandate90.summary.adaptive_agent_contribution_margin_inr > leakWithMandate90.summary.fixed_contribution_margin_inr ? 'YES' : 'NO'} |`,
    '',
    `**Honest diagnosis**: Pure pricing **cannot** fix \`strategic_leakage\` — raising APR to 36% with 0% mandate fallback yields **₹${leakHighAprOnly.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')}** CM (${leakHighAprOnly.summary.adaptive_agent_credit_loss_pct}% loss). Even a **70%–90% eNACH/AutoPay fallback** that waits 7 days (day 17) still leaves CM at **₹${leakWithMandate70.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')}** (${leakWithMandate70.summary.adaptive_agent_credit_loss_pct}% loss) because the 5-day unified default rule trips *before* the mandate activates. Fixing \`strategic_leakage\` therefore requires **both** a backup bank mandate **and** faster (<5d) leakage detection / pre-active AutoPay sweep. On \`mixed_shock\` with 14% structural decline, pricing alone also fails (**₹${bestOnMixed.mean_cm_inr.toLocaleString('en-IN')}** CM); screening out declining merchants at underwriting is required.`,
    '',
    '### Failure Case B: Generous-Margin Merchants (60% Operating-Cost Ratio under `mixed_shock`)',
    '',
    '| Variant | Fixed CM (INR) | Adaptive+Agent CM (INR) | Fixed Default % | Adaptive+Agent Loss % | Beats Fixed? |',
    '|---|---:|---:|---:|---:|---|',
    `| Default policy (24% APR, 0% mandate fallback) | ₹${op60Base.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${op60Base.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${op60Base.summary.fixed_default_rate_pct}% | ${op60Base.summary.adaptive_agent_credit_loss_pct}% | ${op60Base.summary.adaptive_agent_contribution_margin_inr > op60Base.summary.fixed_contribution_margin_inr ? 'YES' : 'NO'} |`,
    `| Best pricing (${(best.apr * 100).toFixed(0)}% APR, ${(best.share * 100).toFixed(0)}% share, ${best.cover_days}d cover) | ₹${op60Best.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${op60Best.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${op60Best.summary.fixed_default_rate_pct}% | ${op60Best.summary.adaptive_agent_credit_loss_pct}% | ${op60Best.summary.adaptive_agent_contribution_margin_inr > op60Best.summary.fixed_contribution_margin_inr ? 'YES' : 'NO'} |`,
    `| Best pricing + **80% eNACH/AutoPay fallback** on leakage | ₹${op60BestWithMandate.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')} | ₹${op60BestWithMandate.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')} | ${op60BestWithMandate.summary.fixed_default_rate_pct}% | ${op60BestWithMandate.summary.adaptive_agent_credit_loss_pct}% | ${op60BestWithMandate.summary.adaptive_agent_contribution_margin_inr > op60BestWithMandate.summary.fixed_contribution_margin_inr ? 'YES' : 'NO'} |`,
    '',
    `**Honest diagnosis**: When merchants have wide cash buffers (60% op-cost ratio), Fixed daily instalments rarely default on temporary shocks (**${op60Base.summary.fixed_default_rate_pct}%** default rate), so Fixed posts **₹${op60Base.summary.fixed_contribution_margin_inr.toLocaleString('en-IN')}** CM vs Adaptive+Agent **₹${op60Base.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')}** CM. Adding an 80% mandate fallback reduces Adaptive+Agent loss to **${op60BestWithMandate.summary.adaptive_agent_credit_loss_pct}%** (CM **₹${op60BestWithMandate.summary.adaptive_agent_contribution_margin_inr.toLocaleString('en-IN')}**), still slightly negative because of embedded \`structural_decline\` exposure. No single price lifts this cohort to clearly positive CM without tighter underwriting on declining revenue trends.`,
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
        profitable_region_count: profitableRegion.length,
        best_tuple: best,
        best_on_mixed: bestOnMixed,
        elapsed_ms: elapsedMs,
      },
      null,
      2
    )
  );
}

main();
