import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  loadDefaultPolicyYaml,
  parsePolicyYaml,
  PolicySchemaError,
} from '../src/server/policyEngine.ts';
import { SQLITE_STORE_SCHEMA_VERSION, StoreSchemaError } from '../src/server/db.ts';
import { runCreditBehaviourSimulation } from '../src/server/simulator.ts';
import { AdaptiveCreditStore, newId } from '../src/server/store.ts';

function stripEconomicsFromYaml(rawYaml: string): string {
  return rawYaml
    .replace(/^schema_version:\s*\d+\r?\n/m, '')
    .replace(/\r?\neconomics:[\s\S]*?(?=\r?\n[a-z_]+:|\s*$)/, '')
    .replace(/\r?\nunderwriting:[\s\S]*?(?=\r?\n[a-z_]+:|\s*$)/, '')
    .replace(/\r?\nwelfare:[\s\S]*?(?=\r?\n[a-z_]+:|\s*$)/, '');
}

function createSeededTempDb(templateDbPath: string, tmpDir: string, name = 'test.db'): string {
  const dbPath = path.join(tmpDir, name);
  fs.copyFileSync(templateDbPath, dbPath);
  return dbPath;
}

function downgradeDbToLegacyV7(dbPath: string, mutatePolicy?: (policy: any, rawYaml: string) => { policy: any; yaml: string }) {
  const db = new Database(dbPath);
  try {
    const activeRow = db.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('active_policy') as {
      value_json: string;
    };
    const activePolicy = JSON.parse(activeRow.value_json);
    delete activePolicy.economics;
    delete activePolicy.underwriting;
    delete activePolicy.welfare;
    delete activePolicy.schema_version;
    if (activePolicy.bands?.D) {
      activePolicy.bands.D.apr = 0.30;
    }

    const polVerRows = db.prepare('SELECT id, version, status, data_json FROM policy_versions ORDER BY version').all() as Array<{
      id: string;
      version: number;
      status: string;
      data_json: string;
    }>;

    let finalPolicy = activePolicy;
    for (const row of polVerRows) {
      const rec = JSON.parse(row.data_json);
      let legacyYaml = stripEconomicsFromYaml(rec.yaml);
      if (mutatePolicy) {
        const mutated = mutatePolicy(finalPolicy, legacyYaml);
        finalPolicy = mutated.policy;
        legacyYaml = mutated.yaml;
      }
      rec.yaml = legacyYaml;
      db.prepare('UPDATE policy_versions SET data_json = ? WHERE id = ?').run(JSON.stringify(rec), row.id);
    }

    db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(finalPolicy), 'active_policy');
    db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(7), 'store_schema_version');
    db.prepare('DELETE FROM meta_kv WHERE key = ?').run('policy_schema_version');
  } finally {
    db.close();
  }
}

async function main() {
  const defaultPolicy = parsePolicyYaml(loadDefaultPolicyYaml());
  const templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wph-tpl-'));
  const templateDbPath = path.join(templateDir, 'template.db');
  {
    const tpl = new AdaptiveCreditStore(false, templateDbPath);
    tpl.saveSnapshot();
    tpl.close();
  }

  try {
  // -------------------------------------------------------------------------
  // 1. Legacy v7 DB without economics or schema_version migrates cleanly
  //    without wiping pre-migration data
  // -------------------------------------------------------------------------
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wph-mig-'));
    try {
      const dbPath = createSeededTempDb(templateDbPath, tmpDir, 'legacy-v7.db');

      // Add extra pre-migration data (consent, case, audit row) and verify it survives migration
      const pre = new AdaptiveCreditStore(true, dbPath);
      const extraConsent = pre.grantConsent({
        merchant_id: 'm_ramesh',
        type: 'contact',
        language: 'en',
        text_version: 'v1.0',
        trace_id: 'tr_pre_mig',
      });
      const extraCaseId = newId('case_pre');
      pre.cases.push({
        id: extraCaseId,
        merchant_id: 'm_ramesh',
        kind: 'complaint',
        proposed_by: 'human',
        payload_json: { note: 'pre-migration case' },
        rationale: 'Pre-migration test case',
        status: 'open',
        assigned_to: 'ops_analyst_01',
        decided_by: null,
        decided_at: null,
        trace_id: 'tr_pre_mig',
        created_at: new Date().toISOString(),
      });
      const preMerchantsCount = pre.merchants.size;
      const preLedgerCount = pre.ledger.all().length;
      const preAuditCount = pre.auditLog.all().length;
      pre.saveSnapshot();
      pre.close();

      downgradeDbToLegacyV7(dbPath);

      const s1 = new AdaptiveCreditStore(true, dbPath);
      try {
        assert.equal(s1.merchants.size, preMerchantsCount, 'Pre-migration merchants must be preserved');
        assert.equal(s1.ledger.all().length, preLedgerCount, 'Pre-migration ledger must be preserved');
        assert.ok(
          s1.consents.some((c) => c.id === extraConsent.id),
          'Pre-migration consent must be preserved'
        );
        assert.ok(
          s1.cases.some((c) => c.id === extraCaseId),
          'Pre-migration case must be preserved'
        );
        assert.deepEqual(
          s1.activePolicy.economics,
          defaultPolicy.economics,
          'Migrated activePolicy.economics must equal default economics'
        );
        assert.equal(s1.activePolicy.schema_version, 4, 'Migrated activePolicy.schema_version must be 4');
        assert.equal(s1.activePolicy.collection_mode, 'settle_then_sweep');
        assert.deepEqual(s1.activePolicy.collection, defaultPolicy.collection);

        const sim = runCreditBehaviourSimulation(
          { shock_depth_pct: 65, shock_length_days: 7, merchant_count: 40, seed: 42, scenario: 'mixed_shock' },
          s1.activePolicy
        );
        assert.ok(Number.isFinite(sim.summary.adaptive_agent_contribution_margin_inr));

        for (const pv of s1.policyVersions) {
          const parsedPv = parsePolicyYaml(pv.yaml);
          assert.ok(parsedPv.economics, `Migrated policyVersions[${pv.version}] YAML must pass strict parsePolicyYaml`);
        }

        const chain1 = s1.verifyAuditHashChain();
        assert.equal(chain1.valid, true, 'Audit hash chain must remain valid after migration');

        const migAudits1 = s1.auditLog.all().filter((a) => a.action === 'policy.schema_migrated');
        assert.equal(migAudits1.length, 1, 'Expected exactly one policy.schema_migrated audit entry');
        assert.ok(s1.auditLog.all().length >= preAuditCount + 1, 'Pre-migration audit rows must be preserved');
      } finally {
        s1.close();
      }

      // Reopen a second time: no duplicate migration audit row, meta_kv versions persisted
      const s2 = new AdaptiveCreditStore(true, dbPath);
      try {
        const migAudits2 = s2.auditLog.all().filter((a) => a.action === 'policy.schema_migrated');
        assert.equal(migAudits2.length, 1, 'Reopening migrated DB must not duplicate policy.schema_migrated');
        assert.equal(s2.verifyAuditHashChain().valid, true);

        const rawDb = new Database(dbPath, { readonly: true });
        try {
          const storeVer = JSON.parse(
            (rawDb.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('store_schema_version') as { value_json: string })
              .value_json
          );
          const polVer = JSON.parse(
            (rawDb.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('policy_schema_version') as { value_json: string })
              .value_json
          );
          assert.equal(storeVer, 9);
          assert.equal(storeVer, SQLITE_STORE_SCHEMA_VERSION);
          assert.equal(polVer, 4);
        } finally {
          rawDb.close();
        }
      } finally {
        s2.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // 2. v2 -> v3 migration strips mandate_recovery_rate_on_leakage & injects collection_mode + collection,
  //    and corrupt v3 policy throws PolicySchemaError (POLICY_SCHEMA_INVALID)
  // -------------------------------------------------------------------------
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wph-v2-v3-'));
    try {
      const dbPathV2 = createSeededTempDb(templateDbPath, tmpDir, 'legacy-v2.db');
      const db = new Database(dbPathV2);
      try {
        const row = db.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('active_policy') as {
          value_json: string;
        };
        const pol = JSON.parse(row.value_json);
        pol.schema_version = 2;
        delete pol.collection_mode;
        delete pol.collection;
        pol.economics.mandate_recovery_rate_on_leakage = 0.75;
        db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(pol), 'active_policy');
        db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(8), 'store_schema_version');
        db.prepare(
          'INSERT INTO meta_kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'
        ).run('policy_schema_version', JSON.stringify(2), new Date().toISOString());
      } finally {
        db.close();
      }

      const migratedV2 = new AdaptiveCreditStore(true, dbPathV2);
      try {
        assert.equal(migratedV2.activePolicy.schema_version, 4);
        assert.equal(migratedV2.activePolicy.collection_mode, 'settle_then_sweep');
        assert.deepEqual(migratedV2.activePolicy.collection, defaultPolicy.collection);
        assert.equal(
          'mandate_recovery_rate_on_leakage' in migratedV2.activePolicy.economics,
          false,
          'v2 -> v4 migration must strip mandate_recovery_rate_on_leakage'
        );
      } finally {
        migratedV2.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 2b. v3 (bands.D.apr: 0.30) -> v4 clean migration AND v3 (bands.D.apr: 0.32) -> v4 fail-fast PolicySchemaError
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wph-v3-v4-'));
    try {
      const dbPathV3Clean = createSeededTempDb(templateDbPath, tmpDir, 'legacy-v3-clean.db');
      {
        const db = new Database(dbPathV3Clean);
        try {
          const row = db.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('active_policy') as {
            value_json: string;
          };
          const pol = JSON.parse(row.value_json);
          pol.schema_version = 3;
          pol.bands.D.apr = 0.30;
          delete pol.underwriting;
          delete pol.welfare;
          db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(pol), 'active_policy');
          db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(9), 'store_schema_version');
          db.prepare(
            'INSERT INTO meta_kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'
          ).run('policy_schema_version', JSON.stringify(3), new Date().toISOString());
        } finally {
          db.close();
        }
      }
      const migratedV3 = new AdaptiveCreditStore(true, dbPathV3Clean);
      try {
        assert.equal(migratedV3.activePolicy.schema_version, 4);
        assert.deepEqual(migratedV3.activePolicy.underwriting, defaultPolicy.underwriting);
        assert.deepEqual(migratedV3.activePolicy.welfare, defaultPolicy.welfare);
      } finally {
        migratedV3.close();
      }

      const dbPathV3HighApr = createSeededTempDb(templateDbPath, tmpDir, 'legacy-v3-high-apr.db');
      {
        const db = new Database(dbPathV3HighApr);
        try {
          const row = db.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('active_policy') as {
            value_json: string;
          };
          const pol = JSON.parse(row.value_json);
          pol.schema_version = 3;
          pol.bands.D.apr = 0.32;
          delete pol.underwriting;
          delete pol.welfare;
          db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(pol), 'active_policy');
          db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(9), 'store_schema_version');
          db.prepare(
            'INSERT INTO meta_kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'
          ).run('policy_schema_version', JSON.stringify(3), new Date().toISOString());
        } finally {
          db.close();
        }
      }
      assert.throws(
        () => new AdaptiveCreditStore(true, dbPathV3HighApr),
        (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
        'v3 (bands.D.apr: 0.32) -> v4 migration must fail fast instead of silently lowering bands.D.apr'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wph-corrupt-v3-'));
    try {
      const dbPath = createSeededTempDb(templateDbPath, tmpDir);
      const db = new Database(dbPath);
      try {
        const row = db.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('active_policy') as {
          value_json: string;
        };
        const pol = JSON.parse(row.value_json);
        pol.schema_version = 3;
        delete pol.economics;
        db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(pol), 'active_policy');
        db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(9), 'store_schema_version');
        db.prepare(
          'INSERT INTO meta_kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'
        ).run('policy_schema_version', JSON.stringify(3), new Date().toISOString());
      } finally {
        db.close();
      }

      assert.throws(
        () => new AdaptiveCreditStore(true, dbPath),
        (err: unknown) =>
          err instanceof PolicySchemaError &&
          err.code === 'POLICY_SCHEMA_INVALID' &&
          /economics/i.test(err.message),
        'Corrupt v3 policy without economics must throw PolicySchemaError instead of silently reseeding'
      );

      // Corrupt v3 policy missing collection_mode
      const dbPathNoMode = createSeededTempDb(templateDbPath, tmpDir, 'corrupt-v3-nomode.db');
      const db2 = new Database(dbPathNoMode);
      try {
        const row = db2.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('active_policy') as {
          value_json: string;
        };
        const pol = JSON.parse(row.value_json);
        pol.schema_version = 3;
        delete pol.collection_mode;
        db2.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(pol), 'active_policy');
      } finally {
        db2.close();
      }
      assert.throws(
        () => new AdaptiveCreditStore(true, dbPathNoMode),
        (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
        'Corrupt v3 policy missing collection_mode must throw PolicySchemaError'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // 3. Invalid economics values in legacy v1 DB and v2 DB throw PolicySchemaError
  // -------------------------------------------------------------------------
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wph-bad-econ-'));
    try {
      // Legacy v1 DB where bands.A.apr (0.05) < default economics.cost_of_funds_annual (0.115)
      const dbV1 = createSeededTempDb(templateDbPath, tmpDir, 'legacy-bad-apr.db');
      downgradeDbToLegacyV7(dbV1, (pol, yml) => {
        pol.bands.A.apr = 0.05;
        const nextYml = yml.replace(/(A:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+apr:\s*)[0-9.]+/, '$10.05');
        return { policy: pol, yaml: nextYml };
      });
      assert.throws(
        () => new AdaptiveCreditStore(true, dbV1),
        (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
        'Legacy v1 DB violating cost_of_funds_annual refinement must throw PolicySchemaError'
      );

      // v2 DB with invalid economics.lgd: 1.5
      const dbV2 = createSeededTempDb(templateDbPath, tmpDir, 'v2-bad-lgd.db');
      const db = new Database(dbV2);
      try {
        const row = db.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('active_policy') as {
          value_json: string;
        };
        const pol = JSON.parse(row.value_json);
        pol.schema_version = 2;
        pol.economics.lgd = 1.5;
        db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(pol), 'active_policy');
      } finally {
        db.close();
      }
      assert.throws(
        () => new AdaptiveCreditStore(true, dbV2),
        (err: unknown) => err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_INVALID',
        'v2 DB with economics.lgd = 1.5 must throw PolicySchemaError'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // 4. Unsupported future / corrupt schema versions throw StoreSchemaError / PolicySchemaError
  // -------------------------------------------------------------------------
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wph-future-'));
    try {
      const dbFutureStore = createSeededTempDb(templateDbPath, tmpDir, 'future-store.db');
      {
        const db = new Database(dbFutureStore);
        db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(99), 'store_schema_version');
        db.close();
      }
      assert.throws(
        () => new AdaptiveCreditStore(true, dbFutureStore),
        (err: unknown) =>
          err instanceof StoreSchemaError && err.code === 'STORE_SCHEMA_UNSUPPORTED_VERSION',
        'Unsupported future store_schema_version=99 must throw StoreSchemaError'
      );

      const dbBadStore = createSeededTempDb(templateDbPath, tmpDir, 'bad-store.db');
      {
        const db = new Database(dbBadStore);
        db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify('bad'), 'store_schema_version');
        db.close();
      }
      assert.throws(
        () => new AdaptiveCreditStore(true, dbBadStore),
        (err: unknown) => err instanceof StoreSchemaError,
        'Corrupt store_schema_version="bad" must throw StoreSchemaError'
      );

      const dbFuturePolicy = createSeededTempDb(templateDbPath, tmpDir, 'future-policy.db');
      {
        const db = new Database(dbFuturePolicy);
        const row = db.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get('active_policy') as {
          value_json: string;
        };
        const pol = JSON.parse(row.value_json);
        pol.schema_version = 99;
        db.prepare('UPDATE meta_kv SET value_json = ? WHERE key = ?').run(JSON.stringify(pol), 'active_policy');
        db.close();
      }
      assert.throws(
        () => new AdaptiveCreditStore(true, dbFuturePolicy),
        (err: unknown) =>
          err instanceof PolicySchemaError && err.code === 'POLICY_SCHEMA_UNSUPPORTED_VERSION',
        'Unsupported future active_policy.schema_version=99 must throw PolicySchemaError'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // 5. parsePolicyYaml without economics still throws PolicySchemaError matching Invalid policy.yaml
  // -------------------------------------------------------------------------
  {
    const rawYaml = loadDefaultPolicyYaml();
    const withoutEconomics = stripEconomicsFromYaml(rawYaml);
    assert.throws(
      () => parsePolicyYaml(withoutEconomics),
      (err: unknown) =>
        err instanceof PolicySchemaError &&
        err.code === 'POLICY_SCHEMA_INVALID' &&
        /Invalid policy\.yaml/.test(err.message),
      'parsePolicyYaml without economics must throw PolicySchemaError matching "Invalid policy.yaml"'
    );
  }

  // -------------------------------------------------------------------------
  // 6. close() is idempotent & releases handles on Windows;
  //    new AdaptiveCreditStore(false) defaults to ':memory:' and does not touch .data
  // -------------------------------------------------------------------------
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-wph-close-'));
    const dbPath = path.join(tmpDir, 'close-test.db');
    const s = new AdaptiveCreditStore(true, dbPath);
    s.saveSnapshot();
    s.close();
    s.close(); // idempotent
    fs.rmSync(tmpDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(tmpDir), false, 'Temp DB directory must be removed cleanly after close()');

    const defaultDbPath = path.resolve(process.cwd(), '.data', 'adaptive_credit.db');
    const existedBefore = fs.existsSync(defaultDbPath);
    const mtimeBefore = existedBefore ? fs.statSync(defaultDbPath).mtimeMs : null;

    const memStore = new AdaptiveCreditStore(false);
    try {
      assert.equal(memStore.sqlite.dbPath, ':memory:', 'AdaptiveCreditStore(false) must default to :memory:');
      if (!existedBefore) {
        assert.equal(fs.existsSync(defaultDbPath), false, 'AdaptiveCreditStore(false) must not create .data/adaptive_credit.db');
      } else {
        assert.equal(fs.statSync(defaultDbPath).mtimeMs, mtimeBefore, 'AdaptiveCreditStore(false) must not touch .data/adaptive_credit.db');
      }
    } finally {
      memStore.close();
    }
  }

  // -------------------------------------------------------------------------
  // 7. Direct runCreditBehaviourSimulation without economics throws clear error
  // -------------------------------------------------------------------------
  {
    assert.throws(
      () =>
        runCreditBehaviourSimulation(
          { shock_depth_pct: 65, shock_length_days: 7, merchant_count: 40, seed: 42, scenario: 'mixed_shock' },
          { ...defaultPolicy, economics: undefined as any }
        ),
      /missing required economics block/,
      'runCreditBehaviourSimulation must throw a clear error when policy.economics is missing'
    );
  }

  console.log('wpH.hygiene.test.ts PASSED!');
  } finally {
    fs.rmSync(templateDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
