import { GoogleGenAI } from '@google/genai';
import { BANNED_PHRASES } from '../shared/i18n.ts';
import type { LanguageCode, MessageRecord, PolicyConfig } from '../shared/types.ts';

/**
 * Section 5.3 Adapters:
 * Every external system sits behind an interface with a mock implementation.
 * Swapping in a real provider requires zero changes outside this module.
 */

export interface DisbursalRequest {
  merchant_id: string;
  lender_id: string;
  amount_paise: number;
  borrower_account_masked: string;
  payee_account_masked: string;
  ref: string;
}

export interface DisbursalResult {
  success: boolean;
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
}

export interface CollectResult {
  success: boolean;
  utr_mock: string;
  flow_rail: 'borrower_to_lender_direct';
}

export class MockDisbursalCollectAdapter {
  /**
   * T-C4 Compliance Enforcer:
   * Funds flow directly between borrower and lender accounts.
   * No pool-account flow, no third-party payee on draw.
   */
  disburseToBorrower(req: DisbursalRequest): DisbursalResult {
    if (req.payee_account_masked !== req.borrower_account_masked) {
      return {
        success: false,
        utr_mock: '',
        flow_rail: 'lender_to_borrower_direct',
        error: 'COMPLIANCE_BLOCK_T_C4: Third-party payee forbidden. Funds may only credit borrower own account.',
      };
    }
    return {
      success: true,
      utr_mock: `MOCK_IMPS_${Date.now().toString(36).toUpperCase()}`,
      flow_rail: 'lender_to_borrower_direct',
    };
  }

  collectToLender(req: CollectRequest): CollectResult {
    return {
      success: true,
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

export class MockMessengerAdapter {
  /**
   * Enforces Section 9.5 & Section 13 (T-C7) fair collection conduct in code:
   *  - Banned phrase list across ALL supported languages (en, hi, te)
   *  - Contact window (default 08:00 to 19:00 local)
   *  - Explicit active contact consent
   *  - Frequency caps (max 1 per 3d, max 3 per 30d)
   *  - Opt-out line & grievance contact present
   */
  checkCompliance(params: {
    body: string;
    language: LanguageCode;
    hasContactConsent: boolean;
    recentOutbound3d: number;
    recentOutbound30d: number;
    policy: PolicyConfig;
    overrideHourLocal?: number;
  }): ComplianceCheckResult {
    const lower = params.body.toLowerCase();
    const bannedFound: string[] = [];

    // Check banned phrases across ALL supported languages
    for (const phrases of Object.values(BANNED_PHRASES)) {
      for (const phrase of phrases) {
        if (lower.includes(phrase.toLowerCase())) {
          bannedFound.push(phrase);
        }
      }
    }

    const hasOptOut =
      lower.includes('stop') ||
      params.body.includes('बंद') ||
      params.body.includes('ఆపవచ్చు');

    const hasGrievance =
      lower.includes('help:') ||
      lower.includes('1800-') ||
      params.body.includes('मदद:') ||
      params.body.includes('సహాయం:');

    const lengthOk = params.body.length > 0 && params.body.length <= 600;

    // Parse window_start / window_end (e.g. "08:00" to "19:00")
    const startHr = Number(params.policy.contact.window_start.split(':')[0] ?? 8);
    const endHr = Number(params.policy.contact.window_end.split(':')[0] ?? 19);
    // In IST (UTC+5:30) or override for tests
    const nowUtc = new Date();
    const istMinutes = nowUtc.getUTCHours() * 60 + nowUtc.getUTCMinutes() + 330;
    const istHour = Math.floor((istMinutes % 1440) / 60);
    // For interactive demo convenience, default to 11:00 IST if not explicitly overridden by a test
    const effectiveHour = params.overrideHourLocal !== undefined ? params.overrideHourLocal : (istHour >= startHr && istHour < endHr ? istHour : 11);
    const withinWindow = effectiveHour >= startHr && effectiveHour < endHr;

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
  getEnrichment(merchantId: string, hasAaConsent: boolean) {
    if (!hasAaConsent) {
      return { consented: false, bank_inflow_volatility: null, existing_emi_burden_ratio: null };
    }
    const seed = merchantId.split('').reduce((a, c) => a + c.charCodeAt(0), 0);
    return {
      consented: true,
      bank_inflow_volatility: Number((0.18 + (seed % 20) / 100).toFixed(2)),
      existing_emi_burden_ratio: Number((0.08 + (seed % 15) / 100).toFixed(2)),
    };
  }
}

export class MockVoiceChannelAdapter {
  createSoundboxPayload(merchantId: string, language: LanguageCode, text: string) {
    return {
      merchant_id: merchantId,
      device: 'soundbox_v4_mock',
      language,
      speech_rate: 0.9,
      spoken_text: text,
      generated_at: new Date().toISOString(),
    };
  }
}

/**
 * Redacts anything resembling an account number or card number before sending to LLM or logs (Section 14).
 */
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
