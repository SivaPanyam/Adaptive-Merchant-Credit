import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { loadDefaultPolicyYaml, parsePolicyYaml } from '../src/server/policyEngine.ts';
import {
  createMockPorts,
  runPortContractTests,
  runEmbeddedStressCheck,
  validateCloudEventAgainstSchema,
  checkEventSchemaBackwardCompat,
} from '../src/server/ports/index.ts';

async function main() {
  const policy = parsePolicyYaml(loadDefaultPolicyYaml());

  // 1. All 9 ports present on createMockPorts() and pass shared contract test suite
  const ports = createMockPorts();
  const requiredPorts = [
    'settlements',
    'identity',
    'consent',
    'messaging',
    'supportCases',
    'lenderDecision',
    'mandateCollection',
    'riskSignals',
    'eventExport',
  ] as const;
  for (const name of requiredPorts) {
    assert.ok((ports as any)[name], `Missing required port: ${name}`);
  }

  const contractResults = await runPortContractTests(ports, policy);
  assert.ok(contractResults.total >= 9, `Expected >= 9 port contract checks, got ${contractResults.total}`);
  const failedContracts = contractResults.checks.filter((c) => !c.passed);
  assert.equal(
    failedContracts.length,
    0,
    `Port contract failures: ${failedContracts.map((c) => `${c.port}: ${c.details}`).join('; ')}`
  );

  // 2. Embedded core runs purely against mock ports with ZERO imports of demo auth, storage, DB, or UI
  const coreFiles = [
    'src/server/ports/types.ts',
    'src/server/ports/schemas.ts',
    'src/server/ports/embeddedCore.ts',
    'src/server/ports/contractTests.ts',
  ];
  const forbiddenImportRe = /from\s+['"](?:\.\.\/)*(?:auth|store|db|app|components\/)/;
  for (const rel of coreFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf-8');
    assert.ok(
      !forbiddenImportRe.test(content),
      `Embedded port core file ${rel} must not directly import demo auth, store, db, app, or UI`
    );
  }

  const coreOutcome = await runEmbeddedStressCheck({
    merchant_id: 'm_contract_01',
    lender_id: policy.lender_id,
    ports,
    policy,
  });
  assert.equal(coreOutcome.advisory_only, true, 'Embedded core must operate in advisory-by-default mode');
  assert.ok(coreOutcome.events_emitted >= 1, 'Embedded core must export at least one CloudEvent via EventExport');

  // 3. OpenAPI 3.1 contract exists, parses, has semver version and core endpoints
  const openApiPath = path.resolve(process.cwd(), 'contracts', 'openapi.yaml');
  assert.ok(fs.existsSync(openApiPath), 'contracts/openapi.yaml must exist');
  const openApi = yaml.load(fs.readFileSync(openApiPath, 'utf-8')) as any;
  assert.ok(String(openApi.openapi).startsWith('3.1'), `Expected OpenAPI 3.1.x, got ${openApi.openapi}`);
  assert.match(String(openApi.info?.version), /^\d+\.\d+\.\d+$/, 'OpenAPI info.version must be semver');
  for (const reqPath of [
    '/healthz',
    '/v1/merchants/{id}/line',
    '/v1/merchants/{id}/explain',
    '/v1/consents',
    '/v1/draws:preview',
    '/v1/draws',
    '/v1/cases',
    '/v1/policy',
    '/v1/audit',
  ]) {
    assert.ok(openApi.paths?.[reqPath], `OpenAPI spec missing required path ${reqPath}`);
  }

  // 4. CloudEvents JSON Schema files exist and pass schema validation + backward-compat checks
  const schemaDir = path.resolve(process.cwd(), 'contracts', 'events');
  const expectedSchemas = [
    'cloudevents.schema.json',
    'settlement.recorded.v1.schema.json',
    'stress.detected.v1.schema.json',
    'lender.decision.v1.schema.json',
    'mandate.collection.v1.schema.json',
    'audit.recorded.v1.schema.json',
  ];
  for (const file of expectedSchemas) {
    assert.ok(fs.existsSync(path.join(schemaDir, file)), `Missing event schema ${file}`);
  }

  const published = ports.eventExport.getPublished();
  assert.ok(published.length > 0, 'Expected published CloudEvents from contract run & embedded core');
  for (const ev of published) {
    const valid = validateCloudEventAgainstSchema(ev);
    assert.equal(valid.ok, true, `CloudEvent ${ev.type} failed schema check: ${valid.errors.join(', ')}`);
  }

  // Backward-compatibility check: adding optional field passes, removing required field fails
  const baseSchema = JSON.parse(
    fs.readFileSync(path.join(schemaDir, 'lender.decision.v1.schema.json'), 'utf-8')
  );
  const compatibleNext = structuredClone(baseSchema);
  compatibleNext.properties.extra_note = { type: 'string' };
  assert.equal(checkEventSchemaBackwardCompat(baseSchema, compatibleNext).compatible, true);

  const breakingNext = structuredClone(baseSchema);
  breakingNext.required = breakingNext.required.filter((k: string) => k !== 'merchant_id');
  delete breakingNext.properties.merchant_id;
  assert.equal(checkEventSchemaBackwardCompat(baseSchema, breakingNext).compatible, false);

  // 5. Thin Demo IdentityPort adapter works without leaking auth internals into core
  const { createDemoIdentityPort } = await import('../src/server/ports/demoIdentityAdapter.ts');
  const demoId = createDemoIdentityPort({ demoMode: true });
  const badAuth = await demoId.authenticate({ actor_id: 'unknown_actor', mock_sso_id: 'nope' });
  assert.equal(badAuth.ok, false, 'Demo IdentityPort must reject unknown actors');

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        ports_verified: requiredPorts.length,
        contract_checks: contractResults.total,
        events_validated: published.length,
        openapi_version: openApi.openapi,
        api_version: openApi.info.version,
      },
      null,
      2
    )
  );
}

main();
