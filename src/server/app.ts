import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import * as yaml from 'js-yaml';
import { type ZodType } from 'zod';
import { renderKfsBody, renderMessageTemplate } from '../shared/i18n.ts';
import type { LanguageCode, PolicyVersionRecord } from '../shared/types.ts';
import { MockAccountAggregatorAdapter, MockDisbursalCollectAdapter } from './adapters.ts';
import { runAllAcceptanceTests } from './acceptanceTests.ts';
import {
  type AuthenticatedRequest,
  createOtpChallenge,
  getSessionSigningSecret,
  loadStaffDirectory,
  requireAuth,
  requireMerchantScope,
  signSessionToken,
  verifyOtpChallenge,
} from './auth.ts';
import { createDemoIdentityPort } from './ports/demoIdentityAdapter.ts';
import { daysBetweenIso } from './clock.ts';
import { buildFraudRingGraph, evaluateMerchantFraud } from './fraudEngine.ts';
import { estimateInterventionBenefits } from './interventionEngine.ts';
import { analyzeSettlementLeakage } from './leakageDetector.ts';
import { computeDrawPreviewProjection } from './ledgerEngine.ts';
import { logger } from './logger.ts';
import { applyPolicyLineTransition, parsePolicyYaml } from './policyEngine.ts';
import { computeModelMonitoring } from './riskEngine.ts';
import { runCreditBehaviourSimulation } from './simulator.ts';
import { isoDateOffset, newId, newTraceId, sha256Hex, store } from './store.ts';
import {
  computeDerivedConfidence,
  executeAgentTool,
  getAgentStartupHealth,
  handleMerchantChatReply,
  runStressWatchAgent,
  scanMerchantStress,
} from './stressAgent.ts';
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
  OtpRequestSchema,
  OtpVerifySchema,
  PolicyProposeSchema,
  PolicyRollbackSchema,
  RunCollectionsSchema,
  SimulateSchema,
  SupportImpersonateSchema,
} from './validation.ts';

export interface AppOptions {
  demoMode?: boolean;
}

export function resolveDemoMode(explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') return explicit;
  if (process.env.DEMO_MODE === 'true') return true;
  if (process.env.DEMO_MODE === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

export function createApp(options: AppOptions = {}) {
  // Enforce SESSION_SECRET presence in production before serving any route
  getSessionSigningSecret();

  const demoMode = resolveDemoMode(options.demoMode);
  const identityPort = createDemoIdentityPort({ demoMode });
  const app = express();

  app.set('trust proxy', 1);
  app.use(
    helmet({
      frameguard: false, // Allow AI Studio preview iframe while keeping nosniff/referrer/HSTS
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: false,
    })
  );

  const allowedOrigins = new Set<string>(
    [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      process.env.APP_URL,
      process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined,
      ...(process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map((s) => s.trim()) : []),
    ].filter((v): v is string => Boolean(v))
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.has(origin)) return callback(null, true);
        if (
          demoMode &&
          (/^https:\/\/ais-(dev|pre)-[a-z0-9-]+\.run\.app$/i.test(origin) ||
            /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin))
        ) {
          return callback(null, true);
        }
        return callback(new Error(`Origin '${origin}' not allowed by CORS policy.`));
      },
      credentials: false,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
    })
  );

  app.use(express.json({ limit: '100kb' }));

  const httpMetrics = { requests_total: 0, errors_5xx_total: 0 };
  const startedAtMs = Date.now();

  app.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const reqTrace = req.header('X-Trace-Id') || newTraceId();
    res.setHeader('X-Trace-Id', reqTrace);
    const startNs = process.hrtime.bigint();
    httpMetrics.requests_total += 1;
    res.on('finish', () => {
      if (res.statusCode >= 500) httpMetrics.errors_5xx_total += 1;
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      if (req.path.startsWith('/v1') || req.path === '/healthz') {
        logger.info({
          trace_id: reqTrace,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          duration_ms: Number(durationMs.toFixed(2)),
          actor_id: req.principal?.actor_id ?? null,
        });
      }
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    const sqliteOk = store.sqlite.ping();
    const chain = store.verifyAuditHashChain();
    const recon = store.reconcileLedgerBalances();
    const agentHealth = getAgentStartupHealth();
    const healthy = sqliteOk && chain.valid && recon.matched;
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      sqlite: sqliteOk ? 'ok' : 'error',
      migrations_applied: store.sqlite.getSchemaVersionCount(),
      audit_chain_valid: chain.valid,
      ledger_reconciled: recon.matched,
      agent_llm: agentHealth,
      policy_version: store.activePolicy.version,
      model_version: store.riskModel.version,
      uptime_seconds: Math.floor((Date.now() - startedAtMs) / 1000),
    });
  });

  const authLimiter = rateLimit({
    windowMs: 60_000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'RATE_LIMIT_EXCEEDED: Too many authentication requests. Retry shortly.' },
  });

  const writeLimiter = rateLimit({
    windowMs: 60_000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS',
    message: { error: 'RATE_LIMIT_EXCEEDED: Too many write requests. Retry shortly.' },
  });

  app.use('/v1/auth', authLimiter);
  app.use('/v1', writeLimiter);

  const disbursalAdapter = new MockDisbursalCollectAdapter();
  const aaAdapter = new MockAccountAggregatorAdapter();

  function evaluateOverIndebtedness(merchantId: string, requestedAmount: number, line: NonNullable<ReturnType<typeof store.lines.get>>): { ok: boolean; error?: string } {
    const policyOi = store.activePolicy.over_indebtedness ?? {
      max_draws_per_7d: 3,
      max_repayment_to_income_ratio: 0.3,
    };
    const cutoff7d = new Date(store.clock.now().getTime() - 7 * 86400 * 1000).toISOString();
    const recentDraws = store.draws.filter(
      (d) => d.merchant_id === merchantId && d.drawn_at >= cutoff7d && d.status !== 'cancelled_cooling_off'
    );
    if (recentDraws.length >= policyOi.max_draws_per_7d) {
      return {
        ok: false,
        error: `OVER_INDEBTEDNESS_DRAW_VELOCITY: Maximum ${policyOi.max_draws_per_7d} draws per 7 days exceeded.`,
      };
    }

    const latestDec = [...store.decisions].reverse().find((d) => d.merchant_id === merchantId);
    const baselineDaily = latestDec?.baseline_daily ?? 0;
    if (baselineDaily > 0) {
      const projectedTotal = line.outstanding_principal + requestedAmount;
      const minDailyBurden = Math.ceil(projectedTotal / Math.max(1, line.max_tenure_days));
      const dtiRatio = minDailyBurden / baselineDaily;
      if (dtiRatio > policyOi.max_repayment_to_income_ratio) {
        return {
          ok: false,
          error: `OVER_INDEBTEDNESS_DTI_CAP: Projected daily floor burden (${(dtiRatio * 100).toFixed(1)}%) exceeds ${(policyOi.max_repayment_to_income_ratio * 100).toFixed(0)}% of baseline daily settlement.`,
        };
      }
    }
    return { ok: true };
  }

  const READ_ROLES = [
    'merchant',
    'lender_officer',
    'lender_checker',
    'ops_analyst',
    'compliance_reader',
    'admin',
  ] as const;

  // Strictly merchant-only for consents, draws, repayments, holiday responses, and chat
  const MERCHANT_WRITE_ROLES = ['merchant'] as const;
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
  // AUTHENTICATION & DIRECTORY ENDPOINTS
  // ============================================================================

  app.get('/v1/auth/config', (_req, res) => {
    if (!demoMode) {
      return respondWithTrace(res, {
        demo_mode: false,
        staff_directory: [],
        merchant_directory: [],
      });
    }
    const staff = loadStaffDirectory().map((s) => ({
      actor_id: s.actor_id,
      name: s.name,
      role: s.role,
      mock_sso_id: s.mock_sso_id,
    }));
    const merchantDirectory = Array.from(store.merchants.values())
      .filter((m) => Boolean(m.featured_scenario))
      .map((m) => ({
        merchant_id: m.id,
        shop_name: m.shop_name,
        phone: store.merchantToPhone.get(m.id) ?? '',
      }));
    respondWithTrace(res, {
      demo_mode: true,
      staff_directory: staff,
      merchant_directory: merchantDirectory,
    });
  });

  app.post('/v1/auth/session', async (req, res) => {
    const data = parseBody(AuthSessionSchema, req, res);
    if (!data) return;

    const traceId = newTraceId();
    const authResult = await identityPort.authenticate({
      actor_id: data.actor_id,
      password: data.password,
      mock_sso_id: data.mock_sso_id,
    });
    if (!authResult.ok) {
      store.logAudit({
        actor_type: 'user',
        actor_id: data.actor_id,
        action: 'auth.staff_login_denied',
        entity: 'auth',
        entity_id: data.actor_id,
        before_json: null,
        after_json: { reason: authResult.error },
        trace_id: traceId,
      });
      return res.status(authResult.status).json({ error: authResult.error, trace_id: traceId });
    }

    const principalPayload = {
      actor_id: authResult.principal.actor_id,
      role: authResult.principal.role,
    };
    const token = authResult.token;
    store.logAudit({
      actor_type: 'user',
      actor_id: authResult.principal.actor_id,
      action: 'auth.staff_login',
      entity: 'auth',
      entity_id: authResult.principal.actor_id,
      before_json: null,
      after_json: { role: authResult.principal.role, via: data.password ? 'password' : 'mock_sso' },
      trace_id: traceId,
    });
    respondWithTrace(res, { token, principal: principalPayload, trace_id: traceId });
  });

  app.post('/v1/auth/otp/request', (req, res) => {
    const data = parseBody(OtpRequestSchema, req, res);
    if (!data) return;
    const traceId = newTraceId();

    const merchantId = store.phoneToMerchantId.get(data.phone);
    if (!merchantId) {
      return res.status(404).json({ error: 'Merchant phone number not registered in directory.', trace_id: traceId });
    }

    const challenge = createOtpChallenge({
      phone: data.phone,
      merchant_id: merchantId,
      demoMode,
    });
    respondWithTrace(res, { ...challenge, trace_id: traceId });
  });

  app.post('/v1/auth/otp/verify', (req, res) => {
    const data = parseBody(OtpVerifySchema, req, res);
    if (!data) return;
    const traceId = newTraceId();

    const verified = verifyOtpChallenge({
      phone: data.phone,
      otp: data.otp,
      challenge_id: data.challenge_id,
    });
    if (!verified.ok) {
      return res.status(401).json({ error: verified.error, trace_id: traceId });
    }

    const principalPayload = {
      actor_id: verified.merchant_id,
      role: 'merchant' as const,
      merchant_id: verified.merchant_id,
    };
    const token = signSessionToken(principalPayload, 1800);
    store.logAudit({
      actor_type: 'user',
      actor_id: verified.merchant_id,
      action: 'auth.merchant_otp_login',
      entity: 'auth',
      entity_id: verified.merchant_id,
      before_json: null,
      after_json: { role: 'merchant' },
      trace_id: traceId,
    });
    respondWithTrace(res, { token, principal: principalPayload, trace_id: traceId });
  });

  app.post('/v1/support/impersonate', requireAuth(['admin']), (req: AuthenticatedRequest, res) => {
    const data = parseBody(SupportImpersonateSchema, req, res);
    if (!data) return;
    const traceId = newTraceId();

    const merchant = store.merchants.get(data.merchant_id);
    if (!merchant) {
      return res.status(404).json({ error: 'Target merchant not found.', trace_id: traceId });
    }

    const adminId = req.principal!.actor_id;
    const principalPayload = {
      actor_id: merchant.id,
      role: 'merchant' as const,
      merchant_id: merchant.id,
      impersonated_by: adminId,
    };
    // Time-boxed 15-minute impersonation token
    const token = signSessionToken(principalPayload, 900);

    store.logAudit({
      actor_type: 'user',
      actor_id: adminId,
      action: 'support.impersonate_started',
      entity: 'merchants',
      entity_id: merchant.id,
      before_json: null,
      after_json: { reason: data.reason, ttl_seconds: 900, target_merchant_id: merchant.id },
      trace_id: traceId,
    });
    store.saveSnapshot();

    respondWithTrace(res, { token, principal: principalPayload, ttl_seconds: 900, trace_id: traceId });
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

    if (req.principal?.role === 'merchant') {
      // Strictly row-scoped to the signed-in merchant; only expose non-sensitive switcher metadata in demoMode
      items = items.filter((i) => i.id === req.principal?.merchant_id || (demoMode && Boolean(i.featured_scenario)));
    } else if (featured === 'true') {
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

  app.post('/v1/merchants/:id/offer\\:evaluate', requireAuth([...LENDER_OR_ADMIN_ROLES]), (req: AuthenticatedRequest, res) => {
    const idemp = checkIdempotency(req, res);
    if (idemp === null) return;
    const merchantId = String(req.params.id);
    const merchant = store.merchants.get(merchantId);
    if (!merchant) return res.status(404).json({ error: 'Merchant not found', trace_id: newTraceId() });

    const result = store.evaluateAndInitializeLine(merchantId, isoDateOffset(0, store.clock, merchant.timezone));
    if (!result) return res.status(500).json({ error: 'Evaluation failed', trace_id: newTraceId() });

    store.saveSnapshot();
    respondWithTrace(
      res,
      {
        merchant,
        decision: result.decision,
        line: result.line,
        trace_id: result.decision.trace_id,
      },
      idemp
    );
  });

  app.get('/v1/merchants/:id/line', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
    const merchantId = String(req.params.id);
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
      fraudScore: store.fraudFlags.get(merchantId)?.score ?? 0,
      policy: store.activePolicy,
    });

    const recentCollections = store.mandateCollections
      .filter((c) => c.merchant_id === merchantId)
      .sort((a, b) => b.due_date.localeCompare(a.due_date) || b.created_at.localeCompare(a.created_at))
      .slice(0, 30);
    const pendingCollections = recentCollections.filter(
      (c) => c.status === 'due_computed' || c.status === 'notified' || c.status === 'retried' || c.status === 'failed'
    );

    respondWithTrace(res, {
      merchant,
      line,
      lender_name: store.activePolicy.lender_name,
      grievance_officer: store.activePolicy.grievance_officer,
      collection_mode: store.activePolicy.collection_mode,
      collection_config: store.activePolicy.collection,
      todays_repayment: recentRepays[0] ?? null,
      pending_collections: pendingCollections,
      recent_collections: recentCollections,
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
    const merchantId = String(req.params.id);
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
      fraudScore: fraud?.score ?? 0,
      policy: store.activePolicy,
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
    const merchantId = String(req.params.id);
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
      improvement_tip: decision.improvement_tip,
      shap: decision.shap_json,
      model_version: decision.model_version,
      primary_model: store.riskModel.primary_model,
      primary_algorithm: store.riskModel.primary_algorithm,
      policy_version: decision.policy_version,
    });
  });

  app.get('/v1/merchants/:id/leakage', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
    const merchantId = String(req.params.id);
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
      fraudScore: store.fraudFlags.get(merchantId)?.score ?? 0,
      policy: store.activePolicy,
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
      collectionMode: store.activePolicy.collection_mode,
      notificationLagHours: store.activePolicy.collection.notification_lag_hours,
      maxDebitPerAttemptPaise: store.activePolicy.collection.max_debit_per_attempt_paise,
      rail: store.activePolicy.collection.rail,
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
    const kfs = store.kfsDocuments.get(String(req.params.kfsId));
    if (!kfs) return res.status(404).json({ error: 'KFS not found', trace_id: newTraceId() });
    if (!requireMerchantScope(req, res, kfs.merchant_id)) return;

    if (data.body_hash !== kfs.body_hash) {
      return res.status(400).json({ error: 'KFS_HASH_MISMATCH: KFS body hash mismatch.', trace_id: newTraceId() });
    }
    kfs.scrolled_to_end = true;
    kfs.scroll_duration_ms = data.scroll_duration_ms;
    kfs.scrolled_at = store.clock.now().toISOString();
    store.saveSnapshot();
    respondWithTrace(res, {
      kfs_id: kfs.id,
      scrolled_to_end: true,
      body_hash: kfs.body_hash,
      scroll_duration_ms: kfs.scroll_duration_ms ?? null,
    });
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

    const oiCheck = evaluateOverIndebtedness(data.merchant_id, data.amount, line);
    if (!oiCheck.ok) {
      return res.status(400).json({ error: oiCheck.error, trace_id: traceId });
    }

    const disbRes = disbursalAdapter.disburseToBorrower({
      merchant_id: data.merchant_id,
      lender_id: line.lender_id,
      amount_paise: data.amount,
      borrower_account_masked: merchant.own_bank_account_masked,
      payee_account_masked: merchant.own_bank_account_masked,
      ref: `DRAW_${traceId}`,
      idempotency_key: idemp.cacheKey || `DRAW_${traceId}`,
    });

    if (!disbRes.success || disbRes.outbox_status !== 'settled') {
      if (disbRes.outbox_status === 'pending') {
        const nowIso = store.clock.now().toISOString();
        store.sqlite.enqueueOutbox({
          id: newId('out'),
          kind: 'disburse',
          entity_id: data.merchant_id,
          idempotency_key: idemp.cacheKey || `DRAW_${traceId}`,
          payload_json: {
            merchant_id: data.merchant_id,
            lender_id: line.lender_id,
            amount_paise: data.amount,
            borrower_account_masked: merchant.own_bank_account_masked,
            payee_account_masked: merchant.own_bank_account_masked,
          },
          status: 'pending',
          attempts: 1,
          next_retry_at: nowIso,
          last_error: disbRes.error ?? 'Rail timeout',
          external_ref: null,
          created_at: nowIso,
          updated_at: nowIso,
        });
        return res.status(503).json({ error: disbRes.error || 'Disbursal rail timed out; queued for retry.', trace_id: traceId });
      }
      return res.status(403).json({ error: disbRes.error || 'Disbursal rail did not settle.', trace_id: traceId });
    }

    const now = store.clock.now();
    const coolingUntil = new Date(now.getTime() + store.activePolicy.cooling_off_hours * 3600 * 1000).toISOString();
    const dueBy = isoDateOffset(-line.max_tenure_days, store.clock, merchant.timezone);
    const actorId = req.principal?.impersonated_by
      ? `${req.principal.impersonated_by}->${data.merchant_id}`
      : (req.principal?.actor_id ?? data.merchant_id);

    const commitRes = store.commitDrawAfterDisbursal({
      merchantId: data.merchant_id,
      line,
      kfs,
      consentId: autoDeductConsent.id,
      amount: data.amount,
      utrMock: disbRes.utr_mock,
      borrowerAccountMasked: merchant.own_bank_account_masked,
      dueBy,
      coolingUntil,
      nowIso: now.toISOString(),
      valueDate: isoDateOffset(0, store.clock, merchant.timezone),
      traceId,
      actorId,
      adapter: disbursalAdapter,
    });

    if (!commitRes.committed || !commitRes.draw) {
      return res.status(500).json({
        error: commitRes.error || 'Ledger commit failed; compensating reversal recorded.',
        trace_id: traceId,
      });
    }

    respondWithTrace(res, { draw: commitRes.draw, line, utr_mock: disbRes.utr_mock, trace_id: traceId }, idemp, 201);
  });

  app.post('/v1/draws/:drawId/cancel-cooling-off', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
    const draw = store.draws.find((d) => d.id === String(req.params.drawId));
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
    const existingInterest = Math.min(draw.accrued_interest, line.accrued_interest);
    const chargeProportionate = store.activePolicy.cooling_off_proportionate_interest ?? true;
    const nowIso = store.clock.now().toISOString();
    const todayDate = isoDateOffset(0, store.clock, merchant.timezone);

    let extraPropInterest = 0;
    let interestCharged = 0;
    let interestWaived = 0;

    if (chargeProportionate) {
      if (existingInterest > 0) {
        interestCharged = existingInterest;
      } else {
        const elapsedDays = Math.max(
          1 / 24,
          (store.clock.now().getTime() - new Date(draw.drawn_at).getTime()) / 86400_000
        );
        extraPropInterest = Math.max(1, Math.round((draw.amount * draw.apr * elapsedDays) / 365));
        interestCharged = extraPropInterest;
      }
    } else {
      interestCharged = 0;
      interestWaived = existingInterest;
    }

    const collectTotal = reversePrincipal + interestCharged;
    const colRes = disbursalAdapter.collectToLender({
      merchant_id: draw.merchant_id,
      lender_id: line.lender_id,
      amount_paise: collectTotal,
      source: 'cooling_off_return',
      ref: `COOL_REV_${draw.id}`,
    });
    if (!colRes.success || colRes.outbox_status !== 'settled') {
      return res.status(502).json({ error: colRes.error || 'Cooling-off return failed.', trace_id: traceId });
    }

    if (extraPropInterest > 0) {
      store.appendLedgerUnique({
        line_id: line.id,
        merchant_id: draw.merchant_id,
        draw_id: draw.id,
        type: 'interest',
        amount: extraPropInterest,
        principal_component: 0,
        interest_component: extraPropInterest,
        balance_after: line.outstanding_principal + line.accrued_interest + extraPropInterest,
        value_date: todayDate,
        ref: `COOL_PROP_INT_${draw.id}`,
        flow_rail: 'accrual_internal',
        created_at: nowIso,
      });
    }

    line.outstanding_principal = Math.max(0, line.outstanding_principal - reversePrincipal);
    line.accrued_interest = Math.max(0, line.accrued_interest - existingInterest);
    line.available = Math.max(0, line.limit - line.outstanding_principal);
    line.updated_at = nowIso;
    draw.outstanding_principal = 0;
    draw.accrued_interest = 0;
    draw.status = 'cancelled_cooling_off';

    if (interestWaived > 0) {
      store.appendLedgerUnique({
        line_id: line.id,
        merchant_id: draw.merchant_id,
        draw_id: draw.id,
        type: 'waiver_by_lender',
        amount: interestWaived,
        principal_component: 0,
        interest_component: interestWaived,
        balance_after: line.outstanding_principal + line.accrued_interest + reversePrincipal,
        value_date: todayDate,
        ref: `COOL_WAIVE_${draw.id}`,
        flow_rail: 'accrual_internal',
        created_at: nowIso,
      });
    }

    store.appendLedgerUnique({
      line_id: line.id,
      merchant_id: draw.merchant_id,
      draw_id: draw.id,
      type: 'cooling_off_reversal',
      amount: collectTotal,
      principal_component: reversePrincipal,
      interest_component: interestCharged,
      balance_after: line.outstanding_principal + line.accrued_interest,
      value_date: todayDate,
      ref: `COOL_OFF_${draw.id}`,
      flow_rail: 'borrower_to_lender_direct',
      created_at: nowIso,
    });

    if (line.outstanding_principal + line.accrued_interest <= 0) {
      store.cancelPendingMandatesOnClear(draw.merchant_id, nowIso);
    }

    store.logAudit({
      actor_type: 'user',
      actor_id: req.principal?.actor_id ?? draw.merchant_id,
      action: 'draw.cooling_off_cancelled',
      entity: 'draws',
      entity_id: draw.id,
      before_json: { status: 'active' },
      after_json: {
        status: 'cancelled_cooling_off',
        reversed_principal: reversePrincipal,
        interest_charged: interestCharged,
        interest_waived: interestWaived,
        cooling_off_proportionate_interest: chargeProportionate,
        penalty: 0,
      },
      trace_id: traceId,
    });
    store.saveSnapshot();

    respondWithTrace(res, {
      draw,
      line,
      penalty: 0,
      interest_charged: interestCharged,
      interest_waived: interestWaived,
      cooling_off_proportionate_interest: chargeProportionate,
      trace_id: traceId,
    });
  });

  app.get('/v1/merchants/:id/repayments', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
    const merchantId = String(req.params.id);
    if (!requireMerchantScope(req, res, merchantId)) return;
    const runs = store.repaymentRuns
      .filter((r) => r.merchant_id === merchantId)
      .sort((a, b) => b.date.localeCompare(a.date));
    const collections = store.mandateCollections
      .filter((c) => c.merchant_id === merchantId)
      .sort((a, b) => b.due_date.localeCompare(a.due_date) || b.created_at.localeCompare(a.created_at));
    respondWithTrace(res, {
      merchant_id: merchantId,
      collection_mode: store.activePolicy.collection_mode,
      repayments: runs,
      collections,
    });
  });

  app.get('/v1/merchants/:id/collections', requireAuth([...READ_ROLES]), (req: AuthenticatedRequest, res) => {
    const merchantId = String(req.params.id);
    if (!requireMerchantScope(req, res, merchantId)) return;
    const collections = store.mandateCollections
      .filter((c) => c.merchant_id === merchantId)
      .sort((a, b) => b.due_date.localeCompare(a.due_date) || b.created_at.localeCompare(a.created_at));
    respondWithTrace(res, {
      merchant_id: merchantId,
      collection_mode: store.activePolicy.collection_mode,
      collection_config: store.activePolicy.collection,
      collections,
    });
  });

  app.post('/v1/merchants/:id/repay', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
    const idemp = checkIdempotency(req, res);
    if (idemp === null) return;
    const data = parseBody(EarlyRepaySchema, req, res);
    if (!data) return;

    const merchantId = String(req.params.id);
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

    const nowIso = store.clock.now().toISOString();
    const earlyRes = store.applyEarlyRepayment({
      merchantId,
      amountPaise: payAmt,
      valueDate: isoDateOffset(0, store.clock, merchant.timezone),
      ref: colRes.utr_mock,
      nowIso,
    });

    store.logAudit({
      actor_type: 'user',
      actor_id: req.principal?.actor_id ?? merchantId,
      action: 'repayment.early_upi_collect',
      entity: 'lines',
      entity_id: line.id,
      before_json: { total_outstanding: totalOut },
      after_json: {
        paid: earlyRes.paid,
        prepayment_fee: 0,
        new_outstanding: line.outstanding_principal + line.accrued_interest,
        cancelled_pending_notices: earlyRes.cancelledPending,
      },
      trace_id: traceId,
    });
    store.saveSnapshot();

    respondWithTrace(
      res,
      { paid: payAmt, prepayment_fee: 0, utr_mock: colRes.utr_mock, line, trace_id: traceId },
      idemp
    );
  });

  app.post('/v1/merchants/:id/closed-days', requireAuth([...MERCHANT_WRITE_ROLES]), async (req: AuthenticatedRequest, res) => {
    const data = parseBody(ClosedDaysSchema, req, res);
    if (!data) return;
    const merchantId = String(req.params.id);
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
    // System automatically updates stress event & suppresses alert on closure declaration
    const stressEvent = scanMerchantStress(merchantId);
    const agentRun = stressEvent.suppressed_by_closure
      ? await runStressWatchAgent(merchantId, stressEvent.id)
      : null;
    store.saveSnapshot();
    respondWithTrace(res, { closed_day: rec, stress_event: stressEvent, agent_run: agentRun, trace_id: traceId }, undefined, 201);
  });

  app.post('/v1/merchants/:id/holiday-response', requireAuth([...MERCHANT_WRITE_ROLES]), (req: AuthenticatedRequest, res) => {
    const idemp = checkIdempotency(req, res);
    if (idemp === null) return;
    const data = parseBody(HolidayResponseSchema, req, res);
    if (!data) return;
    const merchantId = String(req.params.id);
    if (!requireMerchantScope(req, res, merchantId)) return;

    const traceId = newTraceId();
    const line = store.lines.get(merchantId);
    const merchant = store.merchants.get(merchantId);
    if (!line || !merchant) return res.status(404).json({ error: 'Not found', trace_id: traceId });

    const today = isoDateOffset(0, store.clock, merchant.timezone);

    if (data.choice === 'accept') {
      const openStressEv = [...store.stressEvents]
        .reverse()
        .find((s) => s.merchant_id === merchantId && s.level !== 'none' && s.state !== 'resolved');
      const activeStress = Boolean(openStressEv);
      const fraudScore = store.fraudFlags.get(merchantId)?.score ?? 0;
      const holidaysUsed90d = store.getHolidaysUsed90d(merchantId, today);
      const derivedConfidence = openStressEv
        ? computeDerivedConfidence({
            ev: openStressEv,
            fraudFlagged: fraudScore >= store.activePolicy.fraud.cap_threshold,
            holidaysUsed90d,
          })
        : 0.75;

      const prevStatus = line.status;
      const transition = applyPolicyLineTransition({
        line,
        targetStatus: 'holiday',
        fraudScore,
        holidaysUsed90d,
        hasActiveStressEvent: activeStress,
        hasRestructureConsent: true, // Merchant submitted accept intent; consent is persisted ONLY if gate passes
        lenderCaseApproved: false,
        requestedHolidayDays: data.days,
        confidence: derivedConfidence,
        policy: store.activePolicy,
      });

      if (!transition.allowed) {
        const reviewCase = {
          id: newId('case'),
          merchant_id: merchantId,
          kind: 'holiday' as const,
          proposed_by: 'human' as const,
          created_by_actor_id: req.principal!.actor_id,
          payload_json: { requested_days: data.days, gate_reason: transition.reason, derived_confidence: derivedConfidence },
          rationale: transition.reason,
          confidence: derivedConfidence,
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

      // Write restructure consent ONLY AFTER holiday policy gate passes!
      store.grantConsent({
        merchant_id: merchantId,
        type: 'restructure',
        language: merchant.language_pref,
        text_version: 'holiday_v1',
        trace_id: traceId,
      });

      const endIso = isoDateOffset(-data.days, store.clock, merchant.timezone);
      line.holiday_until = endIso;
      store.holidayEvents.push({
        id: newId('hol'),
        line_id: line.id,
        merchant_id: merchantId,
        start_date: today,
        end_date: endIso,
        days: data.days,
        approved_by: `policy_engine:v${store.activePolicy.version}`,
        status: 'active',
        created_at: store.clock.now().toISOString(),
      });
      line.holidays_used_90d = store.getHolidaysUsed90d(merchantId, today);
      line.updated_at = store.clock.now().toISOString();

      const realNet = (store.settlements.get(merchantId) ?? []).slice(-1)[0]?.net_settlement ?? 0;
      const todayRun = store.applyDailyRepaymentForDate(merchantId, today, realNet, { allowRestate: true });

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

      return respondWithTrace(res, { line, today_run: todayRun, trace_id: traceId }, idemp);
    }

    if (data.choice === 'talk_human') {
      const c = {
        id: newId('case'),
        merchant_id: merchantId,
        kind: 'holiday' as const,
        proposed_by: 'human' as const,
        created_by_actor_id: req.principal!.actor_id,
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
      return respondWithTrace(res, { line, case_created: c, trace_id: traceId }, idemp);
    }

    for (const s of store.stressEvents) {
      if (s.merchant_id === merchantId && s.state !== 'resolved') s.state = 'resolved';
    }
    store.saveSnapshot();
    respondWithTrace(res, { line, status: 'continuing_normal', trace_id: traceId }, idemp);
  });

  app.post('/v1/merchants/:id/chat', requireAuth([...MERCHANT_WRITE_ROLES]), async (req: AuthenticatedRequest, res) => {
    const data = parseBody(ChatSchema, req, res);
    if (!data) return;
    const merchantId = String(req.params.id);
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

    const todayIso = isoDateOffset(0, store.clock);
    const oldestOpenDueByLine = new Map<string, string>();
    for (const c of store.mandateCollections) {
      if (c.status === 'failed' || c.status === 'retried' || c.status === 'notified' || c.status === 'due_computed') {
        const prev = oldestOpenDueByLine.get(c.line_id);
        if (!prev || c.due_date < prev) oldestOpenDueByLine.set(c.line_id, c.due_date);
      }
    }
    const shortfallRunsByLine = new Map<string, string[]>();
    for (const r of store.repaymentRuns) {
      if (r.shortfall_to_arrears > 0) {
        const list = shortfallRunsByLine.get(r.line_id) ?? [];
        list.push(r.date);
        shortfallRunsByLine.set(r.line_id, list);
      }
    }

    const bucketTotals = {
      current: { count: 0, paise: 0 },
      d1_15: { count: 0, paise: 0 },
      d16_30: { count: 0, paise: 0 },
      d60_plus: { count: 0, paise: 0 },
    };
    for (const l of lines) {
      const exposure = l.outstanding_principal + l.accrued_interest;
      if (l.status === 'frozen' && exposure > 0) {
        bucketTotals.d60_plus.count += 1;
        bucketTotals.d60_plus.paise += exposure;
        continue;
      }
      if (l.arrears <= 0) {
        bucketTotals.current.count += 1;
        bucketTotals.current.paise += exposure;
        continue;
      }
      const dates = shortfallRunsByLine.get(l.id) ?? [];
      const oldestShortfall = dates.length > 0 ? dates.reduce((a, b) => (a < b ? a : b)) : oldestOpenDueByLine.get(l.id);
      const dpd = oldestShortfall ? Math.max(1, daysBetweenIso(oldestShortfall, todayIso)) : 1;
      if (dpd >= 60) {
        bucketTotals.d60_plus.count += 1;
        bucketTotals.d60_plus.paise += exposure;
      } else if (dpd >= 16) {
        bucketTotals.d16_30.count += 1;
        bucketTotals.d16_30.paise += exposure;
      } else {
        bucketTotals.d1_15.count += 1;
        bucketTotals.d1_15.paise += exposure;
      }
    }

    const dpdBuckets = [
      { bucket: 'Current (0 DPD)', count: bucketTotals.current.count, exposure_inr: Math.round(bucketTotals.current.paise / 100) },
      { bucket: '1–15 DPD (Arrears)', count: bucketTotals.d1_15.count, exposure_inr: Math.round(bucketTotals.d1_15.paise / 100) },
      { bucket: '16–30 DPD', count: bucketTotals.d16_30.count, exposure_inr: Math.round(bucketTotals.d16_30.paise / 100) },
      { bucket: '60+ DPD (Default)', count: bucketTotals.d60_plus.count, exposure_inr: Math.round(bucketTotals.d60_plus.paise / 100) },
    ];

    // Expected DLG draw computed from live 60+ DPD exposure * configured LGD over total portfolio limit
    const lgd = store.activePolicy.economics.lgd;
    const expectedLossPaise = Math.round(bucketTotals.d60_plus.paise * lgd);
    const dlgUtilisedPct =
      totalLimit > 0 ? Number(((expectedLossPaise / totalLimit) * 100).toFixed(2)) : 0;

    const collectionsSummary = {
      total: store.mandateCollections.length,
      pending: store.mandateCollections.filter(
        (c) => c.status === 'due_computed' || c.status === 'notified' || c.status === 'retried'
      ).length,
      collected: store.mandateCollections.filter((c) => c.status === 'collected').length,
      failed: store.mandateCollections.filter((c) => c.status === 'failed').length,
      cancelled: store.mandateCollections.filter((c) => c.status === 'cancelled').length,
    };

    respondWithTrace(res, {
      lender_id: store.activePolicy.lender_id,
      lender_name: store.activePolicy.lender_name,
      policy_version: store.activePolicy.version,
      collection_mode: store.activePolicy.collection_mode,
      max_apr_cap: store.activePolicy.welfare.max_apr_cap,
      collections_summary: collectionsSummary,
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
          ? estimateInterventionBenefits({ line, stress, pd: dec.pd, policy: store.activePolicy })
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

    const caseItem = store.cases.find((c) => c.id === String(req.params.id));
    const traceId = newTraceId();
    if (!caseItem) return res.status(404).json({ error: 'Case not found', trace_id: traceId });
    if (caseItem.status !== 'open') {
      return res.status(409).json({
        error: `CASE_ALREADY_DECIDED: Case '${caseItem.id}' is already '${caseItem.status}'.`,
        trace_id: traceId,
      });
    }

    const decidedBy = req.principal!.actor_id;
    if (caseItem.created_by_actor_id && caseItem.created_by_actor_id === decidedBy) {
      return res.status(403).json({
        error: 'MAKER_CHECKER_VIOLATION: Principal cannot decide a case they created.',
        trace_id: traceId,
      });
    }

    const role = req.principal!.role;
    if (caseItem.kind === 'fraud_review' && role !== 'ops_analyst' && role !== 'admin') {
      return res.status(403).json({ error: 'Only ops_analyst or admin may decide fraud_review cases.', trace_id: traceId });
    }
    if (caseItem.kind !== 'fraud_review' && role === 'ops_analyst') {
      return res.status(403).json({ error: 'ops_analyst cannot approve lender credit/holiday/restructure cases.', trace_id: traceId });
    }

    const line = store.lines.get(caseItem.merchant_id);
    const merchant = store.merchants.get(caseItem.merchant_id);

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
    const merchantId = String(req.params.merchantId);
    const fraud = store.fraudFlags.get(merchantId);
    const graph = buildFraudRingGraph(merchantId, store.transactions, store.graphIndex, store.merchants);
    respondWithTrace(res, { fraud, graph });
  });

  app.get('/v1/policy', requireAuth([...READ_ROLES]), (_req, res) => {
    respondWithTrace(res, {
      active_policy: store.activePolicy,
      versions: [...store.policyVersions].reverse(),
    });
  });

  app.get('/v1/policy/diff', requireAuth([...READ_ROLES]), (req, res) => {
    const versions = store.policyVersions;
    const toVer = Number(req.query.to ?? versions[versions.length - 1]?.version ?? store.activePolicy.version);
    const fromVer = Number(req.query.from ?? Math.max(1, toVer - 1));
    const fromRec = versions.find((v) => v.version === fromVer);
    const toRec = versions.find((v) => v.version === toVer);
    if (!fromRec || !toRec) {
      return res.status(404).json({ error: `Policy version ${!fromRec ? fromVer : toVer} not found.`, trace_id: newTraceId() });
    }

    const flatten = (obj: unknown, prefix = ''): Record<string, string> => {
      const out: Record<string, string> = {};
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) {
          const pathKey = prefix ? `${prefix}.${k}` : k;
          Object.assign(out, flatten(v, pathKey));
        }
      } else {
        out[prefix] = JSON.stringify(obj);
      }
      return out;
    };

    const flatFrom = flatten(yaml.load(fromRec.yaml));
    const flatTo = flatten(yaml.load(toRec.yaml));
    const allKeys = Array.from(new Set([...Object.keys(flatFrom), ...Object.keys(flatTo)])).sort();
    const changedFields: Array<{ path: string; from: string | null; to: string | null }> = [];
    for (const key of allKeys) {
      if (flatFrom[key] !== flatTo[key]) {
        changedFields.push({ path: key, from: flatFrom[key] ?? null, to: flatTo[key] ?? null });
      }
    }

    const fromLines = fromRec.yaml.split('\n');
    const toLines = toRec.yaml.split('\n');
    const maxLen = Math.max(fromLines.length, toLines.length);
    const unifiedDiff: string[] = [];
    for (let i = 0; i < maxLen; i++) {
      const a = fromLines[i];
      const b = toLines[i];
      if (a !== b) {
        if (a !== undefined) unifiedDiff.push(`- ${a}`);
        if (b !== undefined) unifiedDiff.push(`+ ${b}`);
      }
    }

    respondWithTrace(res, {
      from_version: fromVer,
      to_version: toVer,
      changed_fields: changedFields,
      unified_diff: unifiedDiff,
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
        active_from: data.active_from ?? null,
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
        after_json: { proposed_version: nextVer, change_summary: proposal.change_summary, active_from: proposal.active_from },
        trace_id: traceId,
      });
      store.saveSnapshot();

      respondWithTrace(res, { proposal, trace_id: traceId }, undefined, 201);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid YAML', trace_id: traceId });
    }
  });

  app.post('/v1/policy/:version/rollback', requireAuth(['lender_officer', 'admin']), (req: AuthenticatedRequest, res) => {
    const data = parseBody(PolicyRollbackSchema, req, res);
    if (!data) return;

    const targetVer = Number(req.params.version);
    const traceId = newTraceId();
    const source = store.policyVersions.find((v) => v.version === targetVer);
    if (!source) {
      return res.status(404).json({ error: `Policy version ${targetVer} not found.`, trace_id: traceId });
    }
    if (source.version === store.activePolicy.version) {
      return res.status(409).json({ error: `Policy v${targetVer} is already the active policy.`, trace_id: traceId });
    }

    const nextVer = Math.max(...store.policyVersions.map((v) => v.version)) + 1;
    const clonedYaml = source.yaml.replace(/^version:\s*\d+/m, `version: ${nextVer}`);
    parsePolicyYaml(clonedYaml);

    const proposal: PolicyVersionRecord = {
      id: `pol_v${nextVer}`,
      version: nextVer,
      yaml: clonedYaml,
      status: 'pending_approval',
      created_by: req.principal!.actor_id,
      approved_by: null,
      change_summary: `Rollback to v${targetVer}: ${data.reason}`,
      active_from: data.active_from ?? null,
      rollback_from_version: targetVer,
      created_at: store.clock.now().toISOString(),
    };
    store.policyVersions.push(proposal);

    store.logAudit({
      actor_type: 'user',
      actor_id: proposal.created_by,
      action: 'policy.rollback_proposed',
      entity: 'policy_versions',
      entity_id: proposal.id,
      before_json: { active_version: store.activePolicy.version },
      after_json: { proposed_version: nextVer, rollback_from_version: targetVer, reason: data.reason },
      trace_id: traceId,
    });
    store.saveSnapshot();

    respondWithTrace(res, { proposal, rolled_back_to: targetVer, trace_id: traceId }, undefined, 201);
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
        error: 'MAKER_CHECKER_VIOLATION: Approver session principal must differ from proposal maker (maker != checker), including admin.',
        trace_id: traceId,
      });
    }

    const nowIso = store.clock.now().toISOString();
    const isFutureEffective = Boolean(target.active_from && target.active_from > nowIso);

    if (isFutureEffective) {
      target.status = 'scheduled';
      target.approved_by = approver;
    } else {
      for (const p of store.policyVersions) {
        if (p.status === 'active') p.status = 'superseded';
      }
      target.status = 'active';
      target.approved_by = approver;
      target.active_from = nowIso;
      store.activePolicy = parsePolicyYaml(target.yaml);
    }

    // Grandfathering count: existing lines with active balances preserve their drawn/contracted APR & share rate
    const grandfatheredLines = Array.from(store.lines.values()).filter(
      (l) => l.outstanding_principal > 0 || l.accrued_interest > 0
    ).length;

    store.logAudit({
      actor_type: 'user',
      actor_id: approver,
      action: isFutureEffective ? 'policy.scheduled_maker_checker' : 'policy.approved_maker_checker',
      entity: 'policy_versions',
      entity_id: target.id,
      before_json: { maker: target.created_by },
      after_json: {
        version: target.version,
        checker: approver,
        status: target.status,
        active_from: target.active_from,
        grandfathered_lines_count: grandfatheredLines,
      },
      trace_id: traceId,
    });
    store.saveSnapshot();

    respondWithTrace(res, {
      active_policy: store.activePolicy,
      version: target,
      grandfathered_lines_count: grandfatheredLines,
      trace_id: traceId,
    });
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

  app.get('/v1/metrics', requireAuth([...OPS_OR_ADMIN_ROLES, ...LENDER_OR_ADMIN_ROLES, 'compliance_reader']), (_req, res) => {
    const recon = store.reconcileLedgerBalances();
    const outboxAll = store.sqlite.listOutbox();
    const allCols = store.mandateCollections;
    respondWithTrace(res, {
      http: httpMetrics,
      ledger: {
        total_entries: store.ledger.all().length,
        reconciled: recon.matched,
        checked_lines: recon.checked_lines,
        mismatches: recon.mismatched_lines.length,
      },
      outbox: {
        total: outboxAll.length,
        pending: outboxAll.filter((o) => o.status === 'pending').length,
        settled: outboxAll.filter((o) => o.status === 'settled').length,
        failed: outboxAll.filter((o) => o.status === 'failed').length,
      },
      collections: {
        mode: store.activePolicy.collection_mode,
        total: allCols.length,
        notified: allCols.filter((c) => c.status === 'notified').length,
        collected: allCols.filter((c) => c.status === 'collected').length,
        failed: allCols.filter((c) => c.status === 'failed').length,
        retried: allCols.filter((c) => c.status === 'retried').length,
        cancelled: allCols.filter((c) => c.status === 'cancelled').length,
      },
      counters: store.metricsCounters,
    });
  });

  app.get('/v1/tests/acceptance', requireAuth([...READ_ROLES]), async (_req, res) => {
    const report = await runAllAcceptanceTests();
    respondWithTrace(res, report);
  });

  // ============================================================================
  // INTERNAL JOBS & DEMO TRIGGERS (Mounted ONLY when DEMO_MODE=true)
  // ============================================================================

  if (demoMode) {
    app.post('/v1/internal/maintenance/run', requireAuth([...OPS_OR_ADMIN_ROLES, ...LENDER_OR_ADMIN_ROLES]), (_req, res) => {
      store.runDailyMaintenanceJobs(isoDateOffset(0, store.clock));
      store.saveSnapshot();
      respondWithTrace(res, { ran: true, date: isoDateOffset(0, store.clock) });
    });

    app.post('/v1/internal/reconcile', requireAuth([...OPS_OR_ADMIN_ROLES, ...LENDER_OR_ADMIN_ROLES]), (_req, res) => {
      const recon = store.reconcileLedgerBalances();
      store.saveSnapshot();
      respondWithTrace(res, recon);
    });

    app.post('/v1/internal/outbox/retry', requireAuth([...OPS_OR_ADMIN_ROLES, ...LENDER_OR_ADMIN_ROLES]), (_req, res) => {
      const result = store.processOutboxRetries(disbursalAdapter);
      store.saveSnapshot();
      respondWithTrace(res, result);
    });

    app.post('/v1/internal/collections/run', requireAuth([...OPS_OR_ADMIN_ROLES, ...LENDER_OR_ADMIN_ROLES]), (req, res) => {
      const data = parseBody(RunCollectionsSchema, req, res);
      if (!data) return;
      const traceId = newTraceId();
      const summary = store.processMandateCollections({
        nowIso: data.as_of_iso,
        merchantId: data.merchant_id,
        adapter: disbursalAdapter,
        simulateFailureForMerchant: data.simulate_failure_reason
          ? () => data.simulate_failure_reason!
          : undefined,
      });
      store.saveSnapshot();
      respondWithTrace(res, {
        collection_mode: store.activePolicy.collection_mode,
        summary,
        trace_id: traceId,
      });
    });

    app.post('/v1/internal/stress/scan', requireAuth([...OPS_OR_ADMIN_ROLES]), async (req, res) => {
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

    const INTERACTIVE_DEMO_ROLES = [
      'merchant',
      'lender_officer',
      'lender_checker',
      'ops_analyst',
      'admin',
    ] as const;

    app.post('/v1/demo/trigger-rain-shock/:merchantId', requireAuth([...INTERACTIVE_DEMO_ROLES]), async (req: AuthenticatedRequest, res) => {
      const merchantId = String(req.params.merchantId);
      if (!requireMerchantScope(req, res, merchantId)) return;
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

    app.post('/v1/demo/test-forbidden-tool/:merchantId', requireAuth([...INTERACTIVE_DEMO_ROLES]), (req: AuthenticatedRequest, res) => {
      const merchantId = String(req.params.merchantId);
      if (!requireMerchantScope(req, res, merchantId)) return;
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

    app.post('/v1/demo/reset', requireAuth([...INTERACTIVE_DEMO_ROLES]), (_req, res) => {
      store.seedAll(20261214);
      respondWithTrace(res, { reset: true, message: 'Synthetic demo environment restored to initial seed.' });
    });
  }

  // Error handler (including CORS rejections)
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.message.includes('CORS') ? 403 : 500;
    res.status(status).json({ error: err.message || 'Internal Server Error', trace_id: newTraceId() });
  });

  return app;
}
