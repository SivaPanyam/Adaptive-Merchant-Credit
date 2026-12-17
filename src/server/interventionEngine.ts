import type { CreditLine, InterventionEstimate, StressEvent } from '../shared/types.ts';

/**
 * P3 Intervention-Benefit Uplift Estimator:
 * Computes expected lender recovery %, merchant survival %, and net ₹ uplift across
 * (a) No intervention, (b) 5-day Repayment Holiday, and (c) +30d Restructure,
 * conditioned on observed regime (temporary_shock vs structural_decline) & PD.
 */
export function estimateInterventionBenefits(params: {
  line: CreditLine;
  stress: StressEvent;
  pd: number;
}): InterventionEstimate[] {
  const { line, stress, pd } = params;
  const exposureInr = Math.round((line.outstanding_principal + line.accrued_interest) / 100);
  const baseSurvival = Math.max(0.32, Math.min(0.95, 1 - pd * 1.45 - (stress.signals_json.days_below_60pct * 0.05)));

  const isTemporary = stress.regime === 'temporary_shock';
  const isStructural = stress.regime === 'structural_decline';

  const noneRec = Number((baseSurvival * 94 + (1 - baseSurvival) * 38).toFixed(1));
  const noneSurv = Number((baseSurvival * 100).toFixed(1));

  // Holiday yields strong uplift on temporary liquidity shocks, weak uplift on structural decline
  const holidayUpliftSurv = isTemporary ? 0.19 : isStructural ? 0.03 : 0.11;
  const holidaySurvProb = Math.min(0.97, baseSurvival + holidayUpliftSurv);
  const holidayRec = Number((holidaySurvProb * 96 + (1 - holidaySurvProb) * 42).toFixed(1));

  // Restructure yields strongest uplift on structural decline (lowers daily floor permanently)
  const restrucUpliftSurv = isStructural ? 0.21 : isTemporary ? 0.14 : 0.12;
  const restrucSurvProb = Math.min(0.96, baseSurvival + restrucUpliftSurv);
  const restrucRec = Number((restrucSurvProb * 95 + (1 - restrucSurvProb) * 45).toFixed(1));

  const baselineLossBenefit = (noneRec / 100) * exposureInr;

  return [
    {
      action: 'none',
      expected_lender_recovery_pct: noneRec,
      expected_merchant_survival_pct: noneSurv,
      expected_net_benefit_inr: 0,
      rationale: 'Maintain current adaptive deduction schedule without relief.',
    },
    {
      action: 'holiday',
      expected_lender_recovery_pct: holidayRec,
      expected_merchant_survival_pct: Number((holidaySurvProb * 100).toFixed(1)),
      expected_net_benefit_inr: Math.round(((holidayRec - noneRec) / 100) * exposureInr),
      rationale: isTemporary
        ? 'High uplift: regime looks like a temporary shock; 5d pause prevents working-capital exhaustion.'
        : 'Moderate uplift: preserves short-term cashflow while preserving full principal recovery.',
    },
    {
      action: 'restructure',
      expected_lender_recovery_pct: restrucRec,
      expected_merchant_survival_pct: Number((restrucSurvProb * 100).toFixed(1)),
      expected_net_benefit_inr: Math.round(((restrucRec / 100) * exposureInr - baselineLossBenefit)),
      rationale: isStructural
        ? 'Recommended for structural slowdown: extends tenure cap (+30d) to lower daily minimum floor.'
        : 'Extends tenure cap (+30d); requires lender officer review.',
    },
  ];
}
