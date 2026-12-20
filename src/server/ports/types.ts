import type {
  CaseRecord,
  ConsentRecord,
  ConsentType,
  LanguageCode,
  MessageRecord,
  PolicyConfig,
  SettlementDaily,
  UserRole,
} from '../../shared/types.ts';
import type {
  CollectRequest,
  CollectResult,
  ComplianceCheckResult,
  DisbursalRequest,
  DisbursalResult,
} from '../adapters.ts';
import type { Clock } from '../clock.ts';

/**
 * Port 1: Read-only settlement event source (stream + batch).
 * All money amounts are integer paise.
 */
export interface SettlementEvent {
  merchant_id: string;
  date: string; // YYYY-MM-DD
  gross_collections_paise: number;
  refunds_paise: number;
  chargebacks_paise: number;
  fees_paise: number;
  net_settlement_paise: number;
  txn_count: number;
  unique_payers: number;
}

export interface SettlementEventSource {
  getDailySettlements(merchantId: string, opts?: { fromDate?: string; toDate?: string }): SettlementDaily[];
  getLatestDate(merchantId: string): string | null;
  subscribe(listener: (event: SettlementEvent) => void): () => void;
}

/**
 * Port 2: Host Identity / SSO boundary (no separate login inside embedded mode).
 */
export interface IdentityPrincipal {
  actor_id: string;
  role: UserRole;
  merchant_id?: string;
  lender_id?: string;
  impersonated_by?: string;
  expires_at_iso: string;
}

export interface IdentityPort {
  authenticate(credentials: {
    actor_id?: string;
    password?: string;
    mock_sso_id?: string;
    host_token?: string;
  }): Promise<{ ok: true; principal: IdentityPrincipal; token: string } | { ok: false; status: number; error: string }>;
  verifyToken(token: string): Promise<IdentityPrincipal | null>;
  resolveMerchantId(principal: IdentityPrincipal): string | null;
}

/**
 * Port 3: Consent manager boundary (grant, revoke, verify purpose-scoped consent).
 */
export interface ConsentPort {
  hasActiveConsent(merchantId: string, type: ConsentType): boolean;
  getConsents(merchantId: string): ConsentRecord[];
  grantConsent(params: {
    merchant_id: string;
    type: ConsentType;
    language: LanguageCode;
    text_version: string;
  }): ConsentRecord;
  revokeConsent(params: {
    merchant_id: string;
    type: ConsentType;
    reason?: string;
  }): ConsentRecord | null;
}

/**
 * Port 4: Outbound messaging boundary (push, WhatsApp, IVR, Soundbox).
 */
export interface OutboundMessageRequest {
  merchant_id: string;
  channel: 'app' | 'whatsapp' | 'sms' | 'ivr' | 'soundbox';
  language: LanguageCode;
  template_id: string;
  body: string;
  time_zone?: string;
}

export interface OutboundMessageResult {
  sent: boolean;
  message_id: string;
  status: MessageRecord['status'];
  compliance: ComplianceCheckResult;
  ts: string;
}

export interface MessagingPort {
  checkCompliance(params: {
    body: string;
    language: LanguageCode;
    hasContactConsent: boolean;
    recentOutbound3d: number;
    recentOutbound30d: number;
    policy: PolicyConfig;
    timeZone?: string;
    clock?: Clock;
    templateId?: string;
  }): ComplianceCheckResult;
  send(req: OutboundMessageRequest, ctx: {
    hasContactConsent: boolean;
    recentOutbound3d: number;
    recentOutbound30d: number;
    policy: PolicyConfig;
    clock?: Clock;
  }): OutboundMessageResult;
}

/**
 * Port 5: Support ticketing / servicing case workflow.
 */
export interface CreateSupportCaseRequest {
  merchant_id: string;
  lender_id: string;
  kind: CaseRecord['kind'];
  reason: string;
  proposed_action?: string;
  evidence?: Record<string, unknown>;
  created_by: string;
}

export interface SupportCasePort {
  createCase(req: CreateSupportCaseRequest): CaseRecord;
  listCases(filter?: { merchant_id?: string; status?: CaseRecord['status'] }): CaseRecord[];
  getCase(caseId: string): CaseRecord | null;
  decideCase(params: {
    case_id: string;
    decision: 'approved' | 'rejected' | 'resolved';
    actor_id: string;
    comment: string;
  }): CaseRecord | null;
}

/**
 * Port 6: Lender decision engine boundary (advisory by default; lender decides).
 */
export interface LenderDecisionRequest {
  lender_id: string;
  merchant_id: string;
  trigger: 'stress_early_warning' | 'repeat_offer' | 'hardship_request' | 'leakage_review';
  signals: {
    stress_score: number; // 0..100
    fraud_signal_score: number; // 0..100
    estimated_drop_pct: number;
    leakage_detected: boolean;
  };
  reason_codes: string[];
  proposed_options: Array<'none' | 'nudge_only' | 'holiday' | 'restructure' | 'human_review' | 'rate_stepdown'>;
}

export interface LenderDecisionResponse {
  decision_id: string;
  lender_id: string;
  merchant_id: string;
  advisory_only: boolean;
  selected_action: 'none' | 'nudge_only' | 'holiday' | 'restructure' | 'human_review' | 'rate_stepdown';
  approved: boolean;
  decided_by: string;
  reason: string;
  recorded_at: string;
}

export interface LenderDecisionPort {
  evaluateAndDecide(req: LenderDecisionRequest): LenderDecisionResponse;
  recordDecision(decision: LenderDecisionResponse): void;
  getDecisions(merchantId: string): LenderDecisionResponse[];
}

/**
 * Port 7: Mandate collection & lender-borrower direct disbursal rail boundary.
 */
export interface PreDebitNoticeRequest {
  merchant_id: string;
  lender_id: string;
  mandate_id: string;
  amount_paise: number;
  scheduled_for_iso: string;
  idempotency_key: string;
}

export interface PreDebitNoticeResult {
  notice_id: string;
  status: 'notified' | 'rejected';
  notified_at_iso: string;
  earliest_debit_at_iso: string; // >= notified_at + lag (24h under RBI e-mandate framework [CONFIRM])
  error?: string;
}

export interface MandateCollectionPort {
  disburseToBorrower(req: DisbursalRequest): DisbursalResult;
  collectToLender(req: CollectRequest): CollectResult;
  createPreDebitNotice(req: PreDebitNoticeRequest): PreDebitNoticeResult;
  getMandateStatus(merchantId: string): {
    mandate_id: string;
    active: boolean;
    max_debit_paise: number;
    rail: 'upi_autopay' | 'enach';
  };
}

/**
 * Port 8: External risk / fraud signal consumer (never duplicate host fraud systems).
 * Never exposes merchant archetype or protected attributes.
 */
export interface ExternalRiskSignals {
  merchant_id: string;
  fraud_risk_score: number; // 0..100
  device_integrity_ok: boolean;
  velocity_alert: boolean;
  source: string;
  as_of_iso: string;
}

export interface RiskSignalPort {
  getMerchantSignals(merchantId: string): ExternalRiskSignals;
  reportAdvisorySignal(signal: {
    merchant_id: string;
    signal_type: 'stress_watch' | 'leakage_watch' | 'ring_suspect';
    score: number;
    reason_codes: string[];
  }): void;
}

/**
 * Port 9: CloudEvents 1.0 audit & data platform export.
 */
export interface CloudEventEnvelope<T = Record<string, unknown>> {
  specversion: '1.0';
  id: string;
  source: string;
  type:
    | 'in.amc.settlement.recorded.v1'
    | 'in.amc.stress.detected.v1'
    | 'in.amc.lender.decision.v1'
    | 'in.amc.mandate.collection.v1'
    | 'in.amc.audit.recorded.v1';
  time: string;
  datacontenttype: 'application/json';
  subject?: string;
  data: T;
}

export interface EventExport {
  publish<T extends Record<string, unknown>>(event: CloudEventEnvelope<T>): { accepted: boolean; id: string };
  flush(): Promise<{ flushed: number }>;
  getPublished(): CloudEventEnvelope[];
}

export interface EmbeddedPorts {
  settlements: SettlementEventSource;
  identity: IdentityPort;
  consent: ConsentPort;
  messaging: MessagingPort;
  supportCases: SupportCasePort;
  lenderDecision: LenderDecisionPort;
  mandateCollection: MandateCollectionPort;
  riskSignals: RiskSignalPort;
  eventExport: EventExport;
}
