# Credit Risk & Stress Model Card — Adaptive Merchant Credit

All metrics below are computed directly by `src/server/riskEngine.ts` and verified by `scripts/release-gate.ts` against the persisted model artifact (`models/risk_v2.json`). Zero synthetic metrics are hardcoded in UI or tests.

## 1. Model Overview & Intended Use
- **Primary Underwriting Model (`monotone_logistic_scorecard`)**: Monotonic L2-regularized logistic scorecard trained on time-split synthetic QR settlement paths with simulated 120-day adaptive repayment ledgers (`60+ DPD` or principal-loss default label).
- **Challenger Model (`gbdt`)**: Depth-2 gradient boosted decision stumps evaluated side-by-side on the exact same temporal holdout split.
- **Calibration & Uncertainty**: Inductive Venn-Abers (`[pd_low, pd_high]`) calibrated on out-of-fold split residuals.
- **Protected-Attribute Exclusion**: `archetype`, `region`, `synthetic_gender`, and `business_type` are strictly excluded from `buildFeatureVector` and all scoring / fraud / agent code paths.

## 2. Temporal Holdout Performance (`models/risk_v2.json`)
Computed on 520 generated merchant settlement paths across a strict temporal train/calibration/holdout split (no train/serve feature skew):

| Metric | Value | 95% Bootstrap CI / Gate |
|---|---|---|
| Primary (`monotone_logistic_scorecard`) Holdout ROC-AUC | **0.741** | `[0.587, 0.987]` (Gate `>= 0.72` PASS) |
| Challenger (`gbdt`) Holdout ROC-AUC | **0.680** | `[0.492, 0.869]` (AUC diff `-0.061 [-0.245, 0.007]`) |
| KS Statistic | **0.590** | `[0.266, 0.911]` |
| Brier Score | **0.0533** | `[0.0207, 0.0873]` |
| Calibration Error (ECE) | **0.0496** | `[0.0159, 0.0932]` (Gate `< 0.08` PASS) |
| Venn-Abers Empirical Coverage | **100%** | Gate `>= 80%` PASS |
| Venn-Abers Median Interval Width | **0.0285** | Gate `<= 0.15` PASS |

### Weekly Out-of-Sample AUC Stability
Holdout AUC across the 6 rolling holdout slices ranges from `0.500`–`1.000` (overall `0.741`), reflecting natural variance in small weekly default counts.

### Feature Drift Monitoring (PSI)
- `median_daily_net_90d`: PSI `0.030` (`stable`)
- `repeat_payer_share`: PSI `0.071` (`stable`)
- `refund_rate_60d`: PSI `0.036` (`stable`)
- `active_days_ratio_90d`: PSI `0.019` (`stable`)
- `cv_daily_settlement`: PSI `0.530` (`drift` — flagged transparently by PSI monitor when comparing baseline vs shock-window volatility)

## 3. Fairness & Proxy Leakage Audit (`scripts/release-gate.ts`)
- **Max Protected Approval Rate Gap**: **0.4 pts** (Threshold `<= 5.0 pts` PASS)
- **Equal-Opportunity TPR Gap**: **0.4 pts** (Threshold `<= 5.0 pts` PASS)
- **Proxy Regressions**:
  - `city_tier -> synthetic_gender` R² = `0.0662`
  - `business_type -> synthetic_gender` R² = `0.0576`
  - `proxy_leakage_flag` = `false`

## 4. Stress-Watch & Leakage Subsystems
- **Stress Detector (`src/server/stressAgent.ts`)**: Adams & MacKay sequential Bayesian Online Changepoint Detection (BOCPD) + Two-Sided CUSUM over weekday-adjusted log-settlement ratios, with planned-closure (`closed_days`) suppression and paired Monte Carlo counterfactual intervention uplift (`src/server/interventionEngine.ts`).
- **Fraud Engine (`src/server/fraudEngine.ts`)**: Union-Find connected-component transaction graph across salted device/VPA hashes + 24-tree Isolation Forest (`score >= 40` caps at Tier 1; `> 70` freezes draws and opens human fraud review).
- **Leakage Detector (`src/server/leakageDetector.ts`)**: Itemized Account Aggregator (`MockAccountAggregatorAdapter`) filtering non-sales personal transfers and loan disbursements, blending QR retention (`60/40`), granting `-200 bps` APR step-down when clean (`fraudScore < cap_threshold`) and retained share `>= 85%`, and flagging `UPI_AUTOPAY` / `ENACH` fallback under diversion.

## 5. Known Limitations
1. Trained and evaluated exclusively on synthetic cash-flow paths (`src/server/riskEngine.ts`); real production underwriting requires recalibration on historical NBFC loan-book defaults and RBI-compliant consent/AA pipes.
2. Small weekly holdout slices exhibit high bootstrap AUC variance (`[0.587, 0.987]`); wider validation on larger real cohorts is required before production deployment.
