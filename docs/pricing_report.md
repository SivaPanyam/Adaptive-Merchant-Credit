# Adaptive Merchant Credit — Welfare-Constrained Unit Economics & Pricing Search Report

Generated: 2026-12-20T07:34:31.924Z (216 capped tuples + 8 out-of-cap sentinel tuples evaluated across 3 non-adversarial scenarios × 3 seeds × 160 merchants; baseline across 6 scenarios × 5 seeds × 240 merchants; computed in 72861 ms)

> **Synthetic Data Caveat**: Every figure below is computed by `src/server/simulator.ts` and `scripts/pricing-search.ts` using seeded synthetic cash-flow paths and synthetic NBFC unit-economics assumptions (`config/policy.yaml -> economics` & `welfare`). These are NOT real portfolio results or legal/pricing advice. Confirm all cost-of-funds, fee, and LSP-share inputs with lender finance and compliance (`[CONFIRM]`).

## 1. Merchant Welfare Constraints (`config/policy.yaml -> welfare`) & Unit-Economics Assumptions

| Constraint / Assumption | Value | Purpose |
|---|---:|---|
| Contractual APR cap (`welfare.max_apr_cap`) | 30% | Hard policy ceiling on all active band APRs & eligible pricing search |
| Max cost-of-credit share (`welfare.max_cost_of_credit_share_pct`) | 8.0% | Caps mean total credit cost (interest + fee) as % of merchant net income |
| Max daily repayment share (`welfare.max_repayment_share`) | 25% | Prevents excessive daily collection squeeze |
| Max buffer depletion rate (`welfare.max_buffer_depleted_pct`) | 25% | Caps % of funded merchants hitting ₹0 working capital buffer |
| Cost of funds / LGD / Origination fee | 11.5% / 65% / 1.5% | Applied symmetrically across all 3 arms `[CONFIRM]` |
| Collection mode & rail | `settle_then_sweep` (upi_autopay) | 24h notice lag, ₹15,000/attempt cap `[CONFIRM]` |

## 2. Default Policy Baseline Across All Scenarios (Band B: APR 24%, Share 15%, Cover 10d, Step-down 200 bps)

| Scenario | Fixed CM Mean [95% CI] | Adaptive+Agent CM Mean [95% CI] | Fixed Loss % | Adaptive+Agent Loss % | Cost Share % | Effective All-In APR % | Declined / Leak Lag |
|---|---:|---:|---:|---:|---:|---:|---:|
| `mixed_shock` | ₹-5,706 [-6,315, -5,097] | ₹-1,850 [-2,061, -1,699] | 13.47% | 5.81% | 2.03% | 37.15% | 20.6 / 1.29d |
| `idiosyncratic_shock` | ₹-2,860 [-3,159, -2,591] | ₹724 [654, 821] | 7.02% | 0.57% | 1.82% | 36.78% | 0 / — |
| `monsoon_correlated` | ₹-5,787 [-6,394, -5,256] | ₹675 [573, 814] | 12.7% | 0.71% | 2.12% | 36.12% | 0 / — |
| `upi_outage` | ₹-3,788 [-4,505, -3,313] | ₹684 [566, 793] | 8.76% | 0.69% | 1.91% | 36.81% | 0 / — |
| `structural_decline` | ₹-3,936 [-4,276, -3,630] | ₹-4,303 [-4,603, -3,984] | 15.52% | 17.18% | 3.08% | 37.29% | 98.4 / — |
| `strategic_leakage` | ₹-15,574 [-16,249, -14,778] | ₹-17,191 [-17,975, -16,456] | 30.85% | 34.06% | 1.25% | 42.64% | 0 / 1.22d |

## 3. Welfare-Adjusted Pareto Frontier (`APR <= 30%`, Non-Adversarial Scenarios)

- Capped grid evaluated: **216** tuples (`APR ∈ {20%, 22%, 24%, 26%, 28%, 30%}`, `share ∈ {12%, 15%, 20%, 25%}`, `cover_days ∈ {7, 10, 14}`, `stepdown_bps ∈ {0, 100, 200}`).
- Welfare-eligible tuples: **162 / 216**; profitable eligible (**95% CI > ₹0**): **159 / 162**.
- Best eligible tuple: **APR 30%, Share 15%, Cover 14d, Step-down 0 bps** → Mean CM **₹1,499** [95% CI: ₹1,286, ₹1,713], Effective All-In APR **39.58%**, Cost-of-Credit Share **3.85%**, Buffer Depleted **7.6%**.
- That same best eligible tuple on `mixed_shock` (with `staggered` pre-draw trend gate & fast `< 5d` leakage fallback): Mean CM **₹-2,970** [95% CI: ₹-3,163, ₹-2,831], Mean Loss **7.48%**.

| APR | Share | Cover Days | Step-down (bps) | Mean CM (INR) | 95% Bootstrap CI | Effective APR % | Cost Share % (P90 %) | Buffer Depleted % | Mean Loss % |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 30% | 15% | 14d | 0 | ₹1,499 | [₹1,286, ₹1,713] | 39.58% | 3.85% (4.65%) | 7.6% | 1.16% |
| 30% | 15% | 14d | 200 | ₹1,497 | [₹1,285, ₹1,710] | 39.55% | 3.84% (4.65%) | 7.6% | 1.16% |
| 28% | 15% | 14d | 0 | ₹1,401 | [₹1,256, ₹1,593] | 37.68% | 3.56% (4.34%) | 7% | 1% |
| 30% | 20% | 14d | 0 | ₹1,219 | [₹960, ₹1,483] | 41.88% | 3.24% (4.02%) | 21.9% | 1.13% |
| 30% | 12% | 10d | 0 | ₹1,211 | [₹1,141, ₹1,282] | 40.46% | 2.46% (3.09%) | 2.6% | 0.59% |
| 30% | 15% | 10d | 0 | ₹1,060 | [₹876, ₹1,163] | 42.49% | 2.25% (2.78%) | 5.2% | 0.62% |
| 30% | 15% | 10d | 100 | ₹1,060 | [₹875, ₹1,162] | 42.48% | 2.25% (2.78%) | 5.2% | 0.62% |
| 30% | 20% | 10d | 0 | ₹957 | [₹857, ₹1,049] | 45.58% | 1.91% (2.4%) | 19.2% | 0.45% |
| 28% | 12% | 10d | 0 | ₹953 | [₹890, ₹1,027] | 38.46% | 2.44% (2.98%) | 3.8% | 0.83% |
| 28% | 15% | 10d | 0 | ₹940 | [₹840, ₹1,045] | 40.42% | 2.16% (2.66%) | 5.1% | 0.63% |
| 28% | 15% | 10d | 100 | ₹940 | [₹839, ₹1,045] | 40.41% | 2.16% (2.66%) | 5.1% | 0.63% |
| 26% | 12% | 10d | 0 | ₹910 | [₹737, ₹1,049] | 36.49% | 2.28% (2.78%) | 3.5% | 0.69% |
| 26% | 15% | 10d | 0 | ₹895 | [₹778, ₹1,003] | 38.47% | 2.05% (2.51%) | 6% | 0.53% |
| 26% | 15% | 10d | 100 | ₹895 | [₹778, ₹1,002] | 38.46% | 2.05% (2.51%) | 6% | 0.53% |
| 28% | 20% | 10d | 0 | ₹817 | [₹734, ₹941] | 43.58% | 1.85% (2.27%) | 22% | 0.55% |
| 28% | 20% | 10d | 100 | ₹817 | [₹733, ₹940] | 43.57% | 1.85% (2.27%) | 22% | 0.55% |
| 26% | 20% | 10d | 0 | ₹777 | [₹704, ₹849] | 41.68% | 1.72% (2.17%) | 19.7% | 0.43% |
| 26% | 20% | 10d | 100 | ₹777 | [₹704, ₹849] | 41.67% | 1.72% (2.17%) | 19.7% | 0.43% |
| 30% | 12% | 7d | 0 | ₹722 | [₹655, ₹783] | 43.85% | 1.46% (1.82%) | 2.9% | 0.36% |
| 30% | 12% | 7d | 100 | ₹721 | [₹655, ₹782] | 43.84% | 1.45% (1.82%) | 2.9% | 0.36% |
| 30% | 12% | 7d | 200 | ₹721 | [₹655, ₹782] | 43.83% | 1.45% (1.82%) | 2.9% | 0.36% |
| 28% | 12% | 7d | 0 | ₹650 | [₹621, ₹681] | 41.94% | 1.38% (1.69%) | 2.8% | 0.32% |
| 28% | 12% | 7d | 100 | ₹650 | [₹621, ₹681] | 41.92% | 1.38% (1.69%) | 2.8% | 0.32% |
| 30% | 15% | 7d | 0 | ₹606 | [₹563, ₹644] | 46.56% | 1.31% (1.61%) | 5.9% | 0.39% |
| 30% | 15% | 7d | 100 | ₹606 | [₹563, ₹644] | 46.55% | 1.31% (1.61%) | 5.9% | 0.39% |
| 30% | 15% | 7d | 200 | ₹606 | [₹563, ₹644] | 46.54% | 1.31% (1.61%) | 5.9% | 0.39% |
| 26% | 15% | 7d | 0 | ₹563 | [₹535, ₹597] | 42.7% | 1.18% (1.46%) | 4.4% | 0.19% |
| 26% | 15% | 7d | 100 | ₹563 | [₹535, ₹597] | 42.7% | 1.18% (1.46%) | 4.4% | 0.19% |
| 26% | 15% | 7d | 200 | ₹563 | [₹534, ₹596] | 42.69% | 1.18% (1.46%) | 4.4% | 0.19% |
| 28% | 20% | 7d | 0 | ₹534 | [₹508, ₹557] | 48.08% | 1.12% (1.34%) | 17% | 0.24% |
| 28% | 20% | 7d | 100 | ₹534 | [₹508, ₹557] | 48.07% | 1.12% (1.34%) | 17% | 0.24% |
| 28% | 20% | 7d | 200 | ₹534 | [₹508, ₹557] | 48.07% | 1.12% (1.34%) | 17% | 0.24% |
| 26% | 12% | 7d | 0 | ₹531 | [₹480, ₹579] | 39.98% | 1.32% (1.63%) | 4% | 0.49% |
| 26% | 12% | 7d | 100 | ₹531 | [₹479, ₹578] | 39.96% | 1.32% (1.63%) | 4% | 0.49% |
| 26% | 20% | 7d | 0 | ₹480 | [₹436, ₹523] | 46.07% | 1.09% (1.3%) | 17% | 0.27% |
| 26% | 20% | 7d | 100 | ₹480 | [₹435, ₹523] | 46.06% | 1.09% (1.3%) | 17% | 0.27% |
| 26% | 20% | 7d | 200 | ₹480 | [₹435, ₹523] | 46.05% | 1.09% (1.3%) | 17% | 0.27% |
| 24% | 20% | 7d | 0 | ₹436 | [₹398, ₹468] | 44.14% | 1.01% (1.25%) | 16.7% | 0.27% |
| 24% | 15% | 7d | 0 | ₹431 | [₹372, ₹478] | 40.57% | 1.15% (1.38%) | 6% | 0.43% |
| 24% | 15% | 7d | 100 | ₹431 | [₹372, ₹478] | 40.56% | 1.15% (1.38%) | 6% | 0.43% |
| 24% | 15% | 7d | 200 | ₹431 | [₹371, ₹478] | 40.55% | 1.15% (1.38%) | 6% | 0.43% |
| 22% | 12% | 7d | 0 | ₹421 | [₹356, ₹475] | 35.98% | 1.18% (1.44%) | 3.6% | 0.39% |
| 22% | 12% | 7d | 100 | ₹421 | [₹356, ₹475] | 35.97% | 1.18% (1.44%) | 3.6% | 0.39% |
| 22% | 12% | 7d | 200 | ₹421 | [₹355, ₹474] | 35.96% | 1.18% (1.44%) | 3.6% | 0.39% |
| 20% | 20% | 7d | 0 | ₹379 | [₹352, ₹407] | 40.24% | 0.9% (1.1%) | 16.1% | 0.15% |
| 20% | 20% | 7d | 100 | ₹379 | [₹351, ₹407] | 40.23% | 0.9% (1.1%) | 16.1% | 0.15% |
| 20% | 20% | 7d | 200 | ₹379 | [₹351, ₹407] | 40.23% | 0.9% (1.1%) | 16.1% | 0.15% |
| 22% | 15% | 7d | 0 | ₹373 | [₹294, ₹447] | 38.59% | 1.08% (1.3%) | 5.4% | 0.42% |
| 22% | 15% | 7d | 100 | ₹373 | [₹294, ₹447] | 38.58% | 1.08% (1.3%) | 5.4% | 0.42% |
| 22% | 15% | 7d | 200 | ₹373 | [₹293, ₹447] | 38.57% | 1.08% (1.3%) | 5.4% | 0.42% |
| 20% | 15% | 7d | 0 | ₹366 | [₹326, ₹407] | 36.58% | 1.03% (1.23%) | 5.7% | 0.29% |
| 20% | 15% | 7d | 100 | ₹366 | [₹325, ₹407] | 36.57% | 1.03% (1.23%) | 5.7% | 0.29% |
| 20% | 15% | 7d | 200 | ₹366 | [₹325, ₹407] | 36.57% | 1.03% (1.23%) | 5.7% | 0.29% |
| 20% | 12% | 7d | 0 | ₹348 | [₹269, ₹435] | 34.08% | 1.11% (1.38%) | 2.9% | 0.43% |
| 20% | 12% | 7d | 100 | ₹348 | [₹268, ₹435] | 34.07% | 1.11% (1.38%) | 2.9% | 0.43% |
| 20% | 12% | 7d | 200 | ₹348 | [₹268, ₹434] | 34.06% | 1.11% (1.38%) | 2.9% | 0.43% |

### Out-of-Cap Sentinel Tuples (Blocked by `welfare.max_apr_cap = 30%`)

| APR | Share | Cover Days | Mean CM (INR) | Effective APR % | Cost Share % | Rejection Reason |
|---:|---:|---:|---:|---:|---:|---|
| 32% | 15% | 10d | ₹1,166 | 44.36% | 2.39% | APR 32% > cap 30% |
| 32% | 15% | 14d | ₹1,948 | 41.61% | 3.85% | APR 32% > cap 30% |
| 32% | 25% | 10d | ₹812 | 50.16% | 1.84% | APR 32% > cap 30%; buffer_depleted 56% > 25% |
| 32% | 25% | 14d | ₹698 | 45.96% | 3.05% | APR 32% > cap 30%; buffer_depleted 58.1% > 25% |
| 36% | 15% | 10d | ₹1,431 | 48.31% | 2.53% | APR 36% > cap 30% |
| 36% | 15% | 14d | ₹2,021 | 45.52% | 4.3% | APR 36% > cap 30% |
| 36% | 25% | 10d | ₹897 | 54.14% | 1.99% | APR 36% > cap 30%; buffer_depleted 54.5% > 25% |
| 36% | 25% | 14d | ₹959 | 49.94% | 3.27% | APR 36% > cap 30%; buffer_depleted 57.8% > 25% |

## 4. Gates A/B Ablation & Retained Failure Cases (`mixed_shock`, `post_draw_only`, `strategic_leakage`, `60%` Op-Cost)

| Variant (`seed=42, n=200, shock=60%` unless noted) | Fixed CM (INR) | Adaptive+Agent CM (INR) | Fixed Loss % | Adaptive+Agent Loss % | Declined | Fast Leak Lag |
|---|---:|---:|---:|---:|---:|---:|
| Gates ON (`staggered` pre-draw trend + fast `<5d` leakage) | ₹-3,701 | ₹-1,687 | 9.76% | 5.66% | 25 | 1.33d |
| Gates OFF (ablation) | ₹-7,296 | ₹-5,423 | 15.16% | 11.96% | 0 | — |
| Failure Case: `post_draw_only` (decline begins only after draw) | ₹-4,122 | ₹-3,756 | 9.36% | 9% | 0 | 1.08d |
| Failure Case: `strategic_leakage` (`n=300, seed=9101`, `settle_then_sweep`) | ₹-15,898 | ₹-17,361 | 33.37% | 36.45% | 0 | 1.2d |
| `strategic_leakage` + `deduct_at_source` [CONFIRM: may not be permitted] | ₹-4,391 | ₹2,003 | 8.1% | 0.32% | 0 | 1.16d |
| Failure Case: 60% operating-cost ratio (`mixed_shock, n=300, seed=9202`) | ₹-1,159 | ₹-1,658 | 4.04% | 5.49% | 27 | 1.14d |
| 60% operating-cost + best eligible pricing | ₹-1,266 | ₹-1,604 | 4.19% | 5.51% | 26 | 1.17d |

**Honest diagnosis**: Under `post_draw_only` (when structural decline begins only after funds are disbursed), the pre-draw underwriting trend gate catches `0` merchants and Adaptive+Agent CM drops to **₹-3,756** (9% loss). Under `strategic_leakage` with `settle_then_sweep`, fast AA detection triggers in **1.2 days** (< 5d target), but `85%` strategic drain before the 24h-lagged sweep still leaves Adaptive+Agent at **₹-17,361** CM vs Fixed **₹-15,898**.
