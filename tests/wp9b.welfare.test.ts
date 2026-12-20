import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeSettlementLeakage,
  detectFastLeakageFromDailyNets,
  evaluateLeakageDetectionLatency,
} from '../src/server/leakageDetector.ts';
import {
  computeLimitFormula,
  evaluateRevenueTrendFromDailyNets,
  evaluateRevenueTrendGate,
  loadDefaultPolicyYaml,
  parsePolicyYaml,
  PolicySchemaError,
} from '../src/server/policyEngine.ts';
import {
  buildFeatureVector,
  generatePathTrainingCohort,
  loadOrTrainRiskModelArtifact,
  scoreMerchantRisk,
} from '../src/server/riskEngine.ts';
import { runCreditBehaviourSimulation } from '../src/server/simulator.ts';
import { REASON_CODES } from '../src/shared/i18n.ts';
import type { ClosedDayRecord, Merchant, SettlementDaily } from '../src/shared/types.ts';

function makeSettlementSeries(nets: number[], startDate = '2026-09-01', merchantId = 'm_trend_test'): SettlementDaily[] {
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  return nets.map((net, i) => {
    const date = new Date(startMs + i * 86_400_000).toISOString().slice(0, 10);
    return {
      id: `${merchantId}_${date}`,
      merchant_id: merchantId,
      date,
      gross_collections: Math.round(net * 1.02),
      refunds: 0,
      chargebacks: 0,
      fees: Math.round(net * 0.004),
      net_settlement: net,
      txn_count: net > 0 ? 25 : 0,
      unique_payers: net > 0 ? 18 : 0,
      repeat_payer_ratio: 0.55,
      top1_payer_share: 0.08,
      top5_hhi: 0.16,
      uniform_ticket_score: 0.2,
      device_heartbeat_ok: true,
    };
  });
}

async function main() {
  const rawYaml = loadDefaultPolicyYaml();

  // =========================================================================
  // 1. Policy v4 validation: welfare + underwriting + APR cap
  // =========================================================================
  const policy = parsePolicyYaml(rawYaml) as any;
  assert.equal(policy.schema_version, 4, 'Default config/policy.yaml must have schema_version: 4');
  assert.ok(policy.welfare, 'Default policy must include welfare block');
  assert.ok(policy.underwriting, 'Default policy must include underwriting block');
  assert.equal(policy.welfare.max_apr_cap, 0.30, 'welfare.max_apr_cap must be 0.30');
  assert.ok(
    policy.bands.D.apr <= policy.welfare.max_apr_cap,
    `bands.D.apr (${policy.bands.D.apr}) must be <= welfare.max_apr_cap (${policy.welfare.max_apr_cap})`
  );

  // Rejects missing welfare
  const withoutWelfare = rawYaml.replace(/\r?\nwelfare:[\s\S]*?(?=\r?\n[a-z_]+:|\s*$)/, '');
  assert.notEqual(withoutWelfare, rawYaml);
  assert.throws(
    () => parsePolicyYaml(withoutWelfare),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'Missing welfare block must fail validation'
  );

  // Rejects missing underwriting
  const withoutUnderwriting = rawYaml.replace(/\r?\nunderwriting:[\s\S]*?(?=\r?\n[a-z_]+:|\s*$)/, '');
  assert.notEqual(withoutUnderwriting, rawYaml);
  assert.throws(
    () => parsePolicyYaml(withoutUnderwriting),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'Missing underwriting block must fail validation'
  );

  // Rejects bands.D.apr > welfare.max_apr_cap
  const badBandDApr = rawYaml.replace(/(D:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+apr:\s*)[0-9.]+/, '$10.31');
  assert.notEqual(badBandDApr, rawYaml);
  assert.throws(
    () => parsePolicyYaml(badBandDApr),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'bands.D.apr > welfare.max_apr_cap must be rejected'
  );

  // Rejects bands.D.share > welfare.max_repayment_share
  const badBandDShare = rawYaml.replace(/(D:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+share:\s*)[0-9.]+/, '$10.28');
  assert.notEqual(badBandDShare, rawYaml);
  assert.throws(
    () => parsePolicyYaml(badBandDShare),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'bands.D.share > welfare.max_repayment_share must be rejected'
  );

  // Rejects welfare.max_apr_cap < economics.cost_of_funds_annual
  const badAprCapBelowCof = rawYaml
    .replace(/(max_apr_cap:\s*)[0-9.]+/, '$10.08')
    .replace(/(apr:\s*)[0-9.]+/g, (m, p1) => (m.includes('0.0') ? m : `${p1}0.08`));
  assert.throws(
    () => parsePolicyYaml(badAprCapBelowCof),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'welfare.max_apr_cap < economics.cost_of_funds_annual must be rejected'
  );

  // Rejects underwriting.trend_decline_pct >= underwriting.trend_stepdown_pct
  const badTrendOrdering = rawYaml
    .replace(/(trend_decline_pct:\s*)-?[0-9.]+/, '$1-0.08')
    .replace(/(trend_stepdown_pct:\s*)-?[0-9.]+/, '$1-0.12');
  assert.throws(
    () => parsePolicyYaml(badTrendOrdering),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'underwriting.trend_decline_pct >= underwriting.trend_stepdown_pct must be rejected'
  );

  // Rejects unknown keys under welfare / underwriting (.strict())
  const unknownWelfareKey = rawYaml.replace(
    /(welfare:\s*\r?\n)/,
    '$1  bogus_welfare_key: 123\n'
  );
  assert.throws(
    () => parsePolicyYaml(unknownWelfareKey),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'Unknown key under welfare must be rejected'
  );

  const unknownUnderwritingKey = rawYaml.replace(
    /(underwriting:\s*\r?\n)/,
    '$1  bogus_underwriting_key: true\n'
  );
  assert.throws(
    () => parsePolicyYaml(unknownUnderwritingKey),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'Unknown key under underwriting must be rejected'
  );

  // =========================================================================
  // 2. Revenue-trend underwriting gate (observable, non-leaking)
  // =========================================================================
  const baseDaily = 500_000; // ₹5,000/day
  const healthyVolatileNets = Array.from({ length: 90 }, (_, d) =>
    Math.round(baseDaily * (1 + ((d % 5) - 2) * 0.12))
  );
  const healthyGate = evaluateRevenueTrendFromDailyNets(healthyVolatileNets, policy.underwriting);
  assert.equal(healthyGate.action, 'pass', 'Flat/volatile healthy series must pass trend gate');

  // Recovered 7d rain shock inside last 30d -> NOT 'decline'
  const recoveredShockNets = Array.from({ length: 90 }, (_, d) =>
    d >= 64 && d <= 70 ? Math.round(baseDaily * 0.35) : baseDaily
  );
  const shockGate = evaluateRevenueTrendFromDailyNets(recoveredShockNets, policy.underwriting);
  assert.notEqual(shockGate.action, 'decline', 'Recovered 7d rain shock inside last 30d must NOT decline');

  // Planned closure inside closedDays -> 'pass'
  const closureNets = Array.from({ length: 90 }, (_, d) => (d >= 75 && d <= 84 ? 0 : baseDaily));
  const closureSeries = makeSettlementSeries(closureNets, '2026-09-01', 'm_closure_uw');
  const closedDays: ClosedDayRecord[] = [
    {
      id: 'cld_uw_1',
      merchant_id: 'm_closure_uw',
      start_date: closureSeries[75].date,
      end_date: closureSeries[84].date,
      reason: 'Festival closure',
      source: 'merchant',
      created_at: '2026-11-15T00:00:00Z',
    },
  ];
  const closureGate = evaluateRevenueTrendGate({
    merchantId: 'm_closure_uw',
    asOfDate: closureSeries[closureSeries.length - 1].date,
    settlements: closureSeries,
    closedDays,
    policy,
  });
  assert.equal(closureGate.action, 'pass', 'Planned closure inside closedDays must pass trend gate');

  // Sustained -0.85%/day decline starting 50–70d prior -> 'decline' with declining_revenue_trend & non-positive codes
  const declineNets = Array.from({ length: 90 }, (_, d) => {
    const declineDays = d >= 30 ? d - 30 : -1; // 60d prior
    const factor = declineDays >= 0 ? Math.max(0.32, 1 - declineDays * 0.0085) : 1.0;
    return Math.round(baseDaily * factor);
  });
  const declineGate = evaluateRevenueTrendFromDailyNets(declineNets, policy.underwriting);
  assert.equal(declineGate.action, 'decline', 'Sustained -0.85%/day decline starting 60d prior must trigger decline');

  const declineSeries = makeSettlementSeries(declineNets, '2026-07-01', 'm_declining_uw');
  // Pad earlier 90 healthy days so tenure >= 180d and min_history_days passes
  const paddedDeclineSeries = makeSettlementSeries(
    [...Array.from({ length: 100 }, () => baseDaily), ...declineNets],
    '2026-05-01',
    'm_declining_uw'
  );
  const ramesh: Merchant = {
    id: 'm_ramesh_fixture',
    merchant_ref: 'MRC-1001',
    name_masked: 'Ramesh K.',
    shop_name: 'Ramesh Chai & Snacks',
    archetype: 'stable_kirana',
    business_type: 'Tea Stall & Kirana',
    city: 'Jaipur',
    city_tier: 2,
    state: 'Rajasthan',
    timezone: 'Asia/Kolkata',
    language_pref: 'hi',
    onboarded_at: '2025-12-01',
    kyc_status: 'verified_mock',
    status: 'active',
    completed_draw_cycles: 3,
    own_bank_account_masked: 'SBIN••••4821',
  };
  const riskModel = loadOrTrainRiskModelArtifact(() => generatePathTrainingCohort(42, policy, 520));
  const decMerchant: Merchant = { ...ramesh, id: 'm_declining_uw', archetype: 'stable_kirana' };
  const decFeatures = buildFeatureVector(decMerchant, paddedDeclineSeries, 0, 0);
  const decTrendGate = evaluateRevenueTrendGate({
    merchantId: 'm_declining_uw',
    asOfDate: paddedDeclineSeries[paddedDeclineSeries.length - 1].date,
    settlements: paddedDeclineSeries,
    closedDays: [],
    policy,
  });
  const decScore = scoreMerchantRisk({
    merchant: decMerchant,
    features: decFeatures,
    fraudScore: 0,
    policy,
    model: riskModel,
    trendGate: decTrendGate,
  } as any);
  assert.equal(decScore.limitCalc.eligible, false, 'Declining revenue trend must render merchant ineligible');
  assert.equal(decScore.limitCalc.declineReason, 'declining_revenue_trend');
  assert.ok(
    decScore.reasonCodes.includes('declining_revenue_trend' as any),
    'Decline must emit reason_code declining_revenue_trend'
  );
  assert.ok(REASON_CODES['declining_revenue_trend' as keyof typeof REASON_CODES]?.en?.text);
  assert.ok(REASON_CODES['declining_revenue_trend' as keyof typeof REASON_CODES]?.hi?.text);
  assert.ok(REASON_CODES['declining_revenue_trend' as keyof typeof REASON_CODES]?.te?.text);
  const positiveReasons = new Set(['strong_cashflow', 'consistent_trading', 'loyal_customers']);
  assert.ok(
    decScore.reasonCodes.every((rc) => !positiveReasons.has(rc)),
    'Declined merchant must emit strictly non-positive reason codes'
  );
  assert.ok(decScore.improvementTip && decScore.improvementTip.length > 10, 'Decline must include improvement_tip');

  // Moderate -0.6%/day decline starting 35d prior -> 'step_down' (0.5x cover days, requires_manual_review: true)
  const stepdownNets = Array.from({ length: 90 }, (_, d) => {
    const declineDays = d >= 55 ? d - 55 : -1; // 35d prior
    const factor = declineDays >= 0 ? Math.max(0.32, 1 - declineDays * 0.006) : 1.0;
    return Math.round(baseDaily * factor);
  });
  const stepdownGate = evaluateRevenueTrendFromDailyNets(stepdownNets, policy.underwriting);
  assert.equal(stepdownGate.action, 'step_down', 'Moderate -0.6%/day decline starting 35d prior must trigger step_down');

  const fullLimit = computeLimitFormula({
    baselineDailyPaise: baseDaily,
    seasonFactorRaw: 1.0,
    band: 'B',
    tenureDays: 200,
    activeDays: 180,
    completedDrawCycles: 2,
    fraudScore: 0,
    policy,
  });
  const steppedLimit = computeLimitFormula({
    baselineDailyPaise: baseDaily,
    seasonFactorRaw: 1.0,
    band: 'B',
    tenureDays: 200,
    activeDays: 180,
    completedDrawCycles: 2,
    fraudScore: 0,
    policy,
    trendGate: stepdownGate,
  } as any);
  assert.equal(steppedLimit.eligible, true);
  assert.equal(steppedLimit.requiresManualReview, true, 'step_down must set requiresManualReview: true');
  assert.ok(
    steppedLimit.rawLimit <= Math.round(fullLimit.rawLimit * 0.5) + 1,
    `step_down rawLimit (${steppedLimit.rawLimit}) must use 0.5x cover days vs full (${fullLimit.rawLimit})`
  );

  // Thin history -> 'pass'
  const thinNets = Array.from({ length: 40 }, () => Math.round(baseDaily * 0.5));
  const thinGate = evaluateRevenueTrendFromDailyNets(thinNets, policy.underwriting);
  assert.equal(thinGate.action, 'pass', 'Thin history below min_history_days must pass trend gate');

  // Archetype invariance
  const cleanFeatures = buildFeatureVector(ramesh, paddedDeclineSeries, 0, 0);
  const fraudLabelMerchant: Merchant = { ...ramesh, archetype: 'fraud_circular' };
  const fraudLabelFeatures = buildFeatureVector(fraudLabelMerchant, paddedDeclineSeries, 0, 0);
  const sClean = scoreMerchantRisk({
    merchant: ramesh,
    features: cleanFeatures,
    fraudScore: 0,
    policy,
    model: riskModel,
    trendGate: decTrendGate,
  } as any);
  const sFraudLabel = scoreMerchantRisk({
    merchant: fraudLabelMerchant,
    features: fraudLabelFeatures,
    fraudScore: 0,
    policy,
    model: riskModel,
    trendGate: decTrendGate,
  } as any);
  assert.equal(sClean.pd, sFraudLabel.pd, 'PD must be invariant to merchant.archetype');
  assert.equal(sClean.limitCalc.declineReason, sFraudLabel.limitCalc.declineReason, 'trendGate outcome must be invariant to archetype');

  // =========================================================================
  // 3. Fast leakage detector (< 5d latency, 0% FA on shock/outage/closure/personal)
  // =========================================================================
  const qrDivert = Array.from({ length: 15 }, (_, d) => (d < 10 ? baseDaily : Math.round(baseDaily * 0.08)));
  const aaDivertLagged = Array.from({ length: 15 }, () => baseDaily); // 1d-lagged AA still reflects real total sales
  const fastDivert = detectFastLeakageFromDailyNets({
    qrDailyNets: qrDivert,
    aaSalesDailyInflows: aaDivertLagged,
    baselineDailyPaise: baseDaily,
    policy,
  });
  assert.equal(fastDivert.fast_leakage_detected, true, 'Sharp 92% QR diversion with AA inflow must trigger fast leakage');
  assert.equal(fastDivert.sweep_action, 'pre_authorized_daily_sweep');
  assert.equal(fastDivert.rate_stepdown_eligible, false);

  const latencyBench = evaluateLeakageDetectionLatency(8081, 60, policy);
  assert.ok(
    latencyBench.mean_detection_lag_days < 5,
    `Mean fast leakage detection lag (${latencyBench.mean_detection_lag_days}d) must be < 5 days`
  );
  assert.equal(latencyBench.false_alarm_rate_pct, 0, 'False alarm rate on negative controls must be 0%');

  // Negative controls via detectFastLeakageFromDailyNets directly
  const rainQr = Array.from({ length: 15 }, (_, d) => (d >= 8 ? Math.round(baseDaily * 0.35) : baseDaily));
  const rainAa = Array.from({ length: 15 }, (_, d) => (d >= 9 ? Math.round(baseDaily * 0.35) : baseDaily));
  assert.equal(
    detectFastLeakageFromDailyNets({ qrDailyNets: rainQr, aaSalesDailyInflows: rainAa, baselineDailyPaise: baseDaily, policy })
      .fast_leakage_detected,
    false,
    '7d rain shock must not trigger fast leakage'
  );

  // 3d UPI outage with 1d-lagged AA
  const outageQr = [baseDaily, baseDaily, baseDaily, baseDaily, 0, 0, 0];
  const outageAa = [baseDaily, baseDaily, baseDaily, baseDaily, baseDaily, 0, 0];
  assert.equal(
    detectFastLeakageFromDailyNets({ qrDailyNets: outageQr, aaSalesDailyInflows: outageAa, baselineDailyPaise: baseDaily, policy })
      .fast_leakage_detected,
    false,
    '3d UPI outage must not trigger fast leakage'
  );

  // Planned closure inside closedMask
  const closureQr = [baseDaily, baseDaily, baseDaily, 0, 0, 0];
  const closureAa = [baseDaily, baseDaily, baseDaily, baseDaily, 0, 0];
  assert.equal(
    detectFastLeakageFromDailyNets({
      qrDailyNets: closureQr,
      aaSalesDailyInflows: closureAa,
      baselineDailyPaise: baseDaily,
      closedMask: [false, false, false, true, true, true],
      policy,
    }).fast_leakage_detected,
    false,
    'Planned closure must not trigger fast leakage'
  );

  // Large personal non-sales transfer on healthy QR merchant
  const healthyQr = Array.from({ length: 15 }, () => baseDaily);
  const hugePersonalAnalysis = analyzeSettlementLeakage({
    merchantId: 'm_personal_ok',
    asOfDate: '2026-11-30',
    settlements: makeSettlementSeries(Array.from({ length: 90 }, () => baseDaily), '2026-09-01', 'm_personal_ok'),
    closedDays: [],
    aaMonthlyBankInflowPaise: baseDaily * 30, // sales-only filtered inflow
    hasActiveLineBalance: true,
    fraudScore: 0,
    policy,
  }) as any;
  assert.equal(hugePersonalAnalysis.fast_leakage_detected, false);
  assert.equal(
    detectFastLeakageFromDailyNets({
      qrDailyNets: healthyQr,
      aaSalesDailyInflows: Array.from({ length: 15 }, () => baseDaily * 3),
      baselineDailyPaise: baseDaily,
      policy,
    }).fast_leakage_detected,
    false,
    'Healthy QR merchant with large inflow must not trigger fast leakage'
  );

  // =========================================================================
  // 4. Simulator welfare & integrity checks
  // =========================================================================
  const simOn = runCreditBehaviourSimulation(
    { shock_depth_pct: 60, shock_length_days: 7, merchant_count: 200, geo_correlation: 0.35, seed: 42, scenario: 'mixed_shock' },
    policy
  ) as any;
  assert.equal(simOn.unit_economics.length, 3);
  for (const arm of simOn.unit_economics) {
    assert.equal(typeof arm.avg_total_credit_cost_inr, 'number', 'avg_total_credit_cost_inr missing');
    assert.equal(typeof arm.effective_all_in_apr_pct, 'number', 'effective_all_in_apr_pct missing');
    assert.equal(typeof arm.cost_of_credit_share_pct, 'number', 'cost_of_credit_share_pct missing');
    assert.equal(typeof arm.p90_cost_of_credit_share_pct, 'number', 'p90_cost_of_credit_share_pct missing');
    assert.equal(typeof arm.merchant_buffer_depleted_pct, 'number', 'merchant_buffer_depleted_pct missing');
    assert.equal(typeof arm.declined_trend_count, 'number', 'declined_trend_count missing');
  }
  assert.equal(typeof simOn.summary.underwriting_declined_count, 'number');
  assert.equal(typeof simOn.summary.underwriting_stepped_down_count, 'number');
  assert.equal(typeof simOn.summary.fast_leakage_triggers, 'number');
  assert.equal(typeof simOn.summary.avg_leakage_detection_lag_days, 'number');
  assert.equal(typeof simOn.summary.adaptive_agent_cost_of_credit_share_pct, 'number');
  assert.equal(typeof simOn.summary.adaptive_agent_effective_apr_pct, 'number');
  assert.ok(simOn.summary.underwriting_declined_count > 0, 'Staggered mixed_shock must decline some pre-draw declining merchants');

  // strategic_leakage must detect fast leakage in < 5 days
  const simLeak = runCreditBehaviourSimulation(
    { shock_depth_pct: 65, shock_length_days: 7, merchant_count: 200, geo_correlation: 0.35, seed: 42, scenario: 'strategic_leakage' },
    policy
  ) as any;
  assert.ok(simLeak.summary.fast_leakage_triggers > 0, 'strategic_leakage must trigger fast leakage fallback');
  assert.ok(
    simLeak.summary.avg_leakage_detection_lag_days > 0 && simLeak.summary.avg_leakage_detection_lag_days < 5,
    `Simulator avg_leakage_detection_lag_days (${simLeak.summary.avg_leakage_detection_lag_days}) must be < 5`
  );

  // post_draw_only gives underwriting_declined_count === 0
  const simPostDrawOnly = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 60,
      shock_length_days: 7,
      merchant_count: 200,
      geo_correlation: 0.35,
      seed: 42,
      scenario: 'mixed_shock',
      pre_draw_decline_onset_mode: 'post_draw_only',
    } as any,
    policy
  ) as any;
  assert.equal(
    simPostDrawOnly.summary.underwriting_declined_count,
    0,
    'post_draw_only mode must yield underwriting_declined_count === 0'
  );

  // Gates ON vs Gates OFF on mixed_shock -> lower loss % and higher CM with gates ON
  const simOff = runCreditBehaviourSimulation(
    {
      shock_depth_pct: 60,
      shock_length_days: 7,
      merchant_count: 200,
      geo_correlation: 0.35,
      seed: 42,
      scenario: 'mixed_shock',
      enable_underwriting_trend_gate: false,
      enable_fast_leakage_fallback: false,
    } as any,
    policy
  ) as any;
  assert.ok(
    simOn.summary.adaptive_agent_credit_loss_pct < simOff.summary.adaptive_agent_credit_loss_pct,
    `Gates ON loss (${simOn.summary.adaptive_agent_credit_loss_pct}%) must be < Gates OFF (${simOff.summary.adaptive_agent_credit_loss_pct}%)`
  );
  assert.ok(
    simOn.summary.adaptive_agent_contribution_margin_inr > simOff.summary.adaptive_agent_contribution_margin_inr,
    `Gates ON CM (₹${simOn.summary.adaptive_agent_contribution_margin_inr}) must be > Gates OFF (₹${simOff.summary.adaptive_agent_contribution_margin_inr})`
  );

  // docs/pricing_report.md checks
  const pricingReportPath = path.resolve(process.cwd(), 'docs', 'pricing_report.md');
  assert.ok(fs.existsSync(pricingReportPath), 'docs/pricing_report.md must exist');
  const pricingMd = fs.readFileSync(pricingReportPath, 'utf-8');
  for (const kw of [/welfare/i, /Pareto/i, /effective/i, /APR cap/i, /post_draw_only/]) {
    assert.ok(kw.test(pricingMd), `docs/pricing_report.md must mention ${kw}`);
  }
  const aprCapMatches = pricingMd.match(/Best eligible tuple:.*APR\s+(\d+)%/i);
  if (aprCapMatches) {
    assert.ok(Number(aprCapMatches[1]) <= 30, `Best eligible tuple APR (${aprCapMatches[1]}%) must be <= 30%`);
  }
  // Verify all rows in Eligible Pareto Frontier table have APR <= 30%
  const frontierSection = pricingMd.split(/## .*Pareto/i)[1]?.split(/\n###? /)[0] ?? '';
  assert.ok(frontierSection.length > 0, 'pricing_report.md must include Pareto frontier section');
  const rowAprs = Array.from(frontierSection.matchAll(/^\|\s*(\d+)%\s*\|/gm)).map((m) => Number(m[1]));
  assert.ok(rowAprs.length > 0, 'Pareto frontier table must list eligible tuples');
  for (const aprPct of rowAprs) {
    assert.ok(aprPct <= 30, `Eligible Pareto tuple APR (${aprPct}%) must be <= 30%`);
  }

  console.log('wp9b.welfare.test.ts PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
