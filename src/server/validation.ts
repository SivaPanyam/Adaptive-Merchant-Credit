import { z } from 'zod';

const LanguageEnum = z.enum(['en', 'hi', 'te']);
const ConsentTypeEnum = z.enum(['data_use', 'aa_data', 'draw', 'auto_deduct', 'contact', 'restructure']);

const PositiveIntPaise = z
  .number()
  .int('Amount must be an integer in paise')
  .positive('Amount must be positive')
  .max(500_000_000, 'Amount exceeds maximum system limit');

export const AuthSessionSchema = z
  .object({
    role: z.enum([
      'merchant',
      'lender_officer',
      'lender_checker',
      'ops_analyst',
      'compliance_reader',
      'admin',
    ]),
    actor_id: z.string().min(2).max(64).regex(/^[a-zA-Z0-9_-]+$/),
    merchant_id: z.string().min(2).max(64).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  })
  .strict();

export const ConsentSchema = z
  .object({
    merchant_id: z.string().min(2).max(64),
    type: ConsentTypeEnum,
    language: LanguageEnum.default('en'),
    text_version: z.string().min(1).max(32).default('v1.0'),
    action: z.enum(['grant', 'revoke']).default('grant'),
  })
  .strict();

export const DrawPreviewSchema = z
  .object({
    merchant_id: z.string().min(2).max(64),
    amount: PositiveIntPaise,
    language: LanguageEnum.optional(),
  })
  .strict();

export const KfsScrollSchema = z
  .object({
    body_hash: z.string().min(8).max(128).optional(),
    scroll_duration_ms: z.number().int().min(0).max(3600000).optional(),
  })
  .strict();

export const ConfirmDrawSchema = z
  .object({
    merchant_id: z.string().min(2).max(64),
    amount: PositiveIntPaise,
    kfs_id: z.string().min(4).max(64),
    consent_id: z.string().min(4).max(64),
    payee_account_masked: z.string().min(4).max(32).optional(),
  })
  .strict();

export const EarlyRepaySchema = z
  .object({
    amount: PositiveIntPaise,
  })
  .strict();

export const ClosedDaysSchema = z
  .object({
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().min(3).max(200),
  })
  .strict()
  .refine((d) => d.end_date >= d.start_date, {
    message: 'end_date must be on or after start_date',
  });

export const HolidayResponseSchema = z
  .object({
    choice: z.enum(['accept', 'continue', 'talk_human']),
    days: z.number().int().min(1).max(7).default(5),
  })
  .strict();

export const ChatSchema = z
  .object({
    message: z.string().min(1).max(500),
    language: LanguageEnum.optional(),
  })
  .strict();

export const CaseDecisionSchema = z
  .object({
    decision: z.enum(['approved', 'rejected', 'resolved']),
    comment: z.string().max(400).default(''),
  })
  .strict();

export const PolicyProposeSchema = z
  .object({
    yaml: z.string().min(20).max(16000),
    change_summary: z.string().min(3).max(300),
  })
  .strict();

export const SimulateSchema = z
  .object({
    shock_depth_pct: z.number().min(40).max(80).default(65),
    shock_length_days: z.number().int().min(3).max(14).default(7),
    merchant_count: z.number().int().min(40).max(500).default(200),
    geo_correlation: z.number().min(0).max(1).default(0.35),
    seed: z.number().int().min(1).max(99999999).default(42),
  })
  .strict();

export const PolicyConfigZodSchema = z
  .object({
    version: z.number().int().positive(),
    region: z.literal('IN'),
    lender_id: z.string().min(3).max(64),
    lender_name: z.string().min(3).max(120),
    grievance_officer: z.string().min(5).max(200),
    cooling_off_hours: z.number().int().min(24).max(168),
    bands: z.object({
      A: z.object({ pd_max: z.number().gt(0).lt(0.5), cover_days: z.number().int().min(1).max(30), share: z.number().gt(0).lte(0.35), apr: z.number().gte(0.05).lte(0.45), action: z.string() }),
      B: z.object({ pd_max: z.number().gt(0).lt(0.5), cover_days: z.number().int().min(1).max(30), share: z.number().gt(0).lte(0.35), apr: z.number().gte(0.05).lte(0.45), action: z.string() }),
      C: z.object({ pd_max: z.number().gt(0).lt(0.5), cover_days: z.number().int().min(1).max(30), share: z.number().gt(0).lte(0.35), apr: z.number().gte(0.05).lte(0.45), action: z.string() }),
      D: z.object({ pd_max: z.number().gt(0).lt(0.5), cover_days: z.number().int().min(1).max(30), share: z.number().gt(0).lte(0.35), apr: z.number().gte(0.05).lte(0.45), action: z.string() }),
      E: z.object({ pd_max: z.number().gte(0.5).lte(1), cover_days: z.literal(0), share: z.literal(0), apr: z.literal(0), action: z.string() }),
    }),
    limits: z.object({
      tier1_cap: z.number().int().min(500000).max(5000000),
      tier2_cap: z.number().int().min(2500000).max(20000000),
      max_cap: z.number().int().min(5000000).max(100000000),
      min_history_days: z.number().int().min(90).max(365),
      min_active_days: z.number().int().min(60).max(300),
    }),
    repayment: z.object({
      max_tenure_days: z.number().int().min(30).max(240),
      max_daily_divisor: z.number().int().min(5).max(60),
    }),
    holiday: z.object({
      max_days: z.number().int().min(1).max(14),
      max_per_90d: z.number().int().min(1).max(4),
      interest_accrues: z.boolean(),
      auto_approve_max_days: z.number().int().min(1).max(7),
    }),
    restructure: z.object({
      max_extension_days: z.number().int().min(15).max(90),
      needs_human: z.literal(true),
    }),
    stress: z.object({
      weights: z.object({
        sustained: z.number().int().min(10).max(60),
        trend: z.number().int().min(10).max(60),
        util: z.number().int().min(10).max(60),
        arrears: z.number().int().min(10).max(60),
      }),
      watch: z.number().int().min(20).max(60),
      high: z.number().int().min(40).max(80),
      critical: z.number().int().min(60).max(100),
    }),
    fraud: z.object({
      cap_threshold: z.number().int().min(20).max(60),
      freeze_threshold: z.number().int().min(50).max(95),
    }),
    contact: z.object({
      window_start: z.string().regex(/^(0[7-9]|1[0-2]):[0-5]\d$/), // >= 07:00
      window_end: z.string().regex(/^(1[6-9]|20):[0-5]\d$/), // <= 20:59
      max_per_3d: z.number().int().min(1).max(3),
      max_per_30d: z.number().int().min(1).max(10),
    }),
    fairness: z.object({
      max_gap_points: z.number().min(1).max(10),
    }),
    dlg_cap_percent: z.number().min(1).max(15),
  })
  .strict()
  .refine((p) => p.fraud.freeze_threshold > p.fraud.cap_threshold, {
    message: 'fraud.freeze_threshold must exceed fraud.cap_threshold',
  });
