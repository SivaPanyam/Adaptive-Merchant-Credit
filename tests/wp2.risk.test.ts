import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFeatureVector,
  computeModelMonitoring,
  generatePathTrainingCohort,
  loadOrTrainRiskModelArtifact,
  scoreMerchantRisk,
} from '../src/server/riskEngine.ts';
import { store } from '../src/server/store.ts';

async function main() {
  const policy = store.activePolicy;

  // 1. Artifact persistence & deterministic reload
  const artifactPath = path.resolve(process.cwd(), 'models', 'risk_v2.json');
  const buildSamples = () => generatePathTrainingCohort(42, policy, 520);
  const model1 = loadOrTrainRiskModelArtifact(buildSamples);
  assert.ok(fs.existsSync(artifactPath), 'models/risk_v2.json must be written to disk');
  const model2 = loadOrTrainRiskModelArtifact(buildSamples);
  assert.equal(model1.training_data_hash, model2.training_data_hash, 'Reloaded artifact must match training_data_hash');
  assert.equal(model1.schema_hash, model2.schema_hash, 'Reloaded artifact must match schema_hash');
  assert.equal(model1.primary_model, model2.primary_model, 'Reloaded artifact must keep primary_model');

  // 2. Honest model selection & holdout calibration + Venn-Abers coverage/width
  const rep = model1.holdoutReport;
  assert.ok(rep.prevalence_pct > 2 && rep.prevalence_pct < 25, `DPD60 prevalence (${rep.prevalence_pct}%) must be realistic`);
  assert.ok(rep.auc_primary >= 0.72, `Primary AUC (${rep.auc_primary}) must be >= 0.72`);
  assert.ok(rep.calibration_error_ece < 0.08, `Holdout ECE (${rep.calibration_error_ece}) must be < 0.08`);
  assert.ok(
    rep.venn_abers_empirical_coverage_pct >= 80,
    `Venn-Abers empirical coverage (${rep.venn_abers_empirical_coverage_pct}%) must be >= 80%`
  );
  assert.ok(
    rep.venn_abers_median_width <= 0.15,
    `Venn-Abers median width (${rep.venn_abers_median_width}) must be <= 0.15`
  );
  assert.ok(rep.auc_gbdt_ci.ci_low <= rep.auc_gbdt && rep.auc_gbdt <= rep.auc_gbdt_ci.ci_high);
  assert.ok(rep.auc_logistic_ci.ci_low <= rep.auc_logistic_baseline && rep.auc_logistic_baseline <= rep.auc_logistic_ci.ci_high);

  // 3. Strictly adverse reason codes + improvement_tip on declines/caps (Sunita)
  const sunita = store.merchants.get('m_sunita');
  assert.ok(sunita, 'm_sunita must exist');
  const sunitaDec = store.decisions.find((d) => d.merchant_id === 'm_sunita');
  assert.ok(sunitaDec, 'Sunita decision must exist');
  assert.equal(sunitaDec.kind, 'decline', 'Sunita (< 180d history) must be declined');
  const positiveReasons = new Set([
    'strong_cashflow',
    'consistent_trading',
    'loyal_customers',
    'growing_sales',
    'low_refunds',
  ]);
  for (const rc of sunitaDec.reason_codes) {
    assert.ok(!positiveReasons.has(rc), `Decline must not emit positive reason code "${rc}"`);
  }
  assert.ok(
    sunitaDec.improvement_tip && sunitaDec.improvement_tip.length > 20,
    'Declined merchant must receive an actionable improvement_tip'
  );

  // 4. Anti-cheating invariance: archetype never affects risk scoring
  const ramesh = store.merchants.get('m_ramesh')!;
  const rameshSetts = store.settlements.get('m_ramesh') ?? [];
  const f1 = buildFeatureVector(ramesh, rameshSetts, 0, 0);
  const f2 = buildFeatureVector({ ...ramesh, archetype: 'fraud_circular' }, rameshSetts, 0, 0);
  const s1 = scoreMerchantRisk({ merchant: ramesh, features: f1, fraudScore: 0, policy, model: model1 });
  const s2 = scoreMerchantRisk({
    merchant: { ...ramesh, archetype: 'fraud_circular' },
    features: f2,
    fraudScore: 0,
    policy,
    model: model1,
  });
  assert.equal(s1.pd, s2.pd, 'Model must never read merchant.archetype');
  assert.equal(s1.limitCalc.finalLimit, s2.limitCalc.finalLimit, 'Limit must not depend on merchant.archetype');

  // 5. Fairness, Equal-Opportunity TPR, and Proxy R² Release Gate
  const mon = computeModelMonitoring({
    model: model1,
    decisions: store.decisions,
    merchants: store.merchants,
    fairnessAttrs: store.fairnessAttributes,
    policy,
  });
  assert.ok(mon.max_protected_gap_pts <= mon.fairness_threshold_pts, `Max parity gap ${mon.max_protected_gap_pts} > threshold`);
  assert.ok(
    mon.equal_opportunity_gap_pts <= mon.fairness_threshold_pts,
    `Equal-opportunity gap ${mon.equal_opportunity_gap_pts} > threshold`
  );
  assert.equal(mon.proxy_analysis.proxy_leakage_flag, false, 'Proxy R² leakage flag must be false');
  assert.equal(mon.release_gate_passed, true, 'Release gate must pass');

  console.log('wp2.risk.test.ts PASSED:', {
    primary_model: model1.primary_model,
    auc_primary: rep.auc_primary,
    ece: rep.calibration_error_ece,
    va_coverage: rep.venn_abers_empirical_coverage_pct,
    va_width: rep.venn_abers_median_width,
    max_gap: mon.max_protected_gap_pts,
    eq_opp_gap: mon.equal_opportunity_gap_pts,
    proxy_r2: mon.proxy_analysis,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
