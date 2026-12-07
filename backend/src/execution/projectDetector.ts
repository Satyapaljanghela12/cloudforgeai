import type { Runtime } from './runtimes';

/**
 * Project detector — decides HOW to run a project from its files.
 *
 * The project's language is only a hint. What we actually run depends on
 * what's in the project: a package.json with a "dev" script is run like
 * `npm run dev`, a Flask app is run with `flask run`, a folder of HTML is
 * served statically, and so on. This mirrors what a developer would type.
 *
 * Every server is told to listen on CONTAINER_PORT on 0.0.0.0, so the
 * execution service can publish it to a host port and show a preview URL.
 */

type ProjectFile = { path: string; content: string; isDirectory: boolean };

export const CONTAINER_PORT = 3000;

export interface RunPlan {
  image: string;
  /** Shell script run with `sh -c` inside the container. */
  script: string;
  /** Long-running process that listens on CONTAINER_PORT (gets a preview URL). */
  server: boolean;
  /** Needs internet (npm/pip installs, npx downloads). */
  network: boolean;
  /** Human-readable description printed in the terminal. */
  label: string;
}

const P = CONTAINER_PORT;

/** Coloured status line printed from inside the container. Message must not contain quotes or $. */
const say = (msg: string) => `printf '\\033[36m[CloudOne]\\033[0m %s\\n' "${msg}"`;

/** Copy the read-only mounted source into the container's own filesystem (fast installs). */
const COPY_SOURCE = 'mkdir -p /app && cp -a /src/. /app/ && cd /app';

function script(steps: string[], start: string): string {
  return ['set -e', COPY_SOURCE, ...steps, `exec ${start}`].join('\n');
}

function find(files: ProjectFile[], path: string): ProjectFile | undefined {
  return files.find(f => !f.isDirectory && f.path === path);
}

function firstExisting(files: ProjectFile[], candidates: string[]): string | undefined {
  return candidates.find(c => find(files, c));
}

const LOOKS_LIKE_SERVER = /createServer|\.listen\s*\(|express\s*\(|fastify|koa|http\.server|socketserver|serve_forever/;

// ── Node / React / Vite / Next ────────────────────────────────────────────────

function nodePlan(files: ProjectFile[]): RunPlan {
  let pkg: { main?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try { pkg = JSON.parse(find(files, 'package.json')?.content ?? '{}'); } catch { /* invalid JSON: fall through to defaults */ }

  const scripts = pkg.scripts ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };

  const steps = [
    say('Installing dependencies (first run can take 1-3 minutes, later runs are faster)...'),
    'npm install --no-audit --no-fund --legacy-peer-deps',
  ];
  // CRA 5 + --legacy-peer-deps installs a mismatched ajv that breaks react-scripts.
  if (deps['react-scripts']) {
    steps.push('npm install --no-save --no-audit --no-fund --legacy-peer-deps ajv@8 > /dev/null 2>&1');
  }

  const dev = scripts.dev ?? '';
  let start: string;
  let label: string;

  if (dev) {
    if (/\bvite\b/.test(dev)) {
      start = `npm run dev -- --host 0.0.0.0 --port ${P} --strictPort`;
      label = 'Vite dev server (npm run dev)';
    } else if (/\bnext\b/.test(dev)) {
      start = `npm run dev -- -H 0.0.0.0 -p ${P}`;
      label = 'Next.js dev server (npm run dev)';
    } else {
      start = 'npm run dev';
      label = 'npm run dev';
    }
  } else if (scripts.start) {
    start = 'npm start';
    label = deps['react-scripts'] ? 'Create React App dev server (npm start)' : 'npm start';
  } else {
    const entry = pkg.main ?? firstExisting(files, ['index.js', 'server.js', 'app.js', 'main.js', 'src/index.js', 'index.ts', 'src/index.ts']) ?? 'index.js';
    start = /\.tsx?$/.test(entry) ? `npx --yes tsx ${entry}` : `node ${entry}`;
    label = start;
  }

  steps.push(say(`Starting: ${label}`));
  return { image: 'node:22-alpine', script: script(steps, start), server: true, network: true, label };
}

// ── Plain JS / TS (no package.json) ───────────────────────────────────────────

function scriptPlan(files: ProjectFile[], runtime: Runtime, ts: boolean): RunPlan {
  const entry = firstExisting(files, ts
    ? ['index.ts', 'main.ts', 'src/index.ts']
    : ['index.js', 'main.js', 'app.js', 'server.js', 'src/index.js']) ?? runtime.entryFile;
  const server = LOOKS_LIKE_SERVER.test(find(files, entry)?.content ?? '');
  const start = ts ? `npx --yes tsx ${entry}` : `node ${entry}`;
  return {
    image: runtime.dockerImage,
    script: script([], start),
    server,
    network: ts || server, // tsx is downloaded by npx
    label: start,
  };
}

// ── Python ────────────────────────────────────────────────────────────────────

function pythonPlan(files: ProjectFile[], runtime: Runtime): RunPlan {
  const requirements = find(files, 'requirements.txt')?.content ?? '';
  const steps: string[] = [];
  let network = false;

  if (requirements.trim()) {
    steps.push(say('Installing requirements.txt...'), 'pip install --disable-pip-version-check -q -r requirements.txt');
    network = true;
  }

  // Django
  if (find(files, 'manage.py')) {
    const start = `python manage.py runserver 0.0.0.0:${P}`;
    steps.push(say('Starting Django dev server'));
    return { image: 'python:3.12-slim', script: script(steps, start), server: true, network: true, label: 'Django dev server' };
  }

  const entry = firstExisting(files, ['main.py', 'app.py', 'server.py', 'run.py'])
    ?? files.find(f => !f.isDirectory && f.path.endsWith('.py'))?.path
    ?? runtime.entryFile;
  const code = find(files, entry)?.content ?? '';
  const mod = entry.replace(/\.py$/, '').replace(/\//g, '.');

  // Flask: app.run() defaults to 127.0.0.1:5000, unreachable from outside the container.
  if (/from\s+flask\s+import|import\s+flask/.test(code)) {
    if (!/flask/i.test(requirements)) { steps.push('pip install --disable-pip-version-check -q flask'); }
    steps.push(say('Starting Flask dev server'));
    return {
      image: 'python:3.12-slim',
      script: script(steps, `python -m flask --app ${mod} run --host 0.0.0.0 --port ${P} --debug`),
      server: true, network: true, label: 'Flask dev server',
    };
  }

  // FastAPI
  if (/from\s+fastapi\s+import|import\s+fastapi/.test(code)) {
    if (!/fastapi/i.test(requirements) || !/uvicorn/i.test(requirements)) {
      steps.push('pip install --disable-pip-version-check -q fastapi uvicorn');
    }
    steps.push(say('Starting FastAPI with uvicorn'));
    return {
      image: 'python:3.12-slim',
      script: script(steps, `python -m uvicorn ${mod}:app --host 0.0.0.0 --port ${P} --reload`),
      server: true, network: true, label: 'FastAPI (uvicorn)',
    };
  }

  const server = LOOKS_LIKE_SERVER.test(code);
  return {
    image: network ? 'python:3.12-slim' : runtime.dockerImage,
    script: script(steps, `python -u ${entry}`),
    server,
    network: network || server,
    label: `python ${entry}`,
  };
}

// ── Static HTML ───────────────────────────────────────────────────────────────

function htmlPlan(): RunPlan {
  return {
    image: 'node:22-alpine',
    script: script([say('Serving static files')], `npx --yes serve -l tcp://0.0.0.0:${P} .`),
    server: true,
    network: true,
    label: 'Static file server',
  };
}

// ── Entry point ───────────────────────────────────────────────────────────────

/** Interactive file debugger inside the existing container and PTY. */
export function buildDebugPlan(files: ProjectFile[], entry: string): RunPlan {
  const python = /\.py$/i.test(entry);
  if (!find(files, entry) || (!python && !/\.(?:[cm]?js|[cm]?ts)$/i.test(entry))) {
    throw new Error('Select a Python, JavaScript or TypeScript file to debug.');
  }
  const dependencies = python ? !!find(files, 'requirements.txt') : !!find(files, 'package.json');
  const install = python ? 'pip install -r requirements.txt' : 'npm install --no-audit --no-fund --legacy-peer-deps';
  const quoted = "'./" + entry.replace(/'/g, "'\\''") + "'";
  return {
    label: python ? 'Python debugger (pdb)' : 'Node.js debugger',
    image: python ? 'python:3.12-slim' : 'node:22-alpine',
    script: script(dependencies ? [install] : [], (python ? 'python -m pdb ' : 'node inspect ') + quoted),
    server: false,
    network: dependencies,
  };
}

export function buildRunPlan(files: ProjectFile[], runtime: Runtime): RunPlan {
  if (find(files, 'package.json')) return nodePlan(files);

  switch (runtime.language) {
    case 'python':
      return pythonPlan(files, runtime);
    case 'html':
      return htmlPlan();
    case 'typescript':
      return scriptPlan(files, runtime, true);
    case 'react':
      // React project without package.json: nothing to install; serve it if it has HTML.
      return find(files, 'index.html') || find(files, 'public/index.html') ? htmlPlan() : scriptPlan(files, runtime, false);
    default:
      // A Python file in a "javascript" project etc: trust the files over the label.
      if (files.some(f => f.path.endsWith('.py')) && !files.some(f => /\.(js|ts)$/.test(f.path))) {
        return pythonPlan(files, runtime);
      }
      if (!files.some(f => /\.(js|ts)$/.test(f.path)) && files.some(f => f.path.endsWith('.html'))) {
        return htmlPlan();
      }
      return scriptPlan(files, runtime, false);
  }
}
