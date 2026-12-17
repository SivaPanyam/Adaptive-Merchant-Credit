import { GoogleGenAI } from '@google/genai';
import { BANNED_PHRASES } from '../shared/i18n.ts';
import type { LanguageCode, MessageRecord, PolicyConfig } from '../shared/types.ts';
import { type Clock, systemClock } from './clock.ts';

export interface DisbursalRequest {
  merchant_id: string;
  lender_id: string;
  amount_paise: number;
  borrower_account_masked: string;
  payee_account_masked: string;
  ref: string;
  simulate_failure?: boolean;
}

export interface DisbursalResult {
  success: boolean;
  outbox_status: 'pending' | 'settled' | 'failed';
  utr_mock: string;
  flow_rail: 'lender_to_borrower_direct';
  error?: string;
}

export interface CollectRequest {
  merchant_id: string;
  lender_id: string;
  amount_paise: number;
  source: 'daily_settlement_deduction' | 'upi_collect_early_repay' | 'cooling_off_return';
  ref: string;
  simulate_failure?: boolean;
}

export interface CollectResult {
  success: boolean;
  outbox_status: 'pending' | 'settled' | 'failed';
  utr_mock: string;
  flow_rail: 'borrower_to_lender_direct';
  error?: string;
}

export class MockDisbursalCollectAdapter {
  /**
   * T-C4 Compliance Enforcer:
   * Borrower account is resolved server-side; third-party payees are blocked.
   * Models explicit outbox settlement status ('settled' | 'failed').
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
    if (req.simulate_failure) {
      return {
        success: false,
        outbox_status: 'failed',
        utr_mock: '',
        flow_rail: 'lender_to_borrower_direct',
        error: 'DISBURSAL_RAIL_TIMEOUT: Payment rail returned transient failure; queued for reconciliation.',
      };
    }
    return {
      success: true,
      outbox_status: 'settled',
      utr_mock: `MOCK_IMPS_${Date.now().toString(36).toUpperCase()}`,
      flow_rail: 'lender_to_borrower_direct',
    };
  }

  collectToLender(req: CollectRequest): CollectResult {
    if (req.simulate_failure) {
      return {
        success: false,
        outbox_status: 'failed',
        utr_mock: '',
        flow_rail: 'borrower_to_lender_direct',
        error: 'COLLECT_RAIL_DECLINED: UPI collect failed; ledger posting aborted.',
      };
    }
    return {
      success: true,
      outbox_status: 'settled',
      utr_mock: `MOCK_UPI_${Date.now().toString(36).toUpperCase()}`,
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

    // Strict opt-out phrase check (must explicitly instruct how to opt out, not just contain word "stop")
    const hasOptOut =
      normalized.includes('stop these messages') ||
      normalized.includes('stop messages anytime') ||
      normalized.includes('संदेश कभी भी बंद कर') ||
      normalized.includes('संदेश कभी भी बंद करें') ||
      normalized.includes('సందేశాలను ఎప్పుడైనా ఆపవచ్చు') ||
      normalized.includes('సందేశాలు ఎప్పుడైనా ఆపవచ్చు');

    const hasGrievance =
      normalized.includes('help: ') ||
      normalized.includes('1800-120-0099') ||
      normalized.includes('मदद: ') ||
      normalized.includes('సహాయం: ');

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
    if (bannedFound.length > 0 || !hasOptOut || !hasGrievance || !lengthOk) {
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

export class MockAccountAggregatorAdapter {
  getEnrichment(merchantId: string, hasAaConsent: boolean, expectedDailyInflowPaise = 400000) {
    if (!hasAaConsent) {
      return {
        consented: false,
        bank_inflow_volatility: null,
        existing_emi_burden_ratio: null,
        estimated_total_monthly_inflow_paise: null,
      };
    }
    const seed = merchantId.split('').reduce((a, c) => a + c.charCodeAt(0), 0);
    // Simulate total bank inflow (QR + non-QR UPI/cash deposits) for leakage detection
    const multiplier = merchantId === 'm_imran' ? 1.58 : 1.12 + (seed % 15) / 100;
    return {
      consented: true,
      bank_inflow_volatility: Number((0.18 + (seed % 20) / 100).toFixed(2)),
      existing_emi_burden_ratio: Number((0.08 + (seed % 15) / 100).toFixed(2)),
      estimated_total_monthly_inflow_paise: Math.round(expectedDailyInflowPaise * 30 * multiplier),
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
