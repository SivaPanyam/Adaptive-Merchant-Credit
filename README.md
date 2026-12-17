# Adaptive Merchant Credit (Prototype)

A cash-flow-based revolving credit line prototype for small merchants powered by adaptive daily QR-settlement repayment, explainable underwriting, graph-based fraud detection, and a compliance-hardened Stress-Watch workflow.

> **Synthetic Prototype Notice:** All merchant profiles, transaction histories, UTR references, Account Aggregator feeds, and repayment simulations use seeded synthetic data. No real money moves.

---

## Core Architecture

- **Express + Vite TypeScript Server (`server.ts`)** on port `3000` with HMAC-SHA256 bearer session auth (`src/server/auth.ts`), row-level merchant scoping, strict `zod` `.strict()` validation (`src/server/validation.ts`), scoped `Idempotency-Key` enforcement, and atomic `.data/store_snapshot.json` persistence.
- **Monotonic Risk Engine (`src/server/riskEngine.ts`)**: Time-split trained Monotonic Gradient Boosted Stumps + Logistic Regression baseline, PAVA Isotonic Calibration, Split Conformal 80% PD intervals, additive stump SHAP attributions, and separate Fairness & City-Tier Proxy checks. Never reads synthetic archetype labels.
- **Graph & Anomaly Fraud Engine (`src/server/fraudEngine.ts`)**: Builds Union-Find connected components across real `TransactionRecord[]` events (merchants, salted IMEI device hashes, payer VPA hashes) combined with a 24-tree `IsolationForestDetector` and out-of-distribution (OOD) ring testing.
- **Double-Entry Integer-Paise Ledger (`src/server/ledgerEngine.ts`, `src/server/store.ts`)**: Tenure-remaining daily floor (`ceil(outstanding / max(1, days_remaining))`), per-draw FIFO allocation, idempotent `(line_id, date)` repayment runs with reversal restatements, daily holiday expiry maintenance job, empirical weekday-bootstrapped KFS scenarios (P10/P50/P90), and SHA-256 hash-chained append-only audit log.
- **Stress-Watch Agent & Leakage Analytics (`src/server/stressAgent.ts`, `src/server/leakageDetector.ts`, `src/server/interventionEngine.ts`)**: Bounded multi-turn `gemini-4-hydrogen` tool loop across 11 whitelisted read/draft tools with transparent fallback (`deterministic-policy-workflow`), counterfactual intervention uplift (`none` vs `holiday` vs `restructure`), and QR retention / `-200 bps` step-down & UPI AutoPay/eNACH leakage detection.
- **Unified Simulator (`src/server/simulator.ts`)**: Identical default threshold (`consecMissed >= 5 || cumulShortfall >= 10`) across Fixed, Adaptive, and Adaptive + Agent arms, reporting Lender NPV, Merchant Total Cost, Cure Rate %, and Geo-Correlated P95 tail loss.

## Running Locally

```bash
npm install
npm run lint       # TypeScript type-check
npm test           # fast-check randomized ledger property suite
npm run dev        # Express + Vite dev server on http://localhost:3000
```

## Acceptance Verification

Open **Audit & Tests** in the app or inspect `src/server/acceptanceTests.ts` to verify live invariants (`A1`–`A8`), Risk (`R1`–`R6`), OOD Fraud (`F1`–`F4`), Guardrails (`G1`–`G5`), Security/Validation (`SEC`), and Simulator (`SIM-G2`).
