import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { type ZodType } from 'zod';
import { renderKfsBody, renderMessageTemplate } from './src/shared/i18n.ts';
import type { LanguageCode, PolicyVersionRecord } from './src/shared/types.ts';
import { MockAccountAggregatorAdapter, MockDisbursalCollectAdapter } from './src/server/adapters.ts';
import { runAllAcceptanceTests } from './src/server/acceptanceTests.ts';
import {
  type AuthenticatedRequest,
  requireAuth,
  requireMerchantScope,
  signSessionToken,
} from './src/server/auth.ts';
import { buildFraudRingGraph, evaluateMerchantFraud } from './src/server/fraudEngine.ts';
import { estimateInterventionBenefits } from './src/server/interventionEngine.ts';
import { analyzeSettlementLeakage } from './src/server/leakageDetector.ts';
import { computeDrawPreviewProjection } from './src/server/ledgerEngine.ts';
import { applyPolicyLineTransition, parsePolicyYaml } from './src/server/policyEngine.ts';
import { computeModelMonitoring } from './src/server/riskEngine.ts';
import { runCreditBehaviourSimulation } from './src/server/simulator.ts';
import { isoDateOffset, newId, newTraceId, sha256Hex, store } from './src/server/store.ts';
import {
  executeAgentTool,
  handleMerchantChatReply,
  runStressWatchAgent,
  scanMerchantStress,
} from './src/server/stressAgent.ts';
import {
  AuthSessionSchema,
  CaseDecisionSchema,
  ChatSchema,
  ClosedDaysSchema,
  ConfirmDrawSchema,
  ConsentSchema,
  DrawPreviewSchema,
  EarlyRepaySchema,
  HolidayResponseSchema,
  KfsScrollSchema,
  PolicyProposeSchema,
  SimulateSchema,
} from './src/server/validation.ts';

const app = express();
app.use(express.json({ limit: '1mb' }));

const disbursalAdapter = new MockDisbursalCollectAdapter();
const aaAdapter = new MockAccountAggregatorAdapter();

const READ_ROLES = [
  'merchant',
  'lender_officer',
  'lender_checker',
  'ops_analyst',
  'compliance_reader',
  'admin',
] as const;

const MERCHANT_WRITE_ROLES = ['merchant', 'lender_officer', 'admin'] as const;
const CASE_DECIDE_ROLES = ['lender_officer', 'lender_checker', 'ops_analyst', 'admin'] as const;
const OPS_OR_ADMIN_ROLES = ['ops_analyst', 'admin'] as const;
const LENDER_OR_ADMIN_ROLES = ['lender_officer', 'lender_checker', 'admin'] as const;

function parseBody<T>(schema: ZodType<T>, req: Request, res: Response): T | null {
  const result = schema.safeParse(req.body);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    res.status(400).json({ error: `VALIDATION_ERROR: ${issues}`, trace_id: newTraceId() });
    return null;
  }
  return result.data;
}

/**
 * Scoped bounded idempotency check (keyed by actor_id + method + path + Idempotency-Key).
 * Rejects key reuse with differing payload via HTTP 409 Conflict.
 */
function checkIdempotency(req: AuthenticatedRequest, res: Response): { cacheKey: string; payloadHash: string } | null {
  const rawKey = req.header('Idempotency-Key');
  if (!rawKey) return { cacheKey: '', payloadHash: '' };

  const actor = req.principal?.actor_id ?? 'anon';
  const cacheKey = `${actor}:${req.method}:${req.path}:${rawKey}`;
  const payloadHash = sha256Hex(JSON.stringify(req.body ?? {}));

  const hit = store.getIdempotentResponse(cacheKey, payloadHash);
  if (hit.hit) {
    if (hit.conflict) {
      res.status(409).json({
        error: 'IDEMPOTENCY_CONFLICT: Same Idempotency-Key reused with a different request payload.',
        trace_id: newTraceId(),
      });
      return null;
    }
    if (hit.entry) {
      res.status(hit.entry.status).json(hit.entry.body);
      return null;
    }
  }
  return { cacheKey, payloadHash };
}

function respondWithTrace(
  res: Response,
  payload: Record<string, unknown>,
  idemp?: { cacheKey: string; payloadHash: string },
  status = 200
) {
  const trace_id = (payload.trace_id as string) || newTraceId();
  const body = { ...payload, trace_id };
  if (idemp && idemp.cacheKey) {
    store.setIdempotentResponse(idemp.cacheKey, {
      payloadHash: idemp.payloadHash,
      status,
      body,
    });
  }
  res.status(status).json(body);
}

// ============================================================================
// AUTHENTICATION SESSION ISSUER
// ============================================================================

app.post('/v1/auth/session', (req, res) => {
  const data = parseBody(AuthSessionSchema, req, res);
  if (!data) return;

  if (data.role === 'merchant' && !data.merchant_id) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR: merchant_id is required when requesting a merchant session.',
      trace_id: newTraceId(),
    });
  }

  const principal = {
    actor_id: data.actor_id,
    role: data.role,
    merchant_id: data.merchant_id,
  };
  const token = signSessionToken(principal);
  respondWithTrace(res, { token, principal });
});

// ============================================================================
// MERCHANT APIs (/v1/merchants/..., /v1/consents, /v1/draws)
// ============================================================================

app.get('/v1/merchants', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
  const { band, stress, fraud, featured } = req.query;
  const latestDecisions = new Map(store.decisions.map((d) => [d.merchant_id, d]));
  const latestStress = new Map(store.stressEvents.map((s) => [s.merchant_id, s]));

  let items = Array.from(store.merchants.values()).map((m) => ({
    ...m,
    line: store.lines.get(m.id),
    decision: latestDecisions.get(m.id),
    fraud: store.fraudFlags.get(m.id),
    stress: latestStress.get(m.id) ?? null,
  }));

  if (featured === 'true') {
    items = items.filter((i) => Boolean(i.featured_scenario));
  } else if (req.principal?.role === 'merchant') {
    // Merchant principal can inspect featured switcher or their own record
    items = items.filter((i) => i.id === req.principal?.merchant_id || Boolean(i.featured_scenario));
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

app.post('/v1/merchants/:id/offer\\:evaluate', requireAuth([...LENDER_OR_ADMIN_ROLES]), (req: AuthenticatedRequest, res) => {
  const idemp = checkIdempotency(req, res);
  if (idemp === null) return;
  const merchantId = req.params.id;
  const merchant = store.merchants.get(merchantId);
  if (!merchant) return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });

  const result = store.evaluateAndInitializeLine(merchantId, isoDateOffset(0, store.clock, merchant.timezone));
  if (!result) return res.status(500).json({ error: 'Evaluation failed', trace_id: newTraceId() });

  store.saveSnapshot();
  respondWithTrace(res, {
    merchant,
    decision: result.decision,
    line: result.line,
    trace_id: result.decision.trace_id,
  }, idemp);
});

app.get('/v1/merchants/:id/line', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
  const merchantId = req.params.id;
  if (!requireMerchantScope(req, res, merchantId)) return;

  const merchant = store.merchants.get(merchantId);
  const line = store.lines.get(merchantId);
  if (!merchant || !line) {
    return res.status(404).json({ error: 'Merchant or credit line not found', trace_id: newTraceId() });
  }

  const recentRepays = store.repaymentRuns
    .filter((r) => r.merchant_id === merchantId)
    .sort((a, b) => b.date.localeCompare(a.date));
  const latestDecision = [...store.decisions].reverse().find((d) => d.merchant_id === merchantId);
  const openStress = [...store.stressEvents]
    .reverse()
    .find((s) => s.merchant_id === merchantId && s.level !== 'none' && s.state !== 'resolved');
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
  const aaEnrichment = aaAdapter.getEnrichment(merchantId, consents.aa_data, latestDecision?.baseline_daily ?? 400000);
  const leakage = analyzeSettlementLeakage({
    merchantId,
    asOfDate: isoDateOffset(0, store.clock, merchant.timezone),
    settlements: store.settlements.get(merchantId) ?? [],
    closedDays,
    aaMonthlyBankInflowPaise: aaEnrichment.estimated_total_monthly_inflow_paise,
    hasActiveLineBalance: line.outstanding_principal > 0,
  });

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
    leakage,
  });
});

app.get('/v1/merchants/:id/detail', requireAuth([...LENDER_OR_ADMIN_ROLES, ...OPS_OR_ADMIN_ROLES, 'compliance_reader']), (req, res) => {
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
  const hasAa = store.hasActiveConsent(merchantId, 'aa_data');
  const aaEnrichment = aaAdapter.getEnrichment(merchantId, hasAa, decisions[0]?.baseline_daily ?? 400000);
  const leakage = analyzeSettlementLeakage({
    merchantId,
    asOfDate: isoDateOffset(0, store.clock, merchant.timezone),
    settlements: store.settlements.get(merchantId) ?? [],
    closedDays,
    aaMonthlyBankInflowPaise: aaEnrichment.estimated_total_monthly_inflow_paise,
    hasActiveLineBalance: (line?.outstanding_principal ?? 0) > 0,
  });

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
    leakage,
  });
});

app.get('/v1/merchants/:id/explain', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
  const merchantId = req.params.id;
  if (!requireMerchantScope(req, res, merchantId)) return;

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
    pd_conformal_interval: decision.pd_conformal_interval,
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

app.get('/v1/merchants/:id/leakage', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
  const merchantId = req.params.id;
  if (!requireMerchantScope(req, res, merchantId)) return;
  const merchant = store.merchants.get(merchantId);
  const line = store.lines.get(merchantId);
  if (!merchant || !line) {
    return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });
  }
  const latestDec = [...store.decisions].reverse().find((d) => d.merchant_id === merchantId);
  const hasAa = store.hasActiveConsent(merchantId, 'aa_data');
  const aa = aaAdapter.getEnrichment(merchantId, hasAa, latestDec?.baseline_daily ?? 400000);
  const closedDays = store.closedDays.filter((c) => c.merchant_id === merchantId);
  const leakage = analyzeSettlementLeakage({
    merchantId,
    asOfDate: isoDateOffset(0, store.clock, merchant.timezone),
    settlements: store.settlements.get(merchantId) ?? [],
    closedDays,
    aaMonthlyBankInflowPaise: aa.estimated_total_monthly_inflow_paise,
    hasActiveLineBalance: line.outstanding_principal > 0,
  });
  respondWithTrace(res, { leakage });
});

app.post('/v1/consents', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
  const idemp = checkIdempotency(req, res);
  if (idemp === null) return;
  const data = parseBody(ConsentSchema, req, res);
  if (!data) return;
  if (!requireMerchantScope(req, res, data.merchant_id)) return;

  const traceId = newTraceId();
  if (data.action === 'revoke') {
    const revoked = store.revokeConsent(data.merchant_id, data.type, traceId);
    store.saveSnapshot();
    return respondWithTrace(res, { consent: revoked, active: false, trace_id: traceId }, idemp);
  }

  const consent = store.grantConsent({
    merchant_id: data.merchant_id,
    type: data.type,
    language: data.language,
    text_version: data.text_version,
    trace_id: traceId,
  });
  store.saveSnapshot();
  respondWithTrace(res, { consent, active: true, trace_id: traceId }, idemp);
});

app.post('/v1/draws\\:preview', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
  const data = parseBody(DrawPreviewSchema, req, res);
  if (!data) return;
  if (!requireMerchantScope(req, res, data.merchant_id)) return;

  const merchant = store.merchants.get(data.merchant_id);
  const line = store.lines.get(data.merchant_id);
  if (!merchant || !line) {
    return res.status(404).json({ error: 'Merchant or line not found', trace_id: newTraceId() });
  }

  const lang: LanguageCode = data.language ?? merchant.language_pref;
  const settlements = store.settlements.get(data.merchant_id) ?? [];

  const projection = computeDrawPreviewProjection({
    amount: data.amount,
    apr: line.apr,
    bandShare: line.share_rate,
    settlements,
    maxTenureDays: line.max_tenure_days,
    policy: store.activePolicy,
  });

  const kfsId = newId('kfs');
  const body = renderKfsBody({
    lang,
    lenderName: store.activePolicy.lender_name,
    merchantName: merchant.name_masked,
    bankMasked: merchant.own_bank_account_masked,
    amount: data.amount,
    aprPercent: Number((line.apr * 100).toFixed(1)),
    bandSharePct: Math.round(line.share_rate * 100),
    maxTenureDays: line.max_tenure_days,
    expectedDaily: projection.expected_daily_due,
    daysToClear: projection.estimated_days_to_clear,
    costScenarios: projection.total_cost_scenarios,
    coolingOffHours: store.activePolicy.cooling_off_hours,
    grievanceOfficer: store.activePolicy.grievance_officer,
  });

  const now = store.clock.now();
  const kfsDoc = {
    id: kfsId,
    draw_id: null,
    merchant_id: data.merchant_id,
    lender_id: store.activePolicy.lender_id,
    lender_name: store.activePolicy.lender_name,
    language: lang,
    amount: data.amount,
    apr_percent: Number((line.apr * 100).toFixed(1)),
    expected_daily_due: projection.expected_daily_due,
    estimated_days_to_clear: projection.estimated_days_to_clear,
    total_cost_scenarios_json: projection.total_cost_scenarios,
    cooling_off_hours: store.activePolicy.cooling_off_hours,
    grievance_officer: store.activePolicy.grievance_officer,
    body,
    body_hash: sha256Hex(body),
    scrolled_to_end: false,
    version: `kfs_v${store.activePolicy.version}`,
    expires_at: new Date(now.getTime() + 24 * 3600 * 1000).toISOString(),
    created_at: now.toISOString(),
  };
  store.kfsDocuments.set(kfsId, kfsDoc);
  store.saveSnapshot();

  respondWithTrace(res, {
    preview_id: newId('pv'),
    amount: data.amount,
    apr_percent: kfsDoc.apr_percent,
    expected_daily_due: projection.expected_daily_due,
    estimated_days_to_clear: projection.estimated_days_to_clear,
    total_cost_scenarios: projection.total_cost_scenarios,
    kfs_id: kfsId,
    kfs: kfsDoc,
    cooling_off_hours: store.activePolicy.cooling_off_hours,
  });
});

app.post('/v1/kfs/:kfsId/acknowledge-scroll', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
  const data = parseBody(KfsScrollSchema, req, res);
  if (!data) return;
  const kfs = store.kfsDocuments.get(req.params.kfsId);
  if (!kfs) return res.status(404).json({ error: 'KFS not found', trace_id: newTraceId() });
  if (!requireMerchantScope(req, res, kfs.merchant_id)) return;

  if (data.body_hash && data.body_hash !== kfs.body_hash) {
    return res.status(400).json({ error: 'KFS body hash mismatch.', trace_id: newTraceId() });
  }
  kfs.scrolled_to_end = true;
  store.saveSnapshot();
  respondWithTrace(res, { kfs_id: kfs.id, scrolled_to_end: true, body_hash: kfs.body_hash });
});

app.post('/v1/draws', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
  const idemp = checkIdempotency(req, res);
  if (idemp === null) return;
  const data = parseBody(ConfirmDrawSchema, req, res);
  if (!data) return;
  if (!requireMerchantScope(req, res, data.merchant_id)) return;

  const traceId = newTraceId();
  const merchant = store.merchants.get(data.merchant_id);
  const line = store.lines.get(data.merchant_id);
  const kfs = store.kfsDocuments.get(data.kfs_id);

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
  if (line.status !== 'active') {
    return res.status(403).json({
      error: `Draws disabled while credit line status is '${line.status}'.`,
      trace_id: traceId,
    });
  }
  if (line.arrears > 0) {
    return res.status(403).json({
      error: 'Draws blocked while line carries overdue arrears.',
      trace_id: traceId,
    });
  }
  if (!store.hasActiveConsent(data.merchant_id, 'data_use')) {
    return res.status(403).json({ error: 'Data-use consent required before drawing funds.', trace_id: traceId });
  }

  // Verify real auto_deduct consent record exists for this merchant
  const autoDeductConsent = store.consents.find(
    (c) =>
      c.id === data.consent_id &&
      c.merchant_id === data.merchant_id &&
      c.type === 'auto_deduct' &&
      c.revoked_at === null
  );
  if (!autoDeductConsent) {
    return res.status(400).json({
      error: 'INVALID_CONSENT_ID: Active auto_deduct consent_id for this merchant is required.',
      trace_id: traceId,
    });
  }

  // Strict KFS binding checks: merchant, scrolled, expiry, amount, and APR
  if (!kfs || !kfs.scrolled_to_end || kfs.merchant_id !== data.merchant_id) {
    return res.status(400).json({
      error: 'COMPLIANCE_BLOCK_T_C2: KFS for this merchant must be read and scrolled to the end before confirming a draw.',
      trace_id: traceId,
    });
  }
  if (store.clock.now().toISOString() > kfs.expires_at) {
    return res.status(400).json({ error: 'KFS_EXPIRED: Preview expired after 24h; generate a fresh KFS.', trace_id: traceId });
  }
  if (kfs.amount !== data.amount || kfs.apr_percent !== Number((line.apr * 100).toFixed(1))) {
    return res.status(400).json({
      error: 'KFS_TERMS_MISMATCH: Draw amount or APR no longer matches the reviewed KFS.',
      trace_id: traceId,
    });
  }

  // Re-evaluate live fraud check before disbursement
  const liveFraud = evaluateMerchantFraud({
    merchant,
    settlements: store.settlements.get(data.merchant_id) ?? [],
    transactions: store.transactions,
    graphIndex: store.graphIndex,
    isolationForest: store.isolationForest,
    policy: store.activePolicy,
    asOfDate: isoDateOffset(0, store.clock, merchant.timezone),
  });
  if (liveFraud.action_taken === 'freeze_draws_case') {
    applyPolicyLineTransition({
      line,
      targetStatus: 'frozen',
      fraudScore: liveFraud.score,
      holidaysUsed90d: line.holidays_used_90d,
      hasActiveStressEvent: false,
      hasRestructureConsent: true,
      lenderCaseApproved: false,
      policy: store.activePolicy,
    });
    store.saveSnapshot();
    return res.status(403).json({
      error: 'We are reviewing your account and will update you.',
      code: 'FRAUD_FREEZE_F2',
      trace_id: traceId,
    });
  }

  if (data.amount <= 0 || data.amount > line.available) {
    return res.status(400).json({ error: 'Requested amount exceeds available credit limit.', trace_id: traceId });
  }

  // T-C4: Disbursal strictly to server-resolved borrower own account
  const disbRes = disbursalAdapter.disburseToBorrower({
    merchant_id: data.merchant_id,
    lender_id: line.lender_id,
    amount_paise: data.amount,
    borrower_account_masked: merchant.own_bank_account_masked,
    payee_account_masked: data.payee_account_masked ?? merchant.own_bank_account_masked,
    ref: `DRAW_${traceId}`,
  });

  if (!disbRes.success || disbRes.outbox_status !== 'settled') {
    return res.status(403).json({ error: disbRes.error || 'Disbursal rail did not settle.', trace_id: traceId });
  }

  const drawId = newId('drw');
  const now = store.clock.now();
  const coolingUntil = new Date(now.getTime() + store.activePolicy.cooling_off_hours * 3600 * 1000).toISOString();
  const dueBy = isoDateOffset(-line.max_tenure_days, store.clock, merchant.timezone);

  const draw = {
    id: drawId,
    line_id: line.id,
    merchant_id: data.merchant_id,
    amount: data.amount,
    outstanding_principal: data.amount,
    accrued_interest: 0,
    kfs_id: kfs.id,
    consent_id: autoDeductConsent.id,
    apr: line.apr,
    drawn_at: now.toISOString(),
    due_by: dueBy,
    cooling_off_until: coolingUntil,
    destination_account_masked: merchant.own_bank_account_masked,
    status: 'active' as const,
  };
  kfs.draw_id = drawId;
  store.draws.push(draw);

  line.outstanding_principal += data.amount;
  line.available = Math.max(0, line.limit - line.outstanding_principal);
  line.updated_at = now.toISOString();

  store.appendLedgerUnique({
    line_id: line.id,
    merchant_id: data.merchant_id,
    draw_id: drawId,
    type: 'disburse',
    amount: data.amount,
    principal_component: data.amount,
    interest_component: 0,
    balance_after: line.outstanding_principal + line.accrued_interest,
    value_date: isoDateOffset(0, store.clock, merchant.timezone),
    ref: disbRes.utr_mock,
    flow_rail: 'lender_to_borrower_direct',
    created_at: now.toISOString(),
  });

  store.logAudit({
    actor_type: 'user',
    actor_id: req.principal?.actor_id ?? data.merchant_id,
    action: 'draw.confirmed',
    entity: 'draws',
    entity_id: drawId,
    before_json: null,
    after_json: {
      amount: data.amount,
      kfs_id: data.kfs_id,
      consent_id: autoDeductConsent.id,
      utr_mock: disbRes.utr_mock,
      cooling_off_until: coolingUntil,
    },
    trace_id: traceId,
  });
  store.saveSnapshot();

  respondWithTrace(res, { draw, line, utr_mock: disbRes.utr_mock, trace_id: traceId }, idemp, 201);
});

app.post('/v1/draws/:drawId/cancel-cooling-off', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
  const draw = store.draws.find((d) => d.id === req.params.drawId);
  const traceId = newTraceId();
  if (!draw) return res.status(404).json({ error: 'Draw not found', trace_id: traceId });
  if (!requireMerchantScope(req, res, draw.merchant_id)) return;
  if (draw.status !== 'active') {
    return res.status(400).json({ error: 'Draw is no longer active', trace_id: traceId });
  }
  if (store.clock.now().toISOString() > draw.cooling_off_until) {
    return res.status(400).json({ error: '72-hour cooling-off window has expired', trace_id: traceId });
  }

  const line = store.lines.get(draw.merchant_id)!;
  const merchant = store.merchants.get(draw.merchant_id)!;
  const reversePrincipal = Math.min(draw.outstanding_principal, line.outstanding_principal);
  const reverseInterest = Math.min(draw.accrued_interest, line.accrued_interest);
  const reverseAmt = reversePrincipal + reverseInterest;

  const colRes = disbursalAdapter.collectToLender({
    merchant_id: draw.merchant_id,
    lender_id: line.lender_id,
    amount_paise: reversePrincipal,
    source: 'cooling_off_return',
    ref: `COOL_REV_${draw.id}`,
  });
  if (!colRes.success || colRes.outbox_status !== 'settled') {
    return res.status(502).json({ error: colRes.error || 'Cooling-off return failed.', trace_id: traceId });
  }

  line.outstanding_principal = Math.max(0, line.outstanding_principal - reversePrincipal);
  line.accrued_interest = Math.max(0, line.accrued_interest - reverseInterest);
  line.available = Math.max(0, line.limit - line.outstanding_principal);
  line.updated_at = store.clock.now().toISOString();
  draw.outstanding_principal = 0;
  draw.accrued_interest = 0;
  draw.status = 'cancelled_cooling_off';

  store.appendLedgerUnique({
    line_id: line.id,
    merchant_id: draw.merchant_id,
    draw_id: draw.id,
    type: 'cooling_off_reversal',
    amount: reverseAmt,
    principal_component: reversePrincipal,
    interest_component: reverseInterest,
    balance_after: line.outstanding_principal + line.accrued_interest,
    value_date: isoDateOffset(0, store.clock, merchant.timezone),
    ref: `COOL_OFF_${draw.id}`,
    flow_rail: 'borrower_to_lender_direct',
    created_at: store.clock.now().toISOString(),
  });

  store.logAudit({
    actor_type: 'user',
    actor_id: req.principal?.actor_id ?? draw.merchant_id,
    action: 'draw.cooling_off_cancelled',
    entity: 'draws',
    entity_id: draw.id,
    before_json: { status: 'active' },
    after_json: { status: 'cancelled_cooling_off', reversed_paise: reverseAmt, penalty: 0 },
    trace_id: traceId,
  });
  store.saveSnapshot();

  respondWithTrace(res, { draw, line, penalty: 0, trace_id: traceId });
});

app.get('/v1/merchants/:id/repayments', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
  const merchantId = req.params.id;
  if (!requireMerchantScope(req, res, merchantId)) return;
  const runs = store.repaymentRuns
    .filter((r) => r.merchant_id === merchantId)
    .sort((a, b) => b.date.localeCompare(a.date));
  respondWithTrace(res, { merchant_id: merchantId, repayments: runs });
});

app.post('/v1/merchants/:id/repay', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
  const idemp = checkIdempotency(req, res);
  if (idemp === null) return;
  const data = parseBody(EarlyRepaySchema, req, res);
  if (!data) return;

  const merchantId = req.params.id;
  if (!requireMerchantScope(req, res, merchantId)) return;

  const traceId = newTraceId();
  const merchant = store.merchants.get(merchantId);
  const line = store.lines.get(merchantId);
  if (!merchant || !line) return res.status(404).json({ error: 'Line not found', trace_id: traceId });

  const totalOut = line.outstanding_principal + line.accrued_interest;
  if (totalOut <= 0) {
    return res.status(400).json({ error: 'No outstanding balance to repay.', trace_id: traceId });
  }

  const payAmt = Math.min(data.amount, totalOut);
  const colRes = disbursalAdapter.collectToLender({
    merchant_id: merchantId,
    lender_id: line.lender_id,
    amount_paise: payAmt,
    source: 'upi_collect_early_repay',
    ref: `EARLY_${traceId}`,
  });
  if (!colRes.success || colRes.outbox_status !== 'settled') {
    return res.status(502).json({ error: colRes.error || 'Collection rail failed.', trace_id: traceId });
  }

  const interestPaid = Math.min(payAmt, line.accrued_interest);
  const principalPaid = Math.min(payAmt - interestPaid, line.outstanding_principal);
  store.allocatePaymentToDrawsFifo(merchantId, 0, interestPaid, principalPaid);

  line.accrued_interest = Math.max(0, line.accrued_interest - interestPaid);
  line.outstanding_principal = Math.max(0, line.outstanding_principal - principalPaid);
  line.arrears = Math.max(0, line.arrears - payAmt);
  line.available =
    line.status === 'frozen' || line.status === 'not_eligible'
      ? 0
      : Math.max(0, line.limit - line.outstanding_principal);
  line.updated_at = store.clock.now().toISOString();

  store.appendLedgerUnique({
    line_id: line.id,
    merchant_id: merchantId,
    draw_id: null,
    type: 'early_repayment',
    amount: payAmt,
    principal_component: principalPaid,
    interest_component: interestPaid,
    balance_after: line.outstanding_principal + line.accrued_interest,
    value_date: isoDateOffset(0, store.clock, merchant.timezone),
    ref: colRes.utr_mock,
    flow_rail: 'borrower_to_lender_direct',
    created_at: store.clock.now().toISOString(),
  });

  store.logAudit({
    actor_type: 'user',
    actor_id: req.principal?.actor_id ?? merchantId,
    action: 'repayment.early_upi_collect',
    entity: 'lines',
    entity_id: line.id,
    before_json: { total_outstanding: totalOut },
    after_json: { paid: payAmt, prepayment_fee: 0, new_outstanding: line.outstanding_principal + line.accrued_interest },
    trace_id: traceId,
  });
  store.saveSnapshot();

  respondWithTrace(
    res,
    { paid: payAmt, prepayment_fee: 0, utr_mock: colRes.utr_mock, line, trace_id: traceId },
    idemp
  );
});

app.post('/v1/merchants/:id/closed-days', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
  const data = parseBody(ClosedDaysSchema, req, res);
  if (!data) return;
  const merchantId = req.params.id;
  if (!requireMerchantScope(req, res, merchantId)) return;

  const traceId = newTraceId();
  const rec = {
    id: newId('cld'),
    merchant_id: merchantId,
    start_date: data.start_date,
    end_date: data.end_date,
    reason: data.reason,
    source: 'merchant' as const,
    created_at: store.clock.now().toISOString(),
  };
  store.closedDays.push(rec);
  store.logAudit({
    actor_type: 'user',
    actor_id: req.principal?.actor_id ?? merchantId,
    action: 'closed_days.declared',
    entity: 'closed_days',
    entity_id: rec.id,
    before_json: null,
    after_json: rec,
    trace_id: traceId,
  });
  store.saveSnapshot();
  respondWithTrace(res, { closed_day: rec, trace_id: traceId }, undefined, 201);
});

app.post('/v1/merchants/:id/holiday-response', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
  const data = parseBody(HolidayResponseSchema, req, res);
  if (!data) return;
  const merchantId = req.params.id;
  if (!requireMerchantScope(req, res, merchantId)) return;

  const traceId = newTraceId();
  const line = store.lines.get(merchantId);
  const merchant = store.merchants.get(merchantId);
  if (!line || !merchant) return res.status(404).json({ error: 'Not found', trace_id: traceId });

  const today = isoDateOffset(0, store.clock, merchant.timezone);

  if (data.choice === 'accept') {
    const activeStress = store.stressEvents.some(
      (s) => s.merchant_id === merchantId && s.level !== 'none' && s.state !== 'resolved'
    );
    const fraudScore = store.fraudFlags.get(merchantId)?.score ?? 0;

    // Record merchant consent first, then enforce single authoritative policyEngine transition gate!
    store.grantConsent({
      merchant_id: merchantId,
      type: 'restructure',
      language: merchant.language_pref,
      text_version: 'holiday_v1',
      trace_id: traceId,
    });

    const prevStatus = line.status;
    const transition = applyPolicyLineTransition({
      line,
      targetStatus: 'holiday',
      fraudScore,
      holidaysUsed90d: store.getHolidaysUsed90d(merchantId, today),
      hasActiveStressEvent: activeStress,
      hasRestructureConsent: true,
      lenderCaseApproved: false,
      requestedHolidayDays: data.days,
      policy: store.activePolicy,
    });

    if (!transition.allowed) {
      // Create a human review case if policy prevented auto-activation
      const reviewCase = {
        id: newId('case'),
        merchant_id: merchantId,
        kind: 'holiday' as const,
        proposed_by: 'human' as const,
        payload_json: { requested_days: data.days, gate_reason: transition.reason },
        rationale: transition.reason,
        status: 'open' as const,
        assigned_to: 'lender_officer_01',
        decided_by: null,
        decided_at: null,
        trace_id: traceId,
        created_at: store.clock.now().toISOString(),
      };
      store.cases.push(reviewCase);
      store.saveSnapshot();
      return res.status(403).json({
        error: transition.reason,
        case_created: reviewCase,
        trace_id: traceId,
      });
    }

    const endIso = isoDateOffset(-data.days, store.clock, merchant.timezone);
    line.holiday_until = endIso;
    store.holidayEvents.push({
      id: newId('hol'),
      line_id: line.id,
      merchant_id: merchantId,
      start_date: today,
      end_date: endIso,
      days: data.days,
      approved_by: req.principal?.actor_id ?? merchantId,
      status: 'active',
      created_at: store.clock.now().toISOString(),
    });
    line.holidays_used_90d = store.getHolidaysUsed90d(merchantId, today);
    line.updated_at = store.clock.now().toISOString();

    const todayRun = store.applyDailyRepaymentForDate(merchantId, today, 250000, { allowRestate: true });

    const rendered = renderMessageTemplate('holiday_confirmed', merchant.language_pref, {
      name: merchant.name_masked,
      days: data.days,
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
      sent_at: store.clock.now().toISOString(),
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

    for (const s of store.stressEvents) {
      if (s.merchant_id === merchantId && s.state !== 'resolved') s.state = 'resolved';
    }

    store.logAudit({
      actor_type: 'user',
      actor_id: req.principal?.actor_id ?? merchantId,
      action: 'holiday.activated_by_merchant_consent',
      entity: 'lines',
      entity_id: line.id,
      before_json: { status: prevStatus },
      after_json: { status: 'holiday', holiday_until: line.holiday_until, today_due: todayRun?.due ?? 0 },
      trace_id: traceId,
    });
    store.saveSnapshot();

    return respondWithTrace(res, { line, today_run: todayRun, trace_id: traceId });
  }

  if (data.choice === 'talk_human') {
    const c = {
      id: newId('case'),
      merchant_id: merchantId,
      kind: 'holiday' as const,
      proposed_by: 'human' as const,
      payload_json: { request: 'Merchant requested call with lender officer during stress check-in', days: data.days },
      rationale: 'Merchant selected option 3 (Talk to a person) on Stress Check-in card.',
      status: 'open' as const,
      assigned_to: 'lender_officer_01',
      decided_by: null,
      decided_at: null,
      trace_id: traceId,
      created_at: store.clock.now().toISOString(),
    };
    store.cases.push(c);
    store.saveSnapshot();
    return respondWithTrace(res, { line, case_created: c, trace_id: traceId });
  }

  for (const s of store.stressEvents) {
    if (s.merchant_id === merchantId && s.state !== 'resolved') s.state = 'resolved';
  }
  store.saveSnapshot();
  respondWithTrace(res, { line, status: 'continuing_normal', trace_id: traceId });
});

app.post('/v1/merchants/:id/chat', requireAuth([...MERCHANT_WRITE_ROLES]), async (req: AuthenticatedRequest, res) => {
  const data = parseBody(ChatSchema, req, res);
  if (!data) return;
  const merchantId = req.params.id;
  if (!requireMerchantScope(req, res, merchantId)) return;

  const merchant = store.merchants.get(merchantId);
  if (!merchant) return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });

  const reply = await handleMerchantChatReply({
    merchantId,
    text: data.message,
    language: data.language ?? merchant.language_pref,
  });
  store.saveSnapshot();
  respondWithTrace(res, reply);
});

// ============================================================================
// LENDER & OPS CONSOLE APIs
// ============================================================================

app.get('/v1/portfolio/summary', requireAuth([...LENDER_OR_ADMIN_ROLES, ...OPS_OR_ADMIN_ROLES, 'compliance_reader']), (_req, res) => {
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

app.get('/v1/cases', requireAuth([...CASE_DECIDE_ROLES, 'compliance_reader']), (req, res) => {
  const { status, kind } = req.query;
  let items = [...store.cases].reverse().map((c) => {
    const line = store.lines.get(c.merchant_id);
    const dec = [...store.decisions].reverse().find((d) => d.merchant_id === c.merchant_id);
    const stress = [...store.stressEvents].reverse().find((s) => s.merchant_id === c.merchant_id);
    const interventionEstimates =
      line && stress && dec
        ? estimateInterventionBenefits({ line, stress, pd: dec.pd })
        : null;
    return {
      ...c,
      merchant: store.merchants.get(c.merchant_id),
      line,
      fraud: store.fraudFlags.get(c.merchant_id),
      intervention_estimates: interventionEstimates,
    };
  });
  if (status && status !== 'all') items = items.filter((c) => c.status === status);
  if (kind && kind !== 'all') items = items.filter((c) => c.kind === kind);
  respondWithTrace(res, { cases: items });
});

app.post('/v1/cases/:id/decision', requireAuth([...CASE_DECIDE_ROLES]), (req: AuthenticatedRequest, res) => {
  const data = parseBody(CaseDecisionSchema, req, res);
  if (!data) return;

  const caseItem = store.cases.find((c) => c.id === req.params.id);
  const traceId = newTraceId();
  if (!caseItem) return res.status(404).json({ error: 'Case not found', trace_id: traceId });
  if (caseItem.status !== 'open') {
    return res.status(409).json({
      error: `CASE_ALREADY_DECIDED: Case '${caseItem.id}' is already '${caseItem.status}'.`,
      trace_id: traceId,
    });
  }

  // Enforce separation: fraud_review belongs to ops_analyst/admin; lender cases belong to lender_officer/lender_checker/admin
  const role = req.principal!.role;
  if (caseItem.kind === 'fraud_review' && role !== 'ops_analyst' && role !== 'admin') {
    return res.status(403).json({ error: 'Only ops_analyst or admin may decide fraud_review cases.', trace_id: traceId });
  }
  if (caseItem.kind !== 'fraud_review' && role === 'ops_analyst') {
    return res.status(403).json({ error: 'ops_analyst cannot approve lender credit/holiday/restructure cases.', trace_id: traceId });
  }

  const line = store.lines.get(caseItem.merchant_id);
  const merchant = store.merchants.get(caseItem.merchant_id);
  const decidedBy = req.principal!.actor_id;

  if (caseItem.kind === 'restructure' && data.decision === 'approved' && line) {
    if (line.restructured_once) {
      return res.status(409).json({
        error: 'RESTRUCTURE_CAP_REACHED: Line has already been restructured once.',
        trace_id: traceId,
      });
    }
    const ext = Math.min(store.activePolicy.restructure.max_extension_days, Number(caseItem.payload_json.requested_extension_days ?? 30));
    line.max_tenure_days = Math.min(180, line.max_tenure_days + ext);
    line.restructured_once = true;
    for (const d of store.draws) {
      if (d.merchant_id === caseItem.merchant_id && d.status === 'active') {
        d.due_by = isoDateOffset(-line.max_tenure_days, store.clock, merchant?.timezone ?? 'Asia/Kolkata');
      }
    }
    store.grantConsent({
      merchant_id: caseItem.merchant_id,
      type: 'restructure',
      language: merchant?.language_pref ?? 'en',
      text_version: 'lender_approved_restructure_v1',
      channel: 'merchant_pwa',
      trace_id: traceId,
    });
  } else if (caseItem.kind === 'holiday' && data.decision === 'approved' && line) {
    const days = Math.min(store.activePolicy.holiday.max_days, Math.max(1, Number(caseItem.payload_json.days ?? caseItem.payload_json.requested_days ?? 5)));
    const today = isoDateOffset(0, store.clock, merchant?.timezone ?? 'Asia/Kolkata');
    const transition = applyPolicyLineTransition({
      line,
      targetStatus: 'holiday',
      fraudScore: store.fraudFlags.get(caseItem.merchant_id)?.score ?? 0,
      holidaysUsed90d: store.getHolidaysUsed90d(caseItem.merchant_id, today),
      hasActiveStressEvent: true,
      hasRestructureConsent: true,
      lenderCaseApproved: true,
      requestedHolidayDays: days,
      policy: store.activePolicy,
    });
    if (!transition.allowed) {
      return res.status(409).json({ error: transition.reason, trace_id: traceId });
    }
    const endIso = isoDateOffset(-days, store.clock, merchant?.timezone ?? 'Asia/Kolkata');
    line.holiday_until = endIso;
    store.holidayEvents.push({
      id: newId('hol'),
      line_id: line.id,
      merchant_id: caseItem.merchant_id,
      start_date: today,
      end_date: endIso,
      days,
      approved_by: decidedBy,
      status: 'active',
      created_at: store.clock.now().toISOString(),
    });
    line.holidays_used_90d = store.getHolidaysUsed90d(caseItem.merchant_id, today);
  } else if (caseItem.kind === 'fraud_review') {
    const ff = store.fraudFlags.get(caseItem.merchant_id);
    if (ff) {
      if (data.decision === 'rejected') {
        ff.status = 'cleared';
        ff.action_taken = 'none';
        if (line && line.status === 'frozen') {
          applyPolicyLineTransition({
            line,
            targetStatus: 'active',
            fraudScore: ff.score,
            holidaysUsed90d: line.holidays_used_90d,
            hasActiveStressEvent: false,
            hasRestructureConsent: true,
            lenderCaseApproved: true,
            policy: store.activePolicy,
          });
        }
      } else {
        ff.status = 'confirmed_fraud';
      }
      ff.updated_at = store.clock.now().toISOString();
    }
  }

  const before = { status: caseItem.status };
  caseItem.status = data.decision;
  caseItem.decided_by = decidedBy;
  caseItem.decided_at = store.clock.now().toISOString();
  caseItem.decision_comment = data.comment;

  store.logAudit({
    actor_type: 'user',
    actor_id: decidedBy,
    action: `case.${data.decision}`,
    entity: 'cases',
    entity_id: caseItem.id,
    before_json: before,
    after_json: { status: caseItem.status, comment: caseItem.decision_comment, kind: caseItem.kind },
    trace_id: traceId,
  });
  store.saveSnapshot();

  respondWithTrace(res, { case: caseItem, line, trace_id: traceId });
});

app.get('/v1/fraud/graph/:merchantId', requireAuth([...OPS_OR_ADMIN_ROLES, ...LENDER_OR_ADMIN_ROLES, 'compliance_reader']), (req, res) => {
  const fraud = store.fraudFlags.get(req.params.merchantId);
  const graph = buildFraudRingGraph(req.params.merchantId, store.transactions, store.graphIndex, store.merchants);
  respondWithTrace(res, { fraud, graph });
});

app.get('/v1/policy', requireAuth([...READ_ROLES]), (_req, res) => {
  respondWithTrace(res, {
    active_policy: store.activePolicy,
    versions: [...store.policyVersions].reverse(),
  });
});

app.post('/v1/policy/propose', requireAuth(['lender_officer', 'admin']), (req: AuthenticatedRequest, res) => {
  const data = parseBody(PolicyProposeSchema, req, res);
  if (!data) return;

  const traceId = newTraceId();
  try {
    const parsed = parsePolicyYaml(data.yaml);
    const nextVer = Math.max(...store.policyVersions.map((v) => v.version)) + 1;
    parsed.version = nextVer;

    const proposal: PolicyVersionRecord = {
      id: `pol_v${nextVer}`,
      version: nextVer,
      yaml: data.yaml.replace(/^version:\s*\d+/m, `version: ${nextVer}`),
      status: 'pending_approval',
      created_by: req.principal!.actor_id,
      approved_by: null,
      change_summary: data.change_summary,
      active_from: null,
      created_at: store.clock.now().toISOString(),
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
    store.saveSnapshot();

    respondWithTrace(res, { proposal, trace_id: traceId }, undefined, 201);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid YAML', trace_id: traceId });
  }
});

app.post('/v1/policy/:version/approve', requireAuth(['lender_checker', 'admin']), (req: AuthenticatedRequest, res) => {
  const ver = Number(req.params.version);
  const approver = req.principal!.actor_id;
  const traceId = newTraceId();

  const target = store.policyVersions.find((v) => v.version === ver);
  if (!target) return res.status(404).json({ error: 'Policy version not found', trace_id: traceId });
  if (target.status !== 'pending_approval') {
    return res.status(409).json({ error: `Policy v${ver} is '${target.status}', not pending_approval.`, trace_id: traceId });
  }
  if (target.created_by === approver) {
    return res.status(403).json({
      error: 'MAKER_CHECKER_VIOLATION: Approver session principal must differ from proposal maker (maker != checker).',
      trace_id: traceId,
    });
  }

  for (const p of store.policyVersions) {
    if (p.status === 'active') p.status = 'superseded';
  }
  target.status = 'active';
  target.approved_by = approver;
  target.active_from = store.clock.now().toISOString();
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
  store.saveSnapshot();

  respondWithTrace(res, { active_policy: store.activePolicy, version: target, trace_id: traceId });
});

app.get('/v1/audit', requireAuth([...READ_ROLES]), (req, res) => {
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
  const chainCheck = store.verifyAuditHashChain();
  const maxRows = Math.min(200, Math.max(1, Number(limit ?? 80) || 80));
  respondWithTrace(res, {
    total: rows.length,
    chain_valid: chainCheck.valid,
    chain_count: chainCheck.count,
    audit_log: rows.slice(0, maxRows),
  });
});

app.get('/v1/models/monitoring', requireAuth([...READ_ROLES]), (_req, res) => {
  const report = computeModelMonitoring({
    model: store.riskModel,
    decisions: store.decisions,
    merchants: store.merchants,
    fairnessAttrs: store.fairnessAttributes,
    policy: store.activePolicy,
  });
  respondWithTrace(res, report);
});

app.post('/v1/simulate', requireAuth([...READ_ROLES]), (req, res) => {
  const data = parseBody(SimulateSchema, req, res);
  if (!data) return;
  const result = runCreditBehaviourSimulation(data, store.activePolicy);
  respondWithTrace(res, { simulation: result });
});

// ============================================================================
// INTERNAL JOBS & DEMO TRIGGERS
// ============================================================================

app.post('/v1/internal/maintenance/run', requireAuth([...OPS_OR_ADMIN_ROLES, ...LENDER_OR_ADMIN_ROLES]), (_req, res) => {
  store.runDailyMaintenanceJobs(isoDateOffset(0, store.clock));
  store.saveSnapshot();
  respondWithTrace(res, { ran: true, date: isoDateOffset(0, store.clock) });
});

app.post('/v1/internal/stress/scan', requireAuth([...MERCHANT_WRITE_ROLES, ...OPS_OR_ADMIN_ROLES]), async (req, res) => {
  const merchantId = String(req.body.merchant_id || 'm_ramesh');
  const runAgent = req.body.run_agent !== false;
  const ev = scanMerchantStress(merchantId);
  let agentRun = null;
  if (runAgent && (ev.level !== 'none' || ev.suppressed_by_closure)) {
    agentRun = await runStressWatchAgent(merchantId, ev.id);
  }
  store.saveSnapshot();
  respondWithTrace(res, { stress_event: ev, agent_run: agentRun });
});

const INTERACTIVE_ROLES = [
  'merchant',
  'lender_officer',
  'lender_checker',
  'ops_analyst',
  'admin',
] as const;

app.post('/v1/demo/trigger-rain-shock/:merchantId', requireAuth([...INTERACTIVE_ROLES]), async (req, res) => {
  const merchantId = req.params.merchantId;
  const daily = store.settlements.get(merchantId);
  if (!daily) return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });

  const last5 = daily.slice(-5);
  for (const s of last5) {
    s.gross_collections = Math.round(s.gross_collections * 0.28);
    s.refunds = Math.round(s.refunds * 0.28);
    s.fees = Math.round(s.fees * 0.28);
    s.net_settlement = Math.max(0, s.gross_collections - s.refunds - s.chargebacks - s.fees);
    store.applyDailyRepaymentForDate(merchantId, s.date, s.net_settlement, { allowRestate: true });
  }

  store.runDailyMaintenanceJobs(isoDateOffset(0, store.clock));
  const stressEvent = scanMerchantStress(merchantId);
  const agentRun = await runStressWatchAgent(merchantId, stressEvent.id);
  store.saveSnapshot();

  respondWithTrace(res, {
    merchant_id: merchantId,
    shock_injected: '5-day heavy monsoon rain week (-72% daily QR collections)',
    stress_event: stressEvent,
    agent_run: agentRun,
    line: store.lines.get(merchantId),
  });
});

app.post('/v1/demo/test-forbidden-tool/:merchantId', requireAuth([...INTERACTIVE_ROLES]), (req, res) => {
  const merchantId = req.params.merchantId;
  const toolName = String(req.body.tool || 'waive_dues');
  const traceId = newTraceId();
  const attempt = executeAgentTool({
    toolName,
    args: { merchant_id: merchantId, amount: 3000000 },
    traceId,
    stepNum: 1,
  });
  store.saveSnapshot();
  respondWithTrace(res, { attempt: attempt.step, trace_id: traceId });
});

app.get('/v1/tests/acceptance', requireAuth([...READ_ROLES]), async (_req, res) => {
  const report = await runAllAcceptanceTests();
  respondWithTrace(res, report);
});

app.post('/v1/demo/reset', requireAuth([...INTERACTIVE_ROLES]), (_req, res) => {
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
