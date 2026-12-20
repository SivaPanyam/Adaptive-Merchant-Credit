import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main() {
  let tmpDir: string | null = null;
  if (!process.env.SQLITE_DB_PATH) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-release-gate-'));
    process.env.SQLITE_DB_PATH = path.join(tmpDir, 'release-gate.db');
  }

  let storeToClose: { close: () => void } | null = null;
  try {
    const [{ store }, { computeModelMonitoring }] = await Promise.all([
      import('../src/server/store.ts'),
      import('../src/server/riskEngine.ts'),
    ]);
    storeToClose = store;

    const mon = computeModelMonitoring({
      model: store.riskModel,
      decisions: store.decisions,
      merchants: store.merchants,
      fairnessAttrs: store.fairnessAttributes,
      policy: store.activePolicy,
    });

    const failures: string[] = [];

    if (mon.metrics.auc_primary < 0.72) {
      failures.push(`Primary holdout AUC ${mon.metrics.auc_primary} < 0.72`);
    }
    if (mon.metrics.calibration_error_ece >= 0.08) {
      failures.push(`Holdout ECE ${mon.metrics.calibration_error_ece} >= 0.08`);
    }
    if (mon.metrics.venn_abers_empirical_coverage_pct < 80) {
      failures.push(`Venn-Abers empirical coverage ${mon.metrics.venn_abers_empirical_coverage_pct}% < 80%`);
    }
    if (mon.metrics.venn_abers_median_width > 0.15) {
      failures.push(`Venn-Abers median width ${mon.metrics.venn_abers_median_width} > 0.15`);
    }
    if (mon.max_protected_gap_pts > mon.fairness_threshold_pts) {
      failures.push(`Max protected approval gap ${mon.max_protected_gap_pts} pts > ${mon.fairness_threshold_pts} pts`);
    }
    if (mon.equal_opportunity_gap_pts > mon.fairness_threshold_pts) {
      failures.push(`Equal-opportunity TPR gap ${mon.equal_opportunity_gap_pts} pts > ${mon.fairness_threshold_pts} pts`);
    }
    if (mon.proxy_analysis.proxy_leakage_flag) {
      failures.push(
        `Proxy leakage flag triggered (tier R²=${mon.proxy_analysis.city_tier_predicts_gender_r2}, biz R²=${mon.proxy_analysis.business_type_predicts_gender_r2})`
      );
    }

    console.log(
      JSON.stringify(
        {
          primary_model: mon.primary_model,
          auc_primary: mon.metrics.auc_primary,
          auc_gbdt: mon.metrics.auc_gbdt,
          auc_logistic_baseline: mon.metrics.auc_logistic_baseline,
          calibration_error_ece: mon.metrics.calibration_error_ece,
          venn_abers_coverage_pct: mon.metrics.venn_abers_empirical_coverage_pct,
          venn_abers_median_width: mon.metrics.venn_abers_median_width,
          max_protected_gap_pts: mon.max_protected_gap_pts,
          equal_opportunity_gap_pts: mon.equal_opportunity_gap_pts,
          proxy_analysis: mon.proxy_analysis,
          release_gate_passed: failures.length === 0,
        },
        null,
        2
      )
    );

    if (failures.length > 0) {
      console.error('Release gate BLOCKED:\n' + failures.map((f) => ` - ${f}`).join('\n'));
      process.exitCode = 1;
    }
  } finally {
    storeToClose?.close();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('Release gate crashed:', err);
  process.exit(1);
});
