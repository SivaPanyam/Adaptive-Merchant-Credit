import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  AuditLogEntry,
  CaseRecord,
  ClosedDayRecord,
  ConsentRecord,
  CreditLine,
  DecisionRecord,
  DrawRecord,
  FraudFlagRecord,
  HolidayEventRecord,
  KFSDocument,
  LedgerEntry,
  MandateCollectionRecord,
  Merchant,
  MerchantFairnessAttributes,
  MessageRecord,
  PolicyConfig,
  PolicyVersionRecord,
  RepaymentRun,
  SettlementDaily,
  StressEvent,
  TransactionRecord,
} from '../shared/types.ts';
import type { TrainedRiskBundle } from './riskEngine.ts';
import {
  migrateAndValidatePolicy,
  migratePolicyYamlIfLegacy,
  POLICY_SCHEMA_VERSION,
} from './policyEngine.ts';

export interface OutboxRecord {
  id: string;
  kind: 'disburse' | 'collect' | 'compensating_reversal';
  entity_id: string;
  idempotency_key: string;
  payload_json: Record<string, unknown>;
  status: 'pending' | 'settled' | 'failed' | 'reversed';
  attempts: number;
  next_retry_at: string;
  last_error: string | null;
  external_ref: string | null;
  created_at: string;
  updated_at: string;
}

export interface PersistedStoreState {
  schemaVersion: number;
  merchants: Array<[string, Merchant]>;
  fairnessAttributes: Array<[string, MerchantFairnessAttributes]>;
  settlements: Array<[string, SettlementDaily[]]>;
  transactions: TransactionRecord[];
  consents: ConsentRecord[];
  decisions: DecisionRecord[];
  lines: Array<[string, CreditLine]>;
  draws: DrawRecord[];
  ledger: readonly LedgerEntry[];
  repaymentRuns: RepaymentRun[];
  mandateCollections: MandateCollectionRecord[];
  holidayEvents: HolidayEventRecord[];
  stressEvents: StressEvent[];
  cases: CaseRecord[];
  messages: MessageRecord[];
  closedDays: ClosedDayRecord[];
  fraudFlags: Array<[string, FraudFlagRecord]>;
  kfsDocuments: Array<[string, KFSDocument]>;
  policyVersions: PolicyVersionRecord[];
  auditLog: readonly AuditLogEntry[];
  activePolicy: PolicyConfig;
  riskModel: TrainedRiskBundle;
}

export interface StoreMigrationInfo {
  needed: boolean;
  fromStoreVersion: number;
  toStoreVersion: number;
  policyMigrated: boolean;
  policyFromVersion: number;
  policyToVersion: number;
  policyVersionsMigrated: number;
}

export interface LoadedStoreState extends PersistedStoreState {
  migration: StoreMigrationInfo;
}

export const SQLITE_STORE_SCHEMA_VERSION = 9;
export const MIN_SUPPORTED_STORE_SCHEMA_VERSION = 7;

export type StoreSchemaErrorCode = 'STORE_SCHEMA_UNSUPPORTED_VERSION' | 'STORE_STATE_CORRUPT';

export class StoreSchemaError extends Error {
  readonly code: StoreSchemaErrorCode;

  constructor(code: StoreSchemaErrorCode, message: string) {
    super(message);
    this.name = 'StoreSchemaError';
    this.code = code;
  }
}

export class SqlitePersistence {
  readonly db: Database.Database;
  readonly dbPath: string;
  private closed = false;

  constructor(
    dbPath = process.env.SQLITE_DB_PATH ||
      (process.env.VERCEL
        ? path.join(os.tmpdir(), 'adaptive_credit.db')
        : path.resolve(process.cwd(), '.data', 'adaptive_credit.db'))
  ) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.runMigrations();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.db.open) {
        this.db.close();
      }
    } catch {
      // Idempotent close
    }
  }

  private runMigrations() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = new Set<number>(
      this.db
        .prepare('SELECT version FROM schema_migrations')
        .all()
        .map((r: any) => Number(r.version))
    );

    const migrations: Array<{ version: number; name: string; sql: string }> = [
      {
        version: 1,
        name: 'initial_relational_tables_and_outbox',
        sql: `
          CREATE TABLE IF NOT EXISTS meta_kv (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS merchants (
            id TEXT PRIMARY KEY,
            phone_masked TEXT,
            status TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS fairness_attributes (
            merchant_id TEXT PRIMARY KEY,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS settlements_daily (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            date TEXT NOT NULL,
            net_settlement INTEGER NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_settl_m_date ON settlements_daily(merchant_id, date);
          CREATE TABLE IF NOT EXISTS transactions (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            date TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_txn_m_date ON transactions(merchant_id, date);
          CREATE TABLE IF NOT EXISTS consents (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            type TEXT NOT NULL,
            granted_at TEXT NOT NULL,
            revoked_at TEXT,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS decisions (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            band TEXT NOT NULL,
            created_at TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS credit_lines (
            merchant_id TEXT PRIMARY KEY,
            line_id TEXT UNIQUE NOT NULL,
            status TEXT NOT NULL,
            outstanding_principal INTEGER NOT NULL,
            accrued_interest INTEGER NOT NULL,
            arrears INTEGER NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS draws (
            id TEXT PRIMARY KEY,
            line_id TEXT NOT NULL,
            merchant_id TEXT NOT NULL,
            status TEXT NOT NULL,
            due_by TEXT NOT NULL,
            outstanding_principal INTEGER NOT NULL,
            accrued_interest INTEGER NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS ledger_entries (
            id TEXT PRIMARY KEY,
            line_id TEXT NOT NULL,
            merchant_id TEXT NOT NULL,
            draw_id TEXT,
            type TEXT NOT NULL,
            amount INTEGER NOT NULL,
            principal_component INTEGER NOT NULL,
            interest_component INTEGER NOT NULL,
            balance_after INTEGER NOT NULL,
            value_date TEXT NOT NULL,
            ref TEXT NOT NULL,
            idempotency_key TEXT UNIQUE NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_ledger_line_date ON ledger_entries(line_id, value_date);
          CREATE TABLE IF NOT EXISTS repayment_runs (
            run_key TEXT PRIMARY KEY,
            line_id TEXT NOT NULL,
            merchant_id TEXT NOT NULL,
            date TEXT NOT NULL,
            state TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS holiday_events (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            status TEXT NOT NULL,
            start_date TEXT NOT NULL,
            end_date TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS stress_events (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            level TEXT NOT NULL,
            state TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS cases (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            status TEXT NOT NULL,
            sent_at TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS closed_days (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            start_date TEXT NOT NULL,
            end_date TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS fraud_flags (
            merchant_id TEXT PRIMARY KEY,
            score INTEGER NOT NULL,
            status TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS kfs_documents (
            id TEXT PRIMARY KEY,
            merchant_id TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS policy_versions (
            id TEXT PRIMARY KEY,
            version INTEGER UNIQUE NOT NULL,
            status TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS audit_log (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT UNIQUE NOT NULL,
            action TEXT NOT NULL,
            entity TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            entry_hash TEXT NOT NULL,
            ts TEXT NOT NULL,
            data_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS adapter_outbox (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            idempotency_key TEXT UNIQUE NOT NULL,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_retry_at TEXT NOT NULL,
            last_error TEXT,
            external_ref TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `,
      },
      {
        version: 2,
        name: 'add_mandate_collections_table',
        sql: `
          CREATE TABLE IF NOT EXISTS mandate_collections (
            id TEXT PRIMARY KEY,
            run_key TEXT NOT NULL,
            line_id TEXT NOT NULL,
            merchant_id TEXT NOT NULL,
            status TEXT NOT NULL,
            due_date TEXT NOT NULL,
            earliest_debit_at_iso TEXT,
            data_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_mandate_col_merchant_status ON mandate_collections(merchant_id, status);
          CREATE INDEX IF NOT EXISTS idx_mandate_col_run_key ON mandate_collections(run_key);
          CREATE INDEX IF NOT EXISTS idx_mandate_col_earliest ON mandate_collections(status, earliest_debit_at_iso);
        `,
      },
    ];

    for (const mig of migrations) {
      if (!applied.has(mig.version)) {
        const tx = this.db.transaction(() => {
          this.db.exec(mig.sql);
          this.db
            .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
            .run(mig.version, mig.name, new Date().toISOString());
        });
        tx();
      }
    }
  }

  private parseJsonOrCorrupt<T>(rawJson: string, label: string): T {
    try {
      return JSON.parse(rawJson) as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StoreSchemaError('STORE_STATE_CORRUPT', `Malformed JSON in ${label}: ${msg}`);
    }
  }

  private readKvStrict<T>(key: string, required: true): T;
  private readKvStrict<T>(key: string, required: false): T | null;
  private readKvStrict<T>(key: string, required: boolean): T | null {
    const row = this.db.prepare('SELECT value_json FROM meta_kv WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) {
      if (required) {
        throw new StoreSchemaError('STORE_STATE_CORRUPT', `Missing required meta_kv entry '${key}'.`);
      }
      return null;
    }
    return this.parseJsonOrCorrupt<T>(row.value_json, `meta_kv.${key}`);
  }

  loadState(): LoadedStoreState | null {
    const verRow = this.db
      .prepare('SELECT value_json FROM meta_kv WHERE key = ?')
      .get('store_schema_version') as { value_json: string } | undefined;

    // Brand-new database: allow store to seed cleanly.
    if (!verRow) {
      return null;
    }

    const storeVer = this.parseJsonOrCorrupt<unknown>(verRow.value_json, 'meta_kv.store_schema_version');
    if (typeof storeVer !== 'number' || !Number.isInteger(storeVer) || storeVer < 1) {
      throw new StoreSchemaError(
        'STORE_STATE_CORRUPT',
        `Invalid store_schema_version value: ${JSON.stringify(storeVer)}.`
      );
    }
    if (storeVer < MIN_SUPPORTED_STORE_SCHEMA_VERSION || storeVer > SQLITE_STORE_SCHEMA_VERSION) {
      throw new StoreSchemaError(
        'STORE_SCHEMA_UNSUPPORTED_VERSION',
        `Unsupported store_schema_version ${storeVer} (supported: ${MIN_SUPPORTED_STORE_SCHEMA_VERSION}..${SQLITE_STORE_SCHEMA_VERSION}).`
      );
    }

    const rawActivePolicy = this.readKvStrict<unknown>('active_policy', true);
    const riskModel = this.readKvStrict<TrainedRiskBundle>('risk_model', true);
    if (!riskModel || typeof riskModel !== 'object' || Array.isArray(riskModel)) {
      throw new StoreSchemaError('STORE_STATE_CORRUPT', 'Invalid persisted risk_model object in meta_kv.');
    }

    const storedPolicyVerRaw = this.readKvStrict<unknown>('policy_schema_version', false);
    const storedPolicyVer = storedPolicyVerRaw === null ? undefined : (storedPolicyVerRaw as number);

    // Let PolicySchemaError propagate without catching or reseeding.
    const policyMig = migrateAndValidatePolicy(rawActivePolicy, storedPolicyVer);

    const merchants = (
      this.db.prepare('SELECT id, data_json FROM merchants').all() as Array<{ id: string; data_json: string }>
    ).map((r) => [r.id, this.parseJsonOrCorrupt<Merchant>(r.data_json, `merchants[${r.id}]`)] as [string, Merchant]);

    const fairnessAttributes = (
      this.db.prepare('SELECT merchant_id, data_json FROM fairness_attributes').all() as Array<{
        merchant_id: string;
        data_json: string;
      }>
    ).map(
      (r) =>
        [
          r.merchant_id,
          this.parseJsonOrCorrupt<MerchantFairnessAttributes>(r.data_json, `fairness_attributes[${r.merchant_id}]`),
        ] as [string, MerchantFairnessAttributes]
    );

    const settRows = this.db
      .prepare('SELECT merchant_id, data_json FROM settlements_daily ORDER BY merchant_id, date')
      .all() as Array<{ merchant_id: string; data_json: string }>;
    const settlementsMap = new Map<string, SettlementDaily[]>();
    for (const r of settRows) {
      const arr = settlementsMap.get(r.merchant_id) ?? [];
      arr.push(this.parseJsonOrCorrupt<SettlementDaily>(r.data_json, `settlements_daily[${r.merchant_id}]`));
      settlementsMap.set(r.merchant_id, arr);
    }

    const parseList = <T>(sql: string, tableName: string): T[] =>
      (this.db.prepare(sql).all() as Array<{ data_json: string }>).map((r, idx) =>
        this.parseJsonOrCorrupt<T>(r.data_json, `${tableName}[${idx}]`)
      );

    const lines = (
      this.db.prepare('SELECT merchant_id, data_json FROM credit_lines').all() as Array<{
        merchant_id: string;
        data_json: string;
      }>
    ).map(
      (r) =>
        [r.merchant_id, this.parseJsonOrCorrupt<CreditLine>(r.data_json, `credit_lines[${r.merchant_id}]`)] as [
          string,
          CreditLine,
        ]
    );

    const fraudFlags = (
      this.db.prepare('SELECT merchant_id, data_json FROM fraud_flags').all() as Array<{
        merchant_id: string;
        data_json: string;
      }>
    ).map(
      (r) =>
        [r.merchant_id, this.parseJsonOrCorrupt<FraudFlagRecord>(r.data_json, `fraud_flags[${r.merchant_id}]`)] as [
          string,
          FraudFlagRecord,
        ]
    );

    const kfsDocuments = (
      this.db.prepare('SELECT id, data_json FROM kfs_documents').all() as Array<{ id: string; data_json: string }>
    ).map((r) => [r.id, this.parseJsonOrCorrupt<KFSDocument>(r.data_json, `kfs_documents[${r.id}]`)] as [string, KFSDocument]);

    const rawPolicyVersions = parseList<PolicyVersionRecord>(
      'SELECT data_json FROM policy_versions ORDER BY version',
      'policy_versions'
    );
    let policyVersionsMigrated = 0;
    const policyVersions = rawPolicyVersions.map((pv) => {
      const res = migratePolicyYamlIfLegacy(pv.yaml, `policy_versions[v${pv.version}]`);
      if (res.migrated) {
        policyVersionsMigrated += 1;
        return { ...pv, yaml: res.yaml };
      }
      return pv;
    });

    const migrationNeeded =
      storeVer !== SQLITE_STORE_SCHEMA_VERSION ||
      policyMig.migrated ||
      policyVersionsMigrated > 0 ||
      storedPolicyVer !== POLICY_SCHEMA_VERSION;

    return {
      schemaVersion: SQLITE_STORE_SCHEMA_VERSION,
      merchants,
      fairnessAttributes,
      settlements: Array.from(settlementsMap.entries()),
      transactions: parseList<TransactionRecord>('SELECT data_json FROM transactions', 'transactions'),
      consents: parseList<ConsentRecord>('SELECT data_json FROM consents', 'consents'),
      decisions: parseList<DecisionRecord>('SELECT data_json FROM decisions', 'decisions'),
      lines,
      draws: parseList<DrawRecord>('SELECT data_json FROM draws', 'draws'),
      ledger: parseList<LedgerEntry>('SELECT data_json FROM ledger_entries ORDER BY rowid', 'ledger_entries'),
      repaymentRuns: parseList<RepaymentRun>('SELECT data_json FROM repayment_runs', 'repayment_runs'),
      mandateCollections: parseList<MandateCollectionRecord>(
        'SELECT data_json FROM mandate_collections',
        'mandate_collections'
      ),
      holidayEvents: parseList<HolidayEventRecord>('SELECT data_json FROM holiday_events', 'holiday_events'),
      stressEvents: parseList<StressEvent>('SELECT data_json FROM stress_events', 'stress_events'),
      cases: parseList<CaseRecord>('SELECT data_json FROM cases', 'cases'),
      messages: parseList<MessageRecord>('SELECT data_json FROM messages', 'messages'),
      closedDays: parseList<ClosedDayRecord>('SELECT data_json FROM closed_days', 'closed_days'),
      fraudFlags,
      kfsDocuments,
      policyVersions,
      auditLog: parseList<AuditLogEntry>('SELECT data_json FROM audit_log ORDER BY seq', 'audit_log'),
      activePolicy: policyMig.policy,
      riskModel,
      migration: {
        needed: migrationNeeded,
        fromStoreVersion: storeVer,
        toStoreVersion: SQLITE_STORE_SCHEMA_VERSION,
        policyMigrated: policyMig.migrated,
        policyFromVersion: policyMig.fromVersion,
        policyToVersion: policyMig.toVersion,
        policyVersionsMigrated,
      },
    };
  }

  saveStateAtomic(state: PersistedStoreState) {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const clearTables = [
        'merchants',
        'fairness_attributes',
        'settlements_daily',
        'transactions',
        'consents',
        'decisions',
        'credit_lines',
        'draws',
        'ledger_entries',
        'repayment_runs',
        'mandate_collections',
        'holiday_events',
        'stress_events',
        'cases',
        'messages',
        'closed_days',
        'fraud_flags',
        'kfs_documents',
        'policy_versions',
        'audit_log',
      ];
      for (const tbl of clearTables) {
        this.db.prepare(`DELETE FROM ${tbl}`).run();
      }

      const insMerchant = this.db.prepare(
        'INSERT INTO merchants (id, phone_masked, status, data_json) VALUES (?, ?, ?, ?)'
      );
      for (const [id, m] of state.merchants) {
        insMerchant.run(id, m.phone_masked ?? null, m.status, JSON.stringify(m));
      }

      const insFair = this.db.prepare(
        'INSERT INTO fairness_attributes (merchant_id, data_json) VALUES (?, ?)'
      );
      for (const [id, f] of state.fairnessAttributes) {
        insFair.run(id, JSON.stringify(f));
      }

      const insSett = this.db.prepare(
        'INSERT INTO settlements_daily (id, merchant_id, date, net_settlement, data_json) VALUES (?, ?, ?, ?, ?)'
      );
      for (const [mId, list] of state.settlements) {
        for (const s of list) {
          insSett.run(s.id, mId, s.date, s.net_settlement, JSON.stringify(s));
        }
      }

      const insTxn = this.db.prepare(
        'INSERT INTO transactions (id, merchant_id, date, data_json) VALUES (?, ?, ?, ?)'
      );
      for (const t of state.transactions) {
        insTxn.run(t.id, t.merchant_id, t.date, JSON.stringify(t));
      }

      const insCon = this.db.prepare(
        'INSERT INTO consents (id, merchant_id, type, granted_at, revoked_at, data_json) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const c of state.consents) {
        insCon.run(c.id, c.merchant_id, c.type, c.granted_at, c.revoked_at, JSON.stringify(c));
      }

      const insDec = this.db.prepare(
        'INSERT INTO decisions (id, merchant_id, band, created_at, data_json) VALUES (?, ?, ?, ?, ?)'
      );
      for (const d of state.decisions) {
        insDec.run(d.id, d.merchant_id, d.band, d.created_at, JSON.stringify(d));
      }

      const insLine = this.db.prepare(
        'INSERT INTO credit_lines (merchant_id, line_id, status, outstanding_principal, accrued_interest, arrears, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      for (const [mId, l] of state.lines) {
        insLine.run(
          mId,
          l.id,
          l.status,
          l.outstanding_principal,
          l.accrued_interest,
          l.arrears,
          JSON.stringify(l)
        );
      }

      const insDraw = this.db.prepare(
        'INSERT INTO draws (id, line_id, merchant_id, status, due_by, outstanding_principal, accrued_interest, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const d of state.draws) {
        insDraw.run(
          d.id,
          d.line_id,
          d.merchant_id,
          d.status,
          d.due_by,
          d.outstanding_principal,
          d.accrued_interest,
          JSON.stringify(d)
        );
      }

      const insLed = this.db.prepare(
        'INSERT INTO ledger_entries (id, line_id, merchant_id, draw_id, type, amount, principal_component, interest_component, balance_after, value_date, ref, idempotency_key, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const e of state.ledger) {
        insLed.run(
          e.id,
          e.line_id,
          e.merchant_id,
          e.draw_id,
          e.type,
          e.amount,
          e.principal_component,
          e.interest_component,
          e.balance_after,
          e.value_date,
          e.ref,
          e.idempotency_key,
          JSON.stringify(e)
        );
      }

      const insRun = this.db.prepare(
        'INSERT INTO repayment_runs (run_key, line_id, merchant_id, date, state, data_json) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const r of state.repaymentRuns) {
        insRun.run(r.run_key, r.line_id, r.merchant_id, r.date, r.state, JSON.stringify(r));
      }

      const insMnd = this.db.prepare(
        'INSERT INTO mandate_collections (id, run_key, line_id, merchant_id, status, due_date, earliest_debit_at_iso, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const c of state.mandateCollections) {
        insMnd.run(
          c.id,
          c.run_key,
          c.line_id,
          c.merchant_id,
          c.status,
          c.due_date,
          c.earliest_debit_at_iso,
          JSON.stringify(c)
        );
      }

      const insHol = this.db.prepare(
        'INSERT INTO holiday_events (id, merchant_id, status, start_date, end_date, data_json) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const h of state.holidayEvents) {
        insHol.run(h.id, h.merchant_id, h.status, h.start_date, h.end_date, JSON.stringify(h));
      }

      const insStr = this.db.prepare(
        'INSERT INTO stress_events (id, merchant_id, level, state, data_json) VALUES (?, ?, ?, ?, ?)'
      );
      for (const s of state.stressEvents) {
        insStr.run(s.id, s.merchant_id, s.level, s.state, JSON.stringify(s));
      }

      const insCase = this.db.prepare(
        'INSERT INTO cases (id, merchant_id, kind, status, data_json) VALUES (?, ?, ?, ?, ?)'
      );
      for (const c of state.cases) {
        insCase.run(c.id, c.merchant_id, c.kind, c.status, JSON.stringify(c));
      }

      const insMsg = this.db.prepare(
        'INSERT INTO messages (id, merchant_id, status, sent_at, data_json) VALUES (?, ?, ?, ?, ?)'
      );
      for (const m of state.messages) {
        insMsg.run(m.id, m.merchant_id, m.status, m.sent_at, JSON.stringify(m));
      }

      const insClosed = this.db.prepare(
        'INSERT INTO closed_days (id, merchant_id, start_date, end_date, data_json) VALUES (?, ?, ?, ?, ?)'
      );
      for (const cd of state.closedDays) {
        insClosed.run(cd.id, cd.merchant_id, cd.start_date, cd.end_date, JSON.stringify(cd));
      }

      const insFraud = this.db.prepare(
        'INSERT INTO fraud_flags (merchant_id, score, status, data_json) VALUES (?, ?, ?, ?)'
      );
      for (const [mId, f] of state.fraudFlags) {
        insFraud.run(mId, f.score, f.status, JSON.stringify(f));
      }

      const insKfs = this.db.prepare(
        'INSERT INTO kfs_documents (id, merchant_id, data_json) VALUES (?, ?, ?)'
      );
      for (const [id, k] of state.kfsDocuments) {
        insKfs.run(id, k.merchant_id, JSON.stringify(k));
      }

      const insPol = this.db.prepare(
        'INSERT INTO policy_versions (id, version, status, data_json) VALUES (?, ?, ?, ?)'
      );
      for (const p of state.policyVersions) {
        insPol.run(p.id, p.version, p.status, JSON.stringify(p));
      }

      const insAud = this.db.prepare(
        'INSERT INTO audit_log (id, action, entity, entity_id, entry_hash, ts, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      for (const a of state.auditLog) {
        insAud.run(a.id, a.action, a.entity, a.entity_id, a.entry_hash, a.ts, JSON.stringify(a));
      }

      const upsertKv = this.db.prepare(
        'INSERT INTO meta_kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
      );
      upsertKv.run('active_policy', JSON.stringify(state.activePolicy), now);
      upsertKv.run('risk_model', JSON.stringify(state.riskModel), now);
      upsertKv.run('store_schema_version', JSON.stringify(SQLITE_STORE_SCHEMA_VERSION), now);
      upsertKv.run(
        'policy_schema_version',
        JSON.stringify(state.activePolicy.schema_version ?? POLICY_SCHEMA_VERSION),
        now
      );
    });
    tx();
  }

  enqueueOutbox(rec: OutboxRecord): OutboxRecord {
    const existing = this.db
      .prepare('SELECT * FROM adapter_outbox WHERE idempotency_key = ?')
      .get(rec.idempotency_key) as any;
    if (existing) {
      return {
        ...existing,
        payload_json: JSON.parse(existing.payload_json),
      };
    }
    this.db
      .prepare(
        `INSERT INTO adapter_outbox
         (id, kind, entity_id, idempotency_key, payload_json, status, attempts, next_retry_at, last_error, external_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.kind,
        rec.entity_id,
        rec.idempotency_key,
        JSON.stringify(rec.payload_json),
        rec.status,
        rec.attempts,
        rec.next_retry_at,
        rec.last_error,
        rec.external_ref,
        rec.created_at,
        rec.updated_at
      );
    return rec;
  }

  updateOutboxStatus(params: {
    idempotency_key: string;
    status: OutboxRecord['status'];
    attempts: number;
    next_retry_at: string;
    last_error: string | null;
    external_ref: string | null;
  }) {
    this.db
      .prepare(
        `UPDATE adapter_outbox
         SET status = ?, attempts = ?, next_retry_at = ?, last_error = ?, external_ref = ?, updated_at = ?
         WHERE idempotency_key = ?`
      )
      .run(
        params.status,
        params.attempts,
        params.next_retry_at,
        params.last_error,
        params.external_ref,
        new Date().toISOString(),
        params.idempotency_key
      );
  }

  listOutbox(status?: OutboxRecord['status']): OutboxRecord[] {
    const rows = (
      status
        ? this.db.prepare('SELECT * FROM adapter_outbox WHERE status = ? ORDER BY created_at').all(status)
        : this.db.prepare('SELECT * FROM adapter_outbox ORDER BY created_at').all()
    ) as any[];
    return rows.map((r) => ({
      ...r,
      payload_json: JSON.parse(r.payload_json),
    }));
  }

  clearOutboxForReset() {
    this.db.prepare('DELETE FROM adapter_outbox').run();
  }

  getSchemaVersionCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) as c FROM schema_migrations').get() as { c: number };
    return row.c;
  }

  ping(): boolean {
    const row = this.db.prepare('SELECT 1 as ok').get() as { ok: number } | undefined;
    return row?.ok === 1;
  }
}
