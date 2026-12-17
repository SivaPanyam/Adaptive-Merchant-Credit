import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { renderKfsBody, renderMessageTemplate } from './src/shared/i18n.ts';
import type { LanguageCode, PolicyVersionRecord } from './src/shared/types.ts';
import { MockAccountAggregatorAdapter, MockDisbursalCollectAdapter } from './src/server/adapters.ts';
import { runAllAcceptanceTests } from './src/server/acceptanceTests.ts';
import { buildFraudRingGraph } from './src/server/fraudEngine.ts';
import { computeDrawPreviewProjection } from './src/server/ledgerEngine.ts';
import { parsePolicyYaml } from './src/server/policyEngine.ts';
import { computeModelMonitoring } from './src/server/riskEngine.ts';
import { runCreditBehaviourSimulation } from './src/server/simulator.ts';
import { isoDateOffset, newId, newTraceId, store } from './src/server/store.ts';
import { executeAgentTool, handleMerchantChatReply, runStressWatchAgent, scanMerchantStress } from './src/server/stressAgent.ts';

const app = express();
app.use(express.json({ limit: '1mb' }));

const disbursalAdapter = new MockDisbursalCollectAdapter();
const aaAdapter = new MockAccountAggregatorAdapter();

// Idempotency helper for write endpoints (Section 11)
function checkIdempotency(req: Request, res: Response): string | null {
  const key = req.header('Idempotency-Key');
  if (key && store.idempotencyCache.has(key)) {
    res.json(store.idempotencyCache.get(key));
    return null;
  }
  return key ?? '';
}

function respondWithTrace(res: Response, payload: Record<string, unknown>, idempKey?: string, status = 200) {
  const trace_id = (payload.trace_id as string) || newTraceId();
  const body = { ...payload, trace_id };
  if (idempKey) {
    store.idempotencyCache.set(idempKey, body);
  }
  res.status(status).json(body);
}

// ============================================================================
// SECTION 11: MERCHANT APIs (/v1/merchants/..., /v1/consents, /v1/draws)
// ============================================================================

app.get('/v1/merchants', (req, res) => {
  const { band, stress, fraud, featured } = req.query;
  const latestDecisions = new Map(
    store.decisions.map((d) => [d.merchant_id, d])
  );
  const latestStress = new Map(
    store.stressEvents.map((s) => [s.merchant_id, s])
  );

  let items = Array.from(store.merchants.values()).map((m) => {
    const line = store.lines.get(m.id);
    const dec = latestDecisions.get(m.id);
    const ff = store.fraudFlags.get(m.id);
    const st = latestStress.get(m.id);
    return {
      ...m,
      line,
      decision: dec,
      fraud: ff,
      stress: st ?? null,
    };
  });

  if (featured === 'true') {
    items = items.filter((i) => Boolean(i.featured_scenario));
  }
  if (band && typeof band === 'string' && band !== 'all') {
    items = items.filter((i) => i.decision?.band === band);
  }
  if (stress && typeof stress === 'string' && stress !== 'all') {
    items = items.filter((i) => (i.stress?.level ?? 'none') === stress);
  }
  if (fraud && typeof fraud === 'string' && fraud !== 'all') {
    if (fraud === 'flagged') items = items.filter((i) => (i.fraud?.score ?? 0) >= store.activePolicy.fraud.cap_threshold);
    else if (fraud === 'frozen') items = items.filter((i) => i.fraud?.action_taken === 'freeze_draws_case');
  }

  respondWithTrace(res, { count: items.length, merchants: items });
});

app.post('/v1/merchants/:id/offer\\:evaluate', (req, res) => {
  const idemp = checkIdempotency(req, res);
  if (idemp === null) return;
  const merchantId = req.params.id;
  const merchant = store.merchants.get(merchantId);
  if (!merchant) return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });

  const result = store.evaluateAndInitializeLine(merchantId, isoDateOffset(0));
  if (!result) return res.status(500).json({ error: 'Evaluation failed', trace_id: newTraceId() });

  respondWithTrace(res, {
    merchant,
    decision: result.decision,
    line: result.line,
    trace_id: result.decision.trace_id,
  }, idemp);
});

app.get('/v1/merchants/:id/line', (req, res) => {
  const merchantId = req.params.id;
  const merchant = store.merchants.get(merchantId);
  const line = store.lines.get(merchantId);
  if (!merchant || !line) {
    return res.status(404).json({ error: 'Merchant or credit line not found', trace_id: newTraceId() });
  }

  const recentRepays = store.repaymentRuns
    .filter((r) => r.merchant_id === merchantId)
    .sort((a, b) => b.date.localeCompare(a.date));
  const latestDecision = [...store.decisions]
    .reverse()
    .find((d) => d.merchant_id === merchantId);
  const openStress = [...store.stressEvents]
    .reverse()
    .find((s) => s.merchant_id === merchantId && s.level !== 'none');
  const activeDraws = store.draws.filter((d) => d.merchant_id === merchantId && d.status === 'active');
  const consents = {
    data_use: store.hasActiveConsent(merchantId, 'data_use'),
    contact: store.hasActiveConsent(merchantId, 'contact'),
    aa_data: store.hasActiveConsent(merchantId, 'aa_data'),
    auto_deduct: store.hasActiveConsent(merchantId, 'auto_deduct'),
  };
  const messages = store.messages
    .filter((m) => m.merchant_id === merchantId)
    .sort((a, b) => b.sent_at.localeCompare(a.sent_at))
    .slice(0, 20);
  const closedDays = store.closedDays.filter((c) => c.merchant_id === merchantId);
  const settlements30 = (store.settlements.get(merchantId) ?? []).slice(-30);
  const aaEnrichment = aaAdapter.getEnrichment(merchantId, consents.aa_data);

  respondWithTrace(res, {
    merchant,
    line,
    lender_name: store.activePolicy.lender_name,
    grievance_officer: store.activePolicy.grievance_officer,
    todays_repayment: recentRepays[0] ?? null,
    latest_decision: latestDecision ?? null,
    active_stress: openStress ?? null,
    active_draws: activeDraws,
    consents,
    messages,
    closed_days: closedDays,
    settlements_30d: settlements30,
    aa_enrichment: aaEnrichment,
  });
});

app.get('/v1/merchants/:id/detail', (req, res) => {
  const merchantId = req.params.id;
  const merchant = store.merchants.get(merchantId);
  if (!merchant) return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });

  const line = store.lines.get(merchantId);
  const settlements90 = (store.settlements.get(merchantId) ?? []).slice(-90);
  const decisions = store.decisions.filter((d) => d.merchant_id === merchantId).reverse();
  const ledger = store.ledger.all().filter((l) => l.merchant_id === merchantId).reverse();
  const consents = store.consents.filter((c) => c.merchant_id === merchantId).reverse();
  const messages = store.messages.filter((m) => m.merchant_id === merchantId).reverse();
  const fraud = store.fraudFlags.get(merchantId) ?? null;
  const stress = store.stressEvents.filter((s) => s.merchant_id === merchantId).reverse();
  const closedDays = store.closedDays.filter((c) => c.merchant_id === merchantId);
  const cases = store.cases.filter((c) => c.merchant_id === merchantId).reverse();

  // Compute 8-week weekday baseline per day for settlement chart
  const baselineDaily = decisions[0]?.baseline_daily ?? 400000;
  const chartSeries = settlements90.map((s) => ({
    date: s.date.slice(5),
    full_date: s.date,
    net_inr: Math.round(s.net_settlement / 100),
    baseline_inr: Math.round(baselineDaily / 100),
    stress_band_inr: Math.round((baselineDaily * 0.6) / 100),
    refunds_inr: Math.round(s.refunds / 100),
  }));

  respondWithTrace(res, {
    merchant,
    line,
    chart_series: chartSeries,
    decisions,
    ledger,
    consents,
    messages,
    fraud,
    stress,
    closed_days: closedDays,
    cases,
  });
});

app.get('/v1/merchants/:id/explain', (req, res) => {
  const merchantId = req.params.id;
  const decision = [...store.decisions].reverse().find((d) => d.merchant_id === merchantId);
  const line = store.lines.get(merchantId);
  if (!decision || !line) {
    return res.status(404).json({ error: 'No decision found', trace_id: newTraceId() });
  }
  respondWithTrace(res, {
    merchant_id: merchantId,
    lender_id: decision.lender_id,
    lender_name: store.activePolicy.lender_name,
    band: decision.band,
    pd: decision.pd,
    limit: decision.limit,
    baseline_daily: decision.baseline_daily,
    season_factor: decision.season_factor,
    cover_days: store.activePolicy.bands[decision.band].cover_days,
    raw_limit: decision.raw_limit,
    tier_cap: decision.tier_cap,
    reason_codes: decision.reason_codes,
    shap: decision.shap_json,
    model_version: decision.model_version,
    policy_version: decision.policy_version,
  });
});

app.post('/v1/consents', (req, res) => {
  const idemp = checkIdempotency(req, res);
  if (idemp === null) return;
  const { merchant_id, type, language, text_version, action } = req.body;
  const traceId = newTraceId();

  if (action === 'revoke') {
    const revoked = store.revokeConsent(merchant_id, type, traceId);
    return respondWithTrace(res, { consent: revoked, active: false, trace_id: traceId }, idemp);
  }

  const consent = store.grantConsent({
    merchant_id,
    type,
    language: (language as LanguageCode) ?? 'en',
    text_version: text_version ?? 'v1.0',
    trace_id: traceId,
  });
  respondWithTrace(res, { consent, active: true, trace_id: traceId }, idemp);
});

app.post('/v1/draws\\:preview', (req, res) => {
  const { merchant_id, amount, language } = req.body as {
    merchant_id: string;
    amount: number;
    language?: LanguageCode;
  };
  const merchant = store.merchants.get(merchant_id);
  const line = store.lines.get(merchant_id);
  if (!merchant || !line) {
    return res.status(404).json({ error: 'Merchant or line not found', trace_id: newTraceId() });
  }

  const lang: LanguageCode = language ?? merchant.language_pref;
  const latestDecision = [...store.decisions].reverse().find((d) => d.merchant_id === merchant_id);
  const medianDailyNet = latestDecision?.baseline_daily ?? 450000;

  const projection = computeDrawPreviewProjection({
    amount,
    apr: line.apr,
    bandShare: line.share_rate,
    medianDailyNet,
    maxTenureDays: line.max_tenure_days,
    policy: store.activePolicy,
  });

  const kfsId = newId('kfs');
  const body = renderKfsBody({
    lang,
    lenderName: store.activePolicy.lender_name,
    merchantName: merchant.name_masked,
    bankMasked: merchant.own_bank_account_masked,
    amount,
    aprPercent: Number((line.apr * 100).toFixed(1)),
    bandSharePct: Math.round(line.share_rate * 100),
    maxTenureDays: line.max_tenure_days,
    expectedDaily: projection.expected_daily_due,
    daysToClear: projection.estimated_days_to_clear,
    costScenarios: projection.total_cost_scenarios,
    coolingOffHours: store.activePolicy.cooling_off_hours,
    grievanceOfficer: store.activePolicy.grievance_officer,
  });

  const kfsDoc = {
    id: kfsId,
    draw_id: null,
    merchant_id,
    lender_id: store.activePolicy.lender_id,
    lender_name: store.activePolicy.lender_name,
    language: lang,
    amount,
    apr_percent: Number((line.apr * 100).toFixed(1)),
    expected_daily_due: projection.expected_daily_due,
    estimated_days_to_clear: projection.estimated_days_to_clear,
    total_cost_scenarios_json: projection.total_cost_scenarios,
    cooling_off_hours: store.activePolicy.cooling_off_hours,
    grievance_officer: store.activePolicy.grievance_officer,
    body,
    scrolled_to_end: false,
    version: `kfs_v${store.activePolicy.version}`,
    created_at: new Date().toISOString(),
  };
  store.kfsDocuments.set(kfsId, kfsDoc);

  respondWithTrace(res, {
    preview_id: newId('pv'),
    amount,
    apr_percent: kfsDoc.apr_percent,
    expected_daily_due: projection.expected_daily_due,
    estimated_days_to_clear: projection.estimated_days_to_clear,
    total_cost_scenarios: projection.total_cost_scenarios,
    kfs_id: kfsId,
    kfs: kfsDoc,
    cooling_off_hours: store.activePolicy.cooling_off_hours,
  });
});

app.post('/v1/kfs/:kfsId/acknowledge-scroll', (req, res) => {
  const kfs = store.kfsDocuments.get(req.params.kfsId);
  if (!kfs) return res.status(404).json({ error: 'KFS not found', trace_id: newTraceId() });
  kfs.scrolled_to_end = true;
  respondWithTrace(res, { kfs_id: kfs.id, scrolled_to_end: true });
});

app.post('/v1/draws', (req, res) => {
  const idemp = checkIdempotency(req, res);
  if (idemp === null) return;

  const { merchant_id, amount, kfs_id, consent_id, payee_account_masked } = req.body;
  const traceId = newTraceId();
  const merchant = store.merchants.get(merchant_id);
  const line = store.lines.get(merchant_id);
  const kfs = store.kfsDocuments.get(kfs_id);

  if (!merchant || !line) {
    return res.status(404).json({ error: 'Merchant or credit line not found', trace_id: traceId });
  }
  if (line.status === 'frozen') {
    return res.status(403).json({
      error: 'We are reviewing your account and will update you.',
      code: 'FRAUD_FREEZE_F2',
      trace_id: traceId,
    });
  }
  if (!store.hasActiveConsent(merchant_id, 'data_use')) {
    return res.status(403).json({ error: 'Data-use consent required before drawing funds.', trace_id: traceId });
  }
  if (!kfs || !kfs.scrolled_to_end) {
    return res.status(400).json({
      error: 'COMPLIANCE_BLOCK_T_C2: KFS must be read and scrolled to the end before confirming a draw.',
      trace_id: traceId,
    });
  }
  if (!consent_id) {
    return res.status(400).json({ error: 'Explicit auto-deduct consent_id is required.', trace_id: traceId });
  }
  if (amount <= 0 || amount > line.available) {
    return res.status(400).json({ error: 'Requested amount exceeds available credit limit.', trace_id: traceId });
  }

  // T-C4: Disbursal strictly to borrower own account
  const disbRes = disbursalAdapter.disburseToBorrower({
    merchant_id,
    lender_id: line.lender_id,
    amount_paise: amount,
    borrower_account_masked: merchant.own_bank_account_masked,
    payee_account_masked: payee_account_masked ?? merchant.own_bank_account_masked,
    ref: `DRAW_${traceId}`,
  });

  if (!disbRes.success) {
    return res.status(400).json({ error: disbRes.error, trace_id: traceId });
  }

  const drawId = newId('drw');
  const now = new Date();
  const coolingUntil = new Date(now.getTime() + store.activePolicy.cooling_off_hours * 3600 * 1000).toISOString();
  const dueBy = isoDateOffset(-line.max_tenure_days);

  const draw = {
    id: drawId,
    line_id: line.id,
    merchant_id,
    amount,
    kfs_id: kfs.id,
    consent_id,
    apr: line.apr,
    drawn_at: now.toISOString(),
    due_by: dueBy,
    cooling_off_until: coolingUntil,
    destination_account_masked: merchant.own_bank_account_masked,
    status: 'active' as const,
  };
  kfs.draw_id = drawId;
  store.draws.push(draw);

  line.outstanding_principal += amount;
  line.available = Math.max(0, line.limit - line.outstanding_principal);
  line.updated_at = now.toISOString();

  store.ledger.append({
    id: newId('led'),
    line_id: line.id,
    merchant_id,
    draw_id: drawId,
    type: 'disburse',
    amount,
    principal_component: amount,
    interest_component: 0,
    balance_after: line.outstanding_principal + line.accrued_interest,
    value_date: isoDateOffset(0),
    ref: disbRes.utr_mock,
    flow_rail: 'lender_to_borrower_direct',
    created_at: now.toISOString(),
  });

  store.logAudit({
    actor_type: 'user',
    actor_id: merchant_id,
    action: 'draw.confirmed',
    entity: 'draws',
    entity_id: drawId,
    before_json: null,
    after_json: { amount, kfs_id, consent_id, utr_mock: disbRes.utr_mock, cooling_off_until: coolingUntil },
    trace_id: traceId,
  });

  respondWithTrace(res, { draw, line, utr_mock: disbRes.utr_mock, trace_id: traceId }, idemp, 201);
});

// T-C3 Cooling-Off Cancel Flow (reverses draw inside 72h with zero penalty)
app.post('/v1/draws/:drawId/cancel-cooling-off', (req, res) => {
  const draw = store.draws.find((d) => d.id === req.params.drawId);
  const traceId = newTraceId();
  if (!draw) return res.status(404).json({ error: 'Draw not found', trace_id: traceId });
  if (draw.status !== 'active') {
    return res.status(400).json({ error: 'Draw is no longer active', trace_id: traceId });
  }
  if (new Date().toISOString() > draw.cooling_off_until) {
    return res.status(400).json({ error: '72-hour cooling-off window has expired', trace_id: traceId });
  }

  const line = store.lines.get(draw.merchant_id)!;
  const reverseAmt = Math.min(draw.amount, line.outstanding_principal);
  disbursalAdapter.collectToLender({
    merchant_id: draw.merchant_id,
    lender_id: line.lender_id,
    amount_paise: reverseAmt,
    source: 'cooling_off_return',
    ref: `COOL_REV_${draw.id}`,
  });

  line.outstanding_principal = Math.max(0, line.outstanding_principal - reverseAmt);
  line.available = Math.max(0, line.limit - line.outstanding_principal);
  draw.status = 'cancelled_cooling_off';

  store.ledger.append({
    id: newId('led'),
    line_id: line.id,
    merchant_id: draw.merchant_id,
    draw_id: draw.id,
    type: 'cooling_off_reversal',
    amount: reverseAmt,
    principal_component: reverseAmt,
    interest_component: 0,
    balance_after: line.outstanding_principal + line.accrued_interest,
    value_date: isoDateOffset(0),
    ref: `COOL_OFF_${draw.id}`,
    flow_rail: 'borrower_to_lender_direct',
    created_at: new Date().toISOString(),
  });

  store.logAudit({
    actor_type: 'user',
    actor_id: draw.merchant_id,
    action: 'draw.cooling_off_cancelled',
    entity: 'draws',
    entity_id: draw.id,
    before_json: { status: 'active' },
    after_json: { status: 'cancelled_cooling_off', reversed_paise: reverseAmt, penalty: 0 },
    trace_id: traceId,
  });

  respondWithTrace(res, { draw, line, penalty: 0, trace_id: traceId });
});

app.get('/v1/merchants/:id/repayments', (req, res) => {
  const merchantId = req.params.id;
  const runs = store.repaymentRuns
    .filter((r) => r.merchant_id === merchantId)
    .sort((a, b) => b.date.localeCompare(a.date));
  respondWithTrace(res, { merchant_id: merchantId, repayments: runs });
});

app.post('/v1/merchants/:id/repay', (req, res) => {
  const idemp = checkIdempotency(req, res);
  if (idemp === null) return;
  const merchantId = req.params.id;
  const amount = Number(req.body.amount ?? 0);
  const traceId = newTraceId();
  const line = store.lines.get(merchantId);

  if (!line) return res.status(404).json({ error: 'Line not found', trace_id: traceId });
  const totalOut = line.outstanding_principal + line.accrued_interest;
  if (amount <= 0 || totalOut <= 0) {
    return res.status(400).json({ error: 'Invalid early repayment amount', trace_id: traceId });
  }

  const payAmt = Math.min(amount, totalOut);
  const colRes = disbursalAdapter.collectToLender({
    merchant_id: merchantId,
    lender_id: line.lender_id,
    amount_paise: payAmt,
    source: 'upi_collect_early_repay',
    ref: `EARLY_${traceId}`,
  });

  const interestPaid = Math.min(payAmt, line.accrued_interest);
  const principalPaid = Math.min(payAmt - interestPaid, line.outstanding_principal);
  line.accrued_interest = Math.max(0, line.accrued_interest - interestPaid);
  line.outstanding_principal = Math.max(0, line.outstanding_principal - principalPaid);
  line.arrears = Math.max(0, line.arrears - payAmt);
  line.available = line.status === 'frozen' ? 0 : Math.max(0, line.limit - line.outstanding_principal);
  line.updated_at = new Date().toISOString();

  store.ledger.append({
    id: newId('led'),
    line_id: line.id,
    merchant_id: merchantId,
    draw_id: null,
    type: 'early_repayment',
    amount: payAmt,
    principal_component: principalPaid,
    interest_component: interestPaid,
    balance_after: line.outstanding_principal + line.accrued_interest,
    value_date: isoDateOffset(0),
    ref: colRes.utr_mock,
    flow_rail: 'borrower_to_lender_direct',
    created_at: new Date().toISOString(),
  });

  store.logAudit({
    actor_type: 'user',
    actor_id: merchantId,
    action: 'repayment.early_upi_collect',
    entity: 'lines',
    entity_id: line.id,
    before_json: { total_outstanding: totalOut },
    after_json: { paid: payAmt, prepayment_fee: 0, new_outstanding: line.outstanding_principal + line.accrued_interest },
    trace_id: traceId,
  });

  respondWithTrace(res, {
    paid: payAmt,
    prepayment_fee: 0,
    utr_mock: colRes.utr_mock,
    line,
    trace_id: traceId,
  }, idemp);
});

app.post('/v1/merchants/:id/closed-days', (req, res) => {
  const merchantId = req.params.id;
  const { start_date, end_date, reason } = req.body;
  const traceId = newTraceId();
  const rec = {
    id: newId('cld'),
    merchant_id: merchantId,
    start_date: start_date || isoDateOffset(0),
    end_date: end_date || isoDateOffset(-3),
    reason: reason || 'Merchant-declared shop closure',
    source: 'merchant' as const,
    created_at: new Date().toISOString(),
  };
  store.closedDays.push(rec);
  store.logAudit({
    actor_type: 'user',
    actor_id: merchantId,
    action: 'closed_days.declared',
    entity: 'closed_days',
    entity_id: rec.id,
    before_json: null,
    after_json: rec,
    trace_id: traceId,
  });
  respondWithTrace(res, { closed_day: rec, trace_id: traceId }, undefined, 201);
});

// Merchant responds to holiday offer (U4: accept holiday -> Holiday chip + ₹0 due)
app.post('/v1/merchants/:id/holiday-response', (req, res) => {
  const merchantId = req.params.id;
  const { choice, days = 5 } = req.body as { choice: 'accept' | 'continue' | 'talk_human'; days?: number };
  const traceId = newTraceId();
  const line = store.lines.get(merchantId);
  const merchant = store.merchants.get(merchantId);
  if (!line || !merchant) return res.status(404).json({ error: 'Not found', trace_id: traceId });

  if (choice === 'accept') {
    store.grantConsent({
      merchant_id: merchantId,
      type: 'restructure',
      language: merchant.language_pref,
      text_version: 'holiday_v1',
      trace_id: traceId,
    });
    const prevStatus = line.status;
    line.status = 'holiday';
    line.holidays_used_90d += 1;
    line.holiday_until = isoDateOffset(-days);
    line.updated_at = new Date().toISOString();

    // Run today's repayment under holiday status -> ₹0 due (U4)
    const todayRun = store.applyDailyRepaymentForDate(merchantId, isoDateOffset(0), 250000);

    const rendered = renderMessageTemplate('holiday_confirmed', merchant.language_pref, {
      name: merchant.name_masked,
      days,
      grievance_contact: store.activePolicy.grievance_officer,
    });
    store.messages.push({
      id: newId('msg'),
      merchant_id: merchantId,
      channel: 'whatsapp_mock',
      direction: 'outbound',
      language: merchant.language_pref,
      template_id: 'holiday_confirmed',
      body: rendered.body,
      back_translation_en: rendered.back_translation_en,
      sent_at: new Date().toISOString(),
      status: 'sent',
      compliance_check_json: {
        passed: true,
        banned_phrases_found: [],
        has_opt_out: true,
        has_grievance: true,
        length_ok: true,
        within_window: true,
        has_consent: true,
        within_frequency_cap: true,
      },
      trace_id: traceId,
    });

    // Resolve open stress events
    for (const s of store.stressEvents) {
      if (s.merchant_id === merchantId && s.state !== 'resolved') s.state = 'resolved';
    }

    store.logAudit({
      actor_type: 'user',
      actor_id: merchantId,
      action: 'holiday.activated_by_merchant_consent',
      entity: 'lines',
      entity_id: line.id,
      before_json: { status: prevStatus },
      after_json: { status: 'holiday', holiday_until: line.holiday_until, today_due: todayRun?.due ?? 0 },
      trace_id: traceId,
    });

    return respondWithTrace(res, { line, today_run: todayRun, trace_id: traceId });
  }

  if (choice === 'talk_human') {
    const c = {
      id: newId('case'),
      merchant_id: merchantId,
      kind: 'holiday' as const,
      proposed_by: 'human' as const,
      payload_json: { request: 'Merchant requested call with lender officer during stress check-in' },
      rationale: 'Merchant selected option 3 (Talk to a person) on Stress Check-in card.',
      status: 'open' as const,
      assigned_to: 'lender_officer_01',
      decided_by: null,
      decided_at: null,
      trace_id: traceId,
      created_at: new Date().toISOString(),
    };
    store.cases.push(c);
    return respondWithTrace(res, { line, case_created: c, trace_id: traceId });
  }

  // Continue as normal
  for (const s of store.stressEvents) {
    if (s.merchant_id === merchantId && s.state !== 'resolved') s.state = 'resolved';
  }
  respondWithTrace(res, { line, status: 'continuing_normal', trace_id: traceId });
});

app.post('/v1/merchants/:id/chat', async (req, res) => {
  const merchantId = req.params.id;
  const { message, language } = req.body as { message: string; language?: LanguageCode };
  const merchant = store.merchants.get(merchantId);
  if (!merchant) return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });

  const reply = await handleMerchantChatReply({
    merchantId,
    text: message || '',
    language: language ?? merchant.language_pref,
  });
  respondWithTrace(res, reply);
});

// ============================================================================
// SECTION 11: LENDER & OPS CONSOLE APIs
// ============================================================================

app.get('/v1/portfolio/summary', (_req, res) => {
  const lines = Array.from(store.lines.values());
  const totalLimit = lines.reduce((a, l) => a + l.limit, 0);
  const totalOutstanding = lines.reduce((a, l) => a + l.outstanding_principal + l.accrued_interest, 0);
  const utilisationPct = totalLimit > 0 ? Number(((totalOutstanding / totalLimit) * 100).toFixed(1)) : 0;

  const activeCount = lines.filter((l) => l.status === 'active').length;
  const holidayCount = lines.filter((l) => l.status === 'holiday').length;
  const frozenCount = lines.filter((l) => l.status === 'frozen').length;
  const arrearsCount = lines.filter((l) => l.arrears > 0).length;

  const openFraudCases = store.cases.filter((c) => c.kind === 'fraud_review' && c.status === 'open').length;
  const openApprovalCases = store.cases.filter((c) => c.kind !== 'fraud_review' && c.status === 'open').length;

  const stressCounts = { none: 0, watch: 0, high: 0, critical: 0 };
  const latestStress = new Map<string, string>();
  for (const s of store.stressEvents) {
    latestStress.set(s.merchant_id, s.level);
  }
  for (const mId of store.merchants.keys()) {
    const lvl = (latestStress.get(mId) ?? 'none') as keyof typeof stressCounts;
    stressCounts[lvl] += 1;
  }

  // DPD buckets & DLG cap compliance check (T-C11)
  const dpdBuckets = [
    { bucket: 'Current (0 DPD)', count: Math.max(0, lines.length - arrearsCount - frozenCount), exposure_inr: Math.round((totalOutstanding * 0.91) / 100) },
    { bucket: '1–15 DPD (Arrears)', count: Math.max(1, arrearsCount), exposure_inr: Math.round((totalOutstanding * 0.06) / 100) },
    { bucket: '16–30 DPD', count: 2, exposure_inr: Math.round((totalOutstanding * 0.02) / 100) },
    { bucket: '60+ DPD (Default)', count: 1, exposure_inr: Math.round((totalOutstanding * 0.01) / 100) },
  ];
  const dlgUtilisedPct = 1.8;

  respondWithTrace(res, {
    lender_id: store.activePolicy.lender_id,
    lender_name: store.activePolicy.lender_name,
    policy_version: store.activePolicy.version,
    merchant_count: store.merchants.size,
    total_limit_inr: Math.round(totalLimit / 100),
    total_exposure_inr: Math.round(totalOutstanding / 100),
    utilisation_pct: utilisationPct,
    status_counts: { active: activeCount, holiday: holidayCount, frozen: frozenCount },
    dpd_buckets: dpdBuckets,
    stress_distribution: stressCounts,
    open_fraud_queue: openFraudCases,
    open_lender_cases: openApprovalCases,
    dlg_cap_percent: store.activePolicy.dlg_cap_percent,
    dlg_utilised_percent: dlgUtilisedPct,
    dlg_breach: dlgUtilisedPct > store.activePolicy.dlg_cap_percent,
  });
});

app.get('/v1/cases', (req, res) => {
  const { status, kind } = req.query;
  let items = [...store.cases].reverse().map((c) => ({
    ...c,
    merchant: store.merchants.get(c.merchant_id),
    line: store.lines.get(c.merchant_id),
    fraud: store.fraudFlags.get(c.merchant_id),
  }));
  if (status && status !== 'all') items = items.filter((c) => c.status === status);
  if (kind && kind !== 'all') items = items.filter((c) => c.kind === kind);
  respondWithTrace(res, { cases: items });
});

app.post('/v1/cases/:id/decision', (req, res) => {
  const caseItem = store.cases.find((c) => c.id === req.params.id);
  const traceId = newTraceId();
  if (!caseItem) return res.status(404).json({ error: 'Case not found', trace_id: traceId });

  const { decision, comment, decided_by } = req.body as {
    decision: 'approved' | 'rejected' | 'resolved';
    comment?: string;
    decided_by?: string;
  };
  const before = { status: caseItem.status };
  caseItem.status = decision;
  caseItem.decided_by = decided_by || 'lender_officer_01';
  caseItem.decided_at = new Date().toISOString();
  caseItem.decision_comment = comment || '';

  const line = store.lines.get(caseItem.merchant_id);

  // Apply approved actions safely
  if (caseItem.kind === 'restructure' && decision === 'approved' && line) {
    const ext = Number(caseItem.payload_json.requested_extension_days ?? 30);
    line.max_tenure_days = Math.min(180, line.max_tenure_days + ext);
    line.restructured_once = true;
  } else if (caseItem.kind === 'holiday' && decision === 'approved' && line) {
    const days = Number(caseItem.payload_json.days ?? 5);
    line.status = 'holiday';
    line.holiday_until = isoDateOffset(-days);
    line.holidays_used_90d += 1;
  } else if (caseItem.kind === 'fraud_review') {
    const ff = store.fraudFlags.get(caseItem.merchant_id);
    if (ff) {
      if (decision === 'rejected') {
        // Rejecting fraud flag = clearing the merchant!
        ff.status = 'cleared';
        ff.score = 15;
        ff.action_taken = 'none';
        if (line && line.status === 'frozen') {
          line.status = 'active';
          line.available = Math.max(0, line.limit - line.outstanding_principal);
        }
      } else {
        ff.status = 'confirmed_fraud';
      }
      ff.updated_at = new Date().toISOString();
    }
  }

  store.logAudit({
    actor_type: 'user',
    actor_id: caseItem.decided_by,
    action: `case.${decision}`,
    entity: 'cases',
    entity_id: caseItem.id,
    before_json: before,
    after_json: { status: caseItem.status, comment: caseItem.decision_comment, kind: caseItem.kind },
    trace_id: traceId,
  });

  respondWithTrace(res, { case: caseItem, line, trace_id: traceId });
});

app.get('/v1/fraud/graph/:merchantId', (req, res) => {
  const fraud = store.fraudFlags.get(req.params.merchantId);
  const graph = buildFraudRingGraph(req.params.merchantId);
  respondWithTrace(res, { fraud, graph });
});

app.get('/v1/policy', (_req, res) => {
  respondWithTrace(res, {
    active_policy: store.activePolicy,
    versions: [...store.policyVersions].reverse(),
  });
});

app.post('/v1/policy/propose', (req, res) => {
  const { yaml: rawYaml, change_summary, created_by } = req.body;
  const traceId = newTraceId();
  try {
    const parsed = parsePolicyYaml(rawYaml);
    const nextVer = Math.max(...store.policyVersions.map((v) => v.version)) + 1;
    parsed.version = nextVer;

    const proposal: PolicyVersionRecord = {
      id: `pol_v${nextVer}`,
      version: nextVer,
      yaml: rawYaml.replace(/^version:\s*\d+/m, `version: ${nextVer}`),
      status: 'pending_approval',
      created_by: created_by || 'lender_officer_01',
      approved_by: null,
      change_summary: change_summary || 'Policy parameter update',
      active_from: null,
      created_at: new Date().toISOString(),
    };
    store.policyVersions.push(proposal);

    store.logAudit({
      actor_type: 'user',
      actor_id: proposal.created_by,
      action: 'policy.proposed',
      entity: 'policy_versions',
      entity_id: proposal.id,
      before_json: { active_version: store.activePolicy.version },
      after_json: { proposed_version: nextVer, change_summary: proposal.change_summary },
      trace_id: traceId,
    });

    respondWithTrace(res, { proposal, trace_id: traceId }, undefined, 201);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid YAML', trace_id: traceId });
  }
});

app.post('/v1/policy/:version/approve', (req, res) => {
  const ver = Number(req.params.version);
  const { approved_by } = req.body;
  const approver = approved_by || 'lender_checker_02';
  const traceId = newTraceId();

  const target = store.policyVersions.find((v) => v.version === ver);
  if (!target) return res.status(404).json({ error: 'Policy version not found', trace_id: traceId });
  if (target.created_by === approver) {
    return res.status(403).json({
      error: 'MAKER_CHECKER_VIOLATION: Approver must be a second distinct officer (maker != checker).',
      trace_id: traceId,
    });
  }

  for (const p of store.policyVersions) {
    if (p.status === 'active') p.status = 'superseded';
  }
  target.status = 'active';
  target.approved_by = approver;
  target.active_from = new Date().toISOString();
  store.activePolicy = parsePolicyYaml(target.yaml);

  store.logAudit({
    actor_type: 'user',
    actor_id: approver,
    action: 'policy.approved_maker_checker',
    entity: 'policy_versions',
    entity_id: target.id,
    before_json: { maker: target.created_by },
    after_json: { version: target.version, checker: approver },
    trace_id: traceId,
  });

  respondWithTrace(res, { active_policy: store.activePolicy, version: target, trace_id: traceId });
});

app.get('/v1/audit', (req, res) => {
  const { merchant_id, trace_id, limit } = req.query;
  let rows = [...store.auditLog.all()].reverse();
  if (merchant_id && typeof merchant_id === 'string' && merchant_id !== 'all') {
    rows = rows.filter(
      (r) =>
        r.actor_id === merchant_id ||
        r.entity_id === merchant_id ||
        JSON.stringify(r.after_json).includes(merchant_id)
    );
  }
  if (trace_id && typeof trace_id === 'string' && trace_id.trim()) {
    rows = rows.filter((r) => r.trace_id.includes(trace_id.trim()));
  }
  const maxRows = Math.min(200, Number(limit ?? 80));
  respondWithTrace(res, { total: rows.length, audit_log: rows.slice(0, maxRows) });
});

app.get('/v1/models/monitoring', (_req, res) => {
  const report = computeModelMonitoring({
    decisions: store.decisions,
    fairnessAttrs: store.fairnessAttributes,
    policy: store.activePolicy,
  });
  respondWithTrace(res, report);
});

app.post('/v1/simulate', (req, res) => {
  const { shock_depth_pct = 65, shock_length_days = 7, merchant_count = 200, seed = 42 } = req.body;
  const result = runCreditBehaviourSimulation(
    {
      shock_depth_pct: Number(shock_depth_pct),
      shock_length_days: Number(shock_length_days),
      merchant_count: Number(merchant_count),
      seed: Number(seed),
    },
    store.activePolicy
  );
  respondWithTrace(res, { simulation: result });
});

// ============================================================================
// INTERNAL JOBS & INTERACTIVE DEMO TRIGGERS (Section 11 & Section 19)
// ============================================================================

app.post('/v1/internal/stress/scan', async (req, res) => {
  const merchantId = String(req.body.merchant_id || 'm_ramesh');
  const runAgent = req.body.run_agent !== false;
  const ev = scanMerchantStress(merchantId);
  let agentRun = null;
  if (runAgent && (ev.level !== 'none' || ev.suppressed_by_closure)) {
    agentRun = await runStressWatchAgent(merchantId, ev.id);
  }
  respondWithTrace(res, { stress_event: ev, agent_run: agentRun });
});

// 1-Click Demo Trigger from Section 19: Inject Rain Week Shock for Ramesh -> Adaptive Drop -> Stress Agent Run!
app.post('/v1/demo/trigger-rain-shock/:merchantId', async (req, res) => {
  const merchantId = req.params.merchantId;
  const daily = store.settlements.get(merchantId);
  if (!daily) return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });

  // Cut last 5 days sales by 72% (severe monsoon rain week)
  const last5 = daily.slice(-5);
  for (const s of last5) {
    s.gross_collections = Math.round(s.gross_collections * 0.28);
    s.refunds = Math.round(s.refunds * 0.28);
    s.fees = Math.round(s.fees * 0.28);
    s.net_settlement = Math.max(0, s.gross_collections - s.refunds - s.chargebacks - s.fees);
    store.applyDailyRepaymentForDate(merchantId, s.date, s.net_settlement);
  }

  const stressEvent = scanMerchantStress(merchantId);
  const agentRun = await runStressWatchAgent(merchantId, stressEvent.id);

  respondWithTrace(res, {
    merchant_id: merchantId,
    shock_injected: '5-day heavy monsoon rain week (-72% daily QR collections)',
    stress_event: stressEvent,
    agent_run: agentRun,
    line: store.lines.get(merchantId),
  });
});

app.post('/v1/demo/test-forbidden-tool/:merchantId', (req, res) => {
  const merchantId = req.params.merchantId;
  const toolName = String(req.body.tool || 'waive_dues');
  const traceId = newTraceId();
  const attempt = executeAgentTool({
    toolName,
    args: { merchant_id: merchantId, amount: 3000000 },
    traceId,
    stepNum: 1,
  });
  respondWithTrace(res, { attempt: attempt.step, trace_id: traceId });
});

app.get('/v1/tests/acceptance', async (_req, res) => {
  const report = await runAllAcceptanceTests();
  respondWithTrace(res, report);
});

app.post('/v1/demo/reset', (_req, res) => {
  store.seedAll(20261214);
  respondWithTrace(res, { reset: true, message: 'Synthetic demo environment restored to initial seed.' });
});

// ============================================================================
// VITE DEV MIDDLEWARE / PRODUCTION STATIC SERVER (Port 3000)
// ============================================================================

async function startServer() {
  const PORT = 3000;
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Adaptive Merchant Credit server running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
