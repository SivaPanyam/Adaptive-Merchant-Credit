import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadDefaultPolicyYaml, parsePolicyYaml } from '../src/server/policyEngine.ts';
import { runCreditBehaviourSimulation } from '../src/server/simulator.ts';
import { evaluateStressDetectorMetrics } from '../src/server/stressAgent.ts';
import { runAllAcceptanceTests } from '../src/server/acceptanceTests.ts';

async function main() {
  const rawYaml = loadDefaultPolicyYaml();

  // 1. Default policy must parse with a valid required `economics` block
  const policy = parsePolicyYaml(rawYaml);
  assert.ok((policy as any).economics, 'policy.yaml must define a required economics block');
  assert.ok((policy as any).economics.lgd > 0 && (policy as any).economics.lgd <= 1, 'lgd must be in (0, 1]');
  assert.ok((policy as any).economics.cost_of_funds_annual >= 0, 'cost_of_funds_annual must be >= 0');

  // 2. Missing economics block must fail validation
  const withoutEconomics = rawYaml.replace(/\neconomics:[\s\S]*?(?=\n[a-z_]+:|\s*$)/, '');
  assert.throws(
    () => parsePolicyYaml(withoutEconomics),
    'parsePolicyYaml must fail when economics block is missing'
  );

  // 3. Inconsistent economics values must fail validation
  const badLgdYaml = rawYaml.replace(/lgd:\s*[0-9.]+/, 'lgd: 1.5');
  assert.notEqual(badLgdYaml, rawYaml, 'Test setup: policy.yaml must contain lgd field');
  assert.throws(() => parsePolicyYaml(badLgdYaml), 'parsePolicyYaml must reject lgd > 1');

  const badNegCostYaml = rawYaml.replace(/origination_cost_paise:\s*[0-9]+/, 'origination_cost_paise: -100');
  assert.notEqual(badNegCostYaml, rawYaml, 'Test setup: policy.yaml must contain origination_cost_paise');
  assert.throws(() => parsePolicyYaml(badNegCostYaml), 'parsePolicyYaml must reject negative origination cost');

  // 4. Simulator computes full per-arm contribution margin & 95% CIs
  const sim = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 200,
      geo_correlation: 0.35,
      seed: 42,
      scenario: 'mixed_shock',
    },
    policy
  );
  const summary: any = sim.summary;
  assert.equal(typeof summary.fixed_contribution_margin_inr, 'number', 'fixed_contribution_margin_inr missing');
  assert.equal(typeof summary.adaptive_contribution_margin_inr, 'number', 'adaptive_contribution_margin_inr missing');
  assert.equal(
    typeof summary.adaptive_agent_contribution_margin_inr,
    'number',
    'adaptive_agent_contribution_margin_inr missing'
  );
  assert.ok(Array.isArray(summary.confidence_intervals_95?.adaptive_agent_cm_inr), 'adaptive_agent_cm_inr 95% CI missing');
  assert.ok(Array.isArray(summary.confidence_intervals_95?.fixed_cm_inr), 'fixed_cm_inr 95% CI missing');
  assert.ok(Array.isArray((sim as any).unit_economics), 'unit_economics breakdown per arm missing');
  assert.equal((sim as any).unit_economics.length, 3, 'unit_economics must cover all 3 arms');
  for (const arm of (sim as any).unit_economics) {
    const recomputed =
      arm.interest_income_inr +
      arm.fee_income_inr -
      arm.cost_of_funds_inr -
      arm.servicing_cost_inr -
      arm.collection_cost_inr -
      arm.origination_cost_inr -
      arm.platform_fee_share_inr -
      arm.credit_loss_inr;
    assert.ok(
      Math.abs(recomputed - arm.contribution_margin_inr) <= 2,
      `Contribution margin identity mismatch for ${arm.mode}: ${recomputed} vs ${arm.contribution_margin_inr}`
    );
  }

  // 5. Simulator must read apr / share / cover_days from policy (not hardcoded)
  const higherAprPolicy = structuredClone(policy) as any;
  higherAprPolicy.bands.B.apr = 0.34;
  higherAprPolicy.bands.C.apr = 0.36;
  higherAprPolicy.bands.D.apr = 0.38;
  const simHighApr = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 65,
      shock_length_days: 7,
      merchant_count: 200,
      geo_correlation: 0.35,
      seed: 42,
      scenario: 'mixed_shock',
    },
    higherAprPolicy
  );
  assert.notEqual(
    (simHighApr.summary as any).adaptive_agent_contribution_margin_inr,
    summary.adaptive_agent_contribution_margin_inr,
    'Simulator must read APR from policy.bands rather than hardcoding 0.24'
  );

  // 6. Stress detector benchmark must be hard (no label leak, >= 200 series, FA per 1,000 merchant-months + 95% CIs)
  const stressEval: any = evaluateStressDetectorMetrics(9090);
  assert.ok(stressEval.total >= 200, `Expected >= 200 hard stress series, got ${stressEval.total}`);
  assert.equal(
    typeof stressEval.false_alarms_per_1000_merchant_months,
    'number',
    'false_alarms_per_1000_merchant_months missing'
  );
  assert.ok(stressEval.confidence_intervals_95?.precision, 'stressEval precision 95% CI missing');
  assert.ok(stressEval.confidence_intervals_95?.recall, 'stressEval recall 95% CI missing');
  assert.ok(stressEval.confidence_intervals_95?.mean_detection_delay_days, 'stressEval delay 95% CI missing');
  assert.ok(
    stressEval.confidence_intervals_95?.false_alarms_per_1000_merchant_months,
    'stressEval false alarm rate 95% CI missing'
  );
  assert.ok(
    Array.isArray(stressEval.regimes) && stressEval.regimes.length >= 5,
    'Hard stress benchmark must report >= 5 regime slices including gradual/overlapping/festival'
  );

  // 7. SIM-G2 acceptance gate must evaluate contribution margin & loss rate with 95% CIs, not missed days
  const acc = await runAllAcceptanceTests();
  const simG2 = acc.tests.find((t) => t.id === 'SIM-G2');
  assert.ok(simG2, 'SIM-G2 gate must exist');
  assert.ok(
    !/missed days reduced\s*>=\s*30%/i.test(simG2.name),
    `SIM-G2 must not gate on missed days reduction; got "${simG2.name}"`
  );
  assert.ok(
    /contribution margin/i.test(simG2.name) && /loss rate/i.test(simG2.name) && /95%\s*CI/i.test(simG2.details),
    `SIM-G2 must report contribution margin, loss rate, and 95% CIs; got name="${simG2.name}" details="${simG2.details}"`
  );

  // 8. Pricing search report exists and includes synthetic caveat + failure cases
  const pricingReportPath = path.resolve(process.cwd(), 'docs', 'pricing_report.md');
  assert.ok(fs.existsSync(pricingReportPath), 'docs/pricing_report.md must exist');
  const pricingMd = fs.readFileSync(pricingReportPath, 'utf-8');
  assert.ok(/synthetic/i.test(pricingMd), 'pricing_report.md must include synthetic data caveat');
  assert.ok(/strategic_leakage/i.test(pricingMd), 'pricing_report.md must retain strategic_leakage failure case');
  assert.ok(/60%/.test(pricingMd), 'pricing_report.md must retain 60% operating-cost failure case');

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        cm_agent_mixed: summary.adaptive_agent_contribution_margin_inr,
        cm_fixed_mixed: summary.fixed_contribution_margin_inr,
        stress_total: stressEval.total,
        stress_precision: stressEval.precision,
        stress_recall: stressEval.recall,
        stress_fa_per_1000_mm: stressEval.false_alarms_per_1000_merchant_months,
        sim_g2_passed: simG2.passed,
      },
      null,
      2
    )
  );
}

main();
