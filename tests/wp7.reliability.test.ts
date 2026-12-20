import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { MockDisbursalCollectAdapter } from '../src/server/adapters.ts';
import { createApp } from '../src/server/app.ts';
import { createOtpChallenge, verifyOtpChallenge } from '../src/server/auth.ts';
import { computeLimitFormula } from '../src/server/policyEngine.ts';
import { AdaptiveCreditStore, isoDateOffset, newId, newTraceId, store } from '../src/server/store.ts';
import { renderKfsBody } from '../src/shared/i18n.ts';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  const app = createApp({ demoMode: true });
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

async function loginMerchant(baseUrl: string, merchantId: string): Promise<string> {
  const phone = store.merchantToPhone.get(merchantId)!;
  const ch = createOtpChallenge({ phone, merchant_id: merchantId, demoMode: true });
  const res = await fetch(`${baseUrl}/v1/auth/otp/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, otp: ch.demo_otp, challenge_id: ch.challenge_id }),
  });
  const body = (await res.json()) as any;
  assert.equal(res.status, 200);
  return body.token;
}

async function main() {
  // 1. SQLite persistence + schema migrations + atomic reload without JSON snapshots
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wp7-'));
  const dbPath = path.join(tmpDir, 'test.db');
  let s1: AdaptiveCreditStore | undefined;
  let s2: AdaptiveCreditStore | undefined;
  try {
    s1 = new AdaptiveCreditStore(true, dbPath);
    assert.ok(fs.existsSync(dbPath), 'SQLite database file must be created');
    assert.ok(s1.sqlite.getSchemaVersionCount() >= 1, 'schema_migrations must record applied migrations');
    assert.equal(s1.sqlite.ping(), true);

    const rameshLine1 = s1.lines.get('m_ramesh')!;
    const beforeMerchants = s1.merchants.size;
    s1.saveSnapshot();
    s1.close();

    s2 = new AdaptiveCreditStore(true, dbPath);
    assert.equal(s2.merchants.size, beforeMerchants, 'Reloaded SQLite store must preserve merchants');
    assert.equal(s2.lines.get('m_ramesh')?.id, rameshLine1.id, 'Reloaded SQLite store must preserve credit lines');
    assert.equal(s2.reconcileLedgerBalances().matched, true, 'Reloaded SQLite balances must reconcile against ledger_entries');
  } finally {
    s2?.close();
    s1?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Adapter failure modes (timeout, duplicate_callback, partial_success) & outbox retry
  const adapter = new MockDisbursalCollectAdapter();
  const m = store.merchants.get('m_ramesh')!;
  const line = store.lines.get('m_ramesh')!;

  const timeoutRes = adapter.disburseToBorrower({
    merchant_id: m.id,
    lender_id: line.lender_id,
    amount_paise: 100000,
    borrower_account_masked: m.own_bank_account_masked,
    payee_account_masked: m.own_bank_account_masked,
    ref: 'OUTBOX_TIMEOUT_1',
    idempotency_key: 'outbox_timeout_key_1',
    failure_mode: 'timeout',
  });
  assert.equal(timeoutRes.success, false);
  assert.equal(timeoutRes.outbox_status, 'pending');

  const nowIso = store.clock.now().toISOString();
  store.sqlite.enqueueOutbox({
    id: newId('out'),
    kind: 'disburse',
    entity_id: m.id,
    idempotency_key: 'outbox_timeout_key_1',
    payload_json: {
      merchant_id: m.id,
      lender_id: line.lender_id,
      amount_paise: 100000,
      borrower_account_masked: m.own_bank_account_masked,
      payee_account_masked: m.own_bank_account_masked,
    },
    status: 'pending',
    attempts: 1,
    next_retry_at: nowIso,
    last_error: timeoutRes.error ?? 'timeout',
    external_ref: null,
    created_at: nowIso,
    updated_at: nowIso,
  });

  const retrySummary = store.processOutboxRetries(adapter, nowIso);
  assert.ok(retrySummary.retried >= 1 && retrySummary.settled >= 1, 'Pending outbox item must settle on retry');

  const firstPartial = adapter.disburseToBorrower({
    merchant_id: m.id,
    lender_id: line.lender_id,
    amount_paise: 100000,
    borrower_account_masked: m.own_bank_account_masked,
    payee_account_masked: m.own_bank_account_masked,
    ref: 'PARTIAL_DUP_1',
    idempotency_key: 'partial_dup_key_1',
    failure_mode: 'partial_success',
  });
  assert.equal(firstPartial.partial_success, true);
  const dupRes = adapter.disburseToBorrower({
    merchant_id: m.id,
    lender_id: line.lender_id,
    amount_paise: 100000,
    borrower_account_masked: m.own_bank_account_masked,
    payee_account_masked: m.own_bank_account_masked,
    ref: 'PARTIAL_DUP_1',
    idempotency_key: 'partial_dup_key_1',
    failure_mode: 'duplicate_callback',
  });
  assert.equal(dupRes.deduplicated, true);
  assert.equal(dupRes.utr_mock, firstPartial.utr_mock, 'Duplicate callback must return original UTR without double disbursing');

  // 3. Compensating reversal when ledger write fails after disbursal settlement
  const prevPrincipal = line.outstanding_principal;
  const prevDrawsCount = store.draws.length;
  const dummyKfs = {
    id: newId('kfs'),
    draw_id: null,
    merchant_id: m.id,
    lender_id: line.lender_id,
    lender_name: store.activePolicy.lender_name,
    language: 'en' as const,
    amount: 200000,
    apr_percent: Number((line.apr * 100).toFixed(1)),
    expected_daily_due: { busy_day: 6000, average_day: 5000, slow_day: 3000 },
    estimated_days_to_clear: { fast: 30, average: 40, slow: 60 },
    total_cost_scenarios_json: { fast: 205000, average: 210000, slow: 218000 },
    cooling_off_hours: 72,
    grievance_officer: store.activePolicy.grievance_officer,
    body: 'test',
    body_hash: 'abcd1234',
    scrolled_to_end: true,
    version: 'kfs_v1',
    expires_at: new Date(Date.now() + 86400_000).toISOString(),
    created_at: nowIso,
  };
  const compRes = store.commitDrawAfterDisbursal({
    merchantId: m.id,
    line,
    kfs: dummyKfs,
    consentId: 'cns_test',
    amount: 200000,
    utrMock: firstPartial.utr_mock,
    borrowerAccountMasked: m.own_bank_account_masked,
    dueBy: isoDateOffset(-120, store.clock),
    coolingUntil: nowIso,
    nowIso,
    valueDate: isoDateOffset(0, store.clock),
    traceId: newTraceId(),
    actorId: m.id,
    adapter,
    simulateLedgerFailure: true,
  });
  assert.equal(compRes.committed, false, 'Simulated ledger failure must abort commit');
  assert.equal(line.outstanding_principal, prevPrincipal, 'Line balance must roll back completely on ledger failure');
  assert.equal(store.draws.length, prevDrawsCount, 'Draw row must roll back completely on ledger failure');
  assert.equal(dummyKfs.draw_id, null, 'KFS draw_id must roll back');
  const compOutbox = store.sqlite.listOutbox().filter((o) => o.kind === 'compensating_reversal');
  assert.ok(compOutbox.length >= 1, 'Compensating reversal must be recorded in adapter_outbox');
  assert.ok(
    store.auditLog.all().some((a) => a.action === 'draw.compensating_reversal'),
    'Compensating reversal must be logged in audit_log'
  );

  // 4. Ledger reconciliation & late chargeback restatement (append-only, never overwrite)
  const recon1 = store.reconcileLedgerBalances();
  assert.equal(recon1.matched, true, 'All lines must reconcile against ledger_entries');

  const rameshSetts = store.settlements.get('m_ramesh') ?? [];
  const latestSett = rameshSetts[rameshSetts.length - 1];
  const beforeEntries = store.ledger.all().length;
  const chgbkRes = store.processLateChargeback({
    merchantId: 'm_ramesh',
    date: latestSett.date,
    chargebackPaise: 50000,
  });
  assert.ok(store.ledger.all().length >= beforeEntries, 'Late chargeback must append restatement entries without deleting');
  assert.equal(store.reconcileLedgerBalances().matched, true, 'Balances must reconcile after late chargeback restatement');
  assert.ok(chgbkRes.newNetSettlement <= latestSett.net_settlement);

  // 5. Overdue draw maturity (due_by passed with remaining balance) -> StressEvent + Restructure Case
  const overdueDrawId = newId('drw_overdue');
  store.draws.push({
    id: overdueDrawId,
    line_id: line.id,
    merchant_id: 'm_meera',
    amount: 100000,
    outstanding_principal: 50000,
    accrued_interest: 500,
    kfs_id: 'kfs_test',
    consent_id: 'cns_test',
    apr: 0.22,
    drawn_at: isoDateOffset(130, store.clock) + 'T10:00:00Z',
    due_by: isoDateOffset(5, store.clock), // already 5 days overdue!
    cooling_off_until: isoDateOffset(127, store.clock) + 'T10:00:00Z',
    destination_account_masked: 'XXXX9999',
    status: 'active',
  });
  store.runDailyMaintenanceJobs(isoDateOffset(0, store.clock));
  assert.ok(
    store.stressEvents.some((s) => s.merchant_id === 'm_meera' && s.state !== 'resolved'),
    'Overdue draw past due_by must create an open stress_event'
  );
  assert.ok(
    store.cases.some((c) => c.merchant_id === 'm_meera' && c.kind === 'restructure' && c.status === 'open'),
    'Overdue draw past due_by must create an open restructure case'
  );

  // 6. No limit cut during open stress event (over-indebtedness protection)
  const stressedFormula = computeLimitFormula({
    baselineDailyPaise: 50000,
    seasonFactorRaw: 0.8,
    band: 'B',
    tenureDays: 220,
    activeDays: 200,
    completedDrawCycles: 2,
    fraudScore: 5,
    policy: store.activePolicy,
    existingLine: line,
    hasOpenStress: true,
  });
  assert.ok(
    stressedFormula.finalLimit >= line.limit,
    `Limit (${stressedFormula.finalLimit}) must not drop below existing (${line.limit}) during open stress`
  );

  // 7. HTTP /healthz, /v1/metrics, X-Trace-Id header & Over-indebtedness velocity / DTI guardrails
  store.seedAll(20261214); // Clean seed for deterministic HTTP tests
  await withServer(async (baseUrl) => {
    const hz = await fetch(`${baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    assert.ok(hz.headers.get('x-trace-id'), 'Every response must carry X-Trace-Id header');
    const hzBody = (await hz.json()) as any;
    assert.equal(hzBody.status, 'ok');
    assert.equal(hzBody.sqlite, 'ok');
    assert.equal(hzBody.ledger_reconciled, true);
    assert.equal(hzBody.audit_chain_valid, true);

    const token = await loginMerchant(baseUrl, 'm_ramesh');
    // Grant auto_deduct consent
    const cRes = await fetch(`${baseUrl}/v1/consents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', type: 'auto_deduct', language: 'en', action: 'grant' }),
    });
    const cBody = (await cRes.json()) as any;
    assert.equal(cRes.status, 200);
    const consentId = cBody.consent.id;

    // Issue 3 small draws (max_draws_per_7d = 3), then 4th must fail with OVER_INDEBTEDNESS_DRAW_VELOCITY
    for (let i = 0; i < 3; i++) {
      const pv = await fetch(`${baseUrl}/v1/draws:preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ merchant_id: 'm_ramesh', amount: 100000 }),
      });
      const pvBody = (await pv.json()) as any;
      assert.equal(pv.status, 200);
      await fetch(`${baseUrl}/v1/kfs/${pvBody.kfs_id}/acknowledge-scroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ body_hash: pvBody.kfs.body_hash }),
      });
      const dr = await fetch(`${baseUrl}/v1/draws`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': `wp7_draw_${i}`,
        },
        body: JSON.stringify({ merchant_id: 'm_ramesh', amount: 100000, kfs_id: pvBody.kfs_id, consent_id: consentId }),
      });
      assert.equal(dr.status, 201, `Draw ${i + 1} should succeed`);
    }

    // 4th draw in 7d -> blocked by draw velocity
    const pv4 = await fetch(`${baseUrl}/v1/draws:preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', amount: 100000 }),
    });
    const pv4Body = (await pv4.json()) as any;
    await fetch(`${baseUrl}/v1/kfs/${pv4Body.kfs_id}/acknowledge-scroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ body_hash: pv4Body.kfs.body_hash }),
    });
    const dr4 = await fetch(`${baseUrl}/v1/draws`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': 'wp7_draw_4',
      },
      body: JSON.stringify({ merchant_id: 'm_ramesh', amount: 100000, kfs_id: pv4Body.kfs_id, consent_id: consentId }),
    });
    const dr4Body = (await dr4.json()) as any;
    assert.equal(dr4.status, 400);
    assert.ok(dr4Body.error.includes('OVER_INDEBTEDNESS_DRAW_VELOCITY'));

    // Also test metrics endpoint as lender
    const staffLogin = await fetch(`${baseUrl}/v1/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor_id: 'ops_analyst_01', mock_sso_id: 'sso_ops_analyst_01' }),
    });
    const staffBody = (await staffLogin.json()) as any;
    const metRes = await fetch(`${baseUrl}/v1/metrics`, {
      headers: { Authorization: `Bearer ${staffBody.token}` },
    });
    assert.equal(metRes.status, 200);
    const metBody = (await metRes.json()) as any;
    assert.equal(metBody.ledger.reconciled, true);
    assert.ok(metBody.http.requests_total >= 5);
  });

  // Reset demo cleanly at end so default DB is clean
  store.seedAll(20261214);
  console.log('wp7.reliability.test.ts PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
