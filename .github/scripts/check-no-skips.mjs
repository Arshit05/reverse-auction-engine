// Fails CI when vitest skipped any test (DB tests use describe.skipIf without their URLs),
// or when the integration suites did not actually run. Input: vitest --reporter=json output.
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  process.stderr.write('Usage: check-no-skips.mjs <vitest-results.json>\n');
  process.exit(2);
}
// eslint-disable-next-line security/detect-non-literal-fs-filename -- path is a CI-supplied argument
const report = JSON.parse(readFileSync(file, 'utf8'));
const notRun = [];
let integrationRan = 0;
for (const suite of report.testResults ?? []) {
  const isIntegration = /tests.integration./.test(suite.name);
  for (const t of suite.assertionResults ?? []) {
    if (t.status === 'passed' && isIntegration) integrationRan += 1;
    if (t.status === 'pending' || t.status === 'skipped' || t.status === 'todo') {
      notRun.push(`${suite.name} :: ${t.fullName}`);
    }
  }
}
const problems = [];
if (notRun.length > 0 || report.numPendingTests > 0 || report.numTodoTests > 0) {
  problems.push(`${notRun.length || report.numPendingTests} test(s) skipped or pending`);
  for (const n of notRun.slice(0, 20)) problems.push(`  ${n}`);
}
if (integrationRan === 0) problems.push('no integration tests passed (DB tests did not run)');
if (problems.length > 0) {
  process.stderr.write(`FAIL: ${problems.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(`OK: ${report.numPassedTests} passed, 0 skipped, ${integrationRan} integration tests ran\n`);
