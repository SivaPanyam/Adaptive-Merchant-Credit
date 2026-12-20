import { z } from 'zod';

const LanguageEnum = z.enum(['en', 'hi', 'te']);
const ConsentTypeEnum = z.enum(['data_use', 'aa_data', 'draw', 'auto_deduct', 'contact', 'restructure']);

export const CollectionModeEnum = z.enum(['settle_then_sweep', 'deduct_at_source']);

export const CollectionConfigSchema = z
  .object({
    notification_lag_hours: z.number().int().min(1).max(168),
    max_debit_per_attempt_paise: z.number().int().min(10_000).max(10_000_000),
    max_debits_per_day: z.number().int().min(1).max(5),
    max_retries: z.number().int().min(0).max(10),
    retry_backoff_hours: z.number().int().min(1).max(168),
    rail: z.enum(['upi_autopay', 'enach']),
  })
  .strict();

export const MandateFailureReasonEnum = z.enum([
  'insufficient_funds',
  'bank_timeout',
  'balance_moved_out',
  'mandate_revoked',
  'account_frozen',
  'consent_revoked',
  'debit_cap_exceeded',
  'daily_limit_reached',
  'pre_notification_lag_violation',
]);

export const RunCollectionsSchema = z
  .object({
    as_of_iso: z.string().datetime().optional(),
    merchant_id: z.string().min(2).max(64).optional(),
    simulate_failure_reason: MandateFailureReasonEnum.optional(),
  })
  .strict();

const PositiveIntPaise = z
  .number()
  .int('Amount must be an integer in paise')
  .positive('Amount must be positive')
  .max(500_000_000, 'Amount exceeds maximum system limit');

export const AuthSessionSchema = z
  .object({
    actor_id: z.string().min(2).max(64).regex(/^[a-zA-Z0-9_-]+$/),
    password: z.string().min(4).max(128).optional(),
    mock_sso_id: z.string().min(3).max(128).optional(),
  })
  .strict()
  .refine((d) => Boolean(d.password || d.mock_sso_id), {
    message: 'password or mock_sso_id is required',
  });

export const OtpRequestSchema = z
  .object({
    phone: z.string().regex(/^\+?[0-9]{10,15}$/, 'Valid E.164 phone number required'),
  })
  .strict();

export const OtpVerifySchema = z
  .object({
    phone: z.string().regex(/^\+?[0-9]{10,15}$/),
    otp: z.string().regex(/^\d{6}$/, '6-digit numeric OTP required'),
    challenge_id: z.string().min(4).max(64).optional(),
  })
  .strict();

export const SupportImpersonateSchema = z
  .object({
    merchant_id: z.string().min(2).max(64).regex(/^[a-zA-Z0-9_-]+$/),
    reason: z.string().min(10, 'Support reason must be at least 10 characters').max(300),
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
    body_hash: z.string().min(8, 'KFS body_hash is required').max(128),
    scroll_duration_ms: z
      .number()
      .int()
      .min(1500, 'Minimum KFS review dwell time is 1500ms')
      .max(3600000)
      .optional(),
  })
  .strict();

export const ConfirmDrawSchema = z
  .object({
    merchant_id: z.string().min(2).max(64),
    amount: PositiveIntPaise,
    kfs_id: z.string().min(4).max(64),
    consent_id: z.string().min(4).max(64),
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
    active_from: z.string().datetime().optional(),
  })
  .strict();

export const PolicyRollbackSchema = z
  .object({
    reason: z.string().min(5, 'Rollback reason must be at least 5 characters').max(300),
    active_from: z.string().datetime().optional(),
  })
  .strict();

export const SimulateSchema = z
  .object({
    shock_depth_pct: z.number().min(40).max(80).default(65),
    shock_length_days: z.number().int().min(3).max(14).default(7),
    merchant_count: z.number().int().min(40).max(2000).default(200),
    geo_correlation: z.number().min(0).max(1).default(0.35),
    seed: z.number().int().min(1).max(99999999).default(42),
    scenario: z
      .enum([
        'mixed_shock',
        'idiosyncratic_shock',
        'monsoon_correlated',
        'structural_decline',
        'upi_outage',
        'strategic_leakage',
      ])
      .default('mixed_shock'),
    buffer_days: z.number().min(0.5).max(7).optional(),
    operating_cost_ratio: z.number().min(0.45).max(0.9).optional(),
    short_pay_fraction: z.number().min(0).max(0.6).optional(),
    enable_underwriting_trend_gate: z.boolean().default(true).optional(),
    enable_fast_leakage_fallback: z.boolean().default(true).optional(),
    pre_draw_decline_onset_mode: z.enum(['staggered', 'post_draw_only']).default('staggered').optional(),
    pricing_override: z
      .object({
        apr: z.number().gte(0.05).lte(0.45).optional(),
        share: z.number().gt(0).lte(0.35).optional(),
        cover_days: z.number().int().min(1).max(30).optional(),
        stepdown_bps: z.number().int().min(0).max(500).optional(),
        origination_fee_pct: z.number().min(0).max(0.1).optional(),
        collection_mode_override: CollectionModeEnum.optional(),
        notification_lag_hours_override: z.number().int().min(1).max(168).optional(),
        max_debit_per_attempt_paise_override: z.number().int().min(10_000).max(10_000_000).optional(),
        max_retries_override: z.number().int().min(0).max(10).optional(),
        sweep_bank_timeout_prob: z.number().min(0).max(1).optional(),
        sweep_balance_drain_prob: z.number().min(0).max(1).optional(),
        sweep_balance_drain_prob_shock: z.number().min(0).max(1).optional(),
        strategic_drain_prob_on_leakage: z.number().min(0).max(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const PolicyConfigZodSchema = z
  .object({
    schema_version: z.number().int().positive().optional(),
    version: z.number().int().positive(),
    region: z.literal('IN'),
    lender_id: z.string().min(3).max(64),
    lender_name: z.string().min(3).max(120),
    grievance_officer: z.string().min(5).max(200),
    cooling_off_hours: z.number().int().min(24).max(168),
    cooling_off_proportionate_interest: z.boolean().default(true),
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
    over_indebtedness: z
      .object({
        max_draws_per_7d: z.number().int().min(1).max(10).default(3),
        max_repayment_to_income_ratio: z.number().min(0.1).max(0.5).default(0.3),
      })
      .optional(),
    leakage: z
      .object({
        blend_expected_weight: z.number().min(0.1).max(0.9).default(0.6),
        blend_aa_weight: z.number().min(0.1).max(0.9).default(0.4),
        retained_threshold_pct: z.number().min(60).max(98).default(85),
        moderate_threshold: z.number().int().min(15).max(55).default(32),
        high_threshold: z.number().int().min(40).max(90).default(60),
        stepdown_bps: z.number().int().min(50).max(500).default(200),
        fast_window_days: z.number().int().min(2).max(10).default(3),
        fast_retained_threshold_pct: z.number().min(10).max(80).default(45),
        fast_aa_gap_ratio: z.number().min(0.15).max(0.95).default(0.45),
        early_mandate_sweep_enabled: z.boolean().default(true),
      })
      .strict()
      .refine((l) => Math.abs(l.blend_expected_weight + l.blend_aa_weight - 1) < 0.01, {
        message: 'leakage blend weights must sum to 1.0',
      })
      .optional(),
    underwriting: z
      .object({
        trend_gate_enabled: z.boolean(),
        min_history_days: z.number().int().min(30).max(180),
        lookback_days: z.number().int().min(45).max(180),
        recent_window_days: z.number().int().min(7).max(60),
        trend_stepdown_pct: z.number().min(-0.5).lt(0),
        trend_decline_pct: z.number().min(-0.8).lt(0),
        stepdown_cover_multiplier: z.number().gt(0).lte(1),
        recovery_check_days: z.number().int().min(3).max(14),
      })
      .strict(),
    welfare: z
      .object({
        max_apr_cap: z.number().gt(0.05).lte(0.45),
        max_cost_of_credit_share_pct: z.number().gt(0).lte(0.25),
        max_repayment_share: z.number().gt(0).lte(0.35),
        max_buffer_depleted_pct: z.number().gt(0).lte(100),
      })
      .strict(),
    dlg_cap_percent: z.number().min(1).max(15),
    collection_mode: CollectionModeEnum,
    collection: CollectionConfigSchema,
    economics: z
      .object({
        cost_of_funds_annual: z.number().min(0).max(0.35),
        servicing_cost_monthly_paise: z.number().int().min(0).max(500_000),
        collection_cost_per_attempt_paise: z.number().int().min(0).max(50_000),
        origination_cost_paise: z.number().int().min(0).max(1_000_000),
        lgd: z.number().gt(0).lte(1),
        platform_fee_share_pct: z.number().min(0).max(0.8),
        origination_fee_pct: z.number().min(0).max(0.1),
      })
      .strict(),
  })
  .strict()
  .refine((p) => p.fraud.freeze_threshold > p.fraud.cap_threshold, {
    message: 'fraud.freeze_threshold must exceed fraud.cap_threshold',
  })
  .refine(
    (p) =>
      p.bands.A.pd_max < p.bands.B.pd_max &&
      p.bands.B.pd_max < p.bands.C.pd_max &&
      p.bands.C.pd_max < p.bands.D.pd_max &&
      p.bands.D.pd_max < p.bands.E.pd_max,
    {
      message: 'bands pd_max thresholds must be strictly increasing A < B < C < D < E',
    }
  )
  .refine(
    (p) =>
      p.bands.A.cover_days >= p.bands.B.cover_days &&
      p.bands.B.cover_days >= p.bands.C.cover_days &&
      p.bands.C.cover_days >= p.bands.D.cover_days &&
      p.bands.D.cover_days >= p.bands.E.cover_days,
    {
      message: 'bands cover_days must be non-increasing A >= B >= C >= D >= E',
    }
  )
  .refine(
    (p) =>
      p.bands.A.share <= p.bands.B.share &&
      p.bands.B.share <= p.bands.C.share &&
      p.bands.C.share <= p.bands.D.share,
    {
      message: 'bands share must be non-decreasing A <= B <= C <= D',
    }
  )
  .refine(
    (p) =>
      p.bands.A.apr <= p.bands.B.apr &&
      p.bands.B.apr <= p.bands.C.apr &&
      p.bands.C.apr <= p.bands.D.apr,
    {
      message: 'bands apr must be non-decreasing A <= B <= C <= D',
    }
  )
  .refine((p) => p.limits.tier1_cap < p.limits.tier2_cap && p.limits.tier2_cap <= p.limits.max_cap, {
    message: 'limits must satisfy tier1_cap < tier2_cap <= max_cap',
  })
  .refine((p) => p.stress.watch < p.stress.high && p.stress.high < p.stress.critical, {
    message: 'stress thresholds must satisfy watch < high < critical',
  })
  .refine((p) => p.bands.A.apr >= p.economics.cost_of_funds_annual, {
    message: 'Lowest active band APR (bands.A.apr) must cover economics.cost_of_funds_annual',
  })
  .refine((p) => p.bands.D.apr <= p.welfare.max_apr_cap, {
    message: 'bands.D.apr must not exceed welfare.max_apr_cap',
  })
  .refine((p) => p.bands.D.share <= p.welfare.max_repayment_share, {
    message: 'bands.D.share must not exceed welfare.max_repayment_share',
  })
  .refine((p) => p.welfare.max_apr_cap >= p.economics.cost_of_funds_annual, {
    message: 'welfare.max_apr_cap must cover economics.cost_of_funds_annual',
  })
  .refine((p) => p.underwriting.trend_decline_pct < p.underwriting.trend_stepdown_pct, {
    message: 'underwriting.trend_decline_pct must be strictly less than underwriting.trend_stepdown_pct',
  })
  .refine((p) => p.underwriting.recent_window_days < p.underwriting.lookback_days, {
    message: 'underwriting.recent_window_days must be less than underwriting.lookback_days',
  });
