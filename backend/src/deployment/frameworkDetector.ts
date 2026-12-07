/**
 * Framework detection for repos imported from GitHub.
 *
 * Given the root file list (and package.json / requirements.txt contents),
 * picks a framework and generates a production Dockerfile. If the repo ships
 * its own Dockerfile we use it unchanged and assume it listens on PORT
 * (default 3000), the common convention.
 *
 * containerPort is the port the app listens on inside the container; the
 * deploy step maps a host port (4000+) to it.
 */

export type Framework =
  | 'dockerfile' | 'nextjs' | 'vite' | 'cra' | 'node' | 'static'
  | 'flask' | 'fastapi' | 'django' | 'python';

export interface BuildPlan {
  framework: Framework;
  label: string;
  dockerfile: string | null; // null = use the repo's own Dockerfile
  containerPort: number;
}

export const FRAMEWORK_LABELS: Record<Framework, string> = {
  dockerfile: 'Dockerfile', nextjs: 'Next.js', vite: 'Vite', cra: 'Create React App',
  node: 'Node.js', static: 'Static HTML', flask: 'Flask', fastapi: 'FastAPI',
  django: 'Django', python: 'Python',
};

interface Pkg {
  main?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** Install command that matches the repo's lockfile. */
function installCmd(files: string[]): { copy: string; install: string } {
  if (files.includes('pnpm-lock.yaml')) {
    return { copy: 'COPY package.json pnpm-lock.yaml ./', install: 'RUN corepack enable && pnpm install --frozen-lockfile' };
  }
  if (files.includes('yarn.lock')) {
    return { copy: 'COPY package.json yarn.lock ./', install: 'RUN corepack enable && yarn install --frozen-lockfile' };
  }
  if (files.includes('package-lock.json')) {
    // npm ci fails when the lock file is out of date; fall back to npm install.
    // --ignore-scripts on the first pass: postinstall hooks (e.g. "prisma generate")
    // often need files that aren't copied yet. They run with the full source below.
    return {
      copy: 'COPY package.json package-lock.json ./',
      install: 'RUN npm ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund || npm install --legacy-peer-deps --ignore-scripts --no-audit --no-fund',
    };
  }
  return { copy: 'COPY package.json ./', install: 'RUN npm install --legacy-peer-deps --ignore-scripts --no-audit --no-fund' };
}

function runScript(files: string[], script: string): string {
  if (files.includes('pnpm-lock.yaml')) return `pnpm run ${script}`;
  if (files.includes('yarn.lock')) return `yarn ${script}`;
  return `npm run ${script}`;
}

/** Static build (Vite / CRA) → served by nginx with SPA fallback to index.html. */
function staticSpa(files: string[], outDirs: string[], extraInstall = ''): string {
  const { copy, install } = installCmd(files);
  const pick = outDirs.map(d => `[ -d ${d} ] && cp -r ${d} /output`).join(' || ');
  return `FROM node:22-alpine AS builder
WORKDIR /app
${copy}
${install}
${extraInstall}
COPY . .
RUN CI=false ${runScript(files, 'build')}
RUN ${pick} || (echo "No build output folder found (looked for: ${outDirs.join(', ')})" && exit 1)

FROM nginx:alpine
COPY --from=builder /output /usr/share/nginx/html
RUN printf 'server {\\n  listen 80;\\n  root /usr/share/nginx/html;\\n  location / { try_files $uri $uri/ /index.html; }\\n}\\n' > /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`;
}

export function detectFramework(input: {
  files: string[];
  packageJson: string | null;
  requirements: string | null;
  pythonEntryCode: string | null;
}): BuildPlan {
  const { files } = input;

  if (files.includes('Dockerfile')) {
    return { framework: 'dockerfile', label: FRAMEWORK_LABELS.dockerfile, dockerfile: null, containerPort: 3000 };
  }

  // ── Node ────────────────────────────────────────────────────────────────
  if (input.packageJson !== null) {
    let pkg: Pkg = {};
    try { pkg = JSON.parse(input.packageJson); } catch { /* invalid package.json: use defaults */ }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const scripts = pkg.scripts ?? {};
    const { copy, install } = installCmd(files);

    if (deps.next) {
      // Prisma: the client must be generated from the schema before `next build`.
      const prisma = deps.prisma || deps['@prisma/client'] ? 'RUN npx prisma generate' : '';
      return {
        framework: 'nextjs', label: FRAMEWORK_LABELS.nextjs, containerPort: 3000,
        dockerfile: `FROM node:22-alpine
# Prisma's engines need OpenSSL on Alpine.
RUN apk add --no-cache openssl libc6-compat
WORKDIR /app
${copy}
${install}
COPY . .
${prisma}
ENV NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=1536
RUN ${runScript(files, 'build')}
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
EXPOSE 3000
CMD ["sh", "-c", "npx next start -H 0.0.0.0 -p $PORT"]
`,
      };
    }
    if (deps.vite && scripts.build) {
      return { framework: 'vite', label: FRAMEWORK_LABELS.vite, containerPort: 80, dockerfile: staticSpa(files, ['dist', 'build']) };
    }
    if (deps['react-scripts']) {
      // CRA 5 + legacy peer deps installs a mismatched ajv that breaks the build.
      return {
        framework: 'cra', label: FRAMEWORK_LABELS.cra, containerPort: 80,
        dockerfile: staticSpa(files, ['build'], 'RUN npm install --no-save --legacy-peer-deps ajv@8 || true'),
      };
    }

    // Plain Node server.
    const start = scripts.start ? runScript(files, 'start') : `node ${pkg.main ?? 'index.js'}`;
    const build = scripts.build ? `RUN ${runScript(files, 'build')}` : '';
    return {
      framework: 'node', label: FRAMEWORK_LABELS.node, containerPort: 3000,
      dockerfile: `FROM node:22-alpine
WORKDIR /app
${copy}
${install}
COPY . .
${build}
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
EXPOSE 3000
CMD ["sh", "-c", "${start}"]
`,
    };
  }

  // ── Python ──────────────────────────────────────────────────────────────
  const hasPy = files.some(f => f.endsWith('.py'));
  if (hasPy || input.requirements !== null) {
    const req = input.requirements ?? '';
    const pipReq = input.requirements !== null ? 'RUN pip install --no-cache-dir -r requirements.txt' : '';
    const code = input.pythonEntryCode ?? '';
    const entry = ['main.py', 'app.py', 'server.py', 'run.py'].find(f => files.includes(f)) ?? 'main.py';
    const mod = entry.replace(/\.py$/, '');
    const base = (extra: string, cmd: string) => `FROM python:3.12-slim
WORKDIR /app
COPY . .
${pipReq}
${extra}
ENV PORT=3000 PYTHONUNBUFFERED=1
EXPOSE 3000
CMD ${cmd}
`;

    if (files.includes('manage.py')) {
      return {
        framework: 'django', label: FRAMEWORK_LABELS.django, containerPort: 3000,
        dockerfile: base(/gunicorn/i.test(req) ? '' : 'RUN pip install --no-cache-dir gunicorn',
          `["sh", "-c", "python manage.py migrate --noinput || true; python manage.py runserver 0.0.0.0:3000"]`),
      };
    }
    if (/fastapi/i.test(req) || /from\s+fastapi\s+import|import\s+fastapi/.test(code)) {
      return {
        framework: 'fastapi', label: FRAMEWORK_LABELS.fastapi, containerPort: 3000,
        dockerfile: base(/uvicorn/i.test(req) ? '' : 'RUN pip install --no-cache-dir fastapi uvicorn',
          `["python", "-m", "uvicorn", "${mod}:app", "--host", "0.0.0.0", "--port", "3000"]`),
      };
    }
    if (/flask/i.test(req) || /from\s+flask\s+import|import\s+flask/.test(code)) {
      return {
        framework: 'flask', label: FRAMEWORK_LABELS.flask, containerPort: 3000,
        dockerfile: base(/gunicorn/i.test(req) ? '' : 'RUN pip install --no-cache-dir gunicorn flask',
          `["gunicorn", "-b", "0.0.0.0:3000", "${mod}:app"]`),
      };
    }
    return {
      framework: 'python', label: FRAMEWORK_LABELS.python, containerPort: 3000,
      dockerfile: base('', `["python", "-u", "${entry}"]`),
    };
  }

  // ── Static site ─────────────────────────────────────────────────────────
  return {
    framework: 'static', label: FRAMEWORK_LABELS.static, containerPort: 80,
    dockerfile: `FROM nginx:alpine
COPY . /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`,
  };
}
