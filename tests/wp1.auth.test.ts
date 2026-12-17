import assert from 'node:assert/strict';
import { createApp } from '../src/server/app.ts';
import { getSessionSigningSecret } from '../src/server/auth.ts';
import { store } from '../src/server/store.ts';

async function withServer<T>(demoMode: boolean, fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = createApp({ demoMode });
  const server = await new Promise<import('http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as import('net').AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function runWp1Tests() {
  console.log('Running WP1 authentication, RBAC, impersonation, and DEMO_MODE tests...');

  // 1. Fail-closed checks when demoMode = false
  await withServer(false, async (base) => {
    // Reject forged role/merchant_id in /v1/auth/session
    const forgedRole = await fetch(`${base}/v1/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor_id: 'admin_01', role: 'admin', password: 'AdminPass!2026' }),
    });
    assert.equal(forgedRole.status, 400, 'Expected 400 when caller supplies role in body');

    // Reject unknown actor / wrong password
    const badPw = await fetch(`${base}/v1/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor_id: 'lender_officer_01', password: 'WrongPassword123' }),
    });
    assert.equal(badPw.status, 401, 'Expected 401 on wrong password');

    // Reject mock_sso_id when demoMode is false
    const ssoOff = await fetch(`${base}/v1/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor_id: 'lender_officer_01', mock_sso_id: 'sso_lender_officer_01' }),
    });
    assert.equal(ssoOff.status, 403, 'Expected 403 for mock_sso_id when DEMO_MODE=false');

    // Valid directory password login succeeds and sets role from config/staff.yaml
    const officerLogin = await fetch(`${base}/v1/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor_id: 'lender_officer_01', password: 'OfficerPass!2026' }),
    });
    assert.equal(officerLogin.status, 200);
    const officerData = (await officerLogin.json()) as { token: string; principal: { role: string } };
    assert.equal(officerData.principal.role, 'lender_officer');

    // Officer cannot initiate draws or grant consents on merchant's behalf
    const officerDraw = await fetch(`${base}/v1/draws`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${officerData.token}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', amount: 100000, kfs_id: 'kfs_1', consent_id: 'cns_1' }),
    });
    assert.equal(officerDraw.status, 403, 'lender_officer must get 403 on POST /v1/draws');

    const officerConsent = await fetch(`${base}/v1/consents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${officerData.token}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', type: 'auto_deduct', language: 'en', action: 'grant' }),
    });
    assert.equal(officerConsent.status, 403, 'lender_officer must get 403 on POST /v1/consents');

    // /v1/demo/reset and /v1/internal/stress/scan MUST return 404 when DEMO_MODE is false
    const adminLogin = await fetch(`${base}/v1/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor_id: 'admin_01', password: 'AdminPass!2026' }),
    });
    const adminData = (await adminLogin.json()) as { token: string };

    const demoReset = await fetch(`${base}/v1/demo/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminData.token}` },
      body: JSON.stringify({}),
    });
    assert.equal(demoReset.status, 404, '/v1/demo/reset must return 404 when DEMO_MODE=false');

    const internalScan = await fetch(`${base}/v1/internal/stress/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminData.token}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh' }),
    });
    assert.equal(internalScan.status, 404, '/v1/internal/stress/scan must return 404 when DEMO_MODE=false');

    // OTP request must NOT leak demo_otp when DEMO_MODE=false
    const rameshPhone = store.merchantToPhone.get('m_ramesh')!;
    const otpReq = await fetch(`${base}/v1/auth/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: rameshPhone }),
    });
    assert.equal(otpReq.status, 200);
    const otpBody = (await otpReq.json()) as Record<string, unknown>;
    assert.equal(otpBody.demo_otp, undefined, 'demo_otp must never be returned when DEMO_MODE=false');

    // Policy maker cannot approve their own proposal — even as admin!
    const polRes = await fetch(`${base}/v1/policy`, {
      headers: { Authorization: `Bearer ${adminData.token}` },
    });
    const polJson = (await polRes.json()) as { versions: Array<{ yaml: string }> };
    const baseYaml = polJson.versions[0].yaml;

    const proposeRes = await fetch(`${base}/v1/policy/propose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminData.token}` },
      body: JSON.stringify({ yaml: baseYaml, change_summary: 'WP1 self-approval negative test' }),
    });
    assert.equal(proposeRes.status, 201);
    const propJson = (await proposeRes.json()) as { proposal: { version: number } };

    const selfApprove = await fetch(`${base}/v1/policy/${propJson.proposal.version}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminData.token}` },
      body: JSON.stringify({}),
    });
    assert.equal(selfApprove.status, 403, 'Admin proposing a policy cannot approve their own policy version');

    // Admin impersonation requires audit reason and issues merchant-scoped token
    const badImp = await fetch(`${base}/v1/support/impersonate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminData.token}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', reason: 'short' }),
    });
    assert.equal(badImp.status, 400, 'Impersonation requires >= 10 char reason');

    const okImp = await fetch(`${base}/v1/support/impersonate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminData.token}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh', reason: 'Ticket #4412: Assist merchant with stuck settlement check' }),
    });
    assert.equal(okImp.status, 200);
    const impJson = (await okImp.json()) as { token: string; principal: { role: string; merchant_id: string; impersonated_by: string } };
    assert.equal(impJson.principal.role, 'merchant');
    assert.equal(impJson.principal.merchant_id, 'm_ramesh');
    assert.equal(impJson.principal.impersonated_by, 'admin_01');
  });

  // 2. Demo mode checks: OTP login, row scoping, ops-only stress scan
  await withServer(true, async (base) => {
    const rameshPhone = store.merchantToPhone.get('m_ramesh')!;
    const otpReq = await fetch(`${base}/v1/auth/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: rameshPhone }),
    });
    assert.equal(otpReq.status, 200);
    const { challenge_id, demo_otp } = (await otpReq.json()) as { challenge_id: string; demo_otp: string };
    assert.ok(demo_otp);

    const otpVer = await fetch(`${base}/v1/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: rameshPhone, otp: demo_otp, challenge_id }),
    });
    assert.equal(otpVer.status, 200);
    const { token: merchantToken, principal } = (await otpVer.json()) as {
      token: string;
      principal: { role: string; merchant_id: string };
    };
    assert.equal(principal.role, 'merchant');
    assert.equal(principal.merchant_id, 'm_ramesh');

    // Merchant cannot read another merchant's credit line
    const crossRead = await fetch(`${base}/v1/merchants/m_meera/line`, {
      headers: { Authorization: `Bearer ${merchantToken}` },
    });
    assert.equal(crossRead.status, 403, 'Merchant m_ramesh must get 403 reading m_meera');

    // Merchant cannot trigger /v1/internal/stress/scan
    const merchantScan = await fetch(`${base}/v1/internal/stress/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${merchantToken}` },
      body: JSON.stringify({ merchant_id: 'm_ramesh' }),
    });
    assert.equal(merchantScan.status, 403, 'Merchant must get 403 on /v1/internal/stress/scan');

    // Disallowed Origin rejected cleanly
    const badCors = await fetch(`${base}/v1/auth/config`, {
      headers: { Origin: 'https://evil-attacker.example.com' },
    });
    assert.equal(badCors.status, 403, 'Disallowed CORS origin must be rejected');
  });

  // 3. NODE_ENV=production fails startup without SESSION_SECRET
  const prevEnv = process.env.NODE_ENV;
  const prevSec = process.env.SESSION_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.SESSION_SECRET;
    assert.throws(() => getSessionSigningSecret(), /SESSION_SECRET/);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevSec !== undefined) process.env.SESSION_SECRET = prevSec;
  }

  console.log('All WP1 authentication & RBAC security tests PASSED.');
}

runWp1Tests().catch((err) => {
  console.error('WP1 test failure:', err);
  process.exit(1);
});
