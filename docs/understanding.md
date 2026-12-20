# Project Understanding — Adaptive Merchant Credit

## 1. Mission
Build an embedded decision-and-experience layer inside Paytm's existing merchant lending flows—not a standalone app—that provides small Indian merchants with adaptive working capital (daily QR-settlement-linked repayment), early stress detection and intervention, strict append-only auditability, and explicit lender-as-decision-maker / LSP boundaries.

## 2. Current Verified State (Commit `01029b4`)
- `npm run lint` (`tsc --noEmit`): **PASS** (exit 0).
- `npm run test:acceptance`: **PASS** (`19/19` gates passed, including `SIM-G2` unit-economics gate).
- `npm run release:gate`: **PASS** (primary `monotone_logistic_scorecard` AUC `0.741`, challenger GBDT AUC `0.680`, ECE `0.0496`, Venn-Abers coverage `100%` / median width `0.0285`, approval & equal-opportunity gaps `0.4 pts`, `proxy_leakage_flag: false`).
- `npm run build` (`vite build`): **PASS** (2,266 modules; emits warnings on `__dirname` in `vite.config.ts` and >500 kB chunk size).
- `npm test`: **FAIL** at `tests/wp7.reliability.test.ts:58` (`EPERM` on `fs.rmSync` because `AdaptiveCreditStore` SQLite handles remain open on Windows). The other 9 suites (`ledger.property`, `wp1`, `wp2`, `wp3_wp5`, `wp4`, `wp6`, `wp8`, `wp9`, `wp18`) pass individually when `.data/` is cleaned beforehand.
- `npm ci`: **FAIL** (`EUSAGE` — `package-lock.json` is out of sync with `package.json` for Windows optional native packages); `npm install --no-package-lock` succeeds.

## 3. Top Three Risks
1. **Regulatory & Collection Mechanics Mismatch**: `deduct_at_source` assumptions diverge from `settle_then_sweep` realities (≥24h PTN settlement lag, mandate debit caps, failed debits, and pre-sweep cash diversion), creating legal and recovery exposure.
2. **Adversarial/Structural Losses, Unconstrained Pricing & Noisy Stress Signals**:
   - Cohort losses under synthetic assumptions (`docs/pricing_report.md`): `strategic_leakage` CM `₹-14,958` (`30.22%` loss) and `structural_decline` CM `₹-8,115` (`17.33%` loss).
   - Pricing search selects `APR 36%` (`15%` share, `14d` cover) purely on CM without borrower welfare/affordability constraints.
   - Non-leaked stress detector benchmark (`docs/decisions.md`) runs at `764.3` false alarms per 1,000 merchant-months (`50%` FP on unregistered 3–6d festival dips).
3. **Codebase Hygiene & Runtime Fragility**: Shared default `.data/adaptive_credit.db` path, unmigrated policy schema risks, unclosed SQLite handles in Windows tests, `package-lock.json` drift breaking `npm ci`, and an unverified `gemini-4-hydrogen` LLM model ID (`src/server/stressAgent.ts`).

## 4. Discrepancies & Unclear Items Found
- `npm ci` fails out of the box on Windows due to `package-lock.json` optional-dependency drift.
- `AGENTS.md` was absent from the repository at commit `01029b4`.
- `docs/pricing_report.md` (`mixed_shock` Adaptive+Agent CM `₹-3,133` across `240` merchants × `5` seeds) and `tests/wp9.economics.test.ts` (`cm_agent_mixed: -1605` across `200` merchants × `seed=42`) report different figures because they run different simulation sample configurations—these must remain clearly distinguished in documentation.

## 5. Open Questions for the Human
1. **Lender Partner Capabilities**: Which exact rails, eNACH/UPI AutoPay sweep timings, debit caps, and failure/retry SLAs do partner NBFCs support in production?
2. **Legal Counsel Sign-Off (`[CONFIRM]`)**: Does RBI Digital Lending compliance permit `deduct_at_source` vs `settle_then_sweep`, and should 72h cooling-off charge proportionate APR (`cooling_off_proportionate_interest: true`) or waive it?
3. **Real Historical Data Access**: When will anonymized historical Paytm QR settlement + NBFC loan-book default data be available to replace synthetic risk/economics calibration?
4. **APR Cap & Borrower Welfare Guardrails**: What maximum APR, total cost of credit, or borrower welfare constraint bounds policy optimization?
5. **Verified Live LLM Model ID**: Which production Gemini model ID should replace or verify `gemini-4-hydrogen` in `src/server/stressAgent.ts`?
