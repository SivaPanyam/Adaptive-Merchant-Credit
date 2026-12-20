import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { computeDailyRepaymentStep, computeBalanceFromLedger } from '../src/server/ledgerEngine.ts';
import { loadDefaultPolicyYaml, parsePolicyYaml } from '../src/server/policyEngine.ts';
import { AdaptiveCreditStore } from '../src/server/store.ts';
import type { LedgerEntry } from '../src/shared/types.ts';

const policy = parsePolicyYaml(loadDefaultPolicyYaml());

console.log('Running fast-check ledger & idempotency property tests...');

// Property 1: Daily deduction never exceeds net_settlement, balances stay non-negative, and ledger sum equals balance.
fc.assert(
  fc.property(
    fc.integer({ min: 100_000, max: 5_000_000 }), // principal paise (₹1k - ₹50k)
    fc.array(fc.integer({ min: 0, max: 2_500_000 }), { minLength: 5, maxLength: 90 }),
    fc.float({ min: Math.fround(0.05), max: Math.fround(0.3), noNaN: true }),
    fc.boolean(),
    (principalStart: number, dailySales: number[], apr: number, isHoliday: boolean) => {
      let principal = principalStart;
      let interest = 0;
      let arrears = 0;
      const entries: LedgerEntry[] = [
        {
          id: 'led_0',
          idempotency_key: 'init',
          line_id: 'line_prop',
          merchant_id: 'm_prop',
          draw_id: 'drw_prop',
          type: 'disburse',
          amount: principalStart,
          principal_component: principalStart,
          interest_component: 0,
          balance_after: principalStart,
          value_date: '2026-01-01',
          ref: 'DISB_0',
          flow_rail: 'lender_to_borrower_direct',
          created_at: '2026-01-01T10:00:00Z',
        },
      ];

      dailySales.forEach((net: number, idx: number) => {
        const res = computeDailyRepaymentStep({
          outstandingPrincipal: principal,
          accruedInterest: interest,
          arrears,
          apr,
          bandShare: 0.1,
          daysRemaining: Math.max(1, 120 - idx),
          lineStatus: isHoliday ? 'holiday' : 'active',
          netSettlement: net,
          policy,
          collectionMode: 'deduct_at_source',
        });

        assert.ok(res.due >= 0 && res.collected >= 0, 'Deduction cannot be negative');
        assert.ok(res.due <= net, `Due (${res.due}) must never exceed net settlement (${net})`);
        if (net === 0 || isHoliday) {
          assert.equal(res.due, 0, 'Zero sales or holiday must yield ₹0 due');
        }
        assert.ok(res.newPrincipal >= 0 && res.newAccruedInterest >= 0, 'Balance cannot go negative');

        if (res.interestAccruedToday > 0) {
          entries.push({
            id: `int_${idx}`,
            idempotency_key: `int_${idx}`,
            line_id: 'line_prop',
            merchant_id: 'm_prop',
            draw_id: null,
            type: 'interest',
            amount: res.interestAccruedToday,
            principal_component: 0,
            interest_component: res.interestAccruedToday,
            balance_after: principal + interest + res.interestAccruedToday,
            value_date: '2026-01-02',
            ref: `INT_${idx}`,
            flow_rail: 'accrual_internal',
            created_at: '2026-01-02T21:00:00Z',
          });
        }
        if (res.collected > 0) {
          entries.push({
            id: `rep_${idx}`,
            idempotency_key: `rep_${idx}`,
            line_id: 'line_prop',
            merchant_id: 'm_prop',
            draw_id: null,
            type: 'repayment',
            amount: res.collected,
            principal_component: res.principalPaid,
            interest_component: res.interestPaid,
            balance_after: res.newPrincipal + res.newAccruedInterest,
            value_date: '2026-01-02',
            ref: `REP_${idx}`,
            flow_rail: 'borrower_to_lender_direct',
            created_at: '2026-01-02T21:05:00Z',
          });
        }

        principal = res.newPrincipal;
        interest = res.newAccruedInterest;
        arrears = res.newArrears;
      });

      const ledgerBal = computeBalanceFromLedger(entries);
      assert.equal(ledgerBal, principal + interest, 'Ledger sum must match line principal + accrued interest');
    }
  ),
  { numRuns: 300 }
);

// Property 2: 120-day tenure cap clears 100% of principal + interest when daily net >= min floor
fc.assert(
  fc.property(fc.integer({ min: 500_000, max: 3_000_000 }), (drawPaise: number) => {
    let principal = drawPaise;
    let interest = 0;
    let arrears = 0;
    for (let d = 0; d < 120; d++) {
      const step = computeDailyRepaymentStep({
        outstandingPrincipal: principal,
        accruedInterest: interest,
        arrears,
        apr: 0.24,
        bandShare: 0.1,
        daysRemaining: Math.max(1, 120 - d),
        lineStatus: 'active',
        netSettlement: 1_500_000,
        policy,
        collectionMode: 'deduct_at_source',
      });
      principal = step.newPrincipal;
      interest = step.newAccruedInterest;
      arrears = step.newArrears;
    }
    assert.equal(principal + interest, 0, 'Balance must clear completely by day 120');
  }),
  { numRuns: 100 }
);

// Property 3: Idempotency guarantee on store.applyDailyRepaymentForDate
const isoStore = new AdaptiveCreditStore(false, ':memory:');
try {
  const lineBefore = isoStore.lines.get('m_ramesh')!;
  const balBefore = lineBefore.outstanding_principal + lineBefore.accrued_interest;
  const countBefore = isoStore.ledger.all().length;
  isoStore.applyDailyRepaymentForDate('m_ramesh', '2026-12-16', 500_000);
  const countAfter1 = isoStore.ledger.all().length;
  const balAfter1 = lineBefore.outstanding_principal + lineBefore.accrued_interest;
  isoStore.applyDailyRepaymentForDate('m_ramesh', '2026-12-16', 500_000);
  const countAfter2 = isoStore.ledger.all().length;
  const balAfter2 = lineBefore.outstanding_principal + lineBefore.accrued_interest;
  assert.equal(countAfter1, countAfter2, 'Duplicate run without allowRestate must not append ledger entries');
  assert.equal(balAfter1, balAfter2, 'Duplicate run must preserve balance exactly');
  assert.ok(balBefore >= 0);
  assert.ok(countBefore <= countAfter1);
} finally {
  isoStore.close();
}

// Property 4: settle_then_sweep yields collected === 0 on day t, preserves principal, and caps scheduledDebitAmount
fc.assert(
  fc.property(
    fc.integer({ min: 100_000, max: 10_000_000 }),
    fc.integer({ min: 0, max: 5_000_000 }),
    fc.boolean(),
    (principal: number, net: number, isHoliday: boolean) => {
      const step = computeDailyRepaymentStep({
        outstandingPrincipal: principal,
        accruedInterest: 1000,
        arrears: 0,
        apr: 0.24,
        bandShare: 0.15,
        daysRemaining: 60,
        lineStatus: isHoliday ? 'holiday' : 'active',
        netSettlement: net,
        policy,
        collectionMode: 'settle_then_sweep',
      });
      assert.equal(step.collected, 0, 'settle_then_sweep must not collect on day t');
      assert.equal(step.newPrincipal, principal, 'settle_then_sweep must not reduce principal on day t');
      assert.ok(
        step.scheduledDebitAmount <= policy.collection.max_debit_per_attempt_paise,
        'scheduledDebitAmount must be capped at max_debit_per_attempt_paise'
      );
      if (isHoliday || net <= 0) {
        assert.equal(step.scheduledDebitAmount, 0);
      }
    }
  ),
  { numRuns: 200 }
);

console.log('All fast-check property tests PASSED (600 randomized shrinking cases + idempotency check).');
