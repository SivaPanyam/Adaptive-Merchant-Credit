export type LanguageCode = 'en' | 'hi' | 'te';

export type UserRole =
  | 'merchant'
  | 'lender_officer'
  | 'lender_checker'
  | 'ops_analyst'
  | 'compliance_reader'
  | 'admin';

export type RiskBand = 'A' | 'B' | 'C' | 'D' | 'E';

export type LineStatus = 'active' | 'holiday' | 'frozen' | 'closed' | 'not_eligible';

export type CollectionMode = 'settle_then_sweep' | 'deduct_at_source';

export interface CollectionConfig {
  notification_lag_hours: number;
  max_debit_per_attempt_paise: number;
  max_debits_per_day: number;
  max_retries: number;
  retry_backoff_hours: number;
  rail: 'upi_autopay' | 'enach';
}

export type MandateCollectionStatus =
  | 'due_computed'
  | 'notified'
  | 'debit_attempted'
  | 'collected'
  | 'failed'
  | 'retried'
  | 'cancelled';

export type MandateFailureReason =
  | 'insufficient_funds'
  | 'bank_timeout'
  | 'balance_moved_out'
  | 'mandate_revoked'
  | 'account_frozen'
  | 'consent_revoked'
  | 'debit_cap_exceeded'
  | 'daily_limit_reached'
  | 'pre_notification_lag_violation';

export interface MandateCollectionRecord {
  id: string;
  run_key: string; // `${line_id}:${due_date}`
  line_id: string;
  merchant_id: string;
  lender_id: string;
  mandate_id: string;
  rail: 'upi_autopay' | 'enach';
  due_date: string; // YYYY-MM-DD (day t)
  amount_paise: number;
  status: MandateCollectionStatus;
  notified_at_iso: string | null;
  earliest_debit_at_iso: string | null;
  debit_attempted_at_iso: string | null;
  settled_at_iso: string | null;
  value_date: string | null; // YYYY-MM-DD when settled
  attempt_count: number;
  max_retries: number;
  next_retry_at_iso: string | null;
  failure_reason: MandateFailureReason | null;
  cancelled_reason: string | null;
  arrears_booked: boolean;
  arrears_amount_paise: number;
  utr_mock: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
}

export type MerchantArchetype =
  | 'stable_kirana'
  | 'street_food'
  | 'pharmacy'
  | 'seasonal_sweets'
  | 'home_tailoring'
  | 'weekend_retail'
  | 'online_seller'
  | 'fraud_circular'
  | 'thin_history';

export interface PolicyBandConfig {
  pd_max: number;
  cover_days: number;
  share: number;
  apr: number;
  action: string;
}

export interface PolicyConfig {
  schema_version?: number;
  version: number;
  region: string;
  lender_id: string;
  lender_name: string;
  grievance_officer: string;
  cooling_off_hours: number;
  cooling_off_proportionate_interest?: boolean;
  bands: Record<RiskBand, PolicyBandConfig>;
  limits: {
    tier1_cap: number; // paise
    tier2_cap: number; // paise
    max_cap: number; // paise
    min_history_days: number;
    min_active_days: number;
  };
  repayment: {
    max_tenure_days: number;
    max_daily_divisor: number;
  };
  holiday: {
    max_days: number;
    max_per_90d: number;
    interest_accrues: boolean;
    auto_approve_max_days: number;
  };
  restructure: {
    max_extension_days: number;
    needs_human: boolean;
  };
  stress: {
    weights: {
      sustained: number;
      trend: number;
      util: number;
      arrears: number;
    };
    watch: number;
    high: number;
    critical: number;
  };
  fraud: {
    cap_threshold: number;
    freeze_threshold: number;
  };
  contact: {
    window_start: string;
    window_end: string;
    max_per_3d: number;
    max_per_30d: number;
  };
  fairness: {
    max_gap_points: number;
  };
  over_indebtedness?: {
    max_draws_per_7d: number;
    max_repayment_to_income_ratio: number;
  };
  leakage?: {
    blend_expected_weight: number;
    blend_aa_weight: number;
    retained_threshold_pct: number;
    moderate_threshold: number;
    high_threshold: number;
    stepdown_bps: number;
    fast_window_days?: number;
    fast_retained_threshold_pct?: number;
    fast_aa_gap_ratio?: number;
    early_mandate_sweep_enabled?: boolean;
  };
  underwriting: UnderwritingConfig;
  welfare: WelfareConfig;
  dlg_cap_percent: number;
  collection_mode: CollectionMode;
  collection: CollectionConfig;
  economics: EconomicsConfig;
}

export interface UnderwritingConfig {
  trend_gate_enabled: boolean;
  min_history_days: number;
  lookback_days: number;
  recent_window_days: number;
  trend_stepdown_pct: number;
  trend_decline_pct: number;
  stepdown_cover_multiplier: number;
  recovery_check_days: number;
}

export interface WelfareConfig {
  max_apr_cap: number;
  max_cost_of_credit_share_pct: number;
  max_repayment_share: number;
  max_buffer_depleted_pct: number;
}

export interface EconomicsConfig {
  cost_of_funds_annual: number; // e.g., 0.115 = 11.5% p.a.
  servicing_cost_monthly_paise: number; // active line servicing cost / month
  collection_cost_per_attempt_paise: number; // UPI/QR/NACH attempt fee
  origination_cost_paise: number; // KYC, AA pull, underwriting per draw/line
  lgd: number; // Loss Given Default in (0, 1]
  platform_fee_share_pct: number; // LSP share of interest + fee income in [0, 1]
  origination_fee_pct: number; // Processing fee % of principal (disclosed in KFS)
}

export interface MerchantFairnessAttributes {
  merchant_id: string;
  region: 'North' | 'South' | 'West' | 'East';
  synthetic_gender: 'F' | 'M';
  business_type: string;
}

export interface Merchant {
  id: string;
  merchant_ref: string;
  name_masked: string;
  shop_name: string;
  archetype: MerchantArchetype;
  business_type: string;
  city: string;
  city_tier: 1 | 2 | 3;
  state: string;
  timezone: string; // e.g. Asia/Kolkata
  language_pref: LanguageCode;
  onboarded_at: string; // ISO date
  kyc_status: 'verified_mock' | 'pending_mock';
  status: 'active' | 'review' | 'frozen';
  completed_draw_cycles: number;
  own_bank_account_masked: string;
  phone_masked?: string;
  featured_scenario?: string;
}

export interface TransactionRecord {
  id: string;
  merchant_id: string;
  ts: string;
  date: string;
  amount: number; // paise
  payer_hash: string;
  payer_vpa_hash: string;
  device_hash: string;
  channel: 'qr' | 'soundbox' | 'link';
  type: 'pay' | 'refund' | 'chargeback';
  status: 'success' | 'failed';
}

export interface SettlementDaily {
  id: string;
  merchant_id: string;
  date: string; // YYYY-MM-DD
  gross_collections: number; // paise
  refunds: number; // paise
  chargebacks: number; // paise
  fees: number; // paise
  net_settlement: number; // paise
  txn_count: number;
  unique_payers: number;
  repeat_payer_ratio: number;
  top1_payer_share: number;
  top5_hhi: number;
  uniform_ticket_score: number;
  device_heartbeat_ok: boolean;
}

export type ConsentType =
  | 'data_use'
  | 'aa_data'
  | 'draw'
  | 'auto_deduct'
  | 'contact'
  | 'restructure';

export interface ConsentRecord {
  id: string;
  merchant_id: string;
  type: ConsentType;
  text_version: string;
  language: LanguageCode;
  granted_at: string;
  revoked_at: string | null;
  channel: 'merchant_pwa' | 'whatsapp_mock' | 'voice_mock';
}

export interface FeatureVector {
  mean_daily_net_30d: number;
  median_daily_net_90d: number;
  trend_slope_60d: number;
  active_days_ratio_90d: number;
  cv_daily_settlement: number;
  weekday_pattern_strength: number;
  max_drawdown_week: number;
  mean_ticket_size: number;
  unique_payers_90d: number;
  repeat_payer_share: number;
  top5_payer_hhi: number;
  refund_rate_60d: number;
  chargeback_rate_60d: number;
  tenure_days: number;
  active_trading_days: number;
  seasonality_factor: number;
  past_arrears_days: number;
  utilisation_ratio: number;
}

export interface ShapContribution {
  feature: string;
  label: string;
  value: number;
  shap_log_odds: number;
  direction: 'risk_up' | 'risk_down';
}

export type ReasonCodeKey =
  | 'high_volatility'
  | 'low_repeat_customers'
  | 'high_refunds'
  | 'short_history'
  | 'low_active_days'
  | 'past_arrears'
  | 'fraud_hold'
  | 'declining_revenue_trend'
  | 'strong_cashflow'
  | 'consistent_trading'
  | 'loyal_customers';

export interface DecisionRecord {
  id: string;
  merchant_id: string;
  lender_id: string;
  kind: 'offer' | 'limit_change' | 'decline' | 'draw_check';
  pd: number;
  pd_conformal_interval: [number, number];
  band: RiskBand;
  baseline_daily: number;
  season_factor: number;
  raw_limit: number;
  tier_cap: number;
  limit: number; // paise
  reason_codes: ReasonCodeKey[];
  improvement_tip?: string;
  shap_json: ShapContribution[];
  fraud_score: number;
  policy_version: number;
  model_version: string;
  created_at: string;
  trace_id: string;
}

export interface CreditLine {
  id: string;
  merchant_id: string;
  lender_id: string;
  limit: number; // paise
  available: number; // paise
  outstanding_principal: number; // paise
  accrued_interest: number; // paise
  arrears: number; // paise
  band: RiskBand;
  share_rate: number;
  apr: number;
  rate_stepdown_bps: number; // P3: reward for high settlement retention
  max_tenure_days: number;
  status: LineStatus;
  holiday_until: string | null;
  holidays_used_90d: number;
  restructured_once: boolean;
  opened_at: string;
  updated_at: string;
  policy_version?: number;
}

export interface HolidayEventRecord {
  id: string;
  merchant_id: string;
  line_id: string;
  start_date: string;
  end_date: string;
  days: number;
  status: 'active' | 'completed';
  approved_by: string;
  created_at: string;
}

export interface DrawRecord {
  id: string;
  line_id: string;
  merchant_id: string;
  amount: number; // paise
  outstanding_principal: number; // paise tracked per draw
  accrued_interest: number; // paise tracked per draw
  kfs_id: string;
  kfs_body_hash?: string;
  consent_id: string;
  apr: number;
  drawn_at: string;
  due_by: string;
  cooling_off_until: string;
  destination_account_masked: string;
  status: 'active' | 'repaid' | 'cancelled_cooling_off';
}

export type LedgerEntryType =
  | 'disburse'
  | 'interest'
  | 'repayment'
  | 'early_repayment'
  | 'arrears'
  | 'cooling_off_reversal'
  | 'reversal'
  | 'waiver_by_lender';

export interface LedgerEntry {
  id: string;
  idempotency_key: string; // unique (line_id, value_date, kind, ref)
  line_id: string;
  merchant_id: string;
  draw_id: string | null;
  type: LedgerEntryType;
  amount: number; // paise
  principal_component: number;
  interest_component: number;
  balance_after: number;
  value_date: string;
  ref: string;
  flow_rail: 'lender_to_borrower_direct' | 'borrower_to_lender_direct' | 'accrual_internal';
  created_at: string;
}

export interface RepaymentRun {
  id: string;
  run_key: string; // unique (line_id, date)
  line_id: string;
  merchant_id: string;
  date: string;
  state: 'planned' | 'collected' | 'posted' | 'reversed';
  net_settlement: number;
  due: number;
  collected: number;
  shortfall_to_arrears: number;
  arrears_after: number;
  status: 'paid' | 'partial' | 'paused_holiday' | 'paused_zero_sales' | 'no_balance' | 'scheduled_sweep';
  rule_trace_json: {
    band_share: number;
    share_amt: number;
    min_daily: number;
    max_daily: number;
    days_remaining: number;
    outstanding_before: number;
    capped_by_settlement: boolean;
    reason_key: string;
    collection_mode?: CollectionMode;
    scheduled_debit_paise?: number;
    capped_by_mandate_limit?: boolean;
    excess_over_debit_cap_paise?: number;
    mandate_collection_id?: string;
  };
}

export interface StressEvent {
  id: string;
  merchant_id: string;
  as_of: string;
  stress_score: number;
  level: 'none' | 'watch' | 'high' | 'critical';
  changepoint_prob: number; // P3 Bayesian online changepoint probability
  regime: 'normal' | 'temporary_shock' | 'structural_decline' | 'planned_closure';
  suppressed_by_closure: boolean;
  closure_note?: string;
  signals_json: {
    baseline_wd: number;
    latest_ratio: number;
    sustained_drop: boolean;
    days_below_60pct: number;
    trend_drop: boolean;
    mean_14d_ratio: number;
    util_pressure: boolean;
    arrears_flag: boolean;
    consecutive_arrears_days: number;
    data_completeness: number;
  };
  state: 'open' | 'proposed' | 'resolved';
  agent_trace_id?: string;
  created_at: string;
}

export interface InterventionEstimate {
  action: 'none' | 'holiday' | 'restructure';
  expected_lender_recovery_pct: number;
  expected_merchant_survival_pct: number;
  expected_net_benefit_inr: number;
  ci_low_inr?: number;
  ci_high_inr?: number;
  n_paired_paths?: number;
  rationale: string;
}

export interface LeakageAnalysis {
  merchant_id: string;
  as_of: string;
  observed_30d_inr: number;
  expected_30d_inr: number;
  retained_share_pct: number;
  leakage_score: number; // 0-100
  risk_level: 'low' | 'moderate' | 'high';
  signals: string[];
  mandate_fallback_recommended: boolean;
  mandate_type: 'UPI_AUTOPAY' | 'ENACH' | 'NONE';
  rate_stepdown_eligible: boolean;
  rate_stepdown_bps: number;
  fast_leakage_detected?: boolean;
  fast_retained_share_pct?: number;
  fast_aa_sales_ratio?: number;
  sweep_action?: 'none' | 'standard_mandate_fallback' | 'pre_authorized_daily_sweep';
}

export interface CaseRecord {
  id: string;
  merchant_id: string;
  kind: 'holiday' | 'restructure' | 'fraud_review' | 'complaint' | 'manual_limit_review' | 'fairness_appeal';
  proposed_by: 'agent' | 'system' | 'human';
  created_by_actor_id?: string;
  payload_json: Record<string, unknown>;
  rationale: string;
  confidence?: number;
  status: 'open' | 'approved' | 'rejected' | 'resolved';
  assigned_to: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_comment?: string;
  sla_due_at?: string;
  trace_id: string;
  created_at: string;
}

export interface MessageRecord {
  id: string;
  merchant_id: string;
  channel: 'in_app' | 'whatsapp_mock' | 'soundbox_voice_mock';
  direction: 'outbound' | 'inbound';
  language: LanguageCode;
  template_id: string;
  body: string;
  back_translation_en?: string;
  sent_at: string;
  status: 'draft' | 'sent' | 'blocked_compliance' | 'blocked_window' | 'blocked_consent' | 'blocked_freq_cap';
  compliance_check_json: {
    passed: boolean;
    banned_phrases_found: string[];
    has_opt_out: boolean;
    has_grievance: boolean;
    length_ok: boolean;
    within_window: boolean;
    has_consent: boolean;
    within_frequency_cap: boolean;
  };
  trace_id: string;
}

export interface ClosedDayRecord {
  id: string;
  merchant_id: string;
  start_date: string;
  end_date: string;
  reason: string;
  source: 'merchant' | 'calendar';
  created_at: string;
}

export interface FraudFlagRecord {
  id: string;
  merchant_id: string;
  as_of: string;
  score: number;
  rule_score: number;
  anomaly_score: number;
  graph_score: number;
  flags: string[];
  action_taken: 'none' | 'tier1_cap_review' | 'freeze_draws_case';
  linked_entities: {
    shared_devices: string[];
    linked_merchants: string[];
    circular_payers: string[];
  };
  status: 'open' | 'confirmed_fraud' | 'cleared';
  updated_at: string;
}

export interface KFSDocument {
  id: string;
  draw_id: string | null;
  merchant_id: string;
  lender_id: string;
  lender_name: string;
  language: LanguageCode;
  amount: number;
  apr_percent: number;
  expected_daily_due: {
    busy_day: number;
    average_day: number;
    slow_day: number;
  };
  estimated_days_to_clear: {
    fast: number;
    average: number;
    slow: number;
  };
  total_cost_scenarios_json: {
    fast: number;
    average: number;
    slow: number;
  };
  cooling_off_hours: number;
  grievance_officer: string;
  body: string;
  body_hash: string;
  scrolled_to_end: boolean;
  scroll_duration_ms?: number;
  scrolled_at?: string;
  expires_at: string;
  version: string;
  created_at: string;
}

export interface PolicyVersionRecord {
  id: string;
  version: number;
  yaml: string;
  status: 'active' | 'pending_approval' | 'scheduled' | 'superseded' | 'rejected';
  created_by: string;
  approved_by: string | null;
  change_summary: string;
  active_from: string | null;
  rollback_from_version?: number | null;
  created_at: string;
}

export interface AuditLogEntry {
  id: string;
  actor_type: 'user' | 'system' | 'agent';
  actor_id: string;
  action: string;
  entity: string;
  entity_id: string;
  before_json: unknown;
  after_json: unknown;
  trace_id: string;
  prev_hash: string;
  entry_hash: string;
  ts: string;
}

export interface AgentToolStep {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  allowed: boolean;
  result: unknown;
  ts: string;
}

export interface AgentRunResult {
  trace_id: string;
  merchant_id: string;
  stress_event_id: string;
  engine: 'gemini-4-hydrogen-tool-loop' | 'deterministic-policy-workflow';
  llm_status: 'active' | 'unconfigured' | 'error';
  llm_error?: string;
  steps: AgentToolStep[];
  decision: {
    decision: 'none' | 'holiday' | 'restructure' | 'human_review';
    reasoning_summary: string;
    confidence: number;
  };
  intervention_estimates?: InterventionEstimate[];
  proposal_outcome: 'auto_approved' | 'queued_human' | 'suppressed_closed_day' | 'no_action';
  message?: MessageRecord;
  case_created?: CaseRecord;
}

export type SimulatorScenario =
  | 'mixed_shock'
  | 'idiosyncratic_shock'
  | 'monsoon_correlated'
  | 'structural_decline'
  | 'upi_outage'
  | 'strategic_leakage';

export interface SimulatorParams {
  shock_depth_pct: number; // 40 to 80
  shock_length_days: number; // 3 to 14
  merchant_count: number;
  geo_correlation?: number; // 0 to 1
  seed: number;
  scenario?: SimulatorScenario;
  buffer_days?: number;
  operating_cost_ratio?: number;
  short_pay_fraction?: number;
  enable_underwriting_trend_gate?: boolean;
  enable_fast_leakage_fallback?: boolean;
  pre_draw_decline_onset_mode?: 'staggered' | 'post_draw_only';
  pricing_override?: {
    apr?: number;
    share?: number;
    cover_days?: number;
    stepdown_bps?: number;
    origination_fee_pct?: number;
    collection_mode_override?: CollectionMode;
    notification_lag_hours_override?: number;
    max_debit_per_attempt_paise_override?: number;
    max_retries_override?: number;
    sweep_bank_timeout_prob?: number;
    sweep_balance_drain_prob?: number;
    sweep_balance_drain_prob_shock?: number;
    strategic_drain_prob_on_leakage?: number;
  };
}

export interface ArmUnitEconomics {
  mode: string;
  avg_principal_inr: number;
  interest_income_inr: number;
  fee_income_inr: number;
  cost_of_funds_inr: number;
  servicing_cost_inr: number;
  collection_cost_inr: number;
  origination_cost_inr: number;
  platform_fee_share_inr: number;
  credit_loss_inr: number;
  contribution_margin_inr: number;
  gross_npv_inr: number;
  loss_rate_pct: number;
  default_rate_pct: number;
  cure_rate_pct: number;
  recovery_pct: number;
  avg_total_credit_cost_inr: number;
  effective_all_in_apr_pct: number;
  cost_of_credit_share_pct: number;
  p90_cost_of_credit_share_pct: number;
  merchant_buffer_depleted_pct: number;
  declined_trend_count: number;
}

export interface SimulatorResult {
  params: SimulatorParams;
  disclaimer: string;
  unified_default_definition: string;
  economics_assumptions: EconomicsConfig;
  pricing_applied: {
    apr: number;
    share: number;
    cover_days: number;
    stepdown_bps: number;
    origination_fee_pct: number;
    collection_mode: CollectionMode;
    notification_lag_hours: number;
    max_debit_per_attempt_paise: number;
    horizon_days: number;
  };
  sweep_metrics?: {
    collection_mode: CollectionMode;
    total_notices: number;
    total_attempts: number;
    collected_count: number;
    failed_count: number;
    retried_count: number;
    failure_rate_pct: number;
    drain_failures: number;
    cap_hit_days: number;
    avg_lag_hours: number;
  };
  summary: {
    fixed_missed_days_avg: number;
    adaptive_missed_days_avg: number;
    adaptive_agent_missed_days_avg: number;
    missed_days_reduction_pct: number;
    fixed_default_rate_pct: number;
    adaptive_default_rate_pct: number;
    adaptive_agent_default_rate_pct: number;
    fixed_lender_recovery_pct: number;
    adaptive_lender_recovery_pct: number;
    adaptive_agent_lender_recovery_pct: number;
    fixed_lender_npv_inr: number;
    adaptive_lender_npv_inr: number;
    adaptive_agent_lender_npv_inr: number;
    fixed_contribution_margin_inr: number;
    adaptive_contribution_margin_inr: number;
    adaptive_agent_contribution_margin_inr: number;
    fixed_credit_loss_pct: number;
    adaptive_credit_loss_pct: number;
    adaptive_agent_credit_loss_pct: number;
    fixed_merchant_cost_inr: number;
    adaptive_merchant_cost_inr: number;
    adaptive_agent_merchant_cost_inr: number;
    fixed_cure_rate_pct: number;
    adaptive_cure_rate_pct: number;
    adaptive_agent_cure_rate_pct: number;
    p95_correlated_loss_pct: number;
    avg_stress_lead_time_days: number;
    stress_precision_pct: number;
    fixed_wc_days_avg?: number;
    adaptive_agent_wc_days_avg?: number;
    underwriting_declined_count: number;
    underwriting_stepped_down_count: number;
    fast_leakage_triggers: number;
    avg_leakage_detection_lag_days: number;
    adaptive_agent_cost_of_credit_share_pct: number;
    adaptive_agent_effective_apr_pct: number;
    confidence_intervals_95?: {
      fixed_npv_inr: [number, number];
      adaptive_npv_inr: [number, number];
      adaptive_agent_npv_inr: [number, number];
      fixed_cm_inr: [number, number];
      adaptive_cm_inr: [number, number];
      adaptive_agent_cm_inr: [number, number];
      fixed_loss_pct: [number, number];
      adaptive_agent_loss_pct: [number, number];
      adaptive_agent_cure_pct: [number, number];
      agent_vs_fixed_cm_diff_inr?: [number, number];
    };
  };
  unit_economics: ArmUnitEconomics[];
  survival_curve: Array<{
    day: number;
    fixed_current_pct: number;
    adaptive_current_pct: number;
    adaptive_agent_current_pct: number;
    in_shock: boolean;
  }>;
  working_capital_dist: Array<{
    bucket: string;
    fixed_count: number;
    adaptive_count: number;
  }>;
  lender_loss_comparison: Array<{
    mode: string;
    recovery_pct: number;
    loss_pct: number;
    npv_inr: number;
    contribution_margin_inr: number;
    cure_rate_pct: number;
    avg_interest_inr: number;
  }>;
  lead_time_dist: Array<{
    days_before: string;
    alerts: number;
  }>;
}

