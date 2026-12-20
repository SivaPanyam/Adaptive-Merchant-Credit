import crypto from 'node:crypto';
import type {
  CaseRecord,
  ConsentRecord,
  ConsentType,
  LanguageCode,
  PolicyConfig,
  SettlementDaily,
} from '../../shared/types.ts';
import { MockDisbursalCollectAdapter, MockMessengerAdapter } from '../adapters.ts';
import { type Clock, systemClock } from '../clock.ts';
import type {
  CloudEventEnvelope,
  ConsentPort,
  EmbeddedPorts,
  EventExport,
  ExternalRiskSignals,
  IdentityPort,
  IdentityPrincipal,
  LenderDecisionPort,
  LenderDecisionRequest,
  LenderDecisionResponse,
  MandateCollectionPort,
  MessagingPort,
  OutboundMessageRequest,
  OutboundMessageResult,
  PreDebitNoticeRequest,
  PreDebitNoticeResult,
  RiskSignalPort,
  SettlementEvent,
  SettlementEventSource,
  SupportCasePort,
} from './types.ts';

export class MockSettlementEventSource implements SettlementEventSource {
  private readonly byMerchant = new Map<string, SettlementDaily[]>();
  private readonly listeners = new Set<(event: SettlementEvent) => void>();

  seed(merchantId: string, rows: SettlementDaily[]) {
    this.byMerchant.set(merchantId, [...rows].sort((a, b) => a.date.localeCompare(b.date)));
  }

  emit(event: SettlementEvent) {
    const existing = this.byMerchant.get(event.merchant_id) ?? [];
    existing.push({
      id: `st_${event.merchant_id}_${event.date}`,
      merchant_id: event.merchant_id,
      date: event.date,
      gross_collections: event.gross_collections_paise,
      refunds: event.refunds_paise,
      chargebacks: event.chargebacks_paise,
      fees: event.fees_paise,
      net_settlement: event.net_settlement_paise,
      txn_count: event.txn_count,
      unique_payers: event.unique_payers,
      repeat_payer_ratio: 0.3,
      top1_payer_share: 0.08,
      top5_hhi: 0.22,
      uniform_ticket_score: 0.2,
      device_heartbeat_ok: true,
    });
    this.byMerchant.set(event.merchant_id, existing);
    for (const listener of this.listeners) listener(event);
  }

  getDailySettlements(merchantId: string, opts?: { fromDate?: string; toDate?: string }): SettlementDaily[] {
    const rows = this.byMerchant.get(merchantId) ?? [];
    return rows.filter((r) => {
      if (opts?.fromDate && r.date < opts.fromDate) return false;
      if (opts?.toDate && r.date > opts.toDate) return false;
      return true;
    });
  }

  getLatestDate(merchantId: string): string | null {
    const rows = this.byMerchant.get(merchantId) ?? [];
    return rows.length > 0 ? rows[rows.length - 1].date : null;
  }

  subscribe(listener: (event: SettlementEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export class MockIdentityPort implements IdentityPort {
  private readonly tokens = new Map<string, IdentityPrincipal>();
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  async authenticate(credentials: {
    actor_id?: string;
    password?: string;
    mock_sso_id?: string;
    host_token?: string;
  }) {
    if (credentials.host_token) {
      const existing = this.tokens.get(credentials.host_token);
      if (existing) return { ok: true as const, principal: existing, token: credentials.host_token };
      return { ok: false as const, status: 401, error: 'Invalid host token' };
    }
    if (!credentials.actor_id || (!credentials.mock_sso_id && !credentials.password)) {
      return { ok: false as const, status: 400, error: 'Missing credentials' };
    }
    const isMerchant = credentials.actor_id.startsWith('m_');
    const token = `mock_tok_${crypto.randomBytes(8).toString('hex')}`;
    const principal: IdentityPrincipal = {
      actor_id: credentials.actor_id,
      role: isMerchant ? 'merchant' : 'lender_officer',
      ...(isMerchant ? { merchant_id: credentials.actor_id } : {}),
      expires_at_iso: new Date(this.clock.now().getTime() + 1800_000).toISOString(),
    };
    this.tokens.set(token, principal);
    return { ok: true as const, principal, token };
  }

  async verifyToken(token: string): Promise<IdentityPrincipal | null> {
    const p = this.tokens.get(token) ?? null;
    if (!p) return null;
    if (Date.parse(p.expires_at_iso) < this.clock.now().getTime()) {
      this.tokens.delete(token);
      return null;
    }
    return p;
  }

  resolveMerchantId(principal: IdentityPrincipal): string | null {
    return principal.role === 'merchant' ? principal.merchant_id ?? principal.actor_id : null;
  }
}

export class MockConsentPort implements ConsentPort {
  private readonly records: ConsentRecord[] = [];
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  hasActiveConsent(merchantId: string, type: ConsentType): boolean {
    const latest = [...this.records]
      .reverse()
      .find((r) => r.merchant_id === merchantId && r.type === type);
    return Boolean(latest && !latest.revoked_at);
  }

  getConsents(merchantId: string): ConsentRecord[] {
    return this.records.filter((r) => r.merchant_id === merchantId);
  }

  grantConsent(params: {
    merchant_id: string;
    type: ConsentType;
    language: LanguageCode;
    text_version: string;
  }): ConsentRecord {
    const rec: ConsentRecord = {
      id: `cns_${crypto.randomBytes(5).toString('hex')}`,
      merchant_id: params.merchant_id,
      type: params.type,
      language: params.language,
      text_version: params.text_version,
      granted_at: this.clock.now().toISOString(),
      revoked_at: null,
      channel: 'merchant_pwa',
    };
    this.records.push(rec);
    return rec;
  }

  revokeConsent(params: { merchant_id: string; type: ConsentType; reason?: string }): ConsentRecord | null {
    const latest = [...this.records]
      .reverse()
      .find((r) => r.merchant_id === params.merchant_id && r.type === params.type && !r.revoked_at);
    if (!latest) return null;
    latest.revoked_at = this.clock.now().toISOString();
    return latest;
  }
}

export class MockMessagingPort implements MessagingPort {
  private readonly messenger = new MockMessengerAdapter();
  private readonly sentLog: OutboundMessageResult[] = [];
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  checkCompliance(params: Parameters<MessagingPort['checkCompliance']>[0]) {
    return this.messenger.checkCompliance({ ...params, clock: params.clock ?? this.clock });
  }

  send(
    req: OutboundMessageRequest,
    ctx: {
      hasContactConsent: boolean;
      recentOutbound3d: number;
      recentOutbound30d: number;
      policy: PolicyConfig;
      clock?: Clock;
    }
  ): OutboundMessageResult {
    const compliance = this.checkCompliance({
      body: req.body,
      language: req.language,
      hasContactConsent: ctx.hasContactConsent,
      recentOutbound3d: ctx.recentOutbound3d,
      recentOutbound30d: ctx.recentOutbound30d,
      policy: ctx.policy,
      timeZone: req.time_zone,
      clock: ctx.clock ?? this.clock,
      templateId: req.template_id,
    });
    const result: OutboundMessageResult = {
      sent: compliance.passed,
      message_id: `msg_${crypto.randomBytes(5).toString('hex')}`,
      status: compliance.passed ? 'sent' : compliance.block_reason ?? 'blocked_compliance',
      compliance,
      ts: (ctx.clock ?? this.clock).now().toISOString(),
    };
    this.sentLog.push(result);
    return result;
  }
}

export class MockSupportCasePort implements SupportCasePort {
  private readonly cases = new Map<string, CaseRecord>();
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  createCase(req: Parameters<SupportCasePort['createCase']>[0]): CaseRecord {
    const id = `cas_${crypto.randomBytes(5).toString('hex')}`;
    const rec: CaseRecord = {
      id,
      merchant_id: req.merchant_id,
      kind: req.kind,
      proposed_by: req.created_by === 'agent' ? 'agent' : 'human',
      created_by_actor_id: req.created_by,
      payload_json: {
        lender_id: req.lender_id,
        proposed_action: req.proposed_action ?? '',
        ...(req.evidence ?? {}),
      },
      rationale: req.reason,
      status: 'open',
      assigned_to: req.lender_id,
      decided_by: null,
      decided_at: null,
      trace_id: `trc_${crypto.randomBytes(4).toString('hex')}`,
      created_at: this.clock.now().toISOString(),
    };
    this.cases.set(id, rec);
    return rec;
  }

  listCases(filter?: { merchant_id?: string; status?: CaseRecord['status'] }): CaseRecord[] {
    return Array.from(this.cases.values()).filter((c) => {
      if (filter?.merchant_id && c.merchant_id !== filter.merchant_id) return false;
      if (filter?.status && c.status !== filter.status) return false;
      return true;
    });
  }

  getCase(caseId: string): CaseRecord | null {
    return this.cases.get(caseId) ?? null;
  }

  decideCase(params: {
    case_id: string;
    decision: 'approved' | 'rejected' | 'resolved';
    actor_id: string;
    comment: string;
  }): CaseRecord | null {
    const rec = this.cases.get(params.case_id);
    if (!rec) return null;
    rec.status = params.decision;
    rec.decided_by = params.actor_id;
    rec.decision_comment = params.comment;
    rec.decided_at = this.clock.now().toISOString();
    return rec;
  }
}

export class MockLenderDecisionPort implements LenderDecisionPort {
  private readonly decisions: LenderDecisionResponse[] = [];
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  evaluateAndDecide(req: LenderDecisionRequest): LenderDecisionResponse {
    const selected = req.proposed_options[0] ?? 'none';
    const approved = selected !== 'human_review' && req.signals.fraud_signal_score < 40;
    return {
      decision_id: `ldec_${crypto.randomBytes(5).toString('hex')}`,
      lender_id: req.lender_id,
      merchant_id: req.merchant_id,
      advisory_only: true,
      selected_action: selected,
      approved,
      decided_by: `mock_lender_engine:${req.lender_id}`,
      reason: `Advisory decision evaluated for ${req.trigger} (${req.reason_codes.join(', ') || 'none'})`,
      recorded_at: this.clock.now().toISOString(),
    };
  }

  recordDecision(decision: LenderDecisionResponse): void {
    this.decisions.push(decision);
  }

  getDecisions(merchantId: string): LenderDecisionResponse[] {
    return this.decisions.filter((d) => d.merchant_id === merchantId);
  }
}

export class MockMandateCollectionPort implements MandateCollectionPort {
  private readonly inner = new MockDisbursalCollectAdapter();
  private readonly clock: Clock;
  private readonly noticeLagHours: number;

  constructor(clock: Clock = systemClock, noticeLagHours = 24) {
    this.clock = clock;
    this.noticeLagHours = noticeLagHours;
  }

  disburseToBorrower(req: Parameters<MandateCollectionPort['disburseToBorrower']>[0]) {
    return this.inner.disburseToBorrower(req);
  }

  collectToLender(req: Parameters<MandateCollectionPort['collectToLender']>[0]) {
    return this.inner.collectToLender({
      ...req,
      attempted_at_iso: req.attempted_at_iso ?? this.clock.now().toISOString(),
    });
  }

  createPreDebitNotice(req: PreDebitNoticeRequest): PreDebitNoticeResult {
    const nowMs = this.clock.now().getTime();
    const earliestMs = nowMs + this.noticeLagHours * 3600_000;
    if (!Number.isInteger(req.amount_paise) || req.amount_paise <= 0) {
      return {
        notice_id: '',
        status: 'rejected',
        notified_at_iso: new Date(nowMs).toISOString(),
        earliest_debit_at_iso: new Date(earliestMs).toISOString(),
        error: 'amount_paise must be a positive integer',
      };
    }
    return {
      notice_id: `pdn_${crypto.randomBytes(5).toString('hex')}`,
      status: 'notified',
      notified_at_iso: new Date(nowMs).toISOString(),
      earliest_debit_at_iso: new Date(earliestMs).toISOString(),
    };
  }

  getMandateStatus(merchantId: string) {
    return {
      mandate_id: `mnd_${merchantId}`,
      active: true,
      max_debit_paise: 1_500_000, // ₹15,000 no-AFA e-mandate ceiling [CONFIRM]
      rail: 'upi_autopay' as const,
    };
  }
}

export class MockRiskSignalPort implements RiskSignalPort {
  private readonly signals = new Map<string, ExternalRiskSignals>();
  private readonly advisoryReports: Array<Parameters<RiskSignalPort['reportAdvisorySignal']>[0]> = [];
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  setMerchantSignals(sig: ExternalRiskSignals) {
    this.signals.set(sig.merchant_id, sig);
  }

  getMerchantSignals(merchantId: string): ExternalRiskSignals {
    return (
      this.signals.get(merchantId) ?? {
        merchant_id: merchantId,
        fraud_risk_score: 5,
        device_integrity_ok: true,
        velocity_alert: false,
        source: 'mock_host_risk_platform',
        as_of_iso: this.clock.now().toISOString(),
      }
    );
  }

  reportAdvisorySignal(signal: Parameters<RiskSignalPort['reportAdvisorySignal']>[0]): void {
    this.advisoryReports.push(signal);
  }
}

export class MockEventExport implements EventExport {
  private readonly published: CloudEventEnvelope[] = [];

  publish<T extends Record<string, unknown>>(event: CloudEventEnvelope<T>) {
    this.published.push(event);
    return { accepted: true, id: event.id };
  }

  async flush() {
    return { flushed: this.published.length };
  }

  getPublished(): CloudEventEnvelope[] {
    return [...this.published];
  }
}

export function createMockPorts(clock: Clock = systemClock): EmbeddedPorts {
  return {
    settlements: new MockSettlementEventSource(),
    identity: new MockIdentityPort(clock),
    consent: new MockConsentPort(clock),
    messaging: new MockMessagingPort(clock),
    supportCases: new MockSupportCasePort(clock),
    lenderDecision: new MockLenderDecisionPort(clock),
    mandateCollection: new MockMandateCollectionPort(clock),
    riskSignals: new MockRiskSignalPort(clock),
    eventExport: new MockEventExport(),
  };
}
