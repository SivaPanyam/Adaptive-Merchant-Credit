# Adaptive Merchant Credit — Unit Economics & Pricing Search Report

Generated: 2026-12-20T06:58:32.232Z (108 policy tuples evaluated across 3 non-adversarial scenarios × 3 seeds × 160 merchants; baseline across 6 scenarios × 5 seeds × 240 merchants; computed in 37092 ms)

> **Synthetic Data Caveat**: Every figure below is computed by `src/server/simulator.ts` and `scripts/pricing-search.ts` using seeded synthetic cash-flow paths and synthetic NBFC unit-economics assumptions (`config/policy.yaml -> economics`). These are NOT real portfolio results or legal/pricing advice. Confirm all cost-of-funds, fee, and LSP-share inputs with lender finance and compliance (`[CONFIRM]`).

## 1. Unit-Economics Assumptions (`config/policy.yaml -> economics`)

| Parameter | Value | Notes |
|---|---:|---|
| Cost of funds (annual) | 11.50% | Applied daily to drawn principal `[CONFIRM]` |
| Servicing cost / active line / month | ₹15.00 | Prorated over 120d tenure horizon `[CONFIRM]` |
| Collection cost / attempt | ₹0.50 | Charged per day with balance due `[CONFIRM]` |
| Origination cost / draw | ₹75.00 | KYC, AA pull, underwriting `[CONFIRM]` |
| Loss Given Default (LGD) | 65.0% | Applied to defaulted + matured-unpaid principal `[CONFIRM]` |
| Platform / LSP fee share | 15.0% | Share of interest + fee income paid out `[CONFIRM]` |
| Origination / processing fee | 1.50% | Upfront fee disclosed in KFS `[CONFIRM]` |
| Collection mode & rail | `settle_then_sweep` (upi_autopay) | 24h notice lag, ₹15,000/attempt cap, 1/day `[CONFIRM]` |

Contribution margin formula per merchant:

`CM = Interest Income + Origination Fee Income - Cost of Funds - Servicing Cost - Collection Cost - Origination Cost - Platform Fee Share - (LGD × Defaulted Exposure)`

## 2. Default Policy Baseline Across All Scenarios (Band B: APR 24%, Share 15%, Cover 10d, Step-down 200 bps)

| Scenario | Fixed CM Mean [95% CI] | Adaptive+Agent CM Mean [95% CI] | Fixed Loss % | Adaptive+Agent Loss % | Fixed Gross NPV | Adaptive+Agent Gross NPV | CM Winner |
|---|---:|---:|---:|---:|---:|---:|---|
| `mixed_shock` | ₹-7,163 [-8,168, -6,409] | ₹-4,339 [-4,926, -3,931] | 15.3% | 10.23% | ₹-10,930 | ₹-6,607 | Adaptive+Agent |
| `idiosyncratic_shock` | ₹-3,013 [-3,344, -2,681] | ₹772 [691, 837] | 7.2% | 0.52% | ₹-4,615 | ₹1,166 | Adaptive+Agent |
| `monsoon_correlated` | ₹-5,725 [-6,393, -5,159] | ₹696 [576, 825] | 12.46% | 0.68% | ₹-8,736 | ₹1,053 | Adaptive+Agent |
| `upi_outage` | ₹-3,944 [-4,713, -3,119] | ₹781 [729, 831] | 9.01% | 0.51% | ₹-6,029 | ₹1,180 | Adaptive+Agent |
| `structural_decline` | ₹-9,425 [-10,067, -8,784] | ₹-12,169 [-12,813, -11,229] | 19.69% | 25.26% | ₹-14,347 | ₹-18,415 | Fixed |
| `strategic_leakage` | ₹-16,155 [-17,020, -15,192] | ₹-17,963 [-18,990, -16,658] | 32.47% | 36.08% | ₹-24,673 | ₹-27,501 | Fixed |

## 3. Policy Search: Non-Adversarial Scenarios (`idiosyncratic_shock`, `monsoon_correlated`, `upi_outage`)

- Tuples evaluated: **108** (`APR ∈ {24%, 28%, 32%, 36%}`, `share ∈ {15%, 20%, 25%}`, `cover_days ∈ {7, 10, 14}`, `stepdown_bps ∈ {0, 100, 200}`).
- Profitable region (**95% bootstrap CI lower bound > ₹0**): **105 / 108** tuples.
- Best tuple: **APR 36%, Share 15%, Cover 14d, Step-down 0 bps** → Mean CM **₹2,029** [95% CI: ₹1,840, ₹2,175], Mean Loss **1.28%**.
- That same best tuple evaluated on `mixed_shock` (which embeds 14% structural decline and 6% strategic leakage): Mean CM **₹-5,119** [95% CI: ₹-6,168, ₹-4,070], Mean Loss **10.61%**.

### Top 12 Policy Tuples (Non-Adversarial Scenarios)

| APR | Share | Cover Days | Step-down (bps) | Mean CM (INR) | 95% Bootstrap CI | CI > ₹0? | Mean Loss % | Gross NPV (INR) |
|---:|---:|---:|---:|---:|---:|---|---:|---:|
| 36% | 15% | 14d | 0 | ₹2,029 | [₹1,840, ₹2,175] | YES | 1.28% | ₹2,512 |
| 36% | 15% | 14d | 100 | ₹2,023 | [₹1,833, ₹2,168] | YES | 1.28% | ₹2,503 |
| 36% | 15% | 14d | 200 | ₹2,016 | [₹1,826, ₹2,161] | YES | 1.28% | ₹2,496 |
| 36% | 20% | 14d | 0 | ₹1,962 | [₹1,829, ₹2,098] | YES | 0.85% | ₹2,497 |
| 36% | 20% | 14d | 100 | ₹1,959 | [₹1,826, ₹2,095] | YES | 0.85% | ₹2,493 |
| 36% | 20% | 14d | 200 | ₹1,956 | [₹1,823, ₹2,091] | YES | 0.85% | ₹2,489 |
| 32% | 15% | 14d | 0 | ₹1,730 | [₹1,539, ₹1,971] | YES | 1.13% | ₹2,202 |
| 32% | 15% | 14d | 100 | ₹1,723 | [₹1,532, ₹1,964] | YES | 1.13% | ₹2,194 |
| 32% | 15% | 14d | 200 | ₹1,716 | [₹1,525, ₹1,957] | YES | 1.13% | ₹2,186 |
| 32% | 20% | 14d | 0 | ₹1,658 | [₹1,476, ₹1,805] | YES | 0.81% | ₹2,155 |
| 32% | 20% | 14d | 100 | ₹1,655 | [₹1,471, ₹1,802] | YES | 0.81% | ₹2,151 |
| 32% | 20% | 14d | 200 | ₹1,651 | [₹1,467, ₹1,798] | YES | 0.81% | ₹2,147 |

## 4. Retained Failure Cases & Settle-Then-Sweep Dynamics

### Failure Case A: `strategic_leakage` (62% of merchants divert 92% of sales off primary QR)

| Variant | Fixed CM (INR) | Adaptive+Agent CM (INR) | Adaptive+Agent Loss % | Sweep Failure % | Beats Fixed? |
|---|---:|---:|---:|---:|---|
| Default policy (24% APR, `settle_then_sweep`, 85% strategic drain) | ₹-16,245 | ₹-18,103 | 35.57% | 9.77% | NO |
| Price hike only (36% APR, 25% share, 3% fee, `settle_then_sweep`) | ₹-24,246 | ₹-24,471 | 36.52% | 9.31% | NO |
| Best pricing + low strategic balance drain (25%) | ₹-10,152 | ₹-23,472 | 34.86% | 6.03% | NO |
| Best pricing + `deduct_at_source` [CONFIRM: may not be permitted] | ₹-4,265 | ₹-24,548 | 35.46% | 0% | NO |

**Honest diagnosis**: Pure pricing **cannot** fix `strategic_leakage` — raising APR to 36% under `settle_then_sweep` yields **₹-24,471** CM (36.52% loss, 9.31% sweep failure rate) because merchants move cash out before the 24h-lagged sweep and QR share sees only 8% of sales. On `mixed_shock` with 14% structural decline, pricing alone yields **₹-5,119** CM; screening out declining revenue trends at underwriting is required.

### Failure Case B: Generous-Margin Merchants (60% Operating-Cost Ratio under `mixed_shock`)

| Variant | Fixed CM (INR) | Adaptive+Agent CM (INR) | Fixed Default % | Adaptive+Agent Loss % | Beats Fixed? |
|---|---:|---:|---:|---:|---|
| Default policy (24% APR, `settle_then_sweep`) | ₹-1,993 | ₹-2,964 | 17% | 7.4% | NO |
| Best pricing (36% APR, 15% share, 14d cover, `settle_then_sweep`) | ₹-4,065 | ₹-4,378 | 20% | 9.77% | NO |
| Best pricing + `deduct_at_source` [CONFIRM: may not be permitted] | ₹-1,486 | ₹-3,036 | 17.3% | 7.8% | NO |

**Honest diagnosis**: When merchants have wide cash buffers (60% op-cost ratio), Fixed CM is **₹-1,993** vs Adaptive+Agent **₹-2,964** under `settle_then_sweep`. Even under `deduct_at_source` (₹-3,036 CM, 7.8% loss), embedded `structural_decline` exposure keeps loss elevated without trend-based underwriting.
