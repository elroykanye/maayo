import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');
const packageNames = ['protocol', 'client', 'angular', 'react', 'nest', 'express'];

test('ordinary PRs can validate exact artifacts with no publication access', () => {
  const [verify, promote] = workflow.split('\n  promote:\n');
  assert.match(verify, /pull_request:/);
  assert.match(verify, /artifact-ids:/);
  assert.match(verify, /verify-local-maven/);
  assert.doesNotMatch(verify, /packages: write|id-token: write/);
  assert.match(promote, /needs: verify/);
  assert.match(promote, /needs.verify.outputs.approved/);
  assert.match(promote, /environment: release/);
  assert.match(promote, /promote.py publish/);
  assert.doesNotMatch(workflow, /pnpm build|pnpm pack|gradlew publish|force_npm/);
});

test('every published package identifies the trusted GitHub repository', () => {
  for (const packageName of packageNames) {
    const manifest = JSON.parse(readFileSync(
      new URL(`../packages/${packageName}/package.json`, import.meta.url),
      'utf8',
    ));
    assert.deepEqual(manifest.repository, {
      type: 'git',
      url: 'git+https://github.com/elroykanye/maayo.git',
      directory: `packages/${packageName}`,
    });
  }
});
