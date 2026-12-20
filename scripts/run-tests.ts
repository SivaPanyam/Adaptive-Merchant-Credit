import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEST_FILES = [
  'tests/ledger.property.test.ts',
  'tests/wp1.auth.test.ts',
  'tests/wp2.risk.test.ts',
  'tests/wp7.reliability.test.ts',
  'tests/wp3_wp5.test.ts',
  'tests/wp4.agent.test.ts',
  'tests/wp6.simulator.test.ts',
  'tests/wp8.compliance.test.ts',
  'tests/wp9.economics.test.ts',
  'tests/wp18.ports.test.ts',
  'tests/wpH.hygiene.test.ts',
  'tests/wp19.sweep.test.ts',
  'tests/wp9b.welfare.test.ts',
];

function main() {
  const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error(`Missing tsx CLI at ${tsxCli}. Run npm ci first.`);
    process.exit(1);
  }

  const startedAt = Date.now();
  let passedCount = 0;

  for (const testFile of TEST_FILES) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-test-'));
    const dbPath = path.join(tmpDir, 'test.db');
    console.log(`\n=== Running ${testFile} (SQLITE_DB_PATH=${dbPath}) ===`);

    try {
      const res = spawnSync(process.execPath, [tsxCli, testFile], {
        stdio: 'inherit',
        env: {
          ...process.env,
          SQLITE_DB_PATH: dbPath,
        },
      });

      if (res.error) {
        console.error(`Failed spawning ${testFile}:`, res.error);
        process.exit(1);
      }
      if (res.status !== 0) {
        console.error(`Test suite FAILED (${testFile}, exit=${res.status ?? 'null'})`);
        process.exit(res.status ?? 1);
      }
      passedCount += 1;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(`\nAll ${passedCount}/${TEST_FILES.length} isolated test suites PASSED in ${elapsedSec}s.`);
}

main();
