// Exercises the production deployment entry with the configured AI provider,
// PostgreSQL and connected VM. All Git refs stay within the temporary project.
const assert = require('node:assert/strict');
const { pool } = require('../dist/db/pool');
const { runMigrations } = require('../dist/db/migrate');
const { projectService } = require('../dist/services/projectService');
const { fileRepository } = require('../dist/repositories/fileRepository');
const { deploymentRepository } = require('../dist/repositories/deploymentRepository');
const { deployToVM } = require('../dist/deployment/sshDeployService');

async function main() {
  const ownerProject = process.argv[2];
  assert.match(
    ownerProject || '',
    /^[a-f0-9-]{36}$/,
    'Pass the ID of your CloudForge project with a connected VM.',
  );
  await runMigrations();
  const {
    rows: [owner],
  } = await pool.query('SELECT user_id FROM projects WHERE id=$1', [ownerProject]);
  assert.ok(owner, 'Project unavailable.');
  const reuse = process.argv[3];
  const project = reuse
    ? await projectService.getProject(reuse, owner.user_id)
    : await projectService.createProject(owner.user_id, {
        name: 'Temporary repair test ' + Date.now().toString(36),
        language: 'javascript',
        description: 'CloudForge internal deployment repair integration test',
      });
  assert.equal(project.description, 'CloudForge internal deployment repair integration test');
  const broken = "module.exports = function greeting() { return 'CloudForge repair verified';\n";
  const entries = {
    'package.json': JSON.stringify({
      name: 'cloudforge-repair-fixture',
      version: '1.0.0',
      private: true,
      scripts: {
        preinstall: 'node --check greeting.js',
        lint: 'node --check greeting.js && node --check index.js',
        test: 'node --test greeting.test.js',
        build: 'node --check index.js && node --check greeting.js',
      },
    }),
    'index.js':
      "const greet=require('./greeting'); require('node:http').createServer((req,res)=>res.end(greet())).listen(process.env.PORT || 3000,'0.0.0.0');\n",
    'greeting.js': broken,
    'greeting.test.js':
      "const test=require('node:test');const assert=require('node:assert/strict');test('greeting',()=>assert.equal(require('./greeting')(),'CloudForge repair verified'));\n",
  };
  if (!reuse)
    await fileRepository.createMany(
      project.id,
      Object.entries(entries).map(([path, content]) => ({ path, name: path, content, isDirectory: false })),
    );
  const d = await deploymentRepository.create({
    projectId: project.id,
    userId: owner.user_id,
    version: await deploymentRepository.getNextVersion(project.id),
  });
  console.log('CloudForge test project', project.id, 'deployment', d.id);
  let previous = '';
  const timer = setInterval(async () => {
    try {
      const logs = await deploymentRepository.getLogs(d.id);
      const msg = logs.at(-1)?.message ?? '';
      if (msg !== previous) {
        previous = msg;
        console.log(msg.slice(-450));
      }
    } catch {
      /* the final assertions report connection errors */
    }
  }, 10000);
  try {
    await deployToVM(d.id, project.id, owner.user_id);
  } finally {
    clearInterval(timer);
  }
  const result = await deploymentRepository.findById(d.id);
  assert.equal(result.status, 'running', result.error || 'Deployment did not finish.');
  const logs = await deploymentRepository.getLogs(d.id);
  const events = logs.filter((l) => l.message.startsWith('[repair] ')).map((l) => JSON.parse(l.message.slice(9)));
  for (const phase of [
    'Failure',
    'Diagnosis',
    'Modified files',
    'Passed',
    'CloudForge commit',
    'Redeploying',
    'Verified',
  ]) {
    assert.ok(
      events.some((e) => e.phase === phase),
      'Missing recorded phase ' + phase,
    );
  }
  assert.ok(events.filter((e) => e.phase === 'Failure').length <= 5);
  assert.ok(events.some((e) => e.phase === 'Modified files' && e.detail.includes('greeting.js')));
  assert.match(result.branch, /^cloudforge\/repair-/);
  assert.match(result.commitSha, /^[a-f0-9]{40}$/);
  assert.equal((await fileRepository.findByPath(project.id, 'greeting.js')).content, broken);
  const response = await fetch(result.url, { signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'CloudForge repair verified');
  console.log('Verified', result.url, result.branch, result.commitSha);
}
main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
