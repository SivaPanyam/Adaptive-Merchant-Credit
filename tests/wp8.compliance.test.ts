import assert from 'node:assert/strict';
import http from 'node:http';
import { MockMessengerAdapter } from '../src/server/adapters.ts';
import { createApp } from '../src/server/app.ts';
import { createOtpChallenge } from '../src/server/auth.ts';
import { SystemClock } from '../src/server/clock.ts';
import { parsePolicyYaml } from '../src/server/policyEngine.ts';
import { isoDateOffset, store } from '../src/server/store.ts';
import { ConfirmDrawSchema } from '../src/server/validation.ts';
import { renderMessageTemplate } from '../src/shared/i18n.ts';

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
  store.seedAll(20261214);

  // 1. T-C4: ConfirmDrawSchema strictly forbids client payee_account_masked
  {
    const parsedWithPayee = ConfirmDrawSchema.safeParse({
      merchant_id: 'm_ramesh',
      amount: 100000,
      kfs_id: 'kfs_1234',
      consent_id: 'cns_1234',
      payee_account_masked: 'THIRD_PARTY_0000',
    });
    assert.equal(parsedWithPayee.success, false, 'ConfirmDrawSchema must reject payee_account_masked');
  }

  // 2. Messenger compliance adapter checks template IDs + shared i18n opt-out/grievance clauses
  {
    const messenger = new MockMessengerAdapter();
    const morningClock = new SystemClock(new Date('2026-12-16T05:30:00Z')); // 11:00 IST
    const rendered = renderMessageTemplate('holiday_offer', 'hi', {
      name: 'Ramesh K.',
      days: 5,
      grievance_contact: store.activePolicy.grievance_officer,
    });
    const okRes = messenger.checkCompliance({
      body: rendered.body,
      language: 'hi',
      hasContactConsent: true,
      recentOutbound3d: 0,
      recentOutbound30d: 0,
      policy: store.activePolicy,
      timeZone: 'Asia/Kolkata',
      clock: morningClock,
      templateId: 'holiday_offer',
    });
    assert.equal(okRes.passed, true, 'Rendered holiday_offer template must pass compliance check');

    const badTpl = messenger.checkCompliance({
      body: rendered.body,
      language: 'hi',
      hasContactConsent: true,
      recentOutbound3d: 0,
      recentOutbound30d: 0,
      policy: store.activePolicy,
      timeZone: 'Asia/Kolkata',
      clock: morningClock,
      templateId: 'unapproved_collection_script',
    });
    assert.equal(badTpl.passed, false);
    assert.equal(badTpl.block_reason, 'blocked_compliance');
  }

  await withServer(async (baseUrl) => {
    const rameshToken = await loginMerchant(baseUrl, 'm_ramesh');
    const cRes = await fetch(`${baseUrl}/v1/consents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', type: 'auto_deduct', language: 'en', action: 'grant' }),
    });
    const consentId = ((await cRes.json()) as any).consent.id;

    // 3. Mandatory KFS body_hash + minimum dwell check (1500ms) + T-C4 server-only destination + cooling-off proportionate interest (true)
    const pvRes = await fetch(`${baseUrl}/v1/draws:preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', amount: 200000 }),
    });
    const pvBody = (await pvRes.json()) as any;
    assert.equal(pvRes.status, 200);

    const noHashAck = await fetch(`${baseUrl}/v1/kfs/${pvBody.kfs_id}/acknowledge-scroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({ scroll_duration_ms: 2000 }),
    });
    assert.equal(noHashAck.status, 400, 'Acknowledge scroll without body_hash must fail');

    const badHashAck = await fetch(`${baseUrl}/v1/kfs/${pvBody.kfs_id}/acknowledge-scroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({ body_hash: 'tampered_hash_value', scroll_duration_ms: 2000 }),
    });
    assert.equal(badHashAck.status, 400, 'Acknowledge scroll with wrong body_hash must fail');

    const shortDwellAck = await fetch(`${baseUrl}/v1/kfs/${pvBody.kfs_id}/acknowledge-scroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({ body_hash: pvBody.kfs.body_hash, scroll_duration_ms: 300 }),
    });
    assert.equal(shortDwellAck.status, 400, 'Acknowledge scroll below 1500ms dwell time must fail');

    const validAck = await fetch(`${baseUrl}/v1/kfs/${pvBody.kfs_id}/acknowledge-scroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({ body_hash: pvBody.kfs.body_hash, scroll_duration_ms: 1900 }),
    });
    assert.equal(validAck.status, 200);

    const badDrawPayee = await fetch(`${baseUrl}/v1/draws`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rameshToken}`,
        'Idempotency-Key': 'wp8_bad_payee',
      },
      body: JSON.stringify({
        merchant_id: 'm_ramesh',
        amount: 200000,
        kfs_id: pvBody.kfs_id,
        consent_id: consentId,
        payee_account_masked: 'OTHER_BANK_1111',
      }),
    });
    assert.equal(badDrawPayee.status, 400, 'POST /v1/draws must reject client-supplied payee_account_masked');

    const goodDrawRes = await fetch(`${baseUrl}/v1/draws`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rameshToken}`,
        'Idempotency-Key': 'wp8_good_draw_1',
      },
      body: JSON.stringify({
        merchant_id: 'm_ramesh',
        amount: 200000,
        kfs_id: pvBody.kfs_id,
        consent_id: consentId,
      }),
    });
    assert.equal(goodDrawRes.status, 201);
    const goodDrawBody = (await goodDrawRes.json()) as any;
    assert.equal(goodDrawBody.draw.destination_account_masked, store.merchants.get('m_ramesh')!.own_bank_account_masked);
    assert.equal(goodDrawBody.draw.kfs_body_hash, pvBody.kfs.body_hash);

    // Cooling-off cancel with cooling_off_proportionate_interest: true (default)
    const coolTrueRes = await fetch(`${baseUrl}/v1/draws/${goodDrawBody.draw.id}/cancel-cooling-off`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(coolTrueRes.status, 200);
    const coolTrueBody = (await coolTrueRes.json()) as any;
    assert.equal(coolTrueBody.penalty, 0);
    assert.equal(coolTrueBody.cooling_off_proportionate_interest, true);
    assert.ok(coolTrueBody.interest_charged > 0, 'Proportionate interest should be charged when policy toggle is true');
    assert.equal(store.reconcileLedgerBalances().matched, true, 'Ledger must reconcile after cooling-off reversal (prop interest true)');

    // 4. Policy Governance: Cross-field validation, Maker-Checker Proposal, Diff, Grandfathering, Future Effective Dating & Rollback
    const officerToken = await loginStaff(baseUrl, 'lender_officer_01', 'sso_lender_officer_01');
    const checkerToken = await loginStaff(baseUrl, 'lender_checker_01', 'sso_lender_checker_01');
    const adminToken = await loginStaff(baseUrl, 'admin_01', 'sso_admin_01');

    const baseYaml = store.policyVersions.find((v) => v.version === 1)!.yaml;

    // Cross-field validation failure: band A pd_max >= band B pd_max
    const invalidOrderingYaml = baseYaml.replace('pd_max: 0.03', 'pd_max: 0.09');
    const invalidOrderRes = await fetch(`${baseUrl}/v1/policy/propose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${officerToken}` },
      body: JSON.stringify({ yaml: invalidOrderingYaml, change_summary: 'Invalid PD ordering test' }),
    });
    assert.equal(invalidOrderRes.status, 400, 'Non-monotonic band pd_max ordering must be rejected');

    // Cross-field validation failure: tier1_cap >= tier2_cap
    const invalidCapYaml = baseYaml.replace('tier1_cap: 2500000', 'tier1_cap: 12000000');
    assert.throws(() => parsePolicyYaml(invalidCapYaml), /tier1_cap < tier2_cap/);

    // Valid policy v2: waive cooling-off proportionate interest & increase Band B APR from 0.24 -> 0.27
    const v2Yaml = baseYaml
      .replace('cooling_off_proportionate_interest: true', 'cooling_off_proportionate_interest: false')
      .replace('apr: 0.24', 'apr: 0.27');
    const propV2Res = await fetch(`${baseUrl}/v1/policy/propose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${officerToken}` },
      body: JSON.stringify({ yaml: v2Yaml, change_summary: 'Waive cooling-off proportionate interest [CONFIRM] and adjust Band B APR' }),
    });
    assert.equal(propV2Res.status, 201);
    const propV2Body = (await propV2Res.json()) as any;
    const v2Num = propV2Body.proposal.version;

    // Record Ramesh's active grandfathered APR before activating v2
    const rameshLineBefore = store.lines.get('m_ramesh')!;
    assert.ok(rameshLineBefore.outstanding_principal > 0);
    const grandfatheredApr = rameshLineBefore.apr;
    const grandfatheredShare = rameshLineBefore.share_rate;

    // Approve v2 as different checker
    const appV2Res = await fetch(`${baseUrl}/v1/policy/${v2Num}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${checkerToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(appV2Res.status, 200);
    const appV2Body = (await appV2Res.json()) as any;
    assert.ok(appV2Body.grandfathered_lines_count >= 1);
    assert.equal(store.activePolicy.cooling_off_proportionate_interest, false);

    // Re-evaluating Ramesh while balance is active must grandfather existing APR & share_rate!
    store.evaluateAndInitializeLine('m_ramesh', isoDateOffset(0, store.clock));
    const rameshLineAfter = store.lines.get('m_ramesh')!;
    assert.equal(rameshLineAfter.apr, grandfatheredApr, 'Active line APR must be grandfathered across policy change');
    assert.equal(rameshLineAfter.share_rate, grandfatheredShare, 'Active line share_rate must be grandfathered');

    // Policy YAML Diff endpoint between v1 and v2
    const diffRes = await fetch(`${baseUrl}/v1/policy/diff?from=1&to=${v2Num}`, {
      headers: { Authorization: `Bearer ${officerToken}` },
    });
    assert.equal(diffRes.status, 200);
    const diffBody = (await diffRes.json()) as any;
    const changedPaths = (diffBody.changed_fields as Array<{ path: string }>).map((f) => f.path);
    assert.ok(changedPaths.includes('cooling_off_proportionate_interest'));
    assert.ok(changedPaths.includes('bands.B.apr'));

    // Now test cooling-off cancellation with cooling_off_proportionate_interest = false
    const pv2Res = await fetch(`${baseUrl}/v1/draws:preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', amount: 200000 }),
    });
    const pv2Body = (await pv2Res.json()) as any;
    await fetch(`${baseUrl}/v1/kfs/${pv2Body.kfs_id}/acknowledge-scroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({ body_hash: pv2Body.kfs.body_hash, scroll_duration_ms: 1700 }),
    });
    const draw2Res = await fetch(`${baseUrl}/v1/draws`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rameshToken}`,
        'Idempotency-Key': 'wp8_good_draw_2',
      },
      body: JSON.stringify({
        merchant_id: 'm_ramesh',
        amount: 200000,
        kfs_id: pv2Body.kfs_id,
        consent_id: consentId,
      }),
    });
    assert.equal(draw2Res.status, 201);
    const draw2Id = ((await draw2Res.json()) as any).draw.id;

    // Simulate accrued interest on draw2 so waiver is explicitly exercised
    const d2Obj = store.draws.find((d) => d.id === draw2Id)!;
    d2Obj.accrued_interest += 150;
    rameshLineAfter.accrued_interest += 150;
    store.appendLedgerUnique({
      line_id: rameshLineAfter.id,
      merchant_id: 'm_ramesh',
      draw_id: draw2Id,
      type: 'interest',
      amount: 150,
      principal_component: 0,
      interest_component: 150,
      balance_after: rameshLineAfter.outstanding_principal + rameshLineAfter.accrued_interest,
      value_date: isoDateOffset(0, store.clock),
      ref: 'WP8_TEST_INT',
      flow_rail: 'accrual_internal',
      created_at: store.clock.now().toISOString(),
    });

    const coolFalseRes = await fetch(`${baseUrl}/v1/draws/${draw2Id}/cancel-cooling-off`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rameshToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(coolFalseRes.status, 200);
    const coolFalseBody = (await coolFalseRes.json()) as any;
    assert.equal(coolFalseBody.cooling_off_proportionate_interest, false);
    assert.equal(coolFalseBody.interest_charged, 0, 'Interest must be 0 when cooling-off toggle is false');
    assert.equal(coolFalseBody.interest_waived, 150, 'Accrued interest must be waived');
    assert.equal(store.reconcileLedgerBalances().matched, true, 'Ledger must reconcile after cooling-off waiver');

    // Policy effective dating (future active_from -> status: 'scheduled')
    const futureIso = new Date(Date.now() + 86400_000).toISOString();
    const schedProp = await fetch(`${baseUrl}/v1/policy/propose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${officerToken}` },
      body: JSON.stringify({
        yaml: v2Yaml.replace('max_days: 7', 'max_days: 8'),
        change_summary: 'Future-dated holiday extension',
        active_from: futureIso,
      }),
    });
    assert.equal(schedProp.status, 201);
    const schedVer = ((await schedProp.json()) as any).proposal.version;
    const schedApprove = await fetch(`${baseUrl}/v1/policy/${schedVer}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${checkerToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(schedApprove.status, 200);
    const schedAppBody = (await schedApprove.json()) as any;
    assert.equal(schedAppBody.version.status, 'scheduled');
    assert.equal(store.activePolicy.version, v2Num, 'Future-dated policy must not activate prematurely');

    // Policy Rollback to v1 with Maker != Checker enforcement (using admin_01 so role allows both propose & approve, verifying maker!=checker)
    const rbRes = await fetch(`${baseUrl}/v1/policy/1/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ reason: 'Restore baseline v1 cooling-off settings' }),
    });
    assert.equal(rbRes.status, 201);
    const rbVer = ((await rbRes.json()) as any).proposal.version;

    // Self-approve rollback as admin_01 -> must be blocked by MAKER_CHECKER_VIOLATION
    const selfRb = await fetch(`${baseUrl}/v1/policy/${rbVer}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(selfRb.status, 403);
    const selfRbBody = (await selfRb.json()) as any;
    assert.ok(selfRbBody.error.includes('MAKER_CHECKER_VIOLATION'));

    // Checker approves rollback -> activePolicy restored to v1 rules
    const rbApprove = await fetch(`${baseUrl}/v1/policy/${rbVer}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${checkerToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(rbApprove.status, 200);
    assert.equal(store.activePolicy.version, rbVer);
    assert.equal(store.activePolicy.cooling_off_proportionate_interest, true);
  });

  store.seedAll(20261214);
  console.log('wp8.compliance.test.ts PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
