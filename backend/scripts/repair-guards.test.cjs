const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { repairLoop } = require('../dist/deployment/repairValidation');
const { ApplicationFailure, failureKind, safePath, redactor } = require('../dist/deployment/repairWorkspace');

test('an actual syntax error stops at the fifth repair without publication', async () => {
  let attempts = 0;
  const phases = [];
  const syntaxCheck = () => {
    try {
      execFileSync(process.execPath, ['--check', '-'], { input: 'const = ;', stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      throw new ApplicationFailure(err.stderr.toString());
    }
  };
  await assert.rejects(
    repairLoop(new ApplicationFailure('JavaScript syntax error'), {
      claim: async () => ++attempts,
      report: async (n, phase) => {
        phases.push([n, phase]);
      },
      repair: async () => {
        syntaxCheck();
        assert.fail('Cannot publish a candidate with a syntax error.');
      },
    }),
    /All five repair attempts failed.*SyntaxError/s,
  );
  assert.equal(attempts, 5);
  assert.equal(phases.filter(([, phase]) => phase === 'Attempt failed').length, 5);
});

test('storage, SSH, package registries and provider errors do not consume code repairs', async () => {
  for (const error of [
    new ApplicationFailure('ENOSPC: no space left on device'),
    new Error('SSH handshake lost'),
    new ApplicationFailure('registry unavailable'),
    new Error('AI provider request failed (HTTP 429)'),
  ]) {
    assert.notEqual(failureKind(error), 'application');
    await assert.rejects(
      repairLoop(error, {
        claim: () => assert.fail('Unexpected code repair'),
        report: async () => {},
        repair: () => assert.fail(),
      }),
      error,
    );
  }
});

test('repair transcripts redact configured values and credentials; paths stay under the checkout', () => {
  const clean = redactor(['synthetic-local-test-value']);
  const text = clean(
    'example synthetic-local-test-value\nAuthorization: Bearer dummy0123456789\npostgres password="sensitive"\n-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----',
  );
  for (const s of ['synthetic-local-test-value', 'dummy0123456789', 'sensitive', 'BEGIN PRIVATE KEY'])
    assert.ok(!text.includes(s));
  for (const p of ['../file.js', '/etc/config', 'src/../key', 'src\\main.js', '.git/config'])
    assert.equal(safePath(p), false);
  assert.equal(safePath('src/main.js'), true);
});
