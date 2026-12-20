import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { CreditLine, PolicyConfig, SettlementDaily, StressEvent } from '../src/shared/types.ts';
import { createApp } from '../src/server/app.ts';
import { createOtpChallenge } from '../src/server/auth.ts';
import { estimateInterventionBenefits, loadOrTrainInterventionArtifact } from '../src/server/interventionEngine.ts';
import { analyzeSettlementLeakage, evaluateLeakageDetectorAccuracy } from '../src/server/leakageDetector.ts';
import { applyPolicyLineTransition } from '../src/server/policyEngine.ts';
import { AdaptiveCreditStore, store } from '../src/server/store.ts';
import { evaluateStressDetectorMetrics, evaluateStressSignalsFromSeries, scanMerchantStress } from '../src/server/stressAgent.ts';

async function main() {
  const policy: PolicyConfig = JSON.parse(JSON.stringify(store.activePolicy));

  // =========================================================================
  // WP3: Paired Counterfactual Intervention Engine & Holiday-Response Gate
  // =========================================================================
  const lineBase: CreditLine = {
    id: 'ln_wp3_test',
    merchant_id: 'm_wp3',
    lender_id: 'lender_suryafin',
    limit: 5000000,
    available: 1500000,
    outstanding_principal: 3500000,
    accrued_interest: 12000,
    arrears: 0,
    band: 'B',
    apr: 0.24,
    share_rate: 0.16,
    rate_stepdown_bps: 0,
    max_tenure_days: 90,
    status: 'active',
    holiday_until: null,
    holidays_used_90d: 0,
    restructured_once: false,
    opened_at: '2026-09-01T00:00:00Z',
    updated_at: '2026-12-16T00:00:00Z',
  };

  const tempShockStress: StressEvent = {
    id: 'str_temp',
    merchant_id: 'm_wp3',
    as_of: '2026-12-16',
    stress_score: 65,
    level: 'high',
    changepoint_prob: 0.88,
    regime: 'temporary_shock',
    suppressed_by_closure: false,
    signals_json: {
      baseline_wd: 420000,
      latest_ratio: 0.35,
      sustained_drop: true,
      days_below_60pct: 5,
      trend_drop: false,
      mean_14d_ratio: 0.72,
      util_pressure: false,
      arrears_flag: false,
      consecutive_arrears_days: 0,
      data_completeness: 1.0,
    },
    state: 'open',
    created_at: '2026-12-16T00:00:00Z',
  };

  const structuralStress: StressEvent = {
    ...tempShockStress,
    id: 'str_struct',
    regime: 'structural_decline',
    signals_json: {
      ...tempShockStress.signals_json,
      trend_drop: true,
      mean_14d_ratio: 0.56,
    },
  };

  const artifact = loadOrTrainInterventionArtifact(policy);
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'models', 'intervention_v1.json')), 'intervention_v1.json artifact must exist');
  assert.ok(artifact.regimes.length >= 12, 'artifact must persist all regime x action rows');

  const tempEst = estimateInterventionBenefits({
    line: lineBase,
    stress: tempShockStress,
    pd: 0.06,
    policy,
    moralHazardFactor: 0.04,
  });
  const holidayTemp = tempEst.find((e) => e.action === 'holiday')!;
  const noneTemp = tempEst.find((e) => e.action === 'none')!;
  assert.ok(holidayTemp.n_paired_paths && holidayTemp.n_paired_paths >= 30, 'paired path count must be populated');
  assert.ok(
    typeof holidayTemp.ci_low_inr === 'number' &&
      typeof holidayTemp.ci_high_inr === 'number' &&
      holidayTemp.ci_low_inr <= holidayTemp.expected_net_benefit_inr &&
      holidayTemp.expected_net_benefit_inr <= holidayTemp.ci_high_inr,
    '90% paired bootstrap CI must bracket expected net benefit'
  );
  assert.ok(
    holidayTemp.expected_merchant_survival_pct >= noneTemp.expected_merchant_survival_pct,
    'Under temporary shock, 5d holiday should preserve or raise merchant survival vs none'
  );

  const structEst = estimateInterventionBenefits({
    line: lineBase,
    stress: structuralStress,
    pd: 0.14,
    policy,
    moralHazardFactor: 0.04,
  });
  const holidayStruct = structEst.find((e) => e.action === 'holiday')!;
  const restructureStruct = structEst.find((e) => e.action === 'restructure')!;
  assert.ok(
    restructureStruct.expected_net_benefit_inr >= holidayStruct.expected_net_benefit_inr,
    `Under structural decline, restructure (${restructureStruct.expected_net_benefit_inr}) must not lose to temporary holiday (${holidayStruct.expected_net_benefit_inr})`
  );

  // Sensitivity to moralHazardFactor & policy.holiday.interest_accrues
  const highHazardEst = estimateInterventionBenefits({
    line: lineBase,
    stress: tempShockStress,
    pd: 0.06,
    policy,
    moralHazardFactor: 0.25,
  }).find((e) => e.action === 'holiday')!;
  assert.notEqual(
    highHazardEst.expected_net_benefit_inr,
    holidayTemp.expected_net_benefit_inr,
    'Changing moralHazardFactor must alter simulated counterfactual benefit'
  );

  const noInterestPolicy: PolicyConfig = JSON.parse(JSON.stringify(policy));
  noInterestPolicy.holiday.interest_accrues = false;
  const noInterestEst = estimateInterventionBenefits({
    line: lineBase,
    stress: tempShockStress,
    pd: 0.06,
    policy: noInterestPolicy,
    moralHazardFactor: 0.04,
  }).find((e) => e.action === 'holiday')!;
  assert.notEqual(
    noInterestEst.expected_lender_recovery_pct,
    holidayTemp.expected_lender_recovery_pct,
    'Changing policy.holiday.interest_accrues must alter recovery estimate'
  );

  // Policy transition respects caller-supplied low confidence (< 0.60)
  const blockedTransition = applyPolicyLineTransition({
    line: { ...lineBase },
    targetStatus: 'holiday',
    requestedHolidayDays: 5,
    holidaysUsed90d: 0,
    fraudScore: 0,
    confidence: 0.52,
    hasActiveStressEvent: true,
    hasRestructureConsent: true,
    lenderCaseApproved: false,
    policy,
  });
  assert.equal(blockedTransition.allowed, false, 'confidence < 0.60 must fail auto-approve gate');

  // Verify HTTP holiday-response endpoint blocks consent grant when gate rejects (borderline confidence)
  const app = createApp({ demoMode: true });
  const server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3098;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const phone = store.merchantToPhone.get('m_meera')!;
    const ch = createOtpChallenge({ phone, merchant_id: 'm_meera', demoMode: true });
    const verRes = await fetch(`${baseUrl}/v1/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, otp: ch.demo_otp, challenge_id: ch.challenge_id }),
    });
    const { token: meeraToken } = (await verRes.json()) as { token: string };

    // Force borderline stress on m_meera (daysBelow60 = 3, no trend/arrears) -> derived confidence < 0.60
    const prevStress = [...store.stressEvents];
    const prevConsentsLen = store.consents.length;
    store.stressEvents.push({
      ...tempShockStress,
      id: 'str_meera_borderline',
      merchant_id: 'm_meera',
      as_of: '2026-12-16',
      changepoint_prob: 0.45,
      signals_json: {
        ...tempShockStress.signals_json,
        days_below_60pct: 3,
        trend_drop: false,
        arrears_flag: false,
        data_completeness: 0.7,
      },
      state: 'open',
    });

    const hrRes = await fetch(`${baseUrl}/v1/merchants/m_meera/holiday-response`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${meeraToken}`,
      },
      body: JSON.stringify({ choice: 'accept', days: 5 }),
    });
    const hrBody = (await hrRes.json()) as { error?: string; case_created?: { id: string } };
    assert.equal(hrRes.status, 403, 'Borderline confidence must block instant activation and return 403 + human review case');
    assert.ok(hrBody.case_created?.id, 'Borderline confidence must queue human review case');
    assert.equal(
      store.consents.slice(prevConsentsLen).filter((c) => c.type === 'restructure').length,
      0,
      'Must NOT grant restructure consent when holiday gate fails'
    );

    // Restore store stress events cleanly
    store.stressEvents.splice(0, store.stressEvents.length, ...prevStress);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }

  // =========================================================================
  // WP5: BOCPD/CUSUM Stress Detection & AA-Blended Leakage Detector
  // =========================================================================
  // 1. Weekend-heavy merchant must NOT trigger stress alert
  {
    const weekendSeries: Array<{ date: string; net_settlement: number }> = [];
    for (let d = 0; d < 90; d++) {
      const dt = new Date(Date.UTC(2026, 8, 1 + d)).toISOString().slice(0, 10);
      const dow = new Date(`${dt}T00:00:00Z`).getUTCDay();
      const net = dow === 0 || dow === 6 ? 780000 : 220000;
      weekendSeries.push({ date: dt, net_settlement: net });
    }
    const wkRes = evaluateStressSignalsFromSeries({
      merchantId: 'm_wk_heavy',
      asOfDate: weekendSeries[weekendSeries.length - 1].date,
      daily: weekendSeries,
      closedDays: [],
      priorStressDates: new Set(),
      recentDraws7d: 0,
      consecArrears: 0,
      lineUtilization: 0.3,
      policy,
    });
    assert.equal(wkRes.level, 'none', 'Weekend-heavy merchant must not trigger false stress alert');
  }

  // 2. Ended planned closure followed by recovery must NOT trigger stress
  {
    const closureSeries: Array<{ date: string; net_settlement: number }> = [];
    for (let d = 0; d < 90; d++) {
      const dt = new Date(Date.UTC(2026, 8, 1 + d)).toISOString().slice(0, 10);
      const inPastClosure = d >= 78 && d <= 83;
      closureSeries.push({ date: dt, net_settlement: inPastClosure ? 0 : 410000 });
    }
    const closedDays = [
      {
        merchant_id: 'm_closed_past',
        start_date: closureSeries[78].date,
        end_date: closureSeries[83].date,
        reason: 'Festival Break',
      },
    ];
    const endedRes = evaluateStressSignalsFromSeries({
      merchantId: 'm_closed_past',
      asOfDate: closureSeries[89].date,
      daily: closureSeries,
      closedDays,
      priorStressDates: new Set(),
      recentDraws7d: 0,
      consecArrears: 0,
      lineUtilization: 0.25,
      policy,
    });
    assert.equal(endedRes.level, 'none', 'Ended planned closure with normal post-closure sales must not alert');

    const activeClosureRes = evaluateStressSignalsFromSeries({
      merchantId: 'm_closed_past',
      asOfDate: closureSeries[81].date,
      daily: closureSeries.slice(0, 82),
      closedDays,
      priorStressDates: new Set(),
      recentDraws7d: 0,
      consecArrears: 0,
      lineUtilization: 0.25,
      policy,
    });
    assert.equal(activeClosureRes.level, 'none');
    assert.ok(activeClosureRes.activeClosure, 'Active closure window must suppress stress alert');
  }

  // 3. Baseline freeze during prior stress + same-day dedup
  {
    const iso = new AdaptiveCreditStore(false, ':memory:');
    try {
      const rameshDaily = iso.settlements.get('m_ramesh')!;
      const midDate = rameshDaily[rameshDaily.length - 10].date;
      const baselineClean = evaluateStressSignalsFromSeries({
        merchantId: 'm_ramesh',
        asOfDate: rameshDaily[rameshDaily.length - 1].date,
        daily: rameshDaily,
        closedDays: [],
        priorStressDates: new Set([midDate]),
        recentDraws7d: 0,
        consecArrears: 0,
        lineUtilization: 0.4,
        policy,
      }).baselineWd;
      assert.ok(baselineClean > 0, 'Frozen baseline computed cleanly');
    } finally {
      iso.close();
    }

    const ev1 = scanMerchantStress('m_gopal');
    const ev2 = scanMerchantStress('m_gopal');
    assert.equal(ev1.id, ev2.id, 'Same-day scanMerchantStress must deduplicate StressEvent');
  }

  // 4. Confusion matrix & detection delay evaluator on hardened leak-free 240-series benchmark
  // Note (WP9, logged in docs/decisions.md): previous thresholds (prec>=0.85, FA<=0.10, delay<=6d)
  // were measured on a 90-series benchmark that leaked ground-truth isStressed into covariates.
  const stressEval = evaluateStressDetectorMetrics(9090);
  assert.equal(stressEval.label_leak_free, true, 'Stress benchmark must be label-leak-free');
  assert.ok(stressEval.precision >= 0.78, `BOCPD+CUSUM precision ${stressEval.precision} must be >= 0.78`);
  assert.ok(stressEval.recall >= 0.90, `BOCPD+CUSUM recall ${stressEval.recall} must be >= 0.90`);
  assert.ok(
    stressEval.false_alarm_rate <= 0.28,
    `BOCPD+CUSUM false_alarm_rate ${stressEval.false_alarm_rate} must be <= 0.28`
  );
  assert.ok(
    stressEval.mean_detection_delay_days <= 9,
    `BOCPD+CUSUM mean detection delay ${stressEval.mean_detection_delay_days}d must be <= 9d`
  );
  assert.ok(
    Number.isFinite(stressEval.false_alarms_per_1000_merchant_months),
    'false_alarms_per_1000_merchant_months must be finite'
  );

  // 5. Leakage detector precision/recall with noisy non-sales AA transfers
  const leakageEval = evaluateLeakageDetectorAccuracy(8080, 80, policy);
  assert.ok(leakageEval.precision >= 0.85, `Leakage precision ${leakageEval.precision} must be >= 0.85`);
  assert.ok(leakageEval.recall >= 0.85, `Leakage recall ${leakageEval.recall} must be >= 0.85`);

  // 6. Rate step-down blocked when fraud score or HHI concentration is elevated
  {
    const cleanSetts: SettlementDaily[] = Array.from({ length: 90 }, (_, i) => ({
      id: `st_${i}`,
      merchant_id: 'm_step_test',
      date: new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10),
      gross_collections: 400000,
      refunds: 0,
      chargebacks: 0,
      fees: 1500,
      net_settlement: 398500,
      txn_count: 25,
      unique_payers: 22,
      repeat_payer_ratio: 0.2,
      top1_payer_share: 0.08,
      top5_hhi: 0.25,
      uniform_ticket_score: 0.2,
      device_heartbeat_ok: true,
    }));

    const cleanStep = analyzeSettlementLeakage({
      merchantId: 'm_step_test',
      asOfDate: cleanSetts[89].date,
      settlements: cleanSetts,
      closedDays: [],
      aaMonthlyBankInflowPaise: 12000000,
      hasActiveLineBalance: true,
      fraudScore: 10,
      policy,
    });
    assert.equal(cleanStep.rate_stepdown_eligible, true);
    assert.equal(cleanStep.rate_stepdown_bps, policy.leakage?.stepdown_bps ?? 200);

    const fraudBlockedStep = analyzeSettlementLeakage({
      merchantId: 'm_step_test',
      asOfDate: cleanSetts[89].date,
      settlements: cleanSetts,
      closedDays: [],
      aaMonthlyBankInflowPaise: 12000000,
      hasActiveLineBalance: true,
      fraudScore: policy.fraud.cap_threshold + 5,
      policy,
    });
    assert.equal(fraudBlockedStep.rate_stepdown_eligible, false, 'High fraud score must block rate step-down');

    const concentratedSetts = cleanSetts.map((s, idx) => (idx >= 60 ? { ...s, top5_hhi: 0.78 } : s));
    const hhiBlockedStep = analyzeSettlementLeakage({
      merchantId: 'm_step_test',
      asOfDate: concentratedSetts[89].date,
      settlements: concentratedSetts,
      closedDays: [],
      aaMonthlyBankInflowPaise: 12000000,
      hasActiveLineBalance: true,
      fraudScore: 5,
      policy,
    });
    assert.equal(hhiBlockedStep.rate_stepdown_eligible, false, 'High top5_hhi concentration must block rate step-down');
  }

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        wp3_temp_holiday_uplift_inr: holidayTemp.expected_net_benefit_inr,
        wp3_struct_restructure_uplift_inr: restructureStruct.expected_net_benefit_inr,
        wp5_stress_eval: stressEval,
        wp5_leakage_eval: leakageEval,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
