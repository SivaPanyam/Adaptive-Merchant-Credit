import { REGULATED_GRIEVANCE_MARKERS, REGULATED_OPT_OUT_CLAUSES } from '../../shared/i18n.ts';
import type { PolicyConfig } from '../../shared/types.ts';
import { SystemClock } from '../clock.ts';
import { validateCloudEventAgainstSchema } from './schemas.ts';
import type { EmbeddedPorts } from './types.ts';

export interface ContractCheckResult {
  port: string;
  passed: boolean;
  details: string;
}

/**
 * Shared contract-test suite for ALL 9 ports.
 * Any host adapter (Paytm, lender LMS, AA gateway, etc.) must pass this suite.
 */
export async function runPortContractTests(
  ports: EmbeddedPorts,
  policy: PolicyConfig
): Promise<{ total: number; passed: number; checks: ContractCheckResult[] }> {
  const checks: ContractCheckResult[] = [];
  const daytimeClock = new SystemClock(new Date('2026-12-20T06:00:00Z')); // 11:30 IST
  const nightClock = new SystemClock(new Date('2026-12-20T16:30:00Z')); // 22:00 IST

  // 1. SettlementEventSource
  {
    let seen = 0;
    const unsub = ports.settlements.subscribe(() => {
      seen += 1;
    });
    const rows = ports.settlements.getDailySettlements('m_contract_01');
    const latest = ports.settlements.getLatestDate('m_contract_01');
    unsub();
    checks.push({
      port: 'SettlementEventSource',
      passed: Array.isArray(rows) && (latest === null || /^\d{4}-\d{2}-\d{2}$/.test(latest)) && seen >= 0,
      details: `Read-only list returned ${rows.length} rows, latest=${String(latest)}, subscribe/unsubscribe ok.`,
    });
  }

  // 2. IdentityPort
  {
    const bad = await ports.identity.verifyToken('definitely_invalid_token');
    const auth = await ports.identity.authenticate({ actor_id: 'm_contract_01', mock_sso_id: 'sso_ok' });
    const ok = auth.ok ? await ports.identity.verifyToken(auth.token) : null;
    const scopedId = ok ? ports.identity.resolveMerchantId(ok) : null;
    checks.push({
      port: 'IdentityPort',
      passed: bad === null && auth.ok === true && ok !== null && scopedId === 'm_contract_01',
      details: `Invalid token rejected=${bad === null}; valid merchant scoped=${String(scopedId)}.`,
    });
  }

  // 3. ConsentPort
  {
    const g = ports.consent.grantConsent({
      merchant_id: 'm_contract_01',
      type: 'contact',
      language: 'en',
      text_version: 'v1.0',
    });
    const activeAfterGrant = ports.consent.hasActiveConsent('m_contract_01', 'contact');
    ports.consent.revokeConsent({ merchant_id: 'm_contract_01', type: 'contact', reason: 'contract_test' });
    const activeAfterRevoke = ports.consent.hasActiveConsent('m_contract_01', 'contact');
    checks.push({
      port: 'ConsentPort',
      passed: Boolean(g.id) && activeAfterGrant && !activeAfterRevoke,
      details: `activeAfterGrant=${activeAfterGrant}; activeAfterRevoke=${activeAfterRevoke}.`,
    });
  }

  // 4. MessagingPort
  {
    const validBody = `Your daily sales look lower this week. ${REGULATED_OPT_OUT_CLAUSES.en[0]}. ${REGULATED_GRIEVANCE_MARKERS[0]}1800-120-0099.`;
    const okMsg = ports.messaging.send(
      {
        merchant_id: 'm_contract_01',
        channel: 'app',
        language: 'en',
        template_id: 'stress_checkin',
        body: validBody,
      },
      { hasContactConsent: true, recentOutbound3d: 0, recentOutbound30d: 0, policy, clock: daytimeClock }
    );
    const nightMsg = ports.messaging.send(
      {
        merchant_id: 'm_contract_01',
        channel: 'app',
        language: 'en',
        template_id: 'stress_checkin',
        body: validBody,
      },
      { hasContactConsent: true, recentOutbound3d: 0, recentOutbound30d: 0, policy, clock: nightClock }
    );
    const bannedMsg = ports.messaging.send(
      {
        merchant_id: 'm_contract_01',
        channel: 'app',
        language: 'en',
        template_id: 'stress_checkin',
        body: `Pay immediately or face police arrest. ${REGULATED_OPT_OUT_CLAUSES.en[0]}. ${REGULATED_GRIEVANCE_MARKERS[0]}1800-120-0099.`,
      },
      { hasContactConsent: true, recentOutbound3d: 0, recentOutbound30d: 0, policy, clock: daytimeClock }
    );
    checks.push({
      port: 'MessagingPort',
      passed: okMsg.sent && !nightMsg.sent && nightMsg.status === 'blocked_window' && !bannedMsg.sent,
      details: `Daytime sent=${okMsg.sent}; 22:00 IST blocked=${nightMsg.status}; banned blocked=${bannedMsg.status}.`,
    });
  }

  // 5. SupportCasePort
  {
    const created = ports.supportCases.createCase({
      merchant_id: 'm_contract_01',
      lender_id: policy.lender_id,
      kind: 'holiday',
      reason: 'Contract test hardship pause',
      created_by: 'contract_suite',
    });
    const decided = ports.supportCases.decideCase({
      case_id: created.id,
      decision: 'approved',
      actor_id: 'lender_checker_01',
      comment: 'Approved in contract test',
    });
    checks.push({
      port: 'SupportCasePort',
      passed: Boolean(created.id) && decided?.status === 'approved' && decided.decided_by === 'lender_checker_01',
      details: `Created=${created.id}; decidedStatus=${String(decided?.status)}.`,
    });
  }

  // 6. LenderDecisionPort
  {
    const resp = ports.lenderDecision.evaluateAndDecide({
      lender_id: policy.lender_id,
      merchant_id: 'm_contract_01',
      trigger: 'stress_early_warning',
      signals: { stress_score: 55, fraud_signal_score: 5, estimated_drop_pct: 40, leakage_detected: false },
      reason_codes: ['sustained_sales_drop'],
      proposed_options: ['nudge_only', 'holiday'],
    });
    ports.lenderDecision.recordDecision(resp);
    const fetched = ports.lenderDecision.getDecisions('m_contract_01');
    checks.push({
      port: 'LenderDecisionPort',
      passed: resp.advisory_only && resp.lender_id === policy.lender_id && fetched.length >= 1,
      details: `Decision=${resp.decision_id}; action=${resp.selected_action}; advisory=${resp.advisory_only}.`,
    });
  }

  // 7. MandateCollectionPort
  {
    const thirdPartyBlocked = ports.mandateCollection.disburseToBorrower({
      merchant_id: 'm_contract_01',
      lender_id: policy.lender_id,
      amount_paise: 100000,
      borrower_account_masked: 'SBIN••••1234',
      payee_account_masked: 'OTHER••••9999',
      ref: 'ct_tc4',
    });
    const d1 = ports.mandateCollection.disburseToBorrower({
      merchant_id: 'm_contract_01',
      lender_id: policy.lender_id,
      amount_paise: 100000,
      borrower_account_masked: 'SBIN••••1234',
      payee_account_masked: 'SBIN••••1234',
      ref: 'ct_ok_1',
      idempotency_key: 'ct_idemp_1',
    });
    const d2 = ports.mandateCollection.disburseToBorrower({
      merchant_id: 'm_contract_01',
      lender_id: policy.lender_id,
      amount_paise: 100000,
      borrower_account_masked: 'SBIN••••1234',
      payee_account_masked: 'SBIN••••1234',
      ref: 'ct_ok_1',
      idempotency_key: 'ct_idemp_1',
    });
    const timeout = ports.mandateCollection.disburseToBorrower({
      merchant_id: 'm_contract_01',
      lender_id: policy.lender_id,
      amount_paise: 100000,
      borrower_account_masked: 'SBIN••••1234',
      payee_account_masked: 'SBIN••••1234',
      ref: 'ct_to_1',
      failure_mode: 'timeout',
    });
    const pdn = ports.mandateCollection.createPreDebitNotice({
      merchant_id: 'm_contract_01',
      lender_id: policy.lender_id,
      mandate_id: 'mnd_m_contract_01',
      amount_paise: 50000,
      scheduled_for_iso: '2026-12-22T06:00:00Z',
      idempotency_key: 'pdn_ct_1',
    });
    const lagMs = Date.parse(pdn.earliest_debit_at_iso) - Date.parse(pdn.notified_at_iso);
    const preLagBlocked = ports.mandateCollection.collectToLender({
      merchant_id: 'm_contract_01',
      lender_id: policy.lender_id,
      amount_paise: 50000,
      source: 'mandate_sweep',
      ref: 'ct_prelag',
      earliest_debit_at_iso: pdn.earliest_debit_at_iso,
      attempted_at_iso: pdn.notified_at_iso,
      max_debit_paise: policy.collection.max_debit_per_attempt_paise,
    });
    const overCapBlocked = ports.mandateCollection.collectToLender({
      merchant_id: 'm_contract_01',
      lender_id: policy.lender_id,
      amount_paise: policy.collection.max_debit_per_attempt_paise + 1,
      source: 'mandate_sweep',
      ref: 'ct_overcap',
      max_debit_paise: policy.collection.max_debit_per_attempt_paise,
    });
    checks.push({
      port: 'MandateCollectionPort',
      passed:
        !thirdPartyBlocked.success &&
        d1.success &&
        Boolean(d2.deduplicated) &&
        timeout.outbox_status === 'pending' &&
        pdn.status === 'notified' &&
        lagMs >= 24 * 3600_000 &&
        !preLagBlocked.success &&
        !overCapBlocked.success,
      details: `T-C4 blocked=${!thirdPartyBlocked.success}; dedup=${Boolean(d2.deduplicated)}; timeoutOutbox=${timeout.outbox_status}; pdnLagHours=${lagMs / 3600_000}; preLagBlocked=${!preLagBlocked.success}; overCapBlocked=${!overCapBlocked.success}.`,
    });
  }

  // 8. RiskSignalPort
  {
    const sig = ports.riskSignals.getMerchantSignals('m_contract_01');
    const hasNoProtectedOrArchetype = !('archetype' in sig) && !('synthetic_gender' in sig);
    ports.riskSignals.reportAdvisorySignal({
      merchant_id: 'm_contract_01',
      signal_type: 'stress_watch',
      score: 45,
      reason_codes: ['sustained_sales_drop'],
    });
    checks.push({
      port: 'RiskSignalPort',
      passed: sig.fraud_risk_score >= 0 && sig.fraud_risk_score <= 100 && hasNoProtectedOrArchetype,
      details: `fraud_risk_score=${sig.fraud_risk_score}; noArchetypeOrProtected=${hasNoProtectedOrArchetype}.`,
    });
  }

  // 9. EventExport
  {
    const ev = {
      specversion: '1.0' as const,
      id: 'evt_contract_001',
      source: 'urn:adaptive-merchant-credit:contract-suite',
      type: 'in.amc.audit.recorded.v1' as const,
      time: daytimeClock.now().toISOString(),
      datacontenttype: 'application/json' as const,
      subject: 'm_contract_01',
      data: { actor_id: 'contract_suite', action: 'contract_check', entity_id: 'm_contract_01' },
    };
    const pub = ports.eventExport.publish(ev);
    const schemaCheck = validateCloudEventAgainstSchema(ev);
    checks.push({
      port: 'EventExport',
      passed: pub.accepted && schemaCheck.ok,
      details: `Published=${pub.accepted}; schemaValid=${schemaCheck.ok}.`,
    });
  }

  return {
    total: checks.length,
    passed: checks.filter((c) => c.passed).length,
    checks,
  };
}
