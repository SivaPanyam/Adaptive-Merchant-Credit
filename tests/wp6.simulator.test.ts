import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadDefaultPolicyYaml, parsePolicyYaml } from '../src/server/policyEngine.ts';
import { runCreditBehaviourSimulation, runMultiSeedBenchmarkAndSensitivity } from '../src/server/simulator.ts';

function main() {
  const policy = parsePolicyYaml(loadDefaultPolicyYaml());

  // 1. Unified default definition + 95% CIs computed cleanly
  const mixed = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 250,
      geo_correlation: 0.35,
      seed: 42,
      scenario: 'mixed_shock',
    },
    policy
  );
  assert.ok(mixed.unified_default_definition.includes('5 consecutive shortfall days'), 'Unified default rule documented');
  const ci = mixed.summary.confidence_intervals_95!;
  assert.ok(ci, '95% confidence intervals must be computed');
  assert.ok(
    ci.adaptive_agent_npv_inr[0] <= mixed.summary.adaptive_agent_lender_npv_inr &&
      mixed.summary.adaptive_agent_lender_npv_inr <= ci.adaptive_agent_npv_inr[1],
    '95% bootstrap CI must bracket Adaptive+Agent NPV mean'
  );
  assert.ok(
    mixed.summary.adaptive_agent_lender_recovery_pct > mixed.summary.fixed_lender_recovery_pct,
    'Under mixed weather/shock portfolio, Adaptive+Agent should beat Fixed on recovery'
  );

  // 2. Honest adversarial failure mode: Strategic Leakage -> Fixed outperforms Adaptive on recovery/NPV!
  const leakage = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 250,
      geo_correlation: 0.35,
      seed: 99,
      scenario: 'strategic_leakage',
    },
    policy
  );
  assert.ok(
    leakage.summary.fixed_lender_npv_inr > leakage.summary.adaptive_agent_lender_npv_inr,
    `Expected Fixed NPV (${leakage.summary.fixed_lender_npv_inr}) > Adaptive+Agent NPV (${leakage.summary.adaptive_agent_lender_npv_inr}) under strategic_leakage`
  );

  // 3. Sensitivity knobs must materially change outcomes
  const lowBuf = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 200,
      geo_correlation: 0.35,
      seed: 42,
      buffer_days: 1.0,
      operating_cost_ratio: 0.84,
    },
    policy
  );
  const highBuf = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 200,
      geo_correlation: 0.35,
      seed: 42,
      buffer_days: 4.5,
      operating_cost_ratio: 0.60,
    },
    policy
  );
  assert.notEqual(
    lowBuf.summary.fixed_default_rate_pct,
    highBuf.summary.fixed_default_rate_pct,
    'Sensitivity sweep parameters (buffer_days, operating_cost_ratio) must affect simulation results'
  );

  // 4. Multi-seed benchmark helper + generated docs/sim_report.md existence
  const bench = runMultiSeedBenchmarkAndSensitivity(policy, 120, 3);
  assert.equal(bench.scenarioResults.length, 6);
  assert.ok(
    bench.scenarioResults.some((r) => !r.adaptive_beats_fixed_on_npv),
    'Multi-seed benchmark must include at least one scenario where Fixed wins (honest failure mode)'
  );
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'docs', 'sim_report.md')), 'docs/sim_report.md must exist');

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        mixed_npv_agent: mixed.summary.adaptive_agent_lender_npv_inr,
        mixed_ci95: ci.adaptive_agent_npv_inr,
        leakage_fixed_npv: leakage.summary.fixed_lender_npv_inr,
        leakage_agent_npv: leakage.summary.adaptive_agent_lender_npv_inr,
      },
      null,
      2
    )
  );
}

main();
