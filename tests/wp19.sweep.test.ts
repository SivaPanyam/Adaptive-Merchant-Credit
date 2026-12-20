import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as fc from 'fast-check';
import { MockDisbursalCollectAdapter } from '../src/server/adapters.ts';
import { createApp } from '../src/server/app.ts';
import { createOtpChallenge, signSessionToken } from '../src/server/auth.ts';
import { isoDateInTimeZone, SystemClock } from '../src/server/clock.ts';
import { computeBalanceFromLedger } from '../src/server/ledgerEngine.ts';
import {
  buildMandateCollectionCloudEvent,
  canAttemptMandateDebit,
  createDueAndNotifyMandate,
  MandateStateTransitionError,
  transitionMandateCollection,
} from '../src/server/mandateEngine.ts';
import { loadDefaultPolicyYaml, parsePolicyYaml, PolicySchemaError } from '../src/server/policyEngine.ts';
import { MockMandateCollectionPort, validateCloudEventAgainstSchema } from '../src/server/ports/index.ts';
import { AdaptiveCreditStore } from '../src/server/store.ts';
import type { CollectionConfig, LedgerEntry, LineStatus, MandateCollectionRecord } from '../src/shared/types.ts';

async function withServer(app: ReturnType<typeof createApp>, fn: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function loginStaff(baseUrl: string, actorId: string, mockSsoId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/v1/auth/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor_id: actorId, mock_sso_id: mockSsoId }),
  });
  const body = (await res.json()) as any;
  assert.equal(res.status, 200);
  return body.token;
}

async function main() {
  const rawYaml = loadDefaultPolicyYaml();
  const defaultPolicy = parsePolicyYaml(rawYaml);

  // -------------------------------------------------------------------------
  // 1. Policy v4 parsing
  // -------------------------------------------------------------------------
  assert.equal(defaultPolicy.schema_version, 4, 'Default policy schema_version must be 4');
  assert.equal(
    defaultPolicy.collection_mode,
    'settle_then_sweep',
    'Default collection_mode must be settle_then_sweep'
  );
  assert.equal(defaultPolicy.collection.notification_lag_hours, 24);
  assert.equal(defaultPolicy.collection.max_debit_per_attempt_paise, 1_500_000);
  assert.equal(defaultPolicy.collection.max_debits_per_day, 1);

  const deductYaml = rawYaml.replace('collection_mode: settle_then_sweep', 'collection_mode: deduct_at_source');
  const deductPolicy = parsePolicyYaml(deductYaml);
  assert.equal(deductPolicy.collection_mode, 'deduct_at_source');

  const invalidModeYaml = rawYaml.replace('collection_mode: settle_then_sweep', 'collection_mode: magic_debit');
  assert.throws(
    () => parsePolicyYaml(invalidModeYaml),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'Invalid collection_mode must be rejected'
  );

  const legacyFieldYaml = rawYaml + '\n  mandate_recovery_rate_on_leakage: 0.5\n';
  assert.throws(
    () => parsePolicyYaml(legacyFieldYaml),
    (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
    'mandate_recovery_rate_on_leakage must be rejected on v3 policy'
  );

  // -------------------------------------------------------------------------
  // 2. Lifecycle unit tests & Guard tests
  // -------------------------------------------------------------------------
  const colCfg: CollectionConfig = defaultPolicy.collection;
  const t0Iso = '2026-12-20T04:00:00.000Z'; // 09:30 IST
  const tLagOkIso = '2026-12-21T04:00:00.000Z'; // +24h
  const tPreLagIso = '2026-12-21T03:59:59.999Z'; // 1ms before +24h

  // 2a. Happy lifecycle: due_computed -> notified -> debit_attempted -> collected
  {
    const rec0 = createDueAndNotifyMandate({
      id: 'mndc_1',
      runKey: 'line_1:2026-12-20',
      lineId: 'line_1',
      merchantId: 'm_ramesh',
      lenderId: defaultPolicy.lender_id,
      mandateId: 'mnd_m_ramesh',
      dueDate: '2026-12-20',
      amountPaise: 500_000,
      nowIso: t0Iso,
      collectionConfig: colCfg,
      skipNotice: true,
    });
    assert.equal(rec0.status, 'due_computed');
    const rec1 = transitionMandateCollection(rec0, { type: 'NOTIFY', nowIso: t0Iso }, colCfg);
    assert.equal(rec1.status, 'notified');
    assert.equal(rec1.notified_at_iso, t0Iso);

    const rec2 = transitionMandateCollection(
      rec1,
      { type: 'ATTEMPT_DEBIT', nowIso: tLagOkIso, debitsAttemptedToday: 0 },
      colCfg
    );
    assert.equal(rec2.status, 'debit_attempted');
    assert.equal(rec2.attempt_count, 1);

    const rec3 = transitionMandateCollection(
      rec2,
      { type: 'COLLECT_SUCCESS', nowIso: tLagOkIso, valueDate: '2026-12-21', utrMock: 'MOCK_UTR_1' },
      colCfg
    );
    assert.equal(rec3.status, 'collected');
    assert.equal(rec3.utr_mock, 'MOCK_UTR_1');
  }

  // 2b. Failed -> retried -> debit_attempted -> collected
  {
    const rec1 = createDueAndNotifyMandate({
      id: 'mndc_2',
      runKey: 'line_1:2026-12-20',
      lineId: 'line_1',
      merchantId: 'm_ramesh',
      lenderId: defaultPolicy.lender_id,
      mandateId: 'mnd_m_ramesh',
      dueDate: '2026-12-20',
      amountPaise: 500_000,
      nowIso: t0Iso,
      collectionConfig: colCfg,
    });
    const rec2 = transitionMandateCollection(rec1, { type: 'ATTEMPT_DEBIT', nowIso: tLagOkIso }, colCfg);
    const rec3 = transitionMandateCollection(
      rec2,
      { type: 'COLLECT_FAILED', nowIso: tLagOkIso, failureReason: 'insufficient_funds' },
      colCfg
    );
    assert.equal(rec3.status, 'failed');
    assert.equal(rec3.failure_reason, 'insufficient_funds');

    const tRetryIso = '2026-12-22T04:00:00.000Z';
    const rec4 = transitionMandateCollection(rec3, { type: 'RETRY', nowIso: tRetryIso }, colCfg);
    assert.equal(rec4.status, 'retried');

    const rec5 = transitionMandateCollection(rec4, { type: 'ATTEMPT_DEBIT', nowIso: tRetryIso }, colCfg);
    assert.equal(rec5.status, 'debit_attempted');
    assert.equal(rec5.attempt_count, 2);

    const rec6 = transitionMandateCollection(
      rec5,
      { type: 'COLLECT_SUCCESS', nowIso: tRetryIso, valueDate: '2026-12-22', utrMock: 'MOCK_UTR_2' },
      colCfg
    );
    assert.equal(rec6.status, 'collected');
  }

  // 2c. Terminal non-retryable failures & retry exhaustion
  {
    for (const termReason of ['mandate_revoked', 'account_frozen'] as const) {
      const rec1 = createDueAndNotifyMandate({
        id: `mndc_term_${termReason}`,
        runKey: 'line_1:2026-12-20',
        lineId: 'line_1',
        merchantId: 'm_ramesh',
        lenderId: defaultPolicy.lender_id,
        mandateId: 'mnd_m_ramesh',
        dueDate: '2026-12-20',
        amountPaise: 300_000,
        nowIso: t0Iso,
        collectionConfig: colCfg,
      });
      const rec2 = transitionMandateCollection(rec1, { type: 'ATTEMPT_DEBIT', nowIso: tLagOkIso }, colCfg);
      const rec3 = transitionMandateCollection(
        rec2,
        { type: 'COLLECT_FAILED', nowIso: tLagOkIso, failureReason: termReason },
        colCfg
      );
      assert.throws(
        () => transitionMandateCollection(rec3, { type: 'RETRY', nowIso: '2026-12-22T04:00:00.000Z' }, colCfg),
        (err: unknown) => err instanceof MandateStateTransitionError,
        `Terminal failure ${termReason} must not allow RETRY`
      );
    }

    // Retry exhaustion (max_retries = 2 -> initial attempt 1 + retry 2 + retry 3 = 3 attempts, 4th retry blocked)
    let r = createDueAndNotifyMandate({
      id: 'mndc_exhaust',
      runKey: 'line_1:2026-12-20',
      lineId: 'line_1',
      merchantId: 'm_ramesh',
      lenderId: defaultPolicy.lender_id,
      mandateId: 'mnd_m_ramesh',
      dueDate: '2026-12-20',
      amountPaise: 300_000,
      nowIso: t0Iso,
      collectionConfig: colCfg,
    });
    let tMs = Date.parse(tLagOkIso);
    for (let i = 0; i <= colCfg.max_retries; i++) {
      r = transitionMandateCollection(r, { type: 'ATTEMPT_DEBIT', nowIso: new Date(tMs).toISOString() }, colCfg);
      r = transitionMandateCollection(
        r,
        { type: 'COLLECT_FAILED', nowIso: new Date(tMs).toISOString(), failureReason: 'bank_timeout' },
        colCfg
      );
      tMs += colCfg.retry_backoff_hours * 3_600_000;
      if (i < colCfg.max_retries) {
        r = transitionMandateCollection(r, { type: 'RETRY', nowIso: new Date(tMs).toISOString() }, colCfg);
      }
    }
    assert.throws(
      () => transitionMandateCollection(r, { type: 'RETRY', nowIso: new Date(tMs).toISOString() }, colCfg),
      (err: unknown) => err instanceof MandateStateTransitionError,
      'Retry beyond max_retries must throw MandateStateTransitionError'
    );
  }

  // 2d. Guard tests
  {
    const rec = createDueAndNotifyMandate({
      id: 'mndc_guard',
      runKey: 'line_1:2026-12-20',
      lineId: 'line_1',
      merchantId: 'm_ramesh',
      lenderId: defaultPolicy.lender_id,
      mandateId: 'mnd_m_ramesh',
      dueDate: '2026-12-20',
      amountPaise: 500_000,
      nowIso: t0Iso,
      collectionConfig: colCfg,
    });

    assert.throws(
      () => transitionMandateCollection(rec, { type: 'ATTEMPT_DEBIT', nowIso: tPreLagIso }, colCfg),
      (err: unknown) => err instanceof MandateStateTransitionError && err.code === 'DEBIT_BEFORE_NOTIFICATION_LAG',
      'Debit 1ms before lag must throw DEBIT_BEFORE_NOTIFICATION_LAG'
    );

    const guardRes = canAttemptMandateDebit({
      record: rec,
      nowMs: Date.parse(tPreLagIso),
      collectionConfig: colCfg,
      debitsAttemptedToday: 0,
    });
    assert.equal(guardRes.allowed, false);
    assert.equal(guardRes.code, 'DEBIT_BEFORE_NOTIFICATION_LAG');

    const overCapRec: MandateCollectionRecord = {
      ...rec,
      amount_paise: colCfg.max_debit_per_attempt_paise + 1,
    };
    assert.throws(
      () => transitionMandateCollection(overCapRec, { type: 'ATTEMPT_DEBIT', nowIso: tLagOkIso }, colCfg),
      (err: unknown) => err instanceof MandateStateTransitionError && err.code === 'DEBIT_CAP_EXCEEDED',
      'Debit > max_debit_per_attempt_paise must throw DEBIT_CAP_EXCEEDED'
    );

    assert.throws(
      () =>
        transitionMandateCollection(
          rec,
          { type: 'ATTEMPT_DEBIT', nowIso: tLagOkIso, debitsAttemptedToday: colCfg.max_debits_per_day },
          colCfg
        ),
      (err: unknown) => err instanceof MandateStateTransitionError && err.code === 'DAILY_DEBIT_LIMIT_REACHED',
      '2nd debit on same merchant local day must throw DAILY_DEBIT_LIMIT_REACHED'
    );

    const attempted = transitionMandateCollection(rec, { type: 'ATTEMPT_DEBIT', nowIso: tLagOkIso }, colCfg);
    assert.throws(
      () => transitionMandateCollection(attempted, { type: 'COLLECT_FAILED', nowIso: tLagOkIso, failureReason: '' as any }, colCfg),
      (err: unknown) => err instanceof MandateStateTransitionError,
      'Missing failure_reason must throw'
    );
  }

  // -------------------------------------------------------------------------
  // 3. Store integration tests (isolated :memory: / tmpdir, close() in finally)
  // -------------------------------------------------------------------------
  {
    const s = new AdaptiveCreditStore(false, ':memory:');
    try {
      const mId = 'm_ramesh';
      const line = s.lines.get(mId)!;
      // Sweep m_ramesh's seeded day-0 notice on 2026-12-21T15:35Z before testing 2026-12-21 -> 2026-12-22
      s.processMandateCollections({ nowIso: '2026-12-21T15:35:00.000Z', merchantId: mId });
      const runDate = '2026-12-21';
      s.clock = new SystemClock(new Date('2026-12-21T15:30:00Z')); // 21:00 IST

      const balBefore = line.outstanding_principal + line.accrued_interest;
      const repCountBefore = s.ledger.all().filter((e) => e.type === 'repayment').length;

      // 3a. Day t run writes interest only (no repayment ledger row)
      const run = s.applyDailyRepaymentForDate(mId, runDate, 600_000);
      assert.ok(run, 'RepaymentRun must be created');
      assert.equal(run.state, 'planned', 'Day t run under settle_then_sweep must be planned');
      assert.equal(run.collected, 0, 'Day t collected must be 0 under settle_then_sweep');
      const repCountAfterDayT = s.ledger.all().filter((e) => e.type === 'repayment').length;
      assert.equal(repCountAfterDayT, repCountBefore, 'Day t run must write interest only, no repayment row');
      assert.ok(
        line.outstanding_principal + line.accrued_interest >= balBefore,
        'Balance after interest-only accrual must not decrease'
      );

      const notice = s.mandateCollections.find((c) => c.run_key === `${line.id}:${runDate}`);
      assert.ok(notice, 'MandateCollectionRecord must be created for day t');
      assert.equal(notice.status, 'notified');

      // 3b. Idempotent re-run of applyDailyRepaymentForDate when state === 'planned'
      const ledLenBeforeReRun = s.ledger.all().length;
      const colLenBeforeReRun = s.mandateCollections.length;
      s.applyDailyRepaymentForDate(mId, runDate, 600_000);
      assert.equal(s.ledger.all().length, ledLenBeforeReRun, 'Re-running planned day must not duplicate ledger rows');
      assert.equal(s.mandateCollections.length, colLenBeforeReRun, 'Re-running planned day must not duplicate notices');

      // 3c. Sweep before lag does not collect
      const preLagRes = s.processMandateCollections({ nowIso: '2026-12-22T15:29:59.000Z', merchantId: mId });
      assert.equal(preLagRes.collected, 0, 'Must not collect before 24h lag');

      // 3d. Sweep after 24h posts 1 repayment row & reduces balance
      const balBeforeSweep = line.outstanding_principal + line.accrued_interest;
      const sweepRes = s.processMandateCollections({ nowIso: '2026-12-22T15:35:00.000Z', merchantId: mId });
      assert.equal(sweepRes.collected, 1);
      assert.equal(s.ledger.all().filter((e) => e.type === 'repayment').length, repCountBefore + 1);
      assert.equal(
        line.outstanding_principal + line.accrued_interest,
        balBeforeSweep - notice.amount_paise
      );
      assert.equal(s.reconcileLedgerBalances().matched, true);

      // Idempotent re-run of processMandateCollections
      const sweepAgain = s.processMandateCollections({ nowIso: '2026-12-22T15:36:00.000Z', merchantId: mId });
      assert.equal(sweepAgain.collected, 0);
      assert.equal(s.ledger.all().filter((e) => e.type === 'repayment').length, repCountBefore + 1);

      // 3e. Failed sweep books arrears once (retry failing again does not double arrears)
      const failDate = '2026-12-23';
      s.clock = new SystemClock(new Date('2026-12-23T15:30:00Z'));
      s.applyDailyRepaymentForDate(mId, failDate, 500_000);
      const failNotice = s.mandateCollections.find((c) => c.run_key === `${line.id}:${failDate}`)!;
      const arrearsBeforeFail = line.arrears;
      const fail1 = s.processMandateCollections({
        nowIso: '2026-12-24T15:35:00.000Z',
        merchantId: mId,
        simulateFailureForMerchant: () => 'insufficient_funds',
      });
      assert.equal(fail1.failed, 1);
      assert.equal(line.arrears, arrearsBeforeFail + failNotice.amount_paise);

      // Retry fails again -> must NOT double arrears!
      const fail2 = s.processMandateCollections({
        nowIso: '2026-12-25T15:40:00.000Z',
        merchantId: mId,
        simulateFailureForMerchant: () => 'insufficient_funds',
      });
      assert.equal(fail2.failed, 1);
      assert.equal(
        line.arrears,
        arrearsBeforeFail + failNotice.amount_paise,
        'Retry failing again must NOT double-book arrears'
      );

      // Retry succeeds -> clears booked arrears
      const recov = s.processMandateCollections({ nowIso: '2026-12-26T15:45:00.000Z', merchantId: mId });
      assert.equal(recov.collected, 1);
      assert.equal(line.arrears, arrearsBeforeFail);
      assert.equal(s.reconcileLedgerBalances().matched, true);

      // 3f. Holiday skips debit without arrears
      const holDate = '2026-12-27';
      s.clock = new SystemClock(new Date('2026-12-27T15:30:00Z'));
      s.applyDailyRepaymentForDate(mId, holDate, 400_000);
      const arrBeforeHol = line.arrears;
      line.status = 'holiday';
      const holSweep = s.processMandateCollections({ nowIso: '2026-12-28T15:35:00.000Z', merchantId: mId });
      assert.equal(holSweep.collected, 0);
      assert.equal(holSweep.failed, 0);
      assert.equal(line.arrears, arrBeforeHol, 'Holiday must skip debit without booking arrears');
      line.status = 'active';

      // 3g. Early repayment clearing balance cancels pending notice ('balance_cleared') without fake failure
      const earlyDate = '2026-12-29';
      s.clock = new SystemClock(new Date('2026-12-29T15:30:00Z'));
      s.applyDailyRepaymentForDate(mId, earlyDate, 400_000);
      const pendingNotice = s.mandateCollections.find((c) => c.run_key === `${line.id}:${earlyDate}`)!;
      assert.equal(pendingNotice.status, 'notified');
      const totalBal = line.outstanding_principal + line.accrued_interest;
      line.outstanding_principal = 0;
      line.accrued_interest = 0;
      line.arrears = 0;
      s.appendLedgerUnique({
        line_id: line.id,
        merchant_id: mId,
        draw_id: null,
        type: 'early_repayment',
        amount: totalBal,
        principal_component: totalBal,
        interest_component: 0,
        balance_after: 0,
        value_date: earlyDate,
        ref: 'EARLY_CLR_1',
        flow_rail: 'borrower_to_lender_direct',
        created_at: '2026-12-29T16:00:00Z',
      });
      const clrSweep = s.processMandateCollections({ nowIso: '2026-12-30T15:35:00.000Z', merchantId: mId });
      const pendingNoticeAfter = s.mandateCollections.find((c) => c.id === pendingNotice.id)!;
      assert.equal(clrSweep.failed, 0);
      assert.equal(pendingNoticeAfter.status, 'cancelled');
      assert.equal(pendingNoticeAfter.cancelled_reason, 'balance_cleared');
    } finally {
      s.close();
    }
  }

  // 3h. allowRestate: true cancels pending notice OR reverses settled collection by ref MND_${collection_id} even when value_date is t+1
  {
    const s = new AdaptiveCreditStore(false, ':memory:');
    try {
      const mId = 'm_ramesh';
      const line = s.lines.get(mId)!;
      s.processMandateCollections({ nowIso: '2026-12-21T15:35:00.000Z', merchantId: mId });
      const dayT = '2026-12-21';
      s.clock = new SystemClock(new Date('2026-12-21T15:30:00Z'));
      s.applyDailyRepaymentForDate(mId, dayT, 600_000);
      const col = s.mandateCollections.find((c) => c.run_key === `${line.id}:${dayT}`)!;
      s.processMandateCollections({ nowIso: '2026-12-22T15:35:00.000Z', merchantId: mId }); // value_date is 2026-12-22 (t+1)!
      const colAfter = s.mandateCollections.find((c) => c.id === col.id)!;
      assert.equal(colAfter.status, 'collected');
      assert.equal(colAfter.value_date, '2026-12-22');

      const balBeforeRestate = line.outstanding_principal + line.accrued_interest;
      s.applyDailyRepaymentForDate(mId, dayT, 100_000, { allowRestate: true });
      const revEntry = s.ledger
        .all()
        .find((e) => e.ref.includes(`MND_${col.id}`) && e.type !== 'repayment');
      assert.ok(revEntry, 'Restating a settled t+1 sweep must append reversal referencing MND_<collection_id>');
      assert.equal(s.reconcileLedgerBalances().matched, true);
      assert.ok(
        line.outstanding_principal + line.accrued_interest > balBeforeRestate - colAfter.amount_paise,
        'Restatement must reverse the t+1 settled sweep amount before recomputing'
      );
    } finally {
      s.close();
    }
  }

  // -------------------------------------------------------------------------
  // 4. Adapter & Port tests (pre-lag and over-cap rejections)
  // -------------------------------------------------------------------------
  {
    const adapter = new MockDisbursalCollectAdapter();
    const preLagRes = adapter.collectToLender({
      merchant_id: 'm_ramesh',
      lender_id: defaultPolicy.lender_id,
      amount_paise: 100_000,
      source: 'mandate_sweep',
      ref: 'MND_TEST_1',
      earliest_debit_at_iso: '2026-12-22T10:00:00.000Z',
      attempted_at_iso: '2026-12-22T09:59:59.999Z',
      max_debit_paise: 1_500_000,
    });
    assert.equal(preLagRes.success, false);
    assert.ok(preLagRes.error?.includes('DEBIT_BEFORE_NOTIFICATION_LAG'));

    const overCapRes = adapter.collectToLender({
      merchant_id: 'm_ramesh',
      lender_id: defaultPolicy.lender_id,
      amount_paise: 1_600_000,
      source: 'mandate_sweep',
      ref: 'MND_TEST_2',
      max_debit_paise: 1_500_000,
    });
    assert.equal(overCapRes.success, false);
    assert.ok(overCapRes.error?.includes('DEBIT_CAP_EXCEEDED'));

    const clk = new SystemClock(new Date('2026-12-20T04:00:00Z'));
    const port = new MockMandateCollectionPort(clk, 24);
    const pdn = port.createPreDebitNotice({
      merchant_id: 'm_ramesh',
      lender_id: defaultPolicy.lender_id,
      mandate_id: 'mnd_m_ramesh',
      amount_paise: 250_000,
      scheduled_for_iso: '2026-12-21T04:00:00Z',
      idempotency_key: 'pdn_test_1',
    });
    assert.equal(pdn.status, 'notified');
    const portPreLag = port.collectToLender({
      merchant_id: 'm_ramesh',
      lender_id: defaultPolicy.lender_id,
      amount_paise: 250_000,
      source: 'mandate_sweep',
      ref: 'MND_PORT_1',
      earliest_debit_at_iso: pdn.earliest_debit_at_iso,
      attempted_at_iso: '2026-12-21T03:00:00Z',
      max_debit_paise: 1_500_000,
    });
    assert.equal(portPreLag.success, false);
  }

  // -------------------------------------------------------------------------
  // 5. API tests: GET /v1/merchants/:id/collections & POST /v1/internal/collections/run
  // -------------------------------------------------------------------------
  {
    const appDemo = createApp({ demoMode: true });
    await withServer(appDemo, async (baseUrl) => {
      const { store } = await import('../src/server/store.ts');
      const phone = store.merchantToPhone.get('m_ramesh')!;
      const ch = createOtpChallenge({ phone, merchant_id: 'm_ramesh', demoMode: true });
      const authRes = await fetch(`${baseUrl}/v1/auth/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, otp: ch.demo_otp, challenge_id: ch.challenge_id }),
      });
      const rameshToken = ((await authRes.json()) as any).token;

      const ownColRes = await fetch(`${baseUrl}/v1/merchants/m_ramesh/collections`, {
        headers: { Authorization: `Bearer ${rameshToken}` },
      });
      assert.equal(ownColRes.status, 200);
      const ownBody = (await ownColRes.json()) as any;
      assert.equal(ownBody.collection_mode, 'settle_then_sweep');
      assert.ok(Array.isArray(ownBody.collections));

      const crossRes = await fetch(`${baseUrl}/v1/merchants/m_meera/collections`, {
        headers: { Authorization: `Bearer ${rameshToken}` },
      });
      assert.equal(crossRes.status, 403, 'Cross-merchant access to /collections must return 403');

      const merchantRunRes = await fetch(`${baseUrl}/v1/internal/collections/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(merchantRunRes.status, 403, 'Merchant must not run internal collections');

      const opsToken = await loginStaff(baseUrl, 'ops_analyst_01', 'sso_ops_analyst_01');
      const opsRunRes = await fetch(`${baseUrl}/v1/internal/collections/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(opsRunRes.status, 200);
    });

    const appProd = createApp({ demoMode: false });
    await withServer(appProd, async (baseUrl) => {
      const opsToken = signSessionToken({ actor_id: 'ops_analyst_01', role: 'ops_analyst' });
      const res = await fetch(`${baseUrl}/v1/internal/collections/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 404, 'POST /v1/internal/collections/run must return 404 when DEMO_MODE=false');
    });
  }

  // -------------------------------------------------------------------------
  // 6. CloudEvent validation against mandate.collection.v1.schema.json
  // -------------------------------------------------------------------------
  {
    const schema = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), 'contracts', 'events', 'mandate.collection.v1.schema.json'),
        'utf-8'
      )
    );
    const rec = createDueAndNotifyMandate({
      id: 'mndc_evt_1',
      runKey: 'line_1:2026-12-20',
      lineId: 'line_1',
      merchantId: 'm_ramesh',
      lenderId: defaultPolicy.lender_id,
      mandateId: 'mnd_m_ramesh',
      dueDate: '2026-12-20',
      amountPaise: 420_000,
      nowIso: t0Iso,
      collectionConfig: colCfg,
    });
    const ev = buildMandateCollectionCloudEvent(rec, { timeIso: t0Iso });
    const check = validateCloudEventAgainstSchema(ev);
    assert.equal(check.ok, true, `CloudEvent failed validation: ${check.errors.join(', ')}`);
    for (const reqField of schema.required as string[]) {
      assert.ok(reqField in ev.data, `Event payload missing required field ${reqField}`);
    }
  }

  // -------------------------------------------------------------------------
  // 7. fast-check property tests (numRuns >= 200)
  // -------------------------------------------------------------------------
  {
    const s = new AdaptiveCreditStore(false, ':memory:');
    let runCounter = 0;
    const baseMerchant = s.merchants.get('m_ramesh')!;
    const baseLine = s.lines.get('m_ramesh')!;

    try {
      fc.assert(
        fc.property(
          fc.integer({ min: 200_000, max: 5_000_000 }),
          fc.array(
            fc.record({
              net: fc.integer({ min: 0, max: 3_000_000 }),
              isHoliday: fc.boolean(),
              failSweep: fc.boolean(),
              earlyPayFrac: fc.integer({ min: 0, max: 30 }),
            }),
            { minLength: 3, maxLength: 10 }
          ),
          (principalInit, daysSpec) => {
            runCounter += 1;
            const mId = `m_prop_${runCounter}`;
            const lineId = `line_prop_${runCounter}`;
            const drawId = `drw_prop_${runCounter}`;
            const baseDate = new Date('2026-12-22T15:30:00Z');
            const attemptsPerLocalDay = new Map<string, number>();
            let trackedSalesShortfallArrears = 0;

            s.merchants.set(mId, { ...baseMerchant, id: mId, merchant_ref: `MRC-P-${runCounter}` });
            const line = {
              ...baseLine,
              id: lineId,
              merchant_id: mId,
              limit: Math.max(baseLine.limit, principalInit),
              available: Math.max(0, Math.max(baseLine.limit, principalInit) - principalInit),
              outstanding_principal: principalInit,
              accrued_interest: 0,
              arrears: 0,
              status: 'active' as LineStatus,
            };
            s.lines.set(mId, line);
            s.draws.push({
              id: drawId,
              line_id: lineId,
              merchant_id: mId,
              amount: principalInit,
              outstanding_principal: principalInit,
              accrued_interest: 0,
              kfs_id: `kfs_${runCounter}`,
              consent_id: `cns_${runCounter}`,
              apr: line.apr,
              drawn_at: '2026-12-21T10:00:00Z',
              due_by: '2027-04-20',
              cooling_off_until: '2026-12-24T10:00:00Z',
              destination_account_masked: baseMerchant.own_bank_account_masked,
              status: 'active',
            });
            s.consents.push({
              id: `cns_ad_${runCounter}`,
              merchant_id: mId,
              type: 'auto_deduct',
              text_version: 'v1.0',
              language: 'en',
              granted_at: '2026-12-21T10:00:00Z',
              revoked_at: null,
              channel: 'merchant_pwa',
            });
            s.appendLedgerUnique({
              line_id: lineId,
              merchant_id: mId,
              draw_id: drawId,
              type: 'disburse',
              amount: principalInit,
              principal_component: principalInit,
              interest_component: 0,
              balance_after: principalInit,
              value_date: '2026-12-21',
              ref: `PROP_DISB_${runCounter}`,
              flow_rail: 'lender_to_borrower_direct',
              created_at: '2026-12-21T10:00:00Z',
            });

            for (let d = 0; d < daysSpec.length; d++) {
              const spec = daysSpec[d];
              const nowDt = new Date(baseDate.getTime() + d * 86400_000);
              const nowIso = nowDt.toISOString();
              const localDate = isoDateInTimeZone(nowIso, 'Asia/Kolkata');
              s.clock = new SystemClock(nowDt);

              line.status = spec.isHoliday ? 'holiday' : 'active';
              const run = s.applyDailyRepaymentForDate(mId, localDate, spec.net);
              if (run) {
                trackedSalesShortfallArrears += run.shortfall_to_arrears;
              }

              if (spec.earlyPayFrac > 0 && line.outstanding_principal + line.accrued_interest > 0) {
                const totalBal = line.outstanding_principal + line.accrued_interest;
                const payAmt =
                  spec.earlyPayFrac >= 25
                    ? totalBal
                    : Math.min(totalBal, Math.max(100, Math.round((totalBal * spec.earlyPayFrac) / 100)));
                const earlyRes = s.applyEarlyRepayment({
                  merchantId: mId,
                  amountPaise: payAmt,
                  valueDate: localDate,
                  ref: `PROP_EARLY_${runCounter}_${d}`,
                  nowIso,
                });
                trackedSalesShortfallArrears = Math.max(
                  0,
                  trackedSalesShortfallArrears - earlyRes.arrearsClearedFromSales
                );
              }

              const beforeSweepEntries = s.ledger.all().length;
              const beforeSweepBal = line.outstanding_principal + line.accrued_interest;

              const sweepSummary = s.processMandateCollections({
                nowIso,
                merchantId: mId,
                simulateFailureForMerchant: spec.failSweep ? () => 'bank_timeout' : undefined,
              });
              assert.ok(sweepSummary.attempted >= 0);

              // Property 4: Idempotent re-run produces zero duplicate ledger rows, zero balance delta, zero arrears delta
              const afterFirstSweepEntries = s.ledger.all().length;
              const afterFirstSweepBal = line.outstanding_principal + line.accrued_interest;
              const afterFirstSweepArrears = line.arrears;
              const rerun = s.processMandateCollections({
                nowIso,
                merchantId: mId,
                simulateFailureForMerchant: spec.failSweep ? () => 'bank_timeout' : undefined,
              });
              assert.equal(rerun.collected, 0);
              assert.equal(rerun.failed, 0);
              assert.equal(s.ledger.all().length, afterFirstSweepEntries);
              assert.equal(s.ledger.all().length, beforeSweepEntries + sweepSummary.collected);
              assert.equal(line.outstanding_principal + line.accrued_interest, afterFirstSweepBal);
              assert.equal(line.arrears, afterFirstSweepArrears);
              assert.equal(
                afterFirstSweepBal,
                beforeSweepBal -
                  s.mandateCollections
                    .filter((c) => c.merchant_id === mId && c.settled_at_iso === nowIso && c.status === 'collected')
                    .reduce((a, c) => a + c.amount_paise, 0)
              );

              // Property 1: Lag, Cap, and Daily Limit checks on all collections
              const mCols = s.mandateCollections.filter((x) => x.merchant_id === mId);
              for (const c of mCols) {
                if (c.debit_attempted_at_iso) {
                  assert.ok(c.notified_at_iso, 'Attempted debit must have notified_at_iso');
                  assert.ok(
                    Date.parse(c.debit_attempted_at_iso) >=
                      Date.parse(c.notified_at_iso) + defaultPolicy.collection.notification_lag_hours * 3_600_000,
                    'Debit attempted before notification + lag!'
                  );
                  assert.ok(
                    c.amount_paise <= defaultPolicy.collection.max_debit_per_attempt_paise,
                    'Collection amount exceeds max_debit_per_attempt_paise'
                  );
                }
                if (c.debit_attempted_at_iso === nowIso) {
                  const key = `${c.merchant_id}:${localDate}`;
                  attemptsPerLocalDay.set(key, (attemptsPerLocalDay.get(key) ?? 0) + 1);
                  assert.ok(
                    (attemptsPerLocalDay.get(key) ?? 0) <= defaultPolicy.collection.max_debits_per_day,
                    'Exceeded max_debits_per_day'
                  );
                }
              }

              // Property 2: Ledger sum equals line balance
              const lineLedger = s.ledger.all().filter((e) => e.line_id === line.id) as LedgerEntry[];
              assert.equal(
                computeBalanceFromLedger(lineLedger),
                line.outstanding_principal + line.accrued_interest,
                'Ledger sum must equal line principal + accrued interest'
              );

              // Property 3: Exact arrears state invariant
              const unsettledBookedSweepArrears = mCols
                .filter((c) => c.arrears_booked && c.status !== 'collected' && c.status !== 'cancelled')
                .reduce((acc, c) => acc + c.arrears_amount_paise, 0);
              assert.equal(
                line.arrears,
                trackedSalesShortfallArrears + unsettledBookedSweepArrears,
                'Arrears must equal sales_shortfall_arrears + sum(unsettled_failed_amount_booked_once)'
              );
            }
          }
        ),
        { numRuns: 200 }
      );
    } finally {
      s.close();
    }
  }

  console.log('wp19.sweep.test.ts PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
