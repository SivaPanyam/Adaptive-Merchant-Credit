import crypto from 'crypto';
import type {
  AuditLogEntry,
  CaseRecord,
  ClosedDayRecord,
  ConsentRecord,
  CreditLine,
  DecisionRecord,
  DrawRecord,
  FraudFlagRecord,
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
} from '../shared/types.ts';
import { loadDefaultPolicyYaml, parsePolicyYaml } from './policyEngine.ts';
import { buildFeatureVector, RISK_MODEL_VERSION, scoreMerchantRisk } from './riskEngine.ts';
import { evaluateMerchantFraud } from './fraudEngine.ts';
import { computeDailyRepaymentStep } from './ledgerEngine.ts';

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

export function isoDateOffset(daysAgo: number): string {
  const d = new Date('2026-12-14T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

export function newTraceId(): string {
  return `tr_${crypto.randomBytes(6).toString('hex')}`;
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

export class AdaptiveCreditStore {
  merchants = new Map<string, Merchant>();
  fairnessAttributes = new Map<string, MerchantFairnessAttributes>();
  settlements = new Map<string, SettlementDaily[]>();
  consents: ConsentRecord[] = [];
  decisions: DecisionRecord[] = [];
  lines = new Map<string, CreditLine>();
  draws: DrawRecord[] = [];
  ledger = new AppendOnlyStore<LedgerEntry>();
  repaymentRuns: RepaymentRun[] = [];
  stressEvents: StressEvent[] = [];
  cases: CaseRecord[] = [];
  messages: MessageRecord[] = [];
  closedDays: ClosedDayRecord[] = [];
  fraudFlags = new Map<string, FraudFlagRecord>();
  kfsDocuments = new Map<string, KFSDocument>();
  policyVersions: PolicyVersionRecord[] = [];
  auditLog = new AppendOnlyStore<AuditLogEntry>();
  idempotencyCache = new Map<string, unknown>();

  activePolicy!: PolicyConfig;

  constructor() {
    this.seedAll(20261214);
  }

  logAudit(entry: Omit<AuditLogEntry, 'id' | 'ts'>): AuditLogEntry {
    return this.auditLog.append({
      ...entry,
      id: newId('aud'),
      ts: new Date().toISOString(),
    });
  }

  hasActiveConsent(merchantId: string, type: ConsentRecord['type']): boolean {
    const matching = this.consents
      .filter((c) => c.merchant_id === merchantId && c.type === type)
      .sort((a, b) => b.granted_at.localeCompare(a.granted_at));
    if (matching.length === 0) return false;
    return matching[0].revoked_at === null;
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
      granted_at: new Date().toISOString(),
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
    active.revoked_at = new Date().toISOString();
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

  seedAll(seed = 20261214) {
    this.merchants.clear();
    this.fairnessAttributes.clear();
    this.settlements.clear();
    this.consents = [];
    this.decisions = [];
    this.lines.clear();
    this.draws = [];
    this.ledger.clearForReset();
    this.repaymentRuns = [];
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
      active_from: isoDateOffset(180),
      created_at: new Date('2026-06-01T09:00:00Z').toISOString(),
    });

    const rng = mulberry32(seed);
    const today = isoDateOffset(0);

    // 1. Six Featured Demo Scenarios from Section 19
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
          language_pref: 'hi',
          onboarded_at: isoDateOffset(340),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 3,
          own_bank_account_masked: 'SBIN••••4821',
          featured_scenario: 'Stable tea stall — ready for Rain Week shock & Stress-Watch holiday demo',
        },
        fairness: { merchant_id: 'm_ramesh', region: 'North', synthetic_gender: 'M', business_type: 'Tea Stall & Kirana' },
        daysHistory: 340,
        baseDailyPaise: 620000, // ₹6,200/day
        volatility: 0.19,
        refundRate: 0.012,
        repeatRatio: 0.62,
        activeProb: 0.94,
        initialDrawPaise: 3000000, // ₹30,000 active draw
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
          language_pref: 'te',
          onboarded_at: isoDateOffset(135),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 0,
          own_bank_account_masked: 'HDFC••••9102',
          featured_scenario: 'Thin history (135d < 180d) — declined with clear Telugu/English reasons & improvement path',
        },
        fairness: { merchant_id: 'm_sunita', region: 'South', synthetic_gender: 'F', business_type: 'Home Tailoring' },
        daysHistory: 135,
        baseDailyPaise: 240000, // ₹2,400/day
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
          language_pref: 'en',
          onboarded_at: isoDateOffset(460),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 5,
          own_bank_account_masked: 'ICIC••••3309',
          featured_scenario: 'Band A pharmacy — ₹1,00,000 Tier-2 limit for supplier-timing draws',
        },
        fairness: { merchant_id: 'm_meera', region: 'West', synthetic_gender: 'F', business_type: 'Pharmacy' },
        daysHistory: 460,
        baseDailyPaise: 940000, // ₹9,400/day
        volatility: 0.14,
        refundRate: 0.008,
        repeatRatio: 0.71,
        activeProb: 0.97,
        initialDrawPaise: 4500000, // ₹45,000 active draw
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
          language_pref: 'hi',
          onboarded_at: isoDateOffset(410),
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
          start: isoDateOffset(5),
          end: isoDateOffset(0),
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
          language_pref: 'hi',
          onboarded_at: isoDateOffset(260),
          kyc_status: 'verified_mock',
          status: 'frozen',
          completed_draw_cycles: 1,
          own_bank_account_masked: 'UTIB••••1198',
          featured_scenario: 'Injected circular payments fraud ring — frozen draws, Ops graph view, neutral hold text (F1–F3)',
        },
        fairness: { merchant_id: 'm_merchant_x', region: 'West', synthetic_gender: 'M', business_type: 'Electronics Retail' },
        daysHistory: 260,
        baseDailyPaise: 850000,
        volatility: 0.12,
        refundRate: 0.19,
        repeatRatio: 0.89,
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
          language_pref: 'te',
          onboarded_at: isoDateOffset(310),
          kyc_status: 'verified_mock',
          status: 'active',
          completed_draw_cycles: 2,
          own_bank_account_masked: 'KKBK••••6045',
          featured_scenario: 'High refunds (14.2%) online seller — Band C lower limit with clear SHAP reason codes',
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

    // Generate Featured Merchants
    for (const spec of featuredSpecs) {
      this.merchants.set(spec.merchant.id, spec.merchant);
      this.fairnessAttributes.set(spec.merchant.id, spec.fairness);

      const daily = this.generateSettlementSeries({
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
      this.settlements.set(spec.merchant.id, daily);

      if (spec.closedRange) {
        this.closedDays.push({
          id: newId('cld'),
          merchant_id: spec.merchant.id,
          start_date: spec.closedRange.start,
          end_date: spec.closedRange.end,
          reason: spec.closedRange.reason,
          source: 'merchant',
          created_at: new Date().toISOString(),
        });
      }

      // Grant initial data_use & contact consent for featured merchants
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

      this.evaluateAndInitializeLine(spec.merchant.id, today, spec.initialDrawPaise);
    }

    // 2. Generate 84 additional synthetic portfolio merchants across all 9 archetypes (Section 15.1 shares)
    const archetypePool: Array<{
      archetype: MerchantArchetype;
      business_type: string;
      weight: number;
      base: number;
      vol: number;
      refund: number;
      repeat: number;
      days: number;
    }> = [
      { archetype: 'stable_kirana', business_type: 'Kirana Store', weight: 30, base: 480000, vol: 0.18, refund: 0.012, repeat: 0.60, days: 320 },
      { archetype: 'street_food', business_type: 'Street Food Stall', weight: 15, base: 310000, vol: 0.36, refund: 0.01, repeat: 0.48, days: 270 },
      { archetype: 'pharmacy', business_type: 'Pharmacy', weight: 10, base: 720000, vol: 0.15, refund: 0.01, repeat: 0.68, days: 380 },
      { archetype: 'seasonal_sweets', business_type: 'Seasonal Retail', weight: 10, base: 560000, vol: 0.28, refund: 0.02, repeat: 0.45, days: 350 },
      { archetype: 'home_tailoring', business_type: 'Tailoring & Services', weight: 10, base: 260000, vol: 0.26, refund: 0.015, repeat: 0.55, days: 240 },
      { archetype: 'weekend_retail', business_type: 'Weekend Apparel', weight: 10, base: 640000, vol: 0.31, refund: 0.04, repeat: 0.39, days: 290 },
      { archetype: 'online_seller', business_type: 'Online Seller', weight: 8, base: 520000, vol: 0.33, refund: 0.11, repeat: 0.30, days: 260 },
      { archetype: 'fraud_circular', business_type: 'Electronics / Ring', weight: 3, base: 790000, vol: 0.11, refund: 0.18, repeat: 0.88, days: 240 },
      { archetype: 'thin_history', business_type: 'New Micro-Shop', weight: 4, base: 280000, vol: 0.25, refund: 0.015, repeat: 0.42, days: 110 },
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

    // Deterministic stratified archetype list (matches Section 15.1 shares while keeping Region/Gender balanced)
    const stratifiedArchetypes: typeof archetypePool = [];
    const counts = [26, 13, 8, 8, 8, 8, 7, 3, 3]; // sums to 84
    archetypePool.forEach((a, idx) => {
      for (let c = 0; c < counts[idx]; c++) stratifiedArchetypes.push(a);
    });

    for (let i = 0; i < 84; i++) {
      const picked = stratifiedArchetypes[i];

      const loc = cities[i % cities.length];
      const fname = firstNames[i % firstNames.length];
      const mId = picked.archetype === 'fraud_circular' && i === 78
        ? 'm_ring_partner_1'
        : `m_syn_${101 + i}`;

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
        language_pref: loc.lang,
        onboarded_at: isoDateOffset(picked.days),
        kyc_status: 'verified_mock',
        status: picked.archetype === 'fraud_circular' ? 'frozen' : 'active',
        completed_draw_cycles: picked.archetype === 'thin_history' ? 0 : Math.floor(rng() * 4),
        own_bank_account_masked: `BANK••••${1000 + ((i * 73) % 8999)}`,
      };

      this.merchants.set(mId, merchant);
      this.fairnessAttributes.set(mId, {
        merchant_id: mId,
        region: loc.region,
        synthetic_gender: i % 2 === 0 ? 'F' : 'M',
        business_type: picked.business_type,
      });

      const daily = this.generateSettlementSeries({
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
      this.settlements.set(mId, daily);

      this.consents.push({
        id: newId('cns'),
        merchant_id: mId,
        type: 'data_use',
        text_version: 'v1.0',
        language: loc.lang,
        granted_at: isoDateOffset(30),
        revoked_at: null,
        channel: 'merchant_pwa',
      });
      this.consents.push({
        id: newId('cns'),
        merchant_id: mId,
        type: 'contact',
        text_version: 'v1.0',
        language: loc.lang,
        granted_at: isoDateOffset(30),
        revoked_at: null,
        channel: 'merchant_pwa',
      });

      const shouldHaveDraw = rng() < 0.42 && picked.archetype !== 'thin_history' && picked.archetype !== 'fraud_circular';
      this.evaluateAndInitializeLine(mId, today, shouldHaveDraw ? Math.round((10000 + rng() * 25000) * 100) : undefined);
    }

    // Seed one pending human restructure case in Lender Queue so Lender Officer immediately sees actionable proposals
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
        'Seasonal refund spike temporarily tightened daily net settlements; extending max_tenure_days by 30 days lowers floor burden while preserving full principal recovery. Policy requires human lender approval for all restructures.',
      confidence: 0.78,
      status: 'open',
      assigned_to: 'lender_officer_01',
      decided_by: null,
      decided_at: null,
      trace_id: newTraceId(),
      created_at: new Date().toISOString(),
    });
  }

  private generateSettlementSeries(params: {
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
  }): SettlementDaily[] {
    const out: SettlementDaily[] = [];
    const { merchantId, archetype, days, baseDailyPaise, volatility, refundRate, repeatRatio, activeProb, closedRange, rng } = params;

    for (let d = days - 1; d >= 0; d--) {
      const date = isoDateOffset(d);
      const dt = new Date(`${date}T00:00:00Z`);
      const dow = dt.getUTCDay();

      // Planned closure -> ₹0 sales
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

      // Weekday pattern + monthly payday bump + festival spike
      let factor = 1.0;
      if (archetype === 'weekend_retail') factor *= dow === 0 || dow === 6 ? 1.45 : 0.82;
      else factor *= dow === 0 ? 0.78 : dow === 6 ? 1.15 : 1.0;

      const dom = dt.getUTCDate();
      if (dom >= 1 && dom <= 5) factor *= 1.12; // Payday bump

      // Pre-review burst for fraud archetype in last 20 days
      if (archetype === 'fraud_circular' && d < 20) {
        factor *= 2.25;
      }

      const noise = Math.max(0.25, 1 + (rng() - 0.5) * 2 * volatility);
      const gross = Math.round(baseDailyPaise * factor * noise);
      const refunds = Math.round(gross * refundRate * (0.7 + rng() * 0.6));
      const chargebacks = rng() < 0.02 ? Math.round(gross * 0.02) : 0;
      const fees = Math.round(gross * 0.004);
      const net = Math.max(0, gross - refunds - chargebacks - fees);

      const avgTicket = archetype === 'fraud_circular' ? 500000 : archetype === 'pharmacy' ? 38000 : 12000;
      const txnCount = Math.max(2, Math.round(gross / avgTicket));
      const uniquePayers =
        archetype === 'fraud_circular'
          ? Math.max(2, Math.min(4, Math.round(txnCount * 0.2)))
          : Math.max(2, Math.round(txnCount * (1 - repeatRatio * 0.45)));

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
        top1_payer_share: archetype === 'fraud_circular' ? 0.48 + rng() * 0.14 : 0.06 + rng() * 0.09,
        top5_hhi: archetype === 'fraud_circular' ? 0.78 : 0.14 + rng() * 0.12,
        uniform_ticket_score: archetype === 'fraud_circular' ? 0.89 : 0.18 + rng() * 0.2,
        device_heartbeat_ok: archetype === 'fraud_circular' ? rng() > 0.55 : true,
      });
    }
    return out;
  }

  evaluateAndInitializeLine(merchantId: string, asOfDate: string, initialDrawPaise?: number) {
    const merchant = this.merchants.get(merchantId);
    if (!merchant) return null;
    const daily = this.settlements.get(merchantId) ?? [];

    const fraud = evaluateMerchantFraud({
      merchant,
      settlements: daily,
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
          rationale: `Fraud layer scored ${fraud.score}/100 (> ${this.activePolicy.fraud.freeze_threshold}). New draws frozen; existing balances untouched.`,
          status: 'open',
          assigned_to: 'ops_analyst_01',
          decided_by: null,
          decided_at: null,
          trace_id: newTraceId(),
          created_at: new Date().toISOString(),
        });
      }
    }

    const existingLine = this.lines.get(merchantId);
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
    });

    const traceId = newTraceId();
    const decision: DecisionRecord = {
      id: newId('dec'),
      merchant_id: merchantId,
      lender_id: this.activePolicy.lender_id,
      kind: risk.limitCalc.eligible ? (existingLine ? 'limit_change' : 'offer') : 'decline',
      pd: risk.pd,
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
      created_at: new Date().toISOString(),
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

    // Section 4.2 & R4: A limit decrease NEVER reduces an existing outstanding balance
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
      apr: bandCfg.apr,
      max_tenure_days: existingLine?.max_tenure_days ?? this.activePolicy.repayment.max_tenure_days,
      status: lineStatus,
      holiday_until: existingLine?.holiday_until ?? null,
      holidays_used_90d: existingLine?.holidays_used_90d ?? 0,
      restructured_once: existingLine?.restructured_once ?? false,
      opened_at: existingLine?.opened_at ?? isoDateOffset(90),
      updated_at: new Date().toISOString(),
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
        band: decision.band,
        limit: decision.limit,
        reason_codes: decision.reason_codes,
        fraud_score: decision.fraud_score,
        policy_version: decision.policy_version,
        model_version: decision.model_version,
      },
      trace_id: traceId,
    });

    // Optional initial seeded draw + 12 days of historical adaptive repayments so Timeline screen looks rich immediately
    if (initialDrawPaise && line.status === 'active' && line.available > 0 && prevPrincipal === 0) {
      const drawAmt = Math.min(initialDrawPaise, line.available);
      const drawDate = isoDateOffset(12);
      const drawId = newId('drw');

      line.outstanding_principal = drawAmt;
      line.available = Math.max(0, line.limit - drawAmt);

      this.draws.push({
        id: drawId,
        line_id: line.id,
        merchant_id: merchantId,
        amount: drawAmt,
        kfs_id: newId('kfs'),
        consent_id: newId('cns'),
        apr: line.apr,
        drawn_at: `${drawDate}T10:00:00Z`,
        due_by: isoDateOffset(-108),
        cooling_off_until: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
        destination_account_masked: merchant.own_bank_account_masked,
        status: 'active',
      });

      this.ledger.append({
        id: newId('led'),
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

      // Replay adaptive daily repayments for the past 11 days
      const recentDays = daily.slice(-11);
      for (const s of recentDays) {
        this.applyDailyRepaymentForDate(merchantId, s.date, s.net_settlement);
      }
    }

    return { decision, line, fraud, features };
  }

  applyDailyRepaymentForDate(merchantId: string, date: string, netSettlement: number): RepaymentRun | null {
    const line = this.lines.get(merchantId);
    if (!line) return null;

    const step = computeDailyRepaymentStep({
      outstandingPrincipal: line.outstanding_principal,
      accruedInterest: line.accrued_interest,
      arrears: line.arrears,
      apr: line.apr,
      bandShare: line.share_rate,
      maxTenureDays: line.max_tenure_days,
      lineStatus: line.status,
      netSettlement,
      policy: this.activePolicy,
    });

    if (step.interestAccruedToday > 0) {
      const balAfterInt = line.outstanding_principal + line.accrued_interest + step.interestAccruedToday;
      this.ledger.append({
        id: newId('led'),
        line_id: line.id,
        merchant_id: merchantId,
        draw_id: null,
        type: 'interest',
        amount: step.interestAccruedToday,
        principal_component: 0,
        interest_component: step.interestAccruedToday,
        balance_after: balAfterInt,
        value_date: date,
        ref: `INT_${date}`,
        flow_rail: 'accrual_internal',
        created_at: `${date}T21:00:00Z`,
      });
    }

    if (step.collected > 0) {
      this.ledger.append({
        id: newId('led'),
        line_id: line.id,
        merchant_id: merchantId,
        draw_id: null,
        type: 'repayment',
        amount: step.collected,
        principal_component: step.principalPaid,
        interest_component: step.interestPaid,
        balance_after: step.newPrincipal + step.newAccruedInterest,
        value_date: date,
        ref: `REP_${date}`,
        flow_rail: 'borrower_to_lender_direct',
        created_at: `${date}T21:05:00Z`,
      });
    }

    line.outstanding_principal = step.newPrincipal;
    line.accrued_interest = step.newAccruedInterest;
    line.arrears = step.newArrears;
    line.available =
      line.status === 'frozen' || line.status === 'not_eligible'
        ? 0
        : Math.max(0, line.limit - line.outstanding_principal);
    line.updated_at = new Date().toISOString();

    const run: RepaymentRun = {
      id: newId('rep'),
      line_id: line.id,
      merchant_id: merchantId,
      date,
      net_settlement: netSettlement,
      due: step.due,
      collected: step.collected,
      shortfall_to_arrears: step.shortfallToArrears,
      arrears_after: step.newArrears,
      status: step.status,
      rule_trace_json: step.ruleTrace,
    };

    // Replace existing run for same date if re-run
    const idx = this.repaymentRuns.findIndex((r) => r.merchant_id === merchantId && r.date === date);
    if (idx >= 0) this.repaymentRuns[idx] = run;
    else this.repaymentRuns.push(run);

    return run;
  }
}

export const store = new AdaptiveCreditStore();
