# Adaptive Merchant Credit (Prototype)

A cash-flow-based revolving credit line prototype for small merchants powered by adaptive daily QR-settlement repayment, explainable underwriting, graph + Isolation Forest fraud detection, SQLite WAL persistence, and a compliance-hardened Stress-Watch workflow.

> **Synthetic Prototype Notice:** All merchant profiles, transaction histories, UTR references, Account Aggregator feeds, and repayment simulations use seeded synthetic data. No real PII is stored and no real money moves. All regulatory/RBI Digital Lending items are marked `[CONFIRM]` pending compliance counsel review.

---

## What Is Real vs Simulated

| Subsystem | What Is Real (Executable Engineering) | What Is Simulated (Synthetic / Mocked) |
|---|---|---|
| **Auth & RBAC** | Real HMAC-SHA256 bearer session tokens, timing-safe OTP challenges, route role allow-lists, merchant row-scoping, admin 15-min impersonation audit, `DEMO_MODE` route gating (`src/server/auth.ts`). | Seeded staff directory (`config/staff.yaml`) and demo OTP reflection when `DEMO_MODE=true`. |
| **Ledger & Persistence** | Integer-paise double-entry ledger, tenure-remaining floor (`ceil(outstanding / max(1, days_remaining))`), FIFO draw allocation, idempotent `(line_id, date)` runs, compensating reversals, SQLite WAL + schema migrations + `adapter_outbox` + SHA-256 hash-chained audit log (`src/server/store.ts`, `src/server/db.ts`). | Payment rails (`MockDisbursalCollectAdapter` IMPS/UPI UTRs & failure/timeout modes). |
| **Risk, Calibration & Fairness** | Temporal train/calibration/holdout split on simulated settlement-path ledgers, Monotonic L2 Logistic Scorecard + Depth-2 GBDT challenger, Venn-Abers intervals, additive log-odds explanations, Equal-Opportunity & Proxy R² release gate (`src/server/riskEngine.ts`, `scripts/release-gate.ts`). | Underlying merchant cash-flow paths and synthetic protected attributes (`region`, `synthetic_gender`). |
| **Fraud Detection** | Union-Find transaction graph across devices & VPAs + from-scratch 24-tree Isolation Forest + OOD adversarial ring test without reading `archetype` (`src/server/fraudEngine.ts`). | Seeded transaction stream and circular ring generators. |
| **Stress-Watch & Agent** | Adams & MacKay BOCPD + Two-Sided CUSUM detector, planned-closure suppression, paired Monte Carlo counterfactual engine (`src/server/interventionEngine.ts`), bounded `gemini-4-hydrogen` tool loop with strict per-tool Zod validation, multilingual injection filter, and ledger-grounded number verification (`src/server/stressAgent.ts`). | `MockMessengerAdapter` (enforcing real clock `08:00–19:00`, frequency caps, and `i18n.ts` templates) and `MockAccountAggregatorAdapter`. |
| **Compliance & Policy Governance** | Strict `.strict()` Zod schemas, mandatory KFS `body_hash` + 1500ms dwell tracking, server-only borrower bank resolution (`T-C4`), `maker != checker` policy approval, effective dating, YAML diff, rollback, and active-line grandfathering. | Legal/regulatory interpretations (`[CONFIRM]` in `docs/compliance-map.md`). |
| **Multi-Arm Simulator** | Unified-default Monte Carlo engine (2,000 merchants × 10 seeds = 20,000 paths/regime) with 95% bootstrap CIs and sensitivity sweeps (`docs/sim_report.md`). | Synthetic shock regimes (`mixed_shock`, `monsoon_correlated`, `strategic_leakage`, etc.). |

---

## Running Locally & Verification

```bash
npm install
npm run lint             # TypeScript type-check (tsc --noEmit)
npm test                 # Property tests + WP1/WP2/WP3-5/WP4/WP6/WP7/WP8 suites
npm run test:acceptance  # 19-check automated acceptance suite
npm run release:gate     # Risk AUC, ECE, Venn-Abers & Fairness release gate
npm run sim:report       # Regenerate docs/sim_report.md (2,000 x 10 benchmark)
npm run build            # Vite production bundle
npm run dev              # Express + Vite server on http://localhost:3000
```

## Documentation
- `docs/compliance-map.md` — Technical mapping of `T-C1`–`T-C12` & Policy Governance (`[CONFIRM]`)
- `docs/model-card.md` — Computed holdout performance, calibration, Venn-Abers coverage, and fairness audit
- `docs/sim_report.md` — 2,000 × 10 multi-arm simulator & sensitivity benchmark report
- `docs/decisions.md` — Architecture and threshold decision log
