import {
  ApplicationFailure,
  failureKind,
  messageOf,
  quote,
  type Remote,
  type DockerCommand,
} from './repairWorkspace';

export type RepairEvent = (phase: string, detail: string) => Promise<void>;

/** Run project checks against a read-only checkout. Build tools can write only to
 * their container's private copy. The check process never receives deploy credentials. */
export async function checkSource(docker: DockerCommand, dir: string, files: string[], report: RepairEvent) {
  const node = files.includes('package.json') || files.some((f) => /\.(?:[cm]?js|html?)$/i.test(f));
  const python = files.some((f) => f.endsWith('.py')) || files.includes('requirements.txt');
  if (!node && !python) throw new Error('Validation toolchain unavailable for this project.');
  async function run(image: string, steps: Array<[string, string]>) {
    // An individual exit code comes from the container, separate from SSH/daemon failures.
    const task = [
      'set -eu',
      'mkdir /work',
      'cp -a /src/. /work/',
      'cd /work',
      ...steps.flatMap(([name, cmd]) => ['echo "Checking ' + name + '"', cmd, 'echo "Passed ' + name + '"']),
    ].join('\n');
    const cmd = [
      'run',
      '--rm',
      '--memory=1g',
      '--cpus=1',
      '--pids-limit=256',
      '--security-opt',
      'no-new-privileges',
      '-e',
      'CI=true',
      '-v',
      dir + ':/src:ro',
      image,
      'sh',
      '-c',
      task,
    ];
    let tail = '';
    await report('Validation', steps.map(([name]) => name).join(', '));
    // Only these fixed milestones become success events, and only after exit zero.
    try {
      await docker(
        cmd,
        (line) => {
          tail = (tail + '\n' + line).slice(-5000);
        },
        12 * 60000,
      );
    } catch (err) {
      if (!/Command failed \(exit (?!125\b|126\b|127\b)\d+\)/.test(messageOf(err))) throw err;
      throw new ApplicationFailure('Validation failed: ' + tail.slice(-3500));
    }
    for (const [name] of steps) await report('Passed', name);
  }
  if (node) {
    const steps: Array<[string, string]> = [];
    if (files.includes('package.json')) {
      const pnpm = files.includes('pnpm-lock.yaml'),
        yarn = files.includes('yarn.lock');
      const manager = pnpm ? 'pnpm' : yarn ? 'yarn' : 'npm';
      steps.push([
        'Dependencies',
        pnpm
          ? 'corepack enable && pnpm install --frozen-lockfile'
          : yarn
            ? 'corepack enable && yarn install --frozen-lockfile'
            : (files.includes('package-lock.json') ? 'npm ci' : 'npm install') +
              ' --no-audit --no-fund && npm ls --depth=0',
      ]);
      const has = (key: string) =>
        'node -e ' + quote('process.exit(require("./package.json").scripts?.' + key + ' ? 0 : 1)');
      steps.push([
        'Lint or JavaScript syntax',
        'if ' + has('lint') + '; then ' + manager + ' run lint; else ' + jsSyntax + '; fi',
      ]);
      steps.push([
        'Project tests or Node test discovery',
        'if ' + has('test') + '; then ' + manager + ' run test; else node --test; fi',
      ]);
      steps.push([
        'Project build script when declared',
        'if ' + has('build') + '; then ' + manager + ' run build; fi',
      ]);
    } else {
      steps.push(['JavaScript syntax', jsSyntax], ['Node test discovery', 'node --test']);
    }
    await run('node:22-alpine', steps);
  }
  if (python) {
    const install = files.includes('requirements.txt') ? 'pip install -r requirements.txt && ' : '';
    const dev = files.includes('requirements-dev.txt') ? 'pip install -r requirements-dev.txt && ' : '';
    await run('python:3.12-slim', [
      ['Python dependencies', install + dev + 'pip check'],
      [
        'Python lint or compilation',
        'if command -v ruff >/dev/null; then ruff check .; else python -m compileall -q .; fi',
      ],
      [
        'Python tests',
        'if python -c "import pytest" 2>/dev/null; then python -m pytest; else python -m unittest discover; fi',
      ],
    ]);
  }
}
const jsSyntax =
  "find . -type d \\( -name node_modules -o -name dist -o -name build -o -name .git \\) -prune -o -type f \\( -name '*.js' -o -name '*.cjs' -o -name '*.mjs' \\) -exec sh -e -c 'for f do node --check \"$f\" || exit 1; done' sh {} +";

export async function smokeImage(ssh: Remote, tag: string, port: number, report: RepairEvent) {
  const name = tag + '-probe';
  await ssh(
    'sudo docker run -d --name ' +
      name +
      ' --security-opt no-new-privileges --memory=512m --cpus=1 -e NODE_ENV=production -e PORT=' +
      port +
      ' -p 127.0.0.1::' +
      port +
      ' ' +
      tag +
      ':latest',
  );
  try {
    const published = await ssh('sudo docker port ' + name + ' ' + port + '/tcp');
    const hostPort = /^127\.0\.0\.1:(\d+)$/.exec(published.trim())?.[1];
    if (!hostPort) throw new Error('Docker did not allocate a validation port.');
    await probe(ssh, 'http://127.0.0.1:' + hostPort + '/');
    await report('Passed', 'Production container served HTTP successfully');
  } catch (err) {
    if (err instanceof ApplicationFailure) {
      const tail = await ssh('sudo docker logs --tail 25 ' + name + ' 2>&1').catch(() => '');
      throw new ApplicationFailure(messageOf(err) + '\n' + tail.slice(-2000));
    }
    throw err;
  } finally {
    await ssh('sudo docker rm -f ' + name).catch(() => {});
  }
}

export async function probe(ssh: Remote, url: string) {
  // Check status without following redirects to third parties. Require two healthy responses.
  const result = await ssh(
    "ok=0; last=000; for i in $(seq 1 18); do last=$(curl --noproxy '*' -s --max-time 3 -o /dev/null -w '%{http_code}' " +
      quote(url) +
      ') || last=000; case "$last" in 2??|3??) ok=$((ok+1));; *) ok=0;; esac; [ "$ok" -ge 2 ] && break; sleep 2; done; echo "$ok $last"',
    undefined,
    105000,
  );
  if (!/^2 [23]\d\d$/.test(result.trim()))
    throw new ApplicationFailure(
      'Application health check failed (HTTP ' + (result.trim().split(' ')[1] || '000') + ').',
    );
}

export async function repairLoop(
  initial: unknown,
  actions: {
    claim: () => Promise<number | null>;
    report: (n: number, phase: string, detail: string) => Promise<void>;
    repair: (n: number, reason: string, report: RepairEvent) => Promise<void>;
  },
) {
  let err = initial;
  for (;;) {
    const kind = failureKind(err);
    if (kind !== 'application') {
      throw err;
    }
    const n = await actions.claim();
    if (n === null)
      throw new ApplicationFailure('Automatic repair stopped. Last application failure: ' + messageOf(err));
    const report: RepairEvent = (phase, detail) => actions.report(n, phase, detail);
    await report('Failure', messageOf(err));
    try {
      await actions.repair(n, messageOf(err), report);
      return;
    } catch (next) {
      err = next;
      await report('Attempt failed', messageOf(err));
      if (n === 5 && failureKind(err) === 'application')
        throw new ApplicationFailure('All five repair attempts failed. ' + messageOf(err));
    }
  }
}
