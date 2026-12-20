# Adaptive Merchant Credit — Unit Economics & Pricing Search Report

Generated: 2026-12-20T05:12:47.171Z (108 policy tuples evaluated across 3 non-adversarial scenarios × 3 seeds × 160 merchants; baseline across 6 scenarios × 5 seeds × 240 merchants; computed in 15023 ms)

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
| Mandate recovery on leakage (default) | 0% | 0% = pure primary QR collection |

Contribution margin formula per merchant:

`CM = Interest Income + Origination Fee Income - Cost of Funds - Servicing Cost - Collection Cost - Origination Cost - Platform Fee Share - (LGD × Defaulted Exposure)`

## 2. Default Policy Baseline Across All Scenarios (Band B: APR 24%, Share 15%, Cover 10d, Step-down 200 bps)

| Scenario | Fixed CM Mean [95% CI] | Adaptive+Agent CM Mean [95% CI] | Fixed Loss % | Adaptive+Agent Loss % | Fixed Gross NPV | Adaptive+Agent Gross NPV | CM Winner |
|---|---:|---:|---:|---:|---:|---:|---|
| `mixed_shock` | ₹-8,560 [-9,615, -7,290] | ₹-3,133 [-3,577, -2,514] | 17.82% | 7.81% | ₹-13,081 | ₹-4,749 | Adaptive+Agent |
| `idiosyncratic_shock` | ₹-5,190 [-5,580, -4,895] | ₹686 [524, 830] | 11.28% | 0.55% | ₹-7,946 | ₹1,056 | Adaptive+Agent |
| `monsoon_correlated` | ₹-9,674 [-10,450, -8,762] | ₹680 [582, 776] | 20.11% | 0.56% | ₹-14,775 | ₹1,052 | Adaptive+Agent |
| `upi_outage` | ₹-7,018 [-8,104, -6,110] | ₹530 [424, 646] | 14.79% | 0.86% | ₹-10,731 | ₹822 | Adaptive+Agent |
| `structural_decline` | ₹-8,166 [-8,576, -7,699] | ₹-8,115 [-8,366, -7,773] | 17.01% | 17.33% | ₹-12,482 | ₹-12,255 | Adaptive+Agent |
| `strategic_leakage` | ₹-1,417 [-1,681, -1,198] | ₹-14,958 [-15,909, -14,001] | 4.23% | 30.22% | ₹-2,189 | ₹-22,837 | Fixed |

## 3. Policy Search: Non-Adversarial Scenarios (`idiosyncratic_shock`, `monsoon_correlated`, `upi_outage`)

- Tuples evaluated: **108** (`APR ∈ {24%, 28%, 32%, 36%}`, `share ∈ {15%, 20%, 25%}`, `cover_days ∈ {7, 10, 14}`, `stepdown_bps ∈ {0, 100, 200}`).
- Profitable region (**95% bootstrap CI lower bound > ₹0**): **108 / 108** tuples.
- Best tuple: **APR 36%, Share 15%, Cover 14d, Step-down 0 bps** → Mean CM **₹2,304** [95% CI: ₹2,142, ₹2,450], Mean Loss **0.75%**.
- That same best tuple evaluated on `mixed_shock` (which embeds 14% structural decline and 6% strategic leakage): Mean CM **₹-4,276** [95% CI: ₹-5,006, ₹-3,346], Mean Loss **9.51%**.

### Top 12 Policy Tuples (Non-Adversarial Scenarios)

| APR | Share | Cover Days | Step-down (bps) | Mean CM (INR) | 95% Bootstrap CI | CI > ₹0? | Mean Loss % | Gross NPV (INR) |
|---:|---:|---:|---:|---:|---:|---|---:|---:|
| 36% | 15% | 14d | 0 | ₹2,304 | [₹2,142, ₹2,450] | YES | 0.75% | ₹2,952 |
| 36% | 15% | 14d | 100 | ₹2,253 | [₹2,091, ₹2,397] | YES | 0.75% | ₹2,893 |
| 36% | 15% | 14d | 200 | ₹2,202 | [₹2,040, ₹2,345] | YES | 0.75% | ₹2,834 |
| 36% | 20% | 14d | 0 | ₹2,043 | [₹1,917, ₹2,159] | YES | 0.57% | ₹2,654 |
| 36% | 20% | 14d | 100 | ₹2,008 | [₹1,881, ₹2,123] | YES | 0.57% | ₹2,613 |
| 36% | 20% | 14d | 200 | ₹1,972 | [₹1,847, ₹2,088] | YES | 0.57% | ₹2,572 |
| 32% | 15% | 14d | 0 | ₹1,920 | [₹1,774, ₹2,100] | YES | 0.74% | ₹2,506 |
| 32% | 15% | 14d | 100 | ₹1,870 | [₹1,723, ₹2,050] | YES | 0.74% | ₹2,448 |
| 36% | 25% | 14d | 0 | ₹1,862 | [₹1,764, ₹1,968] | YES | 0.45% | ₹2,447 |
| 36% | 25% | 14d | 100 | ₹1,836 | [₹1,738, ₹1,942] | YES | 0.45% | ₹2,417 |
| 32% | 15% | 14d | 200 | ₹1,819 | [₹1,672, ₹1,999] | YES | 0.74% | ₹2,389 |
| 36% | 25% | 14d | 200 | ₹1,811 | [₹1,712, ₹1,917] | YES | 0.45% | ₹2,388 |

## 4. Retained Failure Cases & What Fixes Them (or Honest Gaps)

### Failure Case A: `strategic_leakage` (62% of merchants divert 92% of sales off primary QR)

| Variant | Fixed CM (INR) | Adaptive+Agent CM (INR) | Adaptive+Agent Loss % | Beats Fixed? |
|---|---:|---:|---:|---|
| Default policy (24% APR, 0% mandate fallback) | ₹-1,908 | ₹-15,292 | 30.32% | NO |
| Price hike only (36% APR, 25% share, 3% fee, 0% mandate) | ₹-3,313 | ₹-21,690 | 32.56% | NO |
| Best pricing + **70% eNACH/AutoPay fallback** (7d detection lag) | ₹-4,265 | ₹-19,055 | 28.37% | NO |
| Best pricing + **90% eNACH/AutoPay fallback** (7d detection lag) | ₹-4,265 | ₹-19,071 | 28.36% | NO |

**Honest diagnosis**: Pure pricing **cannot** fix `strategic_leakage` — raising APR to 36% with 0% mandate fallback yields **₹-21,690** CM (32.56% loss). Even a **70%–90% eNACH/AutoPay fallback** that waits 7 days (day 17) still leaves CM at **₹-19,055** (28.37% loss) because the 5-day unified default rule trips *before* the mandate activates. Fixing `strategic_leakage` therefore requires **both** a backup bank mandate **and** faster (<5d) leakage detection / pre-active AutoPay sweep. On `mixed_shock` with 14% structural decline, pricing alone also fails (**₹-4,276** CM); screening out declining merchants at underwriting is required.

### Failure Case B: Generous-Margin Merchants (60% Operating-Cost Ratio under `mixed_shock`)

| Variant | Fixed CM (INR) | Adaptive+Agent CM (INR) | Fixed Default % | Adaptive+Agent Loss % | Beats Fixed? |
|---|---:|---:|---:|---:|---|
| Default policy (24% APR, 0% mandate fallback) | ₹-418 | ₹-2,383 | 13% | 6.32% | NO |
| Best pricing (36% APR, 15% share, 14d cover) | ₹-1,486 | ₹-3,036 | 17.3% | 7.8% | NO |
| Best pricing + **80% eNACH/AutoPay fallback** on leakage | ₹-1,486 | ₹-2,720 | 17.3% | 7.39% | NO |

**Honest diagnosis**: When merchants have wide cash buffers (60% op-cost ratio), Fixed daily instalments rarely default on temporary shocks (**13%** default rate), so Fixed posts **₹-418** CM vs Adaptive+Agent **₹-2,383** CM. Adding an 80% mandate fallback reduces Adaptive+Agent loss to **7.39%** (CM **₹-2,720**), still slightly negative because of embedded `structural_decline` exposure. No single price lifts this cohort to clearly positive CM without tighter underwriting on declining revenue trends.
