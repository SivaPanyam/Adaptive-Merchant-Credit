import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main() {
  let tmpDir: string | null = null;
  if (!process.env.SQLITE_DB_PATH) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-acceptance-'));
    process.env.SQLITE_DB_PATH = path.join(tmpDir, 'acceptance.db');
  }

  let storeToClose: { close: () => void } | null = null;
  try {
    const [{ runAllAcceptanceTests }, { store }] = await Promise.all([
      import('../src/server/acceptanceTests.ts'),
      import('../src/server/store.ts'),
    ]);
    storeToClose = store;

    const result = await runAllAcceptanceTests();

    const rows = result.tests.map((t) => ({
      ID: t.id,
      Category: t.category,
      Status: t.passed ? 'PASS' : 'FAIL',
      Name: t.name,
      Details: t.details.length > 90 ? `${t.details.slice(0, 87)}...` : t.details,
    }));

    console.table(rows);
    console.log(
      `\nAcceptance Summary: ${result.summary.passed}/${result.summary.total} passed, ${result.summary.failed} failed`
    );

    if (result.summary.failed > 0) {
      for (const f of result.tests.filter((t) => !t.passed)) {
        console.error(`FAIL [${f.id}] ${f.name}: ${f.details}`);
      }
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
  console.error('Acceptance runner crashed:', err);
  process.exit(1);
});
