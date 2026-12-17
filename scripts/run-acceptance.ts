import { runAllAcceptanceTests } from '../src/server/acceptanceTests.ts';

async function main() {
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
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Acceptance runner crashed:', err);
  process.exit(1);
});
