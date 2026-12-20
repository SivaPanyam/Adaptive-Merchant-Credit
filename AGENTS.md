# AGENTS.md: Master Context for Adaptive Merchant Credit

How to use this file. Save it at the repo root as AGENTS.md (or CLAUDE.md, depending on your tool) so every session starts with it. Read all of it before changing anything. Section 12 ("Living status") is yours to keep current after each work package.

Written 2026-12-20 against commit 01029b4. Anything marked (verified) was run or read directly. Anything marked (unverified) was not. Regulatory points are [CONFIRM]: never assert them as legal fact.

1. Mission

Build Adaptive Merchant Credit: a decision-and-experience layer that helps small Indian merchants (kirana stores, tea stalls, pharmacies, tailors, seasonal sellers) get working capital that adapts to their real sales, with early help before they fall into distress. It is designed to be embedded inside Paytm's existing merchant lending flows, not launched as a separate app.

The long-term goal is a system people can rely on for decades, and one that helps merchants rather than just collecting from them. That is why this repo prioritises honesty, auditability, replaceable parts, regulatory durability and merchant welfare over demo polish.

North star: small merchants have stable access to affordable working capital without being pushed into distress.

What success looks like for the code: every claim in the UI, docs and tests is computed by code; every money movement is auditable and reproducible; every decision can be explained to a merchant and replayed for a regulator; every external dependency can be swapped; and the system is profitable for a lender only when it is also good for the merchant.

2. Who and why (background)
Builder: Panyam Siva, solo, team name .Dev.
Event: Paytm Build for India AI Hackathon. The chosen problem statement: "Credit for the merchant and the micro-enterprise: Our merchants already show us their cash flows. What lending products would they trust and keep using?" The idea also draws on "Credit that shows up at the right moment" (money available when the need arises, instead of apply-for-a-loan).
Stage 1 deliverable: a one-page idea proposal (team and theme, customer and problem, idea, market and capture, why Paytm, regulatory and partner route, first pilot, what you need). A draft exists; its wording is being updated to match the "embedded" positioning in section 5.
History: a prototype was built, then hardened through work packages WP0 to WP8 (security, honest ML, idempotent ledger), then WP9 (unit economics) and WP18 (ports and contracts). The plan continues in section 9.
The human prefers plain, direct communication and honest numbers over optimistic ones. They want you to challenge weak claims, including their own.
3. The product in plain words
A merchant who takes QR/Soundbox payments gets a revolving credit line sized from their settlement history. They draw only what they need.
Repayment adapts to sales: a share of each day's net collections with a floor, a cap and pauses on low days, instead of a fixed daily instalment. (The collection mechanism is under review, see sections 5 and 8.)
AI components:
Risk model: monotone logistic scorecard (primary) with a GBDT challenger and Venn-Abers intervals; reason codes in plain language.
Fraud engine: union-find transaction graph plus an Isolation Forest to catch fake or circular volume used to inflate limits.
Stress detector: BOCPD plus CUSUM on weekday-adjusted sales, with planned-closure suppression.
Intervention engine: Monte Carlo counterfactual estimate of whether a holiday, restructure or nothing helps most.
Leakage detector: spots merchants moving sales off the lender-visible channel, with mandate fallback.
Two LLM agents (section 6) handle stress outreach and merchant Q&A, under strict guardrails.
A regulated lender partner makes the credit decision. This software proposes, explains, schedules and audits.

Personas the design must serve: a stable kirana owner; a tea-stall owner hit by a rain week; a home tailor with thin history; a pharmacist who needs bridge credit for supplier timing; a seasonal sweet-seller; a low-literacy merchant who needs vernacular voice; a merchant who was declined and deserves a clear reason; a lender credit officer; a Paytm ops analyst; a compliance reviewer.

4. Paytm context (public facts, Q2 FY27 results, Oct 2026)
Lending partners underwrite and hold merchant and personal loans. Paytm distributes, provides merchant insights, supports collections and supplies technology.
Merchant loan distribution is accelerating. Repeat borrowers were more than half of merchant loan disbursements.
Soundbox is deployed at 1.64 crore storefronts. Paytm treats it as an engagement gateway.
Paytm recognises the entire default-loss-guarantee (DLG) cost up front, so credit performance on distributed loans hits Paytm's P&L.
You have no access to Paytm internals. Never invent Paytm API details. Build against ports (section 7) and mock them.
5. Strategy: blend into Paytm, don't be a new product

Insertion points, in order of increasing change:

A. Insights and early warning for existing borrowers (read-only data, no new credit).
B. Hardship options on existing loans (pause or extend, lender-approved).
C. Smarter collection schedule inside sanctioned loans.
D. Cash-flow signals for repeat-borrower offers and pricing (lender decides).
E. Revolving line, last, with a partner whose systems support it.

Staged rollout with gates: Stage 0 shadow replay on historical data (no merchant impact), then early help, then smarter schedules, then better offers, then the revolving line. Each stage reuses existing approvals and rails.

Hard external constraints (all [CONFIRM] with counsel and partners)
Deduct-at-source repayment may not be permitted. RBI's Payment Aggregator Master Direction (15 Sept 2025) narrowed third-party debits from escrow. One law-firm summary says such debits are allowed only for merchants above ₹40 lakh turnover where the third party is the payee interfacing with the payer, and notes an effect on loan repayments linked to PA collections. Another reads the provision as continuing to permit specified third-party debits. Interpretations differ. Treat deduct-at-source as risky for small merchants.
Safer base design: settle-then-sweep. Funds land in the merchant's bank account; the lender collects through a variable-amount e-mandate (UPI AutoPay or eNACH).
E-mandate rules (RBI e-mandate framework 2026, as summarised publicly): variable amounts allowed under a customer-set maximum; pre-transaction notification at least 24 hours before each debit; generally ₹15,000 per transaction without extra authentication (higher for some categories); at least one major gateway documents one debit per customer per day. Consequence: dues for day t are computed after close, notified, and debited around t+1 to t+2; debits can fail; the merchant controls the money in between.
Digital lending rules: lending-service-provider role; key fact statement with APR before commitment; cooling-off exit; funds flow directly between borrower and lender; consent-based, purpose-limited data use; grievance redressal; DLG cap if used.
Also relevant: DPDP Act 2023 (consent, retention, rights), data stored in India, RBI FREE-AI principles (explainability, human oversight, audit, bias testing), fair-practice rules for collections (contact windows, no harassment).
Many lender loan systems are term-loan oriented. Variable schedules, holidays, restructures and especially revolving lines need partner-side support and bureau reporting. Unknown per partner.
6. The agents (what is actually an agent here)
Agent	Entry point	What it does	Limits
Stress-Watch Agent	runStressWatchAgent in src/server/stressAgent.ts	After a stress alert, runs a bounded LLM tool loop (max 8 steps) to investigate, propose an action, draft a message in the merchant's language, send it or open a human case	11 whitelisted tools only: get_merchant_profile, get_settlement_series, get_line_state, get_stress_event, get_closed_days, get_policy, propose_action, draft_message, send_message, create_case, log_note. Cannot move money, waive dues, change interest or edit policy. Policy engine gates every action; risky or fraud-flagged cases go to humans. Confidence is derived server-side, never taken from the model. Falls back to a deterministic workflow and reports llm_status.
Merchant Chat Agent	handleMerchantChatReply	Read-only Q&A; handles "stop contact" and complaint intents	No write tools. verifyChatNumbersAgainstLedger rejects any rupee figure not in the ledger snapshot. Prompt-injection screening is telemetry; the real defence is having no write tools. Templated fallback.

Everything else (risk, fraud, stress detection, intervention, leakage, policy, ledger, simulator) is deterministic or classical-ML code, not an agent. Don't blur that line in docs.

LLM provider: Gemini via @google/genai, configured with LLM_MODEL. The code's allow-list defaults to gemini-4-hydrogen and rejects older Gemini IDs. I could not verify that this ID exists. Treat it as unverified (see section 8, issue 6). Both agents must work, and be tested, with the LLM disabled.

7. Architecture and repo map

Stack: TypeScript (Node ≥ 22), Express, Vite + React, zod, better-sqlite3 (WAL), fast-check, tests via tsx. Single-process modular monolith today.

server.ts                      entry (Express + Vite dev middleware)
config/policy.yaml             policy incl. bands, limits, repayment, holiday, stress, fraud, contact, fairness, economics
config/staff.yaml              staff directory for auth
contracts/openapi.yaml         OpenAPI 3.1 for the embedded API (semver 1.0.0)
contracts/events/*.json        CloudEvents 1.0 schemas (settlement.recorded, stress.detected, lender.decision, mandate.collection, audit.recorded)
models/                        persisted risk_v2.json, intervention_v1.json artifacts
docs/                          compliance-map.md, decisions.md (READ THIS), model-card.md, sim_report.md, pricing_report.md
scripts/                       run-acceptance, release-gate, sim-report, pricing-search
tests/                         ledger.property, wp1..wp9, wp18
src/server/
  app.ts                       routes, guards, idempotency, rate limits
  auth.ts                      HMAC sessions, OTP, roles, merchant scoping, admin impersonation
  ledgerEngine.ts              integer-paise repayment step, tenure-remaining floor, interest
  policyEngine.ts              deterministic gates; single place line status may change
  riskEngine.ts                features, training, scorecard + GBDT challenger, Venn-Abers, fairness
  fraudEngine.ts               union-find graph + Isolation Forest
  stressAgent.ts               stress detector (BOCPD + CUSUM), both LLM agents, tools, guardrails
  interventionEngine.ts        Monte Carlo counterfactual intervention estimates
  leakageDetector.ts           off-channel sales detection, AA-blended
  simulator.ts                 multi-arm Monte Carlo + unit economics
  store.ts / db.ts             in-memory state + SQLite persistence, outbox, hash-chained audit
  adapters.ts                  mock disbursal/collection, messenger, account aggregator
  clock.ts, validation.ts      injectable clock; strict zod schemas
  ports/                       WP18: 9 host-agnostic ports + mocks + contract tests + embeddedCore
src/shared/                    types.ts, i18n.ts (en/hi/te templates)
src/components/                Merchant PWA, Lender console, Ops/fraud console, Simulator, Audit/tests console

Ports (WP18): SettlementEventSource, IdentityPort, ConsentPort, MessagingPort, SupportCasePort, LenderDecisionPort, MandateCollectionPort, RiskSignalPort, EventExport. embeddedCore.ts has zero imports of auth, store, db, app or UI. Keep it that way.

Key flows:

Offer: features from settlements, then risk scorecard, then fraud check, then policy, then limit with reason codes (decision stored with model, policy and clock inputs).
Draw: preview, KFS bound to merchant/amount/APR/expiry, acknowledged with body hash and minimum dwell time, consent check, live fraud re-check, server-resolved borrower account, ledger entry, audit.
Daily run: idempotent per (line_id, date); interest accrues, repayment computed with tenure-remaining floor, holidays expire by date.
Stress: scan then event then agent then policy gate then message or human case.
8. Verified state at commit 01029b4 and known issues
What passes (verified)
npm run lint clean.
Acceptance suite: 19/19.
tests/wp18.ports.test.ts and tests/wp3_wp5.test.ts pass.
tests/wp9.economics.test.ts passes on a clean state.
At 7f4117e all earlier suites passed. Not re-run on 01029b4: ledger.property, wp1, wp2, wp4, wp6, wp7, wp8. WP9 changed simulator.ts and stressAgent.ts, so run all of them first.
Key numbers (all synthetic, from code)
Risk model (520 simulated paths): primary scorecard AUC 0.741 (95% CI 0.587 to 0.987), GBDT challenger 0.680, ECE 0.0496, Venn-Abers coverage 100%, median width 0.0285. Gate was loosened earlier to AUC ≥ 0.72 / ECE < 0.08 (recorded in docs/decisions.md).
Stress detector on the hardened 240-series benchmark: precision 0.813, recall 0.975, false-alarm rate 0.225, mean delay 7.37 days, 764 false alarms per 1,000 merchant-months. Festival dips are the main confounder.
Pricing report (default band B: APR 24%, share 15%, cover 10d): Adaptive+Agent contribution margin is positive in idiosyncratic shock (₹686), monsoon (₹680) and UPI outage (₹530); negative in mixed shock (₹-3,133) and structural decline (₹-8,115, same as Fixed); and much worse than Fixed under strategic leakage (₹-14,958 against ₹-1,417).
Policy search: all 108 tuples have CI > ₹0 in the three non-adversarial scenarios; best tuple APR 36%, share 15%, cover 14d, CM ₹2,304, but the same tuple is ₹-4,276 on mixed shock.
Known issues, in priority order
collection_mode doesn't exist yet. The ledger assumes deduct-at-source. The simulator's "mandate fallback" is a patch. This is the biggest regulatory and modelling risk. Do WP19 next.
Policy and state schema evolution is fragile (verified). A SQLite database from an older commit has a persisted policy without the new economics block, which crashes simulator.ts:164 (Cannot read properties of undefined). Tests share .data/adaptive_credit.db, so test results depend on leftover state. Fix: versioned policy schema with migrations, validate on load with a clear fail-fast error, and per-test temporary databases.
The pricing search hits the edge of its grid (APR 36%) and ignores merchant welfare. "Profitable" currently comes largely from price. High APR for micro-merchants is an ethical and optics concern. Add affordability constraints (cost of credit as share of net income, APR cap in policy) and report a welfare-adjusted frontier, not only margin.
Structural decline and strategic leakage stay loss-making. Pricing can't fix them. They need underwriting on revenue trend, faster leakage detection (< 5 days) and a working mandate path. Say so in every report.
Stress detector is noisy (764 false alarms per 1,000 merchant-months). Needs festival and holiday calendars as regressors and a cost-aware alert threshold.
LLM model ID is unverified (gemini-4-hydrogen) and the allow-list hardcodes it, including in the error text. Make the allow-list configuration, verify against the provider's live model list at startup, and keep the deterministic path first-class.
Single-node SQLite; no Postgres, no event-sourced ledger, no replay tool, daily run never measured at scale.
Statistical power is thin. 520 training paths give wide CIs. Never describe results as validated.
All evidence is synthetic. Keep the caveat on every report and screen.
(Unverified; write a failing test first.) Check that policy transitions use policy_engine:v{n} as approver for auto-approved holidays, that no code path passes a hardcoded net settlement into repayment runs, and that consent is recorded only after the gate passes.
9. Work plan

Done: WP0 to WP8 (hardening), WP9 (economics and pricing search), WP18 (ports and contracts). Details are in docs/decisions.md.

Next, in this order:

WP	Goal	Done when
WP-H (hygiene, first)	Test isolation and policy migration (issue 2); CI runs every suite and the acceptance script	Tests use temp DBs; an old persisted policy migrates or fails with a clear message; CI green from a clean clone
WP19	Settle-then-sweep collection mode (details below)	A debit never precedes its notification by less than the configured lag; failed debits yield correct arrears; economics regenerated from code
WP9b	Welfare constraints in pricing: APR cap, cost-of-credit share, affordability; welfare-adjusted frontier	Report shows margin and welfare together; search can't return APR above the policy cap
WP10	Durable data core: storage ports, Postgres + SQLite with shared contract tests, migrations, event-sourced ledger, bitemporal records, replay_decision, partitioned daily run, backup/restore test	Contract tests pass on both stores; replay matches 100% of a sample; restore verifies the audit chain; benchmark meets a stated budget
WP20	Shadow replay harness on historical-format data; refuses to emit merchant actions	Lead time, precision, recall, false alarms per 1,000 merchant-months and avoided-loss estimate with CIs, computed by code
WP5b	Stress detector improvements (festival calendar, cost-aware threshold)	False alarms per 1,000 merchant-months reduced on the hard benchmark without losing recall
WP11	Model registry, champion/challenger shadow, drift-triggered fallback, kill switch, auto model card	A simulated drift demotes the champion automatically
WP21	Lender-agnostic decision interface with per-lender capability flags	A lender without a capability never receives a proposal needing it
WP24	Cohort holdouts, feature flags, kill switches, automatic rollback on guardrail breach	A simulated breach stops the action type and is audited
WP13	Merchant welfare metrics and a cohort circuit breaker; hardship path that always reaches a human	Breaker triggers and releases correctly; no hardship request can be dropped
WP14	Compliance as data (compliance/requirements.yaml), audit-pack generator, DPDP tooling	CI fails if a requirement loses its test or owner
WP12	LLM provider abstraction, multilingual evaluation harness in CI, output validators	System works end-to-end with the LLM disabled; eval regressions fail CI
WP15 / WP16	Observability, SLOs, runbooks, failure injection; threat model, real IdP adapters, encryption, dependency and secret scanning	Each runbook has a failure-injection test; CI fails on vulnerable dependencies or committed secrets
WP22 / WP23 / WP17	Embeddable UI and Soundbox voice scripts; streaming and scale benchmark (≥ 1M merchant-days); more languages, accessibility and a research protocol	See the earlier plans; each ends with a measurable CI gate
WP19 in detail (do this right after WP-H)
Add collection_mode to policy and zod: settle_then_sweep (default) and deduct_at_source (label it [CONFIRM: may not be permitted]).
Model the lifecycle due_computed → notified → debit_attempted → collected | failed → retried with configurable notification lag (default 24 hours), per-debit cap, one debit per day, retry policy and failure reasons.
Update the ledger, repayment run, simulator, acceptance tests and API/OpenAPI/CloudEvents (mandate.collection event).
The simulator must model the lag, failed debits, and merchants moving balances out before the sweep. Replace the ad hoc "mandate recovery" parameter with this mechanism.
Re-run pricing:search and sim:report, and state plainly how the numbers change. Do not hide a worse result.
Write property tests: no debit before notification plus lag; sum of ledger equals balance; failed debit leaves a correct arrears state; idempotent re-run.
10. Engineering rules (non-negotiable)
Truth over demo. No fabricated or hardcoded results. Every number in UI, docs and tests is computed by code. A test must be able to fail.
Reproduce first. For any suspected bug, write the failing test, then fix.
Don't move goalposts. Any changed threshold is logged in docs/decisions.md with the old value and the reason. Prefer fixing the system over loosening a gate.
Money is integer paise. Pure functions evaluate; commits mutate. Only the policy engine changes line status.
Never use archetype or protected attributes (region, synthetic_gender, business_type for decisions) in model, fraud, agent or pricing logic. They exist only in the data generator and fairness audit.
Lender decides. This software proposes and explains. No code path lets an LLM or the platform make a credit decision, move money or waive dues.
The LLM is optional. Every flow works without it. Merchant-facing numbers come from the ledger, not the model. Regulated text comes from reviewed templates.
Compliance claims are [CONFIRM]. Implement mechanisms and configuration; don't assert legal interpretations in comments or UI.
Synthetic caveat everywhere. No real PII, no real money, no real payment, lending or messaging calls.
Merchant welfare is a constraint, not a tradeable metric. Don't maximise lender margin by raising cost or pressure on merchants.
Security and audit: strict zod on every body, server-resolved identities, scoped idempotency, append-only hash-chained audit.
Determinism: seeded randomness, injectable clock, no wall-clock in decision logic.
Commit hygiene: one work package per commit, message says what the tests prove. Update docs/ and AGENTS.md section 12.
Ask first before adding a paid service, a breaking API change, or making a legal interpretation.
11. How to run and verify
bash
npm ci                    # if native build of better-sqlite3 fails offline: npm ci --ignore-scripts (prebuilt binary is bundled)
npm run lint              # tsc --noEmit
npm test                  # all 13 suites in isolated temp DBs (ledger.property, wp1..wp9, wp18, wpH, wp19, wp9b)
npm run test:acceptance   # 20-check acceptance table
npm run release:gate      # AUC, ECE, Venn-Abers, fairness gate
npm run sim:report        # regenerates docs/sim_report.md
npm run pricing:search    # regenerates docs/pricing_report.md
npm run build             # vite build
npm run dev               # http://localhost:3000

Tests run against isolated temp SQLite databases (`os.tmpdir()`) and `:memory:` stores (resolved in WP-H), so `.data/` is no longer touched during test/gate runs. Required environment for production-like runs: SESSION_SECRET, LLM_MODEL and an API key if you want the live LLM path; DEMO_MODE=true only for demos.

Definition of done for any package: failing test first, then green; lint, test, test:acceptance, release:gate, build all pass from a clean clone; docs and docs/decisions.md updated; reports regenerated by code; no new hardcoded results; open questions listed for the human.

12. Living status (update after every package)
Last verified commit: WP9b uncommitted on top of 01029b4 (2026-12-20)
Completed: WP0 to WP9, WP18, WP-H, WP19, WP9b
In progress: none
Next: WP10
Open questions for the human: lender partner capabilities (variable schedule, holiday, restructure, revolving); legal view on settlement deduction vs sweep (`[CONFIRM]`); e-mandate per-debit cap and retry timing per gateway; real historical data access; APR cap policy (currently `30%` contractual / `39.58%` effective all-in on best eligible tuple); live LLM model ID.
Known regressions or waived gates: AUC gate 0.72 and ECE gate 0.08 (relaxed earlier; see docs/decisions.md). Under `settle_then_sweep` + WP9b observable gates, `SIM-G2` (`mixed_shock`, n=200, seed=42, shock=60%) loss rate 95% CI passes (`5.66% [5.14%, 9.96%] <= 10%`) and paired `ΔCM` 95% CI is `[₹1,048, ₹2,985]`, but unpaired CIs overlap by `₹24` (`Adaptive+Agent` `₹-1,687 [₹-2,605, ₹-772]` vs Fixed `₹-3,701 [₹-4,552, ₹-2,581]`), so `SIM-G2` fails honestly (`19/20`). Under `pricing:search` (`APR <= 30%`), `162/216` tuples are welfare-eligible (`159` with CI > ₹0); best eligible (`30% APR, 15% share, 14d cover, 0 bps`) gives `₹1,499 [₹1,286, ₹1,713]` CM on non-adversarial scenarios and `₹-2,970 [₹-3,163, ₹-2,831]` on `mixed_shock`; `post_draw_only` decline onset gives `0` underwriting declines (`₹-3,756` CM, `9%` loss) and `strategic_leakage` remains loss-making (`₹-17,361` vs Fixed `₹-15,898`) despite `1.2d` fast AA detection lag due to `85%` drain before the 24h-lagged sweep.
13. Glossary

APR: annualised cost of credit. KFS: key fact statement shown before commitment. LSP: lending service provider (Paytm's role; the lender is the regulated entity). DLG: default loss guarantee. PA: payment aggregator (escrow-based collection). UPI AutoPay / eNACH: recurring-debit mandates. PTN: pre-transaction notification (≥ 24h before a mandate debit). AA: Account Aggregator (consent-based bank data). BOCPD: Bayesian online changepoint detection. CUSUM: cumulative-sum drift detector. Venn-Abers: calibrated probability intervals. CM: contribution margin. LGD / EAD: loss given default / exposure at default. DPD: days past due. PSI: population stability index (drift). Shadow mode: run the system on real data without acting on it.

14. Your first session
Read this file, docs/decisions.md, docs/pricing_report.md, docs/model-card.md and src/server/ports/types.ts.
Run the verification commands in section 11 from a clean state, and record results.
Write a one-page understanding check in docs/understanding.md: the mission in your own words, the current state, the three biggest risks, anything in this file you think is wrong or unclear, and the questions you need answered.
Then do WP-H, then WP19, following the rules in section 10.

After each package, report: the failing test that proved the problem, what changed (files), commands run with output summary, any metric that got worse and why, and open questions for the human.
