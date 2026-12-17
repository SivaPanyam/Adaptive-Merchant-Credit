import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AuditLogEntry,
  CaseRecord,
  ClosedDayRecord,
  ConsentRecord,
  CreditLine,
  DecisionRecord,
  DrawRecord,
  FraudFlagRecord,
  HolidayEventRecord,
  KFSDocument,
  LanguageCode,
  LedgerEntry,
  Merchant,
  MerchantArchetype,
  MerchantFairnessAttributes,
  MessageRecord,
  PolicyConfig,
  PolicyVersionRecord,
  RepaymentRun,
  SettlementDaily,
  StressEvent,
  TransactionRecord,
} from '../shared/types.ts';
import { type Clock, daysBetweenIso, systemClock } from './clock.ts';
import {
  buildTransactionGraphIndex,
  evaluateMerchantFraud,
  extractFraudFeatureVector,
  IsolationForestDetector,
  type TransactionGraphIndex,
} from './fraudEngine.ts';
import { analyzeSettlementLeakage } from './leakageDetector.ts';
import { computeDailyRepaymentStep } from './ledgerEngine.ts';
import { applyPolicyLineTransition, loadDefaultPolicyYaml, parsePolicyYaml } from './policyEngine.ts';
import {
  buildFeatureVector,
  RISK_MODEL_VERSION,
  scoreMerchantRisk,
  type TrainedRiskBundle,
  type TrainingSample,
  trainRiskModelBundle,
} from './riskEngine.ts';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function isoDateOffset(daysAgo: number, clk: Clock = systemClock, timeZone = 'Asia/Kolkata'): string {
  return clk.isoOffsetDays(daysAgo, timeZone);
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

export function newTraceId(): string {
  return `tr_${crypto.randomBytes(6).toString('hex')}`;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Append-Only Table Guard (Invariant A6 & T-C12):
 * Rejects any update or delete on ledger_entries or audit_log.
 */
class AppendOnlyStore<T extends { id: string }> {
  private readonly rows: T[] = [];

  append(item: T): T {
    const frozen = Object.freeze({ ...item });
    this.rows.push(frozen);
    return frozen;
  }

  all(): readonly T[] {
    return this.rows;
  }

  update(_id: string, _patch: Partial<T>): never {
    throw new Error('APPEND_ONLY_VIOLATION: Updates are strictly prohibited on immutable ledger/audit records.');
  }

  delete(_id: string): never {
    throw new Error('APPEND_ONLY_VIOLATION: Deletes are strictly prohibited on immutable ledger/audit records.');
  }

  clearForReset() {
    this.rows.length = 0;
  }
}

export interface ScopedIdempotencyEntry {
  payloadHash: string;
  status: number;
  body: Record<string, unknown>;
}

const SNAPSHOT_DIR = path.resolve(process.cwd(), '.data');
const SNAPSHOT_FILE = path.join(SNAPSHOT_DIR, 'store_snapshot.json');
const SNAPSHOT_SCHEMA_VERSION = 5;

export class AdaptiveCreditStore {
  clock: Clock = systemClock;

  merchants = new Map<string, Merchant>();
  fairnessAttributes = new Map<string, MerchantFairnessAttributes>();
  settlements = new Map<string, SettlementDaily[]>();
  transactions: TransactionRecord[] = [];
  consents: ConsentRecord[] = [];
  decisions: DecisionRecord[] = [];
  lines = new Map<string, CreditLine>();
  draws: DrawRecord[] = [];
  ledger = new AppendOnlyStore<LedgerEntry>();
  private ledgerIdempIndex = new Set<string>();
  repaymentRuns: RepaymentRun[] = [];
  holidayEvents: HolidayEventRecord[] = [];
  stressEvents: StressEvent[] = [];
  cases: CaseRecord[] = [];
  messages: MessageRecord[] = [];
  closedDays: ClosedDayRecord[] = [];
  fraudFlags = new Map<string, FraudFlagRecord>();
  kfsDocuments = new Map<string, KFSDocument>();
  policyVersions: PolicyVersionRecord[] = [];
  auditLog = new AppendOnlyStore<AuditLogEntry>();
  idempotencyCache = new Map<string, ScopedIdempotencyEntry>();

  activePolicy!: PolicyConfig;
  riskModel!: TrainedRiskBundle;
  isolationForest = new IsolationForestDetector();
  graphIndex!: TransactionGraphIndex;

  constructor(loadSnapshot = true) {
    if (loadSnapshot && this.tryLoadSnapshot()) {
      return;
    }
    this.seedAll(20261214);
  }

  logAudit(entry: Omit<AuditLogEntry, 'id' | 'ts' | 'prev_hash' | 'entry_hash'>): AuditLogEntry {
    const allRows = this.auditLog.all();
    const prevHash = allRows.length > 0 ? allRows[allRows.length - 1].entry_hash : 'GENESIS_HASH_0000';
    const ts = this.clock.now().toISOString();
    const id = newId('aud');
    const canonical = JSON.stringify({
      id,
      actor_type: entry.actor_type,
      actor_id: entry.actor_id,
      action: entry.action,
      entity: entry.entity,
      entity_id: entry.entity_id,
      after_json: entry.after_json,
      trace_id: entry.trace_id,
      prev_hash: prevHash,
      ts,
    });
    const entryHash = sha256Hex(canonical);
    const saved = this.auditLog.append({
      ...entry,
      id,
      prev_hash: prevHash,
      entry_hash: entryHash,
      ts,
    });
    return saved;
  }

  verifyAuditHashChain(): { valid: boolean; count: number; brokenAtId?: string } {
    const rows = this.auditLog.all();
    let expectedPrev = 'GENESIS_HASH_0000';
    for (const row of rows) {
      if (row.prev_hash !== expectedPrev) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      const canonical = JSON.stringify({
        id: row.id,
        actor_type: row.actor_type,
        actor_id: row.actor_id,
        action: row.action,
        entity: row.entity,
        entity_id: row.entity_id,
        after_json: row.after_json,
        trace_id: row.trace_id,
        prev_hash: row.prev_hash,
        ts: row.ts,
      });
      if (sha256Hex(canonical) !== row.entry_hash) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.entry_hash;
    }
    return { valid: true, count: rows.length };
  }

  appendLedgerUnique(entry: Omit<LedgerEntry, 'id' | 'idempotency_key'>): { appended: boolean; entry: LedgerEntry } {
    const key = `${entry.line_id}:${entry.value_date}:${entry.type}:${entry.ref}`;
    if (this.ledgerIdempIndex.has(key)) {
      const existing = this.ledger.all().find((l) => l.idempotency_key === key)!;
      return { appended: false, entry: existing };
    }
    const full: LedgerEntry = {
      ...entry,
      id: newId('led'),
      idempotency_key: key,
    };
    this.ledger.append(full);
    this.ledgerIdempIndex.add(key);
    return { appended: true, entry: full };
  }

  getIdempotentResponse(cacheKey: string, payloadHash: string): { hit: boolean; conflict?: boolean; entry?: ScopedIdempotencyEntry } {
    const existing = this.idempotencyCache.get(cacheKey);
    if (!existing) return { hit: false };
    if (existing.payloadHash !== payloadHash) {
      return { hit: true, conflict: true };
    }
    return { hit: true, entry: existing };
  }

  setIdempotentResponse(cacheKey: string, entry: ScopedIdempotencyEntry) {
    if (this.idempotencyCache.size >= 500) {
      const oldestKey = this.idempotencyCache.keys().next().value;
      if (oldestKey) this.idempotencyCache.delete(oldestKey);
    }
    this.idempotencyCache.set(cacheKey, entry);
  }

  getHolidaysUsed90d(merchantId: string, asOfDate = isoDateOffset(0, this.clock)): number {
    const cutoff = isoDateOffset(90, this.clock);
    return this.holidayEvents.filter(
      (h) => h.merchant_id === merchantId && h.start_date >= cutoff && h.start_date <= asOfDate
    ).length;
  }

  /**
   * Daily holiday expiry & overdue draw check job:
   * Restores lines whose holiday_until < todayIso back to 'active' through policyEngine.
   */
  runDailyMaintenanceJobs(todayIso = isoDateOffset(0, this.clock)) {
    for (const [merchantId, line] of this.lines.entries()) {
      if (line.status === 'holiday' && line.holiday_until && todayIso > line.holiday_until) {
        const fraudScore = this.fraudFlags.get(merchantId)?.score ?? 0;
        const activeEv = this.holidayEvents.find(
          (h) => h.merchant_id === merchantId && h.status === 'active'
        );
        if (activeEv) activeEv.status = 'completed';

        const res = applyPolicyLineTransition({
          line,
          targetStatus: 'active',
          fraudScore,
          holidaysUsed90d: this.getHolidaysUsed90d(merchantId, todayIso),
          hasActiveStressEvent: false,
          hasRestructureConsent: true,
          lenderCaseApproved: true,
          policy: this.activePolicy,
        });
        if (res.allowed) {
          line.holiday_until = null;
          line.holidays_used_90d = this.getHolidaysUsed90d(merchantId, todayIso);
          line.updated_at = this.clock.now().toISOString();
          this.logAudit({
            actor_type: 'system',
            actor_id: 'holiday_expiry_job',
            action: 'holiday.expired_restored_active',
            entity: 'lines',
            entity_id: line.id,
            before_json: { status: 'holiday' },
            after_json: { status: 'active', today: todayIso },
            trace_id: newTraceId(),
          });
        }
      }

      // Check for draws past due_by with remaining balance
      const overdueDraws = this.draws.filter(
        (d) =>
          d.merchant_id === merchantId &&
          d.status === 'active' &&
          d.outstanding_principal + d.accrued_interest > 0 &&
          todayIso > d.due_by
      );
      if (overdueDraws.length > 0) {
        const hasOpen = this.cases.some(
          (c) => c.merchant_id === merchantId && c.kind === 'restructure' && c.status === 'open'
        );
        if (!hasOpen) {
          this.cases.push({
            id: newId('case'),
            merchant_id: merchantId,
            kind: 'restructure',
            proposed_by: 'system',
            payload_json: {
              overdue_draw_ids: overdueDraws.map((d) => d.id),
              requested_extension_days: 30,
            },
            rationale: `Draw(s) passed max_tenure due_by date (${overdueDraws[0].due_by}) with remaining balance. Opened review case.`,
            status: 'open',
            assigned_to: 'lender_officer_01',
            decided_by: null,
            decided_at: null,
            trace_id: newTraceId(),
            created_at: this.clock.now().toISOString(),
          });
        }
      }
    }
  }

  hasActiveConsent(merchantId: string, type: ConsentRecord['type']): boolean {
    const matching = this.consents
      .filter((c) => c.merchant_id === merchantId && c.type === type)
      .sort((a, b) => b.granted_at.localeCompare(a.granted_at));
    if (matching.length === 0) return false;
    return matching[0].revoked_at === null;
  }

  getActiveConsentRecord(merchantId: string, type: ConsentRecord['type']): ConsentRecord | null {
    const matching = this.consents
      .filter((c) => c.merchant_id === merchantId && c.type === type && c.revoked_at === null)
      .sort((a, b) => b.granted_at.localeCompare(a.granted_at));
    return matching[0] ?? null;
  }

  grantConsent(params: {
    merchant_id: string;
    type: ConsentRecord['type'];
    language: LanguageCode;
    text_version: string;
    channel?: ConsentRecord['channel'];
    trace_id: string;
  }): ConsentRecord {
    const rec: ConsentRecord = {
      id: newId('cns'),
      merchant_id: params.merchant_id,
      type: params.type,
      text_version: params.text_version,
      language: params.language,
      granted_at: this.clock.now().toISOString(),
      revoked_at: null,
      channel: params.channel ?? 'merchant_pwa',
    };
    this.consents.push(rec);
    this.logAudit({
      actor_type: 'user',
      actor_id: params.merchant_id,
      action: 'consent.granted',
      entity: 'consents',
      entity_id: rec.id,
      before_json: null,
      after_json: { type: rec.type, language: rec.language, text_version: rec.text_version },
      trace_id: params.trace_id,
    });
    return rec;
  }

  revokeConsent(merchantId: string, type: ConsentRecord['type'], traceId: string): ConsentRecord | null {
    const active = this.consents
      .filter((c) => c.merchant_id === merchantId && c.type === type && c.revoked_at === null)
      .sort((a, b) => b.granted_at.localeCompare(a.granted_at))[0];
    if (!active) return null;
    const before = { ...active };
    active.revoked_at = this.clock.now().toISOString();
    this.logAudit({
      actor_type: 'user',
      actor_id: merchantId,
      action: 'consent.revoked',
      entity: 'consents',
      entity_id: active.id,
      before_json: before,
      after_json: { ...active },
      trace_id: traceId,
    });
    return active;
  }

  saveSnapshot() {
    try {
      if (!fs.existsSync(SNAPSHOT_DIR)) {
        fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
      }
      const payload = {
        schema_version: SNAPSHOT_SCHEMA_VERSION,
        saved_at: new Date().toISOString(),
        merchants: Array.from(this.merchants.entries()),
        fairnessAttributes: Array.from(this.fairnessAttributes.entries()),
        settlements: Array.from(this.settlements.entries()),
        transactions: this.transactions,
        consents: this.consents,
        decisions: this.decisions,
        lines: Array.from(this.lines.entries()),
        draws: this.draws,
        ledger: this.ledger.all(),
        repaymentRuns: this.repaymentRuns,
        holidayEvents: this.holidayEvents,
        stressEvents: this.stressEvents,
        cases: this.cases,
        messages: this.messages,
        closedDays: this.closedDays,
        fraudFlags: Array.from(this.fraudFlags.entries()),
        kfsDocuments: Array.from(this.kfsDocuments.entries()),
        policyVersions: this.policyVersions,
        auditLog: this.auditLog.all(),
        activePolicy: this.activePolicy,
        riskModel: this.riskModel,
      };
      const tmpPath = `${SNAPSHOT_FILE}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf-8');
      fs.renameSync(tmpPath, SNAPSHOT_FILE);
    } catch {
      // Ignore write failures in read-only test harnesses
    }
  }

  private tryLoadSnapshot(): boolean {
    try {
      if (!fs.existsSync(SNAPSHOT_FILE)) return false;
      const raw = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf-8'));
      if (raw?.schema_version !== SNAPSHOT_SCHEMA_VERSION) return false;

      this.merchants = new Map(raw.merchants);
      this.fairnessAttributes = new Map(raw.fairnessAttributes);
      this.settlements = new Map(raw.settlements);
      this.transactions = raw.transactions || [];
      this.consents = raw.consents || [];
      this.decisions = raw.decisions || [];
      this.lines = new Map(raw.lines);
      this.draws = raw.draws || [];
      this.repaymentRuns = raw.repaymentRuns || [];
      this.holidayEvents = raw.holidayEvents || [];
      this.stressEvents = raw.stressEvents || [];
      this.cases = raw.cases || [];
      this.messages = raw.messages || [];
      this.closedDays = raw.closedDays || [];
      this.fraudFlags = new Map(raw.fraudFlags);
      this.kfsDocuments = new Map(raw.kfsDocuments);
      this.policyVersions = raw.policyVersions || [];
      this.activePolicy = raw.activePolicy;
      this.riskModel = raw.riskModel;

      this.ledger.clearForReset();
      this.ledgerIdempIndex.clear();
      for (const l of raw.ledger || []) {
        this.ledger.append(l);
        this.ledgerIdempIndex.add(l.idempotency_key);
      }

      this.auditLog.clearForReset();
      for (const a of raw.auditLog || []) {
        this.auditLog.append(a);
      }

      this.graphIndex = buildTransactionGraphIndex(this.transactions);
      const fraudVecs = Array.from(this.merchants.keys()).map(
        (id) => extractFraudFeatureVector(this.settlements.get(id) ?? [], this.transactions, this.graphIndex, id).vec
      );
      this.isolationForest.fit(fraudVecs);
      return true;
    } catch {
      return false;
    }
  }

  seedAll(seed = 20261214) {
    this.merchants.clear();
    this.fairnessAttributes.clear();
    this.settlements.clear();
    this.transactions = [];
    this.consents = [];
    this.decisions = [];
    this.lines.clear();
    this.draws = [];
    this.ledger.clearForReset();
    this.ledgerIdempIndex.clear();
    this.repaymentRuns = [];
    this.holidayEvents = [];
    this.stressEvents = [];
    this.cases = [];
    this.messages = [];
    this.closedDays = [];
    this.fraudFlags.clear();
    this.kfsDocuments.clear();
    this.policyVersions = [];
    this.auditLog.clearForReset();
    this.idempotencyCache.clear();

    const defaultYaml = loadDefaultPolicyYaml();
    this.activePolicy = parsePolicyYaml(defaultYaml);
    this.policyVersions.push({
      id: 'pol_v1',
      version: 1,
      yaml: defaultYaml,
      status: 'active',
      created_by: 'lender_officer_01',
      approved_by: 'lender_checker_02',
      change_summary: 'Initial prototype policy from Appendix A',
      active_from: isoDateOffset(180, this.clock),
      created_at: new Date('2026-06-01T09:00:00Z').toISOString(),
    });

    const rng = mulberry32(seed);
    const today = isoDateOffset(0, this.clock);

    // Generate Historical Labeled Training Cohort (240 synthetic months/snapshots across Months 1..18)
    // and genuinely train GBDT + PAVA + Split Conformal Intervals + Logistic Baseline!
    const trainingSamples = this.generateHistoricalTrainingCohort(seed + 77);
    this.riskModel = trainRiskModelBundle(trainingSamples);

    const featuredSpecs: Array<{
      merchant: Merchant;
      fairness: MerchantFairnessAttributes;
      daysHistory: number;
      baseDailyPaise: number;
      volatility: number;
      refundRate: number;
      repeatRatio: number;
      activeProb: number;
      initialDrawPaise?: number;
      closedRange?: { start: string; end: string; reason: string };
    }> = [
      {
        merchant: {
          id: 'm_ramesh',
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
          onboarded_at: isoDateOffset(340, this.clock),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 3,
          own_bank_account_masked: 'SBIN••••4821',
          featured_scenario: 'Stable tea stall — ready for Rain Week shock & Stress-Watch holiday demo',
        },
        fairness: { merchant_id: 'm_ramesh', region: 'North', synthetic_gender: 'M', business_type: 'Tea Stall & Kirana' },
        daysHistory: 340,
        baseDailyPaise: 620000,
        volatility: 0.19,
        refundRate: 0.012,
        repeatRatio: 0.62,
        activeProb: 0.94,
        initialDrawPaise: 3000000,
      },
      {
        merchant: {
          id: 'm_sunita',
          merchant_ref: 'MRC-1002',
          name_masked: 'Sunita D.',
          shop_name: 'Sunita Ladies Tailoring',
          archetype: 'thin_history',
          business_type: 'Home Tailoring',
          city: 'Warangal',
          city_tier: 3,
          state: 'Telangana',
          timezone: 'Asia/Kolkata',
          language_pref: 'te',
          onboarded_at: isoDateOffset(135, this.clock),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 0,
          own_bank_account_masked: 'HDFC••••9102',
          featured_scenario: 'Thin history (135d < 180d) — declined with clear Telugu/English reasons & improvement path',
        },
        fairness: { merchant_id: 'm_sunita', region: 'South', synthetic_gender: 'F', business_type: 'Home Tailoring' },
        daysHistory: 135,
        baseDailyPaise: 240000,
        volatility: 0.25,
        refundRate: 0.01,
        repeatRatio: 0.54,
        activeProb: 0.84,
      },
      {
        merchant: {
          id: 'm_meera',
          merchant_ref: 'MRC-1003',
          name_masked: 'Meera P.',
          shop_name: 'Meera MedPlus Pharmacy',
          archetype: 'pharmacy',
          business_type: 'Pharmacy',
          city: 'Pune',
          city_tier: 1,
          state: 'Maharashtra',
          timezone: 'Asia/Kolkata',
          language_pref: 'en',
          onboarded_at: isoDateOffset(460, this.clock),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 5,
          own_bank_account_masked: 'ICIC••••3309',
          featured_scenario: 'Band A pharmacy — ₹1,00,000 Tier-2 limit for supplier-timing draws',
        },
        fairness: { merchant_id: 'm_meera', region: 'West', synthetic_gender: 'F', business_type: 'Pharmacy' },
        daysHistory: 460,
        baseDailyPaise: 940000,
        volatility: 0.14,
        refundRate: 0.008,
        repeatRatio: 0.71,
        activeProb: 0.97,
        initialDrawPaise: 4500000,
      },
      {
        merchant: {
          id: 'm_gopal',
          merchant_ref: 'MRC-1004',
          name_masked: 'Gopal M.',
          shop_name: 'Gopal Mishthan Bhandar',
          archetype: 'seasonal_sweets',
          business_type: 'Seasonal Sweets',
          city: 'Varanasi',
          city_tier: 2,
          state: 'Uttar Pradesh',
          timezone: 'Asia/Kolkata',
          language_pref: 'hi',
          onboarded_at: isoDateOffset(410, this.clock),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 3,
          own_bank_account_masked: 'BARB••••7712',
          featured_scenario: 'Seasonal sweets with declared post-Diwali closure — suppresses false stress alerts (G4)',
        },
        fairness: { merchant_id: 'm_gopal', region: 'North', synthetic_gender: 'M', business_type: 'Seasonal Sweets' },
        daysHistory: 410,
        baseDailyPaise: 780000,
        volatility: 0.24,
        refundRate: 0.015,
        repeatRatio: 0.56,
        activeProb: 0.90,
        initialDrawPaise: 2000000,
        closedRange: {
          start: isoDateOffset(5, this.clock),
          end: isoDateOffset(0, this.clock),
          reason: 'Planned post-festival family closure',
        },
      },
      {
        merchant: {
          id: 'm_merchant_x',
          merchant_ref: 'MRC-1005',
          name_masked: 'Merchant X',
          shop_name: 'X-Zone Mobile & Accessories',
          archetype: 'fraud_circular',
          business_type: 'Electronics Retail',
          city: 'Surat',
          city_tier: 2,
          state: 'Gujarat',
          timezone: 'Asia/Kolkata',
          language_pref: 'hi',
          onboarded_at: isoDateOffset(260, this.clock),
          kyc_status: 'verified_mock',
          status: 'frozen',
          completed_draw_cycles: 1,
          own_bank_account_masked: 'UTIB••••1198',
          featured_scenario: 'Circular ring transactions & shared device IMEI — detected by Union-Find + Isolation Forest (F1–F3)',
        },
        fairness: { merchant_id: 'm_merchant_x', region: 'West', synthetic_gender: 'M', business_type: 'Electronics Retail' },
        daysHistory: 260,
        baseDailyPaise: 850000,
        volatility: 0.14,
        refundRate: 0.18,
        repeatRatio: 0.85,
        activeProb: 0.96,
      },
      {
        merchant: {
          id: 'm_imran',
          merchant_ref: 'MRC-1006',
          name_masked: 'Imran S.',
          shop_name: 'Imran Ethnic Wear Online',
          archetype: 'online_seller',
          business_type: 'Online Seller',
          city: 'Hyderabad',
          city_tier: 1,
          state: 'Telangana',
          timezone: 'Asia/Kolkata',
          language_pref: 'te',
          onboarded_at: isoDateOffset(310, this.clock),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 2,
          own_bank_account_masked: 'KKBK••••6045',
          featured_scenario: 'High refunds (14.2%) online seller — Band C lower limit, leakage monitor & restructure case',
        },
        fairness: { merchant_id: 'm_imran', region: 'South', synthetic_gender: 'M', business_type: 'Online Seller' },
        daysHistory: 310,
        baseDailyPaise: 540000,
        volatility: 0.34,
        refundRate: 0.142,
        repeatRatio: 0.29,
        activeProb: 0.89,
        initialDrawPaise: 1500000,
      },
    ];

    const pendingInit: Array<{ merchantId: string; initialDrawPaise?: number }> = [];

    for (const spec of featuredSpecs) {
      this.merchants.set(spec.merchant.id, spec.merchant);
      this.fairnessAttributes.set(spec.merchant.id, spec.fairness);

      const { settlements, txns } = this.generateSettlementAndTxns({
        merchantId: spec.merchant.id,
        archetype: spec.merchant.archetype,
        days: spec.daysHistory,
        baseDailyPaise: spec.baseDailyPaise,
        volatility: spec.volatility,
        refundRate: spec.refundRate,
        repeatRatio: spec.repeatRatio,
        activeProb: spec.activeProb,
        closedRange: spec.closedRange,
        rng,
      });
      this.settlements.set(spec.merchant.id, settlements);
      this.transactions.push(...txns);

      if (spec.closedRange) {
        this.closedDays.push({
          id: newId('cld'),
          merchant_id: spec.merchant.id,
          start_date: spec.closedRange.start,
          end_date: spec.closedRange.end,
          reason: spec.closedRange.reason,
          source: 'merchant',
          created_at: this.clock.now().toISOString(),
        });
      }

      const traceId = newTraceId();
      this.grantConsent({
        merchant_id: spec.merchant.id,
        type: 'data_use',
        language: spec.merchant.language_pref,
        text_version: 'v1.0',
        trace_id: traceId,
      });
      this.grantConsent({
        merchant_id: spec.merchant.id,
        type: 'contact',
        language: spec.merchant.language_pref,
        text_version: 'v1.0',
        trace_id: traceId,
      });
      pendingInit.push({ merchantId: spec.merchant.id, initialDrawPaise: spec.initialDrawPaise });
    }

    const archetypePool: Array<{
      archetype: MerchantArchetype;
      business_type: string;
      base: number;
      vol: number;
      refund: number;
      repeat: number;
      days: number;
    }> = [
      { archetype: 'stable_kirana', business_type: 'Kirana Store', base: 480000, vol: 0.18, refund: 0.012, repeat: 0.60, days: 320 },
      { archetype: 'street_food', business_type: 'Street Food Stall', base: 310000, vol: 0.36, refund: 0.01, repeat: 0.48, days: 270 },
      { archetype: 'pharmacy', business_type: 'Pharmacy', base: 720000, vol: 0.15, refund: 0.01, repeat: 0.68, days: 380 },
      { archetype: 'seasonal_sweets', business_type: 'Seasonal Retail', base: 560000, vol: 0.28, refund: 0.02, repeat: 0.45, days: 350 },
      { archetype: 'home_tailoring', business_type: 'Tailoring & Services', base: 260000, vol: 0.26, refund: 0.015, repeat: 0.55, days: 240 },
      { archetype: 'weekend_retail', business_type: 'Weekend Apparel', base: 640000, vol: 0.31, refund: 0.04, repeat: 0.39, days: 290 },
      { archetype: 'online_seller', business_type: 'Online Seller', base: 520000, vol: 0.33, refund: 0.11, repeat: 0.30, days: 260 },
      { archetype: 'fraud_circular', business_type: 'Electronics / Ring', base: 790000, vol: 0.14, refund: 0.16, repeat: 0.84, days: 240 },
      { archetype: 'thin_history', business_type: 'New Micro-Shop', base: 280000, vol: 0.25, refund: 0.015, repeat: 0.42, days: 110 },
    ];

    const cities: Array<{ city: string; state: string; tier: 1 | 2 | 3; region: 'North' | 'South' | 'West' | 'East'; lang: LanguageCode }> = [
      { city: 'Jaipur', state: 'Rajasthan', tier: 2, region: 'North', lang: 'hi' },
      { city: 'Lucknow', state: 'Uttar Pradesh', tier: 2, region: 'North', lang: 'hi' },
      { city: 'Hyderabad', state: 'Telangana', tier: 1, region: 'South', lang: 'te' },
      { city: 'Vijayawada', state: 'Andhra Pradesh', tier: 2, region: 'South', lang: 'te' },
      { city: 'Pune', state: 'Maharashtra', tier: 1, region: 'West', lang: 'en' },
      { city: 'Ahmedabad', state: 'Gujarat', tier: 1, region: 'West', lang: 'hi' },
      { city: 'Bhubaneswar', state: 'Odisha', tier: 2, region: 'East', lang: 'en' },
      { city: 'Patna', state: 'Bihar', tier: 2, region: 'East', lang: 'hi' },
    ];

    const firstNames = ['Aarav', 'Priya', 'Vikram', 'Kavita', 'Suresh', 'Ananya', 'Rajesh', 'Lakshmi', 'Deepak', 'Neha', 'Mahesh', 'Padma', 'Nikhil', 'Pooja', 'Harish', 'Swati'];

    const stratifiedArchetypes: typeof archetypePool = [];
    const counts = [26, 13, 8, 8, 8, 8, 7, 3, 3];
    archetypePool.forEach((a, idx) => {
      for (let c = 0; c < counts[idx]; c++) stratifiedArchetypes.push(a);
    });

    // Balance region & gender uniformly within every risk archetype (no modulo skew)
    const archRegionCursor = new Map<MerchantArchetype, number>([
      ['stable_kirana', 2],   // Offset m_ramesh & m_gopal in North (26 -> +1 East, +1 South)
      ['street_food', 2],     // 13 -> +1 East (named portfolio has 0 East merchants)
      ['online_seller', 0],   // 0..6 -> N,W,E,S,N,W,E (+ m_imran in South = 2 each)
      ['fraud_circular', 2],  // 2..4 -> E,S,N (+ m_merchant_x in West = 1 each)
      ['thin_history', 0],    // 0..2 -> N,W,E (+ m_sunita in South = 1 each)
    ]);
    const regionRotation: Array<'North' | 'West' | 'East' | 'South'> = ['North', 'West', 'East', 'South'];

    for (let i = 0; i < 84; i++) {
      const picked = stratifiedArchetypes[i];
      const cursor = archRegionCursor.get(picked.archetype) ?? 0;
      archRegionCursor.set(picked.archetype, cursor + 1);
      const targetRegion = regionRotation[cursor % regionRotation.length];
      const regionCities = cities.filter((c) => c.region === targetRegion);
      const loc = regionCities[Math.floor(cursor / 4) % regionCities.length];
      const fname = firstNames[i % firstNames.length];
      const isRingPartner = picked.archetype === 'fraud_circular' && !this.merchants.has('m_ring_partner_1');
      const mId = isRingPartner ? 'm_ring_partner_1' : `m_syn_${101 + i}`;

      const merchant: Merchant = {
        id: mId,
        merchant_ref: `MRC-${2000 + i}`,
        name_masked: `${fname} ${String.fromCharCode(65 + (i % 26))}.`,
        shop_name: `${fname} ${picked.business_type}`,
        archetype: picked.archetype,
        business_type: picked.business_type,
        city: loc.city,
        city_tier: loc.tier,
        state: loc.state,
        timezone: 'Asia/Kolkata',
        language_pref: loc.lang,
        onboarded_at: isoDateOffset(picked.days, this.clock),
        kyc_status: 'verified_mock',
        status: picked.archetype === 'fraud_circular' ? 'frozen' : 'active',
        completed_draw_cycles: picked.archetype === 'thin_history' ? 0 : Math.floor(rng() * 4),
        own_bank_account_masked: `BANK••••${1000 + ((i * 73) % 8999)}`,
      };

      this.merchants.set(mId, merchant);
      this.fairnessAttributes.set(mId, {
        merchant_id: mId,
        region: loc.region,
        synthetic_gender: cursor % 2 === 0 ? 'F' : 'M',
        business_type: picked.business_type,
      });

      const { settlements, txns } = this.generateSettlementAndTxns({
        merchantId: mId,
        archetype: picked.archetype,
        days: picked.days,
        baseDailyPaise: Math.round(picked.base * (0.7 + rng() * 0.7)),
        volatility: picked.vol * (0.85 + rng() * 0.3),
        refundRate: picked.refund,
        repeatRatio: Math.max(0.18, Math.min(0.92, picked.repeat + (rng() - 0.5) * 0.12)),
        activeProb: picked.archetype === 'street_food' ? 0.84 : 0.91,
        rng,
      });
      this.settlements.set(mId, settlements);
      this.transactions.push(...txns);

      this.consents.push({
        id: newId('cns'),
        merchant_id: mId,
        type: 'data_use',
        text_version: 'v1.0',
        language: loc.lang,
        granted_at: isoDateOffset(30, this.clock),
        revoked_at: null,
        channel: 'merchant_pwa',
      });
      this.consents.push({
        id: newId('cns'),
        merchant_id: mId,
        type: 'contact',
        text_version: 'v1.0',
        language: loc.lang,
        granted_at: isoDateOffset(30, this.clock),
        revoked_at: null,
        channel: 'merchant_pwa',
      });

      const shouldHaveDraw = rng() < 0.42 && picked.archetype !== 'thin_history' && picked.archetype !== 'fraud_circular';
      pendingInit.push({
        merchantId: mId,
        initialDrawPaise: shouldHaveDraw ? Math.round((10000 + rng() * 25000) * 100) : undefined,
      });
    }

    // Build real Union-Find Transaction Graph & fit Isolation Forest across ALL merchants' real transaction vectors!
    this.graphIndex = buildTransactionGraphIndex(this.transactions);
    const fraudFeatureVecs = Array.from(this.merchants.keys()).map(
      (id) => extractFraudFeatureVector(this.settlements.get(id) ?? [], this.transactions, this.graphIndex, id).vec
    );
    this.isolationForest.fit(fraudFeatureVecs, 24, seed + 5);

    // Evaluate all 90 merchants through trained Risk Model + Graph Fraud Layer
    for (const item of pendingInit) {
      this.evaluateAndInitializeLine(item.merchantId, today, item.initialDrawPaise);
    }

    // Seed one pending human restructure case in Lender Queue
    this.cases.push({
      id: 'case_restructure_imran',
      merchant_id: 'm_imran',
      kind: 'restructure',
      proposed_by: 'agent',
      payload_json: {
        action: 'restructure',
        requested_extension_days: 30,
        current_max_tenure_days: 120,
        proposed_max_tenure_days: 150,
      },
      rationale:
        'Seasonal refund spike tightened daily net settlements; extending max_tenure_days by 30 days lowers floor burden while preserving full principal recovery.',
      confidence: 0.78,
      status: 'open',
      assigned_to: 'lender_officer_01',
      decided_by: null,
      decided_at: null,
      trace_id: newTraceId(),
      created_at: this.clock.now().toISOString(),
    });

    this.saveSnapshot();
  }

  private generateHistoricalTrainingCohort(seed: number): TrainingSample[] {
    const rng = mulberry32(seed);
    const samples: TrainingSample[] = [];
    for (let i = 0; i < 480; i++) {
      const totalMonths = Math.floor((i / 480) * 18); // 0..17 strictly chronological
      const year = 2025 + Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      const day = 1 + (i % 27);
      const asOf = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const meanNet = Math.round(180000 + rng() * 920000);
      const medNet = Math.round(meanNet * (0.85 + rng() * 0.25));
      const refundRate = rng() < 0.25 ? 0.08 + rng() * 0.14 : 0.005 + rng() * 0.035;
      const cv = 0.1 + rng() * 0.44;
      const repeat = 0.18 + rng() * 0.68;
      const activeRatio = 0.58 + rng() * 0.40;
      const tenure = Math.round(120 + rng() * 420);
      const pastArrears = rng() < 0.26 ? Math.floor(1 + rng() * 9) : 0;
      const drawdown = Math.min(0.92, Math.max(0.05, cv * (0.8 + rng() * 0.7)));
      const trend = (rng() - 0.5) * 0.42;

      const latentRisk =
        -1.25 +
        (refundRate > 0.07 ? 1.85 : refundRate * 8) +
        (cv - 0.22) * 3.6 +
        pastArrears * 0.46 +
        drawdown * 1.5 -
        repeat * 2.05 -
        activeRatio * 1.65 -
        (tenure / 365) * 0.45 -
        (medNet / 1000000) * 0.55 -
        trend * 0.9 +
        (rng() - 0.5) * 0.25;
      const pDefault = 1 / (1 + Math.exp(-latentRisk));
      const label: 0 | 1 = rng() < pDefault ? 1 : 0;

      samples.push({
        merchant_id: `hist_${i}`,
        as_of: asOf,
        label_dpd60: label,
        features: {
          mean_daily_net_30d: meanNet,
          median_daily_net_90d: medNet,
          trend_slope_60d: Number(trend.toFixed(3)),
          active_days_ratio_90d: Number(activeRatio.toFixed(3)),
          cv_daily_settlement: Number(cv.toFixed(3)),
          weekday_pattern_strength: Number((0.08 + rng() * 0.28).toFixed(3)),
          max_drawdown_week: Number(drawdown.toFixed(3)),
          mean_ticket_size: Math.round(8000 + rng() * 35000),
          unique_payers_90d: Math.round(400 + rng() * 2500),
          repeat_payer_share: Number(repeat.toFixed(3)),
          top5_payer_hhi: Number((0.08 + rng() * 0.22).toFixed(3)),
          refund_rate_60d: Number(refundRate.toFixed(4)),
          chargeback_rate_60d: Number((rng() * 0.01).toFixed(4)),
          tenure_days: tenure,
          active_trading_days: Math.round(tenure * activeRatio),
          seasonality_factor: Number((0.88 + rng() * 0.24).toFixed(3)),
          past_arrears_days: pastArrears,
          utilisation_ratio: Number((0.2 + rng() * 0.65).toFixed(3)),
        },
      });
    }
    return samples;
  }

  private generateSettlementAndTxns(params: {
    merchantId: string;
    archetype: MerchantArchetype;
    days: number;
    baseDailyPaise: number;
    volatility: number;
    refundRate: number;
    repeatRatio: number;
    activeProb: number;
    closedRange?: { start: string; end: string };
    rng: () => number;
  }): { settlements: SettlementDaily[]; txns: TransactionRecord[] } {
    const out: SettlementDaily[] = [];
    const txns: TransactionRecord[] = [];
    const { merchantId, archetype, days, baseDailyPaise, volatility, refundRate, repeatRatio, activeProb, closedRange, rng } = params;

    const isFraud = archetype === 'fraud_circular';
    const merchantDevice = isFraud
      ? 'dev_ring_shared_9f8a'
      : `dev_${sha256Hex(merchantId).slice(0, 10)}`;
    const ringVpas = ['vpa_ring_alpha71', 'vpa_ring_beta82', 'vpa_ring_gamma04'];

    for (let d = days - 1; d >= 0; d--) {
      const date = isoDateOffset(d, this.clock);
      const dt = new Date(`${date}T00:00:00Z`);
      const dow = dt.getUTCDay();

      if (closedRange && date >= closedRange.start && date <= closedRange.end) {
        out.push({
          id: `${merchantId}_${date}`,
          merchant_id: merchantId,
          date,
          gross_collections: 0,
          refunds: 0,
          chargebacks: 0,
          fees: 0,
          net_settlement: 0,
          txn_count: 0,
          unique_payers: 0,
          repeat_payer_ratio: 0,
          top1_payer_share: 0,
          top5_hhi: 0,
          uniform_ticket_score: 0,
          device_heartbeat_ok: true,
        });
        continue;
      }

      const isActive = rng() < activeProb;
      if (!isActive) {
        out.push({
          id: `${merchantId}_${date}`,
          merchant_id: merchantId,
          date,
          gross_collections: 0,
          refunds: 0,
          chargebacks: 0,
          fees: 0,
          net_settlement: 0,
          txn_count: 0,
          unique_payers: 0,
          repeat_payer_ratio: repeatRatio,
          top1_payer_share: 0.08,
          top5_hhi: 0.12,
          uniform_ticket_score: 0.2,
          device_heartbeat_ok: true,
        });
        continue;
      }

      let factor = 1.0;
      if (archetype === 'weekend_retail') factor *= dow === 0 || dow === 6 ? 1.45 : 0.82;
      else factor *= dow === 0 ? 0.78 : dow === 6 ? 1.15 : 1.0;

      const dom = dt.getUTCDate();
      if (dom >= 1 && dom <= 5) factor *= 1.12;
      if (isFraud && d < 20) factor *= 2.1;

      const noise = Math.max(0.25, 1 + (rng() - 0.5) * 2 * volatility);
      const gross = Math.round(baseDailyPaise * factor * noise);
      const refunds = Math.round(gross * refundRate * (0.7 + rng() * 0.6));
      const chargebacks = rng() < 0.02 ? Math.round(gross * 0.02) : 0;
      const fees = Math.round(gross * 0.004);
      const net = Math.max(0, gross - refunds - chargebacks - fees);

      const avgTicket = isFraud ? 480000 : archetype === 'pharmacy' ? 38000 : 12000;
      const txnCount = Math.max(2, Math.round(gross / avgTicket));
      const uniquePayers = isFraud
        ? Math.max(2, Math.min(4, Math.round(txnCount * 0.22)))
        : Math.max(2, Math.round(txnCount * (1 - repeatRatio * 0.45)));

      // Generate real individual transactions for the recent 30-day window (used by Union-Find graph + Isolation Forest)
      if (d < 30) {
        const sampleCount = Math.min(10, txnCount);
        let remainingGross = gross;
        for (let k = 0; k < sampleCount; k++) {
          const ticketNoise = isFraud ? 0.92 + rng() * 0.16 : 0.45 + rng() * 1.1;
          const amt =
            k === sampleCount - 1
              ? Math.max(1000, remainingGross)
              : Math.max(1000, Math.round((gross / sampleCount) * ticketNoise));
          remainingGross = Math.max(1000, remainingGross - amt);

          const vpa = isFraud
            ? ringVpas[k % (rng() < 0.6 ? 1 : ringVpas.length)]
            : `vpa_${merchantId}_${k % Math.max(3, uniquePayers)}`;
          txns.push({
            id: `tx_${merchantId}_${date}_${k}`,
            merchant_id: merchantId,
            ts: `${date}T${String(10 + (k % 9)).padStart(2, '0')}:15:00Z`,
            date,
            amount: amt,
            payer_hash: vpa,
            payer_vpa_hash: vpa,
            device_hash: isFraud && d < 22 ? merchantDevice : `dev_${merchantId}_pos`,
            channel: 'qr',
            type: 'pay',
            status: 'success',
          });
        }
        if (refunds > 0 && isFraud) {
          txns.push({
            id: `tx_ref_${merchantId}_${date}`,
            merchant_id: merchantId,
            ts: `${date}T19:05:00Z`,
            date,
            amount: refunds,
            payer_hash: ringVpas[0],
            payer_vpa_hash: ringVpas[0],
            device_hash: merchantDevice,
            channel: 'qr',
            type: 'refund',
            status: 'success',
          });
        }
      }

      out.push({
        id: `${merchantId}_${date}`,
        merchant_id: merchantId,
        date,
        gross_collections: gross,
        refunds,
        chargebacks,
        fees,
        net_settlement: net,
        txn_count: txnCount,
        unique_payers: uniquePayers,
        repeat_payer_ratio: repeatRatio,
        top1_payer_share: isFraud ? 0.44 + rng() * 0.16 : 0.06 + rng() * 0.09,
        top5_hhi: isFraud ? 0.72 + rng() * 0.1 : 0.14 + rng() * 0.12,
        uniform_ticket_score: isFraud ? 0.78 + rng() * 0.13 : 0.16 + rng() * 0.22,
        device_heartbeat_ok: isFraud ? rng() > 0.45 : true,
      });
    }
    return { settlements: out, txns };
  }

  evaluateAndInitializeLine(merchantId: string, asOfDate: string, initialDrawPaise?: number) {
    const merchant = this.merchants.get(merchantId);
    if (!merchant) return null;
    const daily = this.settlements.get(merchantId) ?? [];

    const fraud = evaluateMerchantFraud({
      merchant,
      settlements: daily,
      transactions: this.transactions,
      graphIndex: this.graphIndex,
      isolationForest: this.isolationForest,
      policy: this.activePolicy,
      asOfDate,
    });
    this.fraudFlags.set(merchantId, fraud);

    if (fraud.action_taken === 'freeze_draws_case') {
      const existsCase = this.cases.some((c) => c.merchant_id === merchantId && c.kind === 'fraud_review' && c.status === 'open');
      if (!existsCase) {
        this.cases.push({
          id: newId('case'),
          merchant_id: merchantId,
          kind: 'fraud_review',
          proposed_by: 'system',
          payload_json: { fraud_score: fraud.score, flags: fraud.flags, linked_entities: fraud.linked_entities },
          rationale: `Graph + Isolation Forest scored ${fraud.score}/100 (> ${this.activePolicy.fraud.freeze_threshold}). New draws frozen; existing balances untouched.`,
          status: 'open',
          assigned_to: 'ops_analyst_01',
          decided_by: null,
          decided_at: null,
          trace_id: newTraceId(),
          created_at: this.clock.now().toISOString(),
        });
      }
    }

    const existingLine = this.lines.get(merchantId);
    const hasOpenStress = this.stressEvents.some(
      (s) => s.merchant_id === merchantId && s.state !== 'resolved' && s.level !== 'none'
    );
    const features = buildFeatureVector(
      merchant,
      daily,
      existingLine && existingLine.arrears > 0 ? 3 : 0,
      existingLine && existingLine.limit > 0 ? existingLine.outstanding_principal / existingLine.limit : 0,
      asOfDate
    );

    const risk = scoreMerchantRisk({
      merchant,
      features,
      fraudScore: fraud.score,
      policy: this.activePolicy,
      model: this.riskModel,
      existingLine,
      hasOpenStress,
    });

    const traceId = newTraceId();
    const decision: DecisionRecord = {
      id: newId('dec'),
      merchant_id: merchantId,
      lender_id: this.activePolicy.lender_id,
      kind: risk.limitCalc.eligible ? (existingLine ? 'limit_change' : 'offer') : 'decline',
      pd: risk.pd,
      pd_conformal_interval: risk.pdConformalInterval,
      band: risk.band,
      baseline_daily: features.median_daily_net_90d,
      season_factor: risk.limitCalc.seasonFactor,
      raw_limit: risk.limitCalc.rawLimit,
      tier_cap: risk.limitCalc.tierCap,
      limit: risk.limitCalc.finalLimit,
      reason_codes: risk.reasonCodes,
      shap_json: risk.shap,
      fraud_score: fraud.score,
      policy_version: this.activePolicy.version,
      model_version: RISK_MODEL_VERSION,
      created_at: this.clock.now().toISOString(),
      trace_id: traceId,
    };
    this.decisions.push(decision);

    const bandCfg = this.activePolicy.bands[risk.band];
    const lineStatus: CreditLine['status'] =
      fraud.action_taken === 'freeze_draws_case'
        ? 'frozen'
        : !risk.limitCalc.eligible
        ? 'not_eligible'
        : existingLine?.status === 'holiday'
        ? 'holiday'
        : 'active';

    // P3: Check Settlement Leakage & Rate Step-down eligibility (-200 bps if retained share >= 85%)
    const closedList = this.closedDays.filter((c) => c.merchant_id === merchantId);
    const leakage = analyzeSettlementLeakage({
      merchantId,
      asOfDate,
      settlements: daily,
      closedDays: closedList,
      aaMonthlyBankInflowPaise: null,
      hasActiveLineBalance: (existingLine?.outstanding_principal ?? 0) > 0,
    });
    const stepdownBps = risk.limitCalc.eligible && leakage.rate_stepdown_eligible && merchant.completed_draw_cycles >= 2 ? 200 : 0;
    const effectiveApr = Math.max(0, Number((bandCfg.apr - stepdownBps / 10000).toFixed(4)));

    const prevPrincipal = existingLine?.outstanding_principal ?? 0;
    const prevInterest = existingLine?.accrued_interest ?? 0;
    const prevArrears = existingLine?.arrears ?? 0;
    const newLimit = risk.limitCalc.finalLimit;
    const available = lineStatus === 'frozen' || lineStatus === 'not_eligible' ? 0 : Math.max(0, newLimit - prevPrincipal);

    const line: CreditLine = {
      id: existingLine?.id ?? newId('line'),
      merchant_id: merchantId,
      lender_id: this.activePolicy.lender_id,
      limit: newLimit,
      available,
      outstanding_principal: prevPrincipal,
      accrued_interest: prevInterest,
      arrears: prevArrears,
      band: risk.band,
      share_rate: bandCfg.share,
      apr: effectiveApr,
      rate_stepdown_bps: stepdownBps,
      max_tenure_days: existingLine?.max_tenure_days ?? this.activePolicy.repayment.max_tenure_days,
      status: lineStatus,
      holiday_until: existingLine?.holiday_until ?? null,
      holidays_used_90d: this.getHolidaysUsed90d(merchantId, asOfDate),
      restructured_once: existingLine?.restructured_once ?? false,
      opened_at: existingLine?.opened_at ?? isoDateOffset(90, this.clock),
      updated_at: this.clock.now().toISOString(),
    };
    this.lines.set(merchantId, line);

    this.logAudit({
      actor_type: 'system',
      actor_id: 'risk_policy_engine',
      action: `decision.${decision.kind}`,
      entity: 'decisions',
      entity_id: decision.id,
      before_json: existingLine ? { limit: existingLine.limit, status: existingLine.status } : null,
      after_json: {
        lender_id: decision.lender_id,
        pd: decision.pd,
        pd_conformal_interval: decision.pd_conformal_interval,
        band: decision.band,
        limit: decision.limit,
        reason_codes: decision.reason_codes,
        fraud_score: decision.fraud_score,
        policy_version: decision.policy_version,
        model_version: decision.model_version,
      },
      trace_id: traceId,
    });

    if (initialDrawPaise && line.status === 'active' && line.available > 0 && prevPrincipal === 0) {
      const drawAmt = Math.min(initialDrawPaise, line.available);
      const drawDate = isoDateOffset(12, this.clock);
      const dueDate = isoDateOffset(12 - line.max_tenure_days, this.clock);
      const drawId = newId('drw');

      line.outstanding_principal = drawAmt;
      line.available = Math.max(0, line.limit - drawAmt);

      this.draws.push({
        id: drawId,
        line_id: line.id,
        merchant_id: merchantId,
        amount: drawAmt,
        outstanding_principal: drawAmt,
        accrued_interest: 0,
        kfs_id: newId('kfs'),
        consent_id: newId('cns'),
        apr: line.apr,
        drawn_at: `${drawDate}T10:00:00Z`,
        due_by: dueDate,
        cooling_off_until: new Date(this.clock.now().getTime() + this.activePolicy.cooling_off_hours * 3600 * 1000).toISOString(),
        destination_account_masked: merchant.own_bank_account_masked,
        status: 'active',
      });

      this.appendLedgerUnique({
        line_id: line.id,
        merchant_id: merchantId,
        draw_id: drawId,
        type: 'disburse',
        amount: drawAmt,
        principal_component: drawAmt,
        interest_component: 0,
        balance_after: drawAmt,
        value_date: drawDate,
        ref: `SEED_DISB_${drawId}`,
        flow_rail: 'lender_to_borrower_direct',
        created_at: `${drawDate}T10:00:00Z`,
      });

      const recentDays = daily.slice(-11);
      for (const s of recentDays) {
        this.applyDailyRepaymentForDate(merchantId, s.date, s.net_settlement);
      }
    }

    return { decision, line, fraud, features };
  }

  /**
   * Allocates interest accrual & repayments across active draws in FIFO order.
   */
  allocatePaymentToDrawsFifo(merchantId: string, interestAccrued: number, interestPaid: number, principalPaid: number) {
    const activeDraws = this.draws
      .filter((d) => d.merchant_id === merchantId && d.status === 'active')
      .sort((a, b) => a.drawn_at.localeCompare(b.drawn_at));
    if (activeDraws.length === 0) return;

    const totalOutPrin = activeDraws.reduce((a, d) => a + d.outstanding_principal, 0) || 1;
    if (interestAccrued > 0) {
      let remAccr = interestAccrued;
      for (let i = 0; i < activeDraws.length; i++) {
        const share =
          i === activeDraws.length - 1
            ? remAccr
            : Math.round((interestAccrued * activeDraws[i].outstanding_principal) / totalOutPrin);
        activeDraws[i].accrued_interest += share;
        remAccr = Math.max(0, remAccr - share);
      }
    }

    let remInt = interestPaid;
    let remPrin = principalPaid;
    for (const d of activeDraws) {
      if (remInt > 0 && d.accrued_interest > 0) {
        const payI = Math.min(remInt, d.accrued_interest);
        d.accrued_interest -= payI;
        remInt -= payI;
      }
      if (remPrin > 0 && d.outstanding_principal > 0) {
        const payP = Math.min(remPrin, d.outstanding_principal);
        d.outstanding_principal -= payP;
        remPrin -= payP;
      }
      if (d.outstanding_principal <= 0 && d.accrued_interest <= 0) {
        d.status = 'repaid';
      }
    }
  }

  /**
   * Idempotent Daily Repayment Run Engine (P1 fix):
   * Uses run_key = (line_id, date) + run state machine (planned -> collected -> posted).
   * Re-running an already posted date NEVER double-charges ledger entries!
   * To restate an already-posted date (e.g. Rain Shock simulation), explicit reversal entries are posted first.
   */
  applyDailyRepaymentForDate(
    merchantId: string,
    date: string,
    netSettlement: number,
    options?: { allowRestate?: boolean }
  ): RepaymentRun | null {
    const line = this.lines.get(merchantId);
    if (!line) return null;

    const runKey = `${line.id}:${date}`;
    const existingRun = this.repaymentRuns.find((r) => r.run_key === runKey);

    if (existingRun && existingRun.state === 'posted') {
      if (!options?.allowRestate) {
        return existingRun;
      }
      // Restate cleanly through reversal ledger entries rather than overwriting history silently
      const priorEntries = this.ledger
        .all()
        .filter((e) => e.line_id === line.id && e.value_date === date && (e.type === 'interest' || e.type === 'repayment'));
      let revInt = 0;
      let revRepayInt = 0;
      let revRepayPrin = 0;
      for (const e of priorEntries) {
        if (e.type === 'interest') revInt += e.amount;
        if (e.type === 'repayment') {
          revRepayInt += e.interest_component;
          revRepayPrin += e.principal_component;
        }
      }
      if (revRepayPrin > 0 || revRepayInt > 0) {
        line.outstanding_principal += revRepayPrin;
        line.accrued_interest += revRepayInt;
        this.appendLedgerUnique({
          line_id: line.id,
          merchant_id: merchantId,
          draw_id: null,
          type: 'interest',
          amount: revRepayPrin + revRepayInt,
          principal_component: revRepayPrin,
          interest_component: revRepayInt,
          balance_after: line.outstanding_principal + line.accrued_interest,
          value_date: date,
          ref: `RESTATE_ADD_${date}_${existingRun.id}`,
          flow_rail: 'accrual_internal',
          created_at: `${date}T21:00:30Z`,
        });
      }
      if (revInt > 0) {
        line.accrued_interest = Math.max(0, line.accrued_interest - revInt);
        this.appendLedgerUnique({
          line_id: line.id,
          merchant_id: merchantId,
          draw_id: null,
          type: 'reversal',
          amount: revInt,
          principal_component: 0,
          interest_component: revInt,
          balance_after: line.outstanding_principal + line.accrued_interest,
          value_date: date,
          ref: `RESTATE_INT_${date}_${existingRun.id}`,
          flow_rail: 'accrual_internal',
          created_at: `${date}T21:00:45Z`,
        });
      }
      existingRun.state = 'reversed';
    }

    // Compute true daysRemaining from earliest active draw due_by
    const activeDraws = this.draws
      .filter((d) => d.merchant_id === merchantId && d.status === 'active')
      .sort((a, b) => a.due_by.localeCompare(b.due_by));
    const daysRemaining =
      activeDraws.length > 0
        ? Math.max(1, daysBetweenIso(date, activeDraws[0].due_by))
        : line.max_tenure_days;

    const step = computeDailyRepaymentStep({
      outstandingPrincipal: line.outstanding_principal,
      accruedInterest: line.accrued_interest,
      arrears: line.arrears,
      apr: line.apr,
      bandShare: line.share_rate,
      daysRemaining,
      lineStatus: line.status,
      netSettlement,
      policy: this.activePolicy,
    });

    const suffix = existingRun ? `_${existingRun.id}` : '';
    if (step.interestAccruedToday > 0) {
      const balAfterInt = line.outstanding_principal + line.accrued_interest + step.interestAccruedToday;
      this.appendLedgerUnique({
        line_id: line.id,
        merchant_id: merchantId,
        draw_id: null,
        type: 'interest',
        amount: step.interestAccruedToday,
        principal_component: 0,
        interest_component: step.interestAccruedToday,
        balance_after: balAfterInt,
        value_date: date,
        ref: `INT_${date}${suffix}`,
        flow_rail: 'accrual_internal',
        created_at: `${date}T21:00:00Z`,
      });
    }

    if (step.collected > 0) {
      this.appendLedgerUnique({
        line_id: line.id,
        merchant_id: merchantId,
        draw_id: null,
        type: 'repayment',
        amount: step.collected,
        principal_component: step.principalPaid,
        interest_component: step.interestPaid,
        balance_after: step.newPrincipal + step.newAccruedInterest,
        value_date: date,
        ref: `REP_${date}${suffix}`,
        flow_rail: 'borrower_to_lender_direct',
        created_at: `${date}T21:05:00Z`,
      });
    }

    this.allocatePaymentToDrawsFifo(merchantId, step.interestAccruedToday, step.interestPaid, step.principalPaid);

    line.outstanding_principal = step.newPrincipal;
    line.accrued_interest = step.newAccruedInterest;
    line.arrears = step.newArrears;
    line.available =
      line.status === 'frozen' || line.status === 'not_eligible'
        ? 0
        : Math.max(0, line.limit - line.outstanding_principal);
    line.updated_at = this.clock.now().toISOString();

    const run: RepaymentRun = {
      id: newId('rep'),
      run_key: runKey,
      line_id: line.id,
      merchant_id: merchantId,
      date,
      state: 'posted',
      net_settlement: netSettlement,
      due: step.due,
      collected: step.collected,
      shortfall_to_arrears: step.shortfallToArrears,
      arrears_after: step.newArrears,
      status: step.status,
      rule_trace_json: step.ruleTrace,
    };

    const idx = this.repaymentRuns.findIndex((r) => r.run_key === runKey);
    if (idx >= 0) this.repaymentRuns[idx] = run;
    else this.repaymentRuns.push(run);

    return run;
  }
}

export const store = new AdaptiveCreditStore(true);
