import { GoogleGenAI } from '@google/genai';
import {
  ALLOWED_MESSAGE_TEMPLATES,
  BANNED_PHRASES,
  REGULATED_GRIEVANCE_MARKERS,
  REGULATED_OPT_OUT_CLAUSES,
} from '../shared/i18n.ts';
import type { LanguageCode, MessageRecord, PolicyConfig } from '../shared/types.ts';
import { type Clock, systemClock } from './clock.ts';

export type AdapterFailureMode = 'normal' | 'timeout' | 'partial_success' | 'duplicate_callback';

export interface DisbursalRequest {
  merchant_id: string;
  lender_id: string;
  amount_paise: number;
  borrower_account_masked: string;
  payee_account_masked: string;
  ref: string;
  idempotency_key?: string;
  simulate_failure?: boolean;
  failure_mode?: AdapterFailureMode;
}

export interface DisbursalResult {
  success: boolean;
  outbox_status: 'pending' | 'settled' | 'failed';
  utr_mock: string;
  flow_rail: 'lender_to_borrower_direct';
  deduplicated?: boolean;
  partial_success?: boolean;
  error?: string;
}

export interface CollectRequest {
  merchant_id: string;
  lender_id: string;
  amount_paise: number;
  source:
    | 'daily_settlement_deduction'
    | 'mandate_sweep'
    | 'upi_collect_early_repay'
    | 'cooling_off_return'
    | 'compensating_reversal';
  ref: string;
  idempotency_key?: string;
  simulate_failure?: boolean;
  failure_mode?: AdapterFailureMode;
  earliest_debit_at_iso?: string;
  attempted_at_iso?: string;
  max_debit_paise?: number;
}

export interface CollectResult {
  success: boolean;
  outbox_status: 'pending' | 'settled' | 'failed';
  utr_mock: string;
  flow_rail: 'borrower_to_lender_direct';
  deduplicated?: boolean;
  error?: string;
}

export class MockDisbursalCollectAdapter {
  private readonly settledCache = new Map<string, { utr: string; kind: 'disburse' | 'collect' }>();

  /**
   * T-C4 Compliance Enforcer:
   * Borrower account is resolved server-side; third-party payees are blocked.
   * Models explicit outbox settlement status ('pending' | 'settled' | 'failed') and failure modes.
   */
  disburseToBorrower(req: DisbursalRequest): DisbursalResult {
    if (req.payee_account_masked !== req.borrower_account_masked) {
      return {
        success: false,
        outbox_status: 'failed',
        utr_mock: '',
        flow_rail: 'lender_to_borrower_direct',
        error: 'COMPLIANCE_BLOCK_T_C4: Third-party payee forbidden. Funds may only credit borrower own account.',
      };
    }

    const idempKey = req.idempotency_key || req.ref;
    const mode: AdapterFailureMode = req.failure_mode ?? (req.simulate_failure ? 'timeout' : 'normal');

    const prev = this.settledCache.get(`disb:${idempKey}`);
    if (prev && (mode === 'duplicate_callback' || mode === 'normal')) {
      return {
        success: true,
        outbox_status: 'settled',
        utr_mock: prev.utr,
        flow_rail: 'lender_to_borrower_direct',
        deduplicated: true,
      };
    }

    if (mode === 'timeout') {
      return {
        success: false,
        outbox_status: 'pending',
        utr_mock: '',
        flow_rail: 'lender_to_borrower_direct',
        error: 'DISBURSAL_RAIL_TIMEOUT: Payment rail returned transient timeout; queued in outbox for retry.',
      };
    }

    const utr = `MOCK_IMPS_${Date.now().toString(36).toUpperCase()}_${Math.floor(Math.random() * 1000)}`;
    this.settledCache.set(`disb:${idempKey}`, { utr, kind: 'disburse' });

    if (mode === 'partial_success') {
      return {
        success: true,
        outbox_status: 'settled',
        utr_mock: utr,
        flow_rail: 'lender_to_borrower_direct',
        partial_success: true,
      };
    }

    return {
      success: true,
      outbox_status: 'settled',
      utr_mock: utr,
      flow_rail: 'lender_to_borrower_direct',
    };
  }

  collectToLender(req: CollectRequest): CollectResult {
    if (req.max_debit_paise !== undefined && req.amount_paise > req.max_debit_paise) {
      return {
        success: false,
        outbox_status: 'failed',
        utr_mock: '',
        flow_rail: 'borrower_to_lender_direct',
        error: `DEBIT_CAP_EXCEEDED: Amount ${req.amount_paise} exceeds max_debit_paise (${req.max_debit_paise}).`,
      };
    }

    if (req.earliest_debit_at_iso) {
      const attemptedMs = req.attempted_at_iso
        ? Date.parse(req.attempted_at_iso)
        : systemClock.now().getTime();
      const earliestMs = Date.parse(req.earliest_debit_at_iso);
      if (Number.isNaN(attemptedMs) || Number.isNaN(earliestMs) || attemptedMs < earliestMs) {
        return {
          success: false,
          outbox_status: 'failed',
          utr_mock: '',
          flow_rail: 'borrower_to_lender_direct',
          error: `DEBIT_BEFORE_NOTIFICATION_LAG: Attempted debit before earliest allowed ${req.earliest_debit_at_iso}.`,
        };
      }
    }

    const idempKey = req.idempotency_key || req.ref;
    const mode: AdapterFailureMode = req.failure_mode ?? (req.simulate_failure ? 'timeout' : 'normal');
    const prev = this.settledCache.get(`col:${idempKey}`);
    if (prev && (mode === 'duplicate_callback' || mode === 'normal')) {
      return {
        success: true,
        outbox_status: 'settled',
        utr_mock: prev.utr,
        flow_rail: 'borrower_to_lender_direct',
        deduplicated: true,
      };
    }
    if (mode === 'timeout') {
      return {
        success: false,
        outbox_status: 'pending',
        utr_mock: '',
        flow_rail: 'borrower_to_lender_direct',
        error: 'COLLECT_RAIL_TIMEOUT: UPI collect timed out; queued in outbox for retry.',
      };
    }
    const utr = `MOCK_UPI_${Date.now().toString(36).toUpperCase()}_${Math.floor(Math.random() * 1000)}`;
    this.settledCache.set(`col:${idempKey}`, { utr, kind: 'collect' });
    return {
      success: true,
      outbox_status: 'settled',
      utr_mock: utr,
      flow_rail: 'borrower_to_lender_direct',
    };
  }
}

export interface ComplianceCheckResult {
  passed: boolean;
  banned_phrases_found: string[];
  has_opt_out: boolean;
  has_grievance: boolean;
  length_ok: boolean;
  within_window: boolean;
  has_consent: boolean;
  within_frequency_cap: boolean;
  block_reason?: MessageRecord['status'];
}

function normalizeUnicode(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export class MockMessengerAdapter {
  /**
   * Enforces Section 9.5 & T-C7 fair collection conduct with Unicode NFKC normalization,
   * strict opt-out clause matching, and real Clock + per-merchant timezone contact windows.
   */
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
  }): ComplianceCheckResult {
    const normalized = normalizeUnicode(params.body);
    const bannedFound: string[] = [];

    for (const phrases of Object.values(BANNED_PHRASES)) {
      for (const phrase of phrases) {
        if (normalized.includes(normalizeUnicode(phrase))) {
          bannedFound.push(phrase);
        }
      }
    }

    const templateOk =
      !params.templateId ||
      (ALLOWED_MESSAGE_TEMPLATES as readonly string[]).includes(params.templateId);

    // Template-derived opt-out clause check in merchant language (or any regulated locale clause)
    const langOptOuts = REGULATED_OPT_OUT_CLAUSES[params.language] ?? REGULATED_OPT_OUT_CLAUSES.en;
    const allOptOuts = Object.values(REGULATED_OPT_OUT_CLAUSES).flat();
    const hasOptOut =
      langOptOuts.some((clause) => normalized.includes(normalizeUnicode(clause))) ||
      allOptOuts.some((clause) => normalized.includes(normalizeUnicode(clause)));

    const hasGrievance = REGULATED_GRIEVANCE_MARKERS.some((marker) =>
      normalized.includes(normalizeUnicode(marker))
    );

    const lengthOk = params.body.length > 0 && params.body.length <= 600;

    // Real Clock evaluation (NEVER forces 11:00 when outside contact window!)
    const clk = params.clock ?? systemClock;
    const localHr = clk.localHour(params.timeZone ?? 'Asia/Kolkata');
    const startHr = Number(params.policy.contact.window_start.split(':')[0] ?? 8);
    const endHr = Number(params.policy.contact.window_end.split(':')[0] ?? 19);
    const withinWindow = localHr >= startHr && localHr < endHr;

    const withinFrequencyCap =
      params.recentOutbound3d < params.policy.contact.max_per_3d &&
      params.recentOutbound30d < params.policy.contact.max_per_30d;

    let blockReason: MessageRecord['status'] | undefined;
    if (bannedFound.length > 0 || !hasOptOut || !hasGrievance || !lengthOk || !templateOk) {
      blockReason = 'blocked_compliance';
    } else if (!params.hasContactConsent) {
      blockReason = 'blocked_consent';
    } else if (!withinWindow) {
      blockReason = 'blocked_window';
    } else if (!withinFrequencyCap) {
      blockReason = 'blocked_freq_cap';
    }

    return {
      passed: !blockReason,
      banned_phrases_found: bannedFound,
      has_opt_out: hasOptOut,
      has_grievance: hasGrievance,
      length_ok: lengthOk,
      within_window: withinWindow,
      has_consent: params.hasContactConsent,
      within_frequency_cap: withinFrequencyCap,
      block_reason: blockReason,
    };
  }
}

export interface AaBankCreditItem {
  id: string;
  credit_type: 'primary_qr_settlement' | 'rival_qr_sales' | 'cash_sales_deposit' | 'personal_transfer' | 'loan_disbursement';
  amount_paise: number;
}

export class MockAccountAggregatorAdapter {
  /**
   * Simulates Account Aggregator itemized 30d bank credits with realistic non-sales transfers,
   * loan credits, and noisy rival-QR sales deposits, filtering non-sales credits before estimating sales inflow.
   */
  getEnrichment(
    merchantId: string,
    hasAaConsent: boolean,
    expectedDailyInflowPaise = 400000,
    options?: { offQrDiversionPaise?: number; nonSalesTransferPaise?: number }
  ) {
    if (!hasAaConsent) {
      return {
        consented: false,
        bank_inflow_volatility: null,
        existing_emi_burden_ratio: null,
        estimated_total_monthly_inflow_paise: null,
        filtered_non_sales_paise: null,
        items: [] as AaBankCreditItem[],
      };
    }

    const seed = merchantId.split('').reduce((a, c) => (a * 33 + c.charCodeAt(0)) >>> 0, 17);
    const prng = (offset: number) => ((Math.sin(seed + offset) + 1) / 2);

    const primary30d = Math.round(expectedDailyInflowPaise * 30 * (0.94 + prng(1) * 0.12));
    const rivalSales30d =
      options?.offQrDiversionPaise ??
      (prng(2) > 0.72 ? Math.round(expectedDailyInflowPaise * 30 * (0.35 + prng(3) * 0.35)) : Math.round(expectedDailyInflowPaise * 30 * (0.04 + prng(4) * 0.08)));
    const cashDeposit30d = Math.round(expectedDailyInflowPaise * 30 * (0.05 + prng(5) * 0.07));
    const personalTransfer30d = options?.nonSalesTransferPaise ?? Math.round(expectedDailyInflowPaise * 4 * prng(6));
    const loanCredit30d = prng(7) > 0.85 ? Math.round(expectedDailyInflowPaise * 8) : 0;

    const items: AaBankCreditItem[] = [
      { id: `${merchantId}_aa_qr`, credit_type: 'primary_qr_settlement', amount_paise: primary30d },
      { id: `${merchantId}_aa_rival`, credit_type: 'rival_qr_sales', amount_paise: rivalSales30d },
      { id: `${merchantId}_aa_cash`, credit_type: 'cash_sales_deposit', amount_paise: cashDeposit30d },
      { id: `${merchantId}_aa_pers`, credit_type: 'personal_transfer', amount_paise: personalTransfer30d },
    ];
    if (loanCredit30d > 0) {
      items.push({ id: `${merchantId}_aa_loan`, credit_type: 'loan_disbursement', amount_paise: loanCredit30d });
    }

    // Filter out non-sales transfers and loan credits so normal personal inflows don't trigger false leakage alerts
    const salesTotal = items
      .filter((i) => i.credit_type === 'primary_qr_settlement' || i.credit_type === 'rival_qr_sales' || i.credit_type === 'cash_sales_deposit')
      .reduce((a, i) => a + i.amount_paise, 0);
    const nonSalesTotal = items
      .filter((i) => i.credit_type === 'personal_transfer' || i.credit_type === 'loan_disbursement')
      .reduce((a, i) => a + i.amount_paise, 0);

    return {
      consented: true,
      bank_inflow_volatility: Number((0.16 + prng(8) * 0.18).toFixed(2)),
      existing_emi_burden_ratio: Number((0.06 + prng(9) * 0.14).toFixed(2)),
      estimated_total_monthly_inflow_paise: salesTotal,
      filtered_non_sales_paise: nonSalesTotal,
      items,
    };
  }
}

export function redactSensitiveNumbers(input: string): string {
  return input.replace(/\b\d{9,18}\b/g, '[REDACTED_NUM]');
}

let sharedAiClient: GoogleGenAI | null = null;

export function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY' || apiKey.trim().length < 10) {
    return null;
  }
  if (!sharedAiClient) {
    sharedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return sharedAiClient;
}
