# CloudOne AI

CloudOne AI is a browser-based cloud IDE. You create a project (or import one from GitHub), edit it in a VS Code-style editor, run it in a Docker container, use a real terminal inside that container, ask an AI agent to change the code, and deploy it as a long-running container, either on your own machine or on an AWS EC2 VM over SSH.

This README covers what the system is made of, how to set it up and run it, and how the main features work. Docker details (terminal, Run button, deployments) are in [docs/DOCKER.md](docs/DOCKER.md).

---

## Contents

1. [Architecture](#architecture)
2. [Tech stack](#tech-stack)
3. [Repository layout](#repository-layout)
4. [Prerequisites](#prerequisites)
5. [Setup, step by step](#setup-step-by-step)
6. [Running the app](#running-the-app)
7. [Environment variables](#environment-variables)
8. [How each feature works](#how-each-feature-works)
9. [Database](#database)
10. [HTTP and WebSocket API](#http-and-websocket-api)
11. [Troubleshooting](#troubleshooting)
12. [Known limitations](#known-limitations)

---

## Architecture

```
 Browser (React + Vite, :5173)
   │  /api/*  (HTTP, JWT cookie)          /ws/shell, /ws/execution (WebSocket)
   │  Vite dev server proxies both to the backend
   ▼
 Backend (Node + Express 5, :3001)
   ├── REST controllers ─────────────► PostgreSQL + pgvector (users, projects, files, AI chat, deployments)
   ├── AI agent ─────────────────────► OpenAI-compatible API (OpenRouter by default)
   ├── GitHub OAuth / import / push ─► GitHub API
   ├── /ws/shell      ─┐
   ├── /ws/execution  ─┼─────────────► Docker Engine on this machine (dockerode)
   ├── local deploy   ─┘
   └── VM deploy ────────────────────► AWS EC2 over SSH (Docker + Nginx on the VM)
```

Key points:

- **Project files live in PostgreSQL** (`project_files` table), not on disk. Every time a container is needed, the backend writes the files to a temporary folder and mounts it into the container.
- **The browser never talks to Docker.** It sends keystrokes over a WebSocket; the backend relays them to the container's TTY and streams output back.
- **One backend process** serves REST, both WebSocket endpoints, and runs deployments in the background.

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | React 19, Vite 8, TypeScript, Tailwind CSS 4, React Router 7 |
| Editor / terminal | Monaco (`@monaco-editor/react`), xterm.js (`@xterm/xterm` + fit and web-links addons) |
| Backend | Node.js, Express 5, TypeScript, `ws` (WebSockets) |
| Containers | Docker Engine via `dockerode` |
| Database | PostgreSQL with the `pgvector` extension (e.g. Supabase) |
| Auth | bcrypt password hashes, JWT in an httpOnly cookie |
| AI | `openai` SDK against any OpenAI-compatible endpoint (OpenRouter by default), tool calling, embeddings for code search |
| Remote deploy | `ssh2` to an EC2 VM, Docker + Nginx on the VM |
| Git | GitHub OAuth app, GitHub REST API, `simple-git` |

## Repository layout

```
backend/
  src/
    index.ts            Startup: DB connect, migrations, Docker check, HTTP + WebSocket servers
    app.ts              Express app and route mounting
    config/env.ts       All environment variables, validated at startup
    db/                 pg pool, query helper, migrations (schema lives in migrate.ts)
    routes/             URL → controller mapping
    controllers/        Request handling
    services/           Auth, projects, files, GitHub, git, repo import
    repositories/       SQL access per table
    execution/
      dockerService.ts  Run button: builds and runs a container per run
      shellService.ts   Terminal: interactive /bin/sh container per session
      projectDetector.ts Decides how to run a project (npm run dev, flask, ...)
      runtimes.ts       Per-language defaults (image, entry file)
    websocket/
      shellSocket.ts    /ws/shell protocol
      executionSocket.ts /ws/execution protocol
    deployment/
      deploymentService.ts  Local deploy (Docker on this machine)
      sshDeployService.ts   EC2 deploy over SSH, with AI build repair
      sshService.ts         SSH helpers, VM bootstrap (Docker + Nginx)
      frameworkDetector.ts  Dockerfile generation for imported GitHub repos
    ai/                 Agent loop, tool definitions, tool executor, embeddings
    middleware/         authenticate, error handler, request logger
    utils/              ApiError, AES-256-GCM crypto, logger
frontend/
  src/
    pages/              Landing, Login, Register, Dashboard, IDE, Deployment, Settings, VM health
    features/ide/       File explorer, tabs, Monaco editor, terminal, AI panel, Git panel, status bar
    services/           API clients (axios) and WebSocket clients (shell, execution)
  vite.config.ts        Dev server on 5173, proxies /api and /ws to :3001
docs/
  DOCKER.md             How Docker is used for the terminal, Run, and deployments
```

## Prerequisites

| Tool | Why | Check |
|---|---|---|
| Node.js 22 LTS (20+ works) | Backend and frontend | `node -v` |
| Docker Desktop (Windows/macOS) or Docker Engine (Linux) | Terminal, Run button, local deploys | `docker info` |
| PostgreSQL with `pgvector`, reachable over **SSL** | All app data (see [Database](#database)) | |
| An OpenRouter (or other OpenAI-compatible) API key | AI panel; optional | |
| A GitHub OAuth app | GitHub connect, import, push; optional | |
| An EC2 instance (Ubuntu) + SSH key | Remote deploys; optional | |

On Windows, Docker Desktop must use the **WSL 2 / Linux containers** engine. The backend connects through the named pipes `//./pipe/dockerDesktopLinuxEngine`, `//./pipe/docker_engine` or `//./pipe/dockerBackend`, whichever answers first.

## Setup, step by step

### 1. Clone and install

```bash
git clone <your-repo-url> cloudforge-ai
cd cloudforge-ai

cd backend  && npm install
cd ../frontend && npm install
```

### 2. Create the database

Any PostgreSQL that has the `vector` extension available and accepts SSL connections works. The simplest option is a free Supabase project:

1. Create a project at supabase.com.
2. Copy the connection string (Project Settings → Database → Connection string → URI).
3. Use it as `DATABASE_URL` in the next step.

You don't need to create tables. The backend runs its migrations on every start and creates the `vector` extension itself (`CREATE EXTENSION IF NOT EXISTS vector`).

### 3. Configure the backend

```bash
cd backend
cp .env.example .env
```

Then edit `backend/.env`. At minimum set `DATABASE_URL` and `JWT_SECRET`. To generate a secret:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

See [Environment variables](#environment-variables) for every option.

### 4. (Optional) Create a GitHub OAuth app

GitHub → Settings → Developer settings → OAuth Apps → New OAuth App:

- Homepage URL: `http://localhost:5173`
- Authorization callback URL: `http://localhost:3001/api/github/callback`

Put the client ID and secret in `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`.

### 5. Start Docker

Start Docker Desktop and wait until it reports "Engine running". Check with:

```bash
docker info
```

Optionally pre-pull the images so the first run is fast. The backend also pulls them in the background on startup:

```bash
docker pull node:22-alpine
docker pull python:3.12-alpine
docker pull python:3.12-slim
```

## Running the app

Use two terminals.

**Terminal 1: backend**

```bash
cd backend
npm run dev
```

On startup the backend, in order:

1. connects to PostgreSQL (`SELECT 1`),
2. applies pending migrations,
3. pings Docker and starts pulling the base images in the background,
4. starts HTTP and WebSocket servers on port 3001.

You should see `Database connection established`, `All migrations up to date`, `Docker daemon is reachable` and `CloudOne AI backend started`. If Docker isn't running you'll see `Docker daemon is not reachable — code execution will be unavailable`; the app still starts, but the terminal and Run button won't work.

**Terminal 2: frontend**

```bash
cd frontend
npm run dev
```

Open http://localhost:5173, register an account, and create a project.

Health check: `curl http://localhost:3001/api/health`

### Production build

```bash
cd backend  && npm run build && npm start      # runs dist/index.js
cd frontend && npm run build                    # static files in frontend/dist
```

In production, serve `frontend/dist` and reverse-proxy `/api` and `/ws` (with WebSocket upgrade headers) to the backend, as `vite.config.ts` does in development. Set `NODE_ENV=production` and `FRONTEND_URL` to the public frontend origin (CORS allows only that origin).

### Other scripts

| Where | Command | What it does |
|---|---|---|
| backend | `npm run type-check` | TypeScript check without emitting |
| frontend | `npm run lint` | ESLint |
| frontend | `npm run preview` | Serve the production build locally |

## Environment variables

All are read in `backend/src/config/env.ts` (plus `ENCRYPTION_KEY` in `utils/crypto.ts`). The frontend has no env file; it reaches the backend through the Vite proxy.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | yes | | PostgreSQL connection string |
| `JWT_SECRET` | yes | | Signs auth tokens. Use 32+ random characters |
| `PORT` | | `3001` | Backend port |
| `NODE_ENV` | | `development` | `production` makes unhandled rejections exit the process |
| `FRONTEND_URL` | | `http://localhost:5173` | Allowed CORS origin |
| `JWT_EXPIRES_IN` | | `7d` | Token lifetime |
| `BCRYPT_ROUNDS` | | `12` | Password hash cost |
| `ENCRYPTION_KEY` | recommended in prod | derived from `JWT_SECRET` | AES-256-GCM key for stored secrets (env vars). If unset, rotating `JWT_SECRET` makes stored values unreadable |
| `OPENAI_API_KEY` | for AI | empty | API key. Without it the AI panel returns a clear error |
| `OPENAI_BASE_URL` | | `https://openrouter.ai/api/v1` | Any OpenAI-compatible endpoint |
| `OPENAI_MODEL` | | `deepseek/deepseek-r1-0528:free` | Chat model; must support tool calling |
| `EMBEDDING_MODEL` | | `openai/text-embedding-3-small` | Model for code indexing |
| `EMBEDDING_DIMENSIONS` | | `1536` | Must match the `vector(1536)` column |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | for GitHub | empty | OAuth app credentials |
| `GITHUB_CALLBACK_URL` | | `http://localhost:3001/api/github/callback` | Must match the OAuth app |
| `DEPLOY_HOST` | | `localhost` | Local deploy URLs: `localhost` → `http://localhost:<port>`, otherwise `https://<slug>.<DEPLOY_HOST>` |
| `DEPLOY_PORT_MIN` / `DEPLOY_PORT_MAX` | | `4000` / `4999` | Host port range for local deploys |

Never commit `backend/.env`; it is in `.gitignore`.

## How each feature works

### Authentication

1. `POST /api/auth/register` or `/login` hashes or checks the password with bcrypt and sets a JWT in an httpOnly cookie.
2. Every protected route goes through `middleware/authenticate.ts`, which verifies the cookie.
3. Browsers can't add custom headers to WebSocket connections, so before opening a socket the frontend calls `GET /api/auth/token` and sends the token in the first WebSocket message. The server verifies it and checks that the user owns the project before starting any container.

### Projects and files

- A project has a name, language (`javascript`, `typescript`, `python`, `html`, `react`) and status.
- Files and folders are rows in `project_files`, keyed by `(project_id, path)`.
- The IDE loads all files once, opens them in Monaco tabs, and saves with `PUT /api/files/:fileId` (Ctrl+S or the Save button). Run saves all unsaved tabs first.

### IDE terminal (Docker shell)

Opening the IDE starts a shell container for the project and attaches xterm.js to it over `/ws/shell`. You can type any command (`ls`, `npm install`, `python main.py`, `git status`). Full flow in [docs/DOCKER.md → Terminal](docs/DOCKER.md#1-the-ide-terminal-wsshell).

### Run button

Run saves your files, then the backend looks at the project to decide what to run (`npm run dev`, `flask run`, `uvicorn`, a static server, `python main.py`, ...), starts a container, and streams output to the same terminal. Servers get a preview URL such as `http://localhost:54123`. Full flow in [docs/DOCKER.md → Run](docs/DOCKER.md#2-the-run-button-wsexecution).

### AI agent

1. The AI panel posts to `POST /api/projects/:id/ai/chat`; the response is a Server-Sent Events stream.
2. The backend builds a system prompt with the project's file list and, if the project was indexed, the 5 most relevant code chunks from a pgvector similarity search.
3. The model can call four tools: `read_file`, `write_file`, `list_files`, `delete_file`. The backend runs each call against the database (with path and ownership checks) and sends the result back to the model. This repeats until the model replies with text, or the limit of 10 tool calls per message is reached.
4. Tokens, tool calls and tool results stream to the UI. When a file is written or deleted, the IDE refreshes the file tree and open tabs.
5. Conversation history is stored in `ai_conversations` / `ai_messages`. The **Index** button (`POST /api/projects/:id/ai/index`) splits files into chunks, embeds them, and stores the vectors in `code_embeddings`.

### GitHub

- **Connect:** OAuth flow via `/api/github/connect` → GitHub → `/api/github/callback`. The access token is stored server-side and never sent to the browser.
- **Import a repo:** the backend detects the framework from the repo root, fetches editable text files (skips `node_modules`, build folders, binaries, files over 512 KB, and anything beyond 2,000 files), stores them as project files, and links the project to the repo. While importing, the project is hidden (`status = 'importing'`), so a failed import never shows a half-created project.
- **Push:** the Source Control panel commits the staged files and pushes to the linked repo, or creates a new repo on first publish.

### Deployments

There are two targets:

| Target | When | Where it runs |
|---|---|---|
| Local | `POST /api/projects/:id/deployments` with no VM connected | Docker on the backend's machine, ports 4000-4999 |
| AWS EC2 | A VM is connected in Settings (`POST /api/projects/:id/deploy`, or the deployments route when a VM is connected) | Docker on the VM, behind Nginx |

The EC2 flow connects over SSH, installs Docker and Nginx if missing, uploads the code, builds the image, runs the container, writes an Nginx site, and health-checks it. For IDE projects, if the build fails, the backend first creates any missing imported files, then asks the AI agent to fix the error and rebuilds, up to 5 attempts. Imported GitHub projects build from a fresh tarball of the latest commit on the branch. Full details in [docs/DOCKER.md → Deployments](docs/DOCKER.md#3-deployments).

## Database

Schema is defined in `backend/src/db/migrate.ts` and applied automatically. Each migration runs once in a transaction and is recorded in the `migrations` table. Add new migrations at the end of the list only.

| Table | Holds |
|---|---|
| `users` | Accounts (bcrypt password hash) |
| `projects` | Projects, language, status (`active`, `archived`, `deleted`, `importing`) |
| `project_files` | File and folder contents per project |
| `ai_conversations`, `ai_messages` | AI chat history, including tool calls |
| `code_embeddings` | Code chunks with `vector(1536)` embeddings (IVFFlat cosine index) |
| `github_connections` | GitHub login and access token per user |
| `git_repositories` | Project ↔ repo link, source (`ide` / `github`), framework, root directory |
| `deployments`, `deployment_logs` | Deployment versions, status, URL, port, commit, and log lines |
| `vm_connections` | EC2 host, user, SSH key, status |
| `project_env_vars` | Per-project env vars, AES-256-GCM encrypted |
| `import_locks` | Prevents two concurrent imports of the same repo |

The pool (`db/pool.ts`) always connects with SSL (`rejectUnauthorized: false`) and keeps at most 5 connections, which suits Supabase's free tier.

## HTTP and WebSocket API

All routes are under `/api`. Everything except register, login, logout, health and the GitHub callback requires the auth cookie. Responses use `{ success, data }` or `{ success: false, error }`.

| Area | Endpoints |
|---|---|
| Health | `GET /health` |
| Auth | `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `GET /auth/token` |
| Projects | `GET/POST /projects`, `GET/DELETE /projects/:id`, `GET /projects/:id/source` |
| Env vars | `GET/PUT /projects/:id/env`, `DELETE /projects/:id/env/:key` |
| Files | `GET/POST /projects/:projectId/files`, `PUT/DELETE /files/:fileId` |
| Execution | `GET /execution/runtimes` |
| AI | `POST/GET/DELETE /projects/:id/ai/chat`, `POST/GET /projects/:id/ai/index` |
| GitHub | `GET /github/connect`, `GET /github/callback`, `GET /github/status`, `DELETE /github/disconnect`, `GET /github/repos`, `GET /github/repos/:owner/:repo/branches`, `GET /github/repos/:owner/:repo/detect`, `POST /github/import` |
| Project git | `POST /projects/:id/github/push`, `GET /projects/:id/github/status`, `GET /projects/:id/github/log` |
| Deployments | `POST/GET /projects/:id/deployments`, `POST /projects/:id/deploy`, `GET /deployments/:id`, `GET /deployments/:id/logs`, `POST /deployments/:id/stop`, `POST /deployments/:id/rollback`, `GET /deployments/:id/runtime-logs` |
| VM | `POST /vm/connect`, `GET /vm/status`, `POST /vm/test`, `DELETE /vm/disconnect`, `GET /vm/health`, `POST /vm/maintenance` |

WebSockets (both are JSON messages):

| Path | Client → server | Server → client |
|---|---|---|
| `/ws/shell` | `init {projectId, token, cols, rows}`, `input {data}`, `resize {cols, rows}` | `output {data}`, `exit`, `error {message}` |
| `/ws/execution` | `run {projectId, token, cols, rows}`, `input {data}`, `resize {cols, rows}`, `stop` | `output {data}`, `preview {url}`, `exit {code}`, `error {message}` |

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Backend exits with `Missing required environment variable` | Set `DATABASE_URL` and `JWT_SECRET` in `backend/.env` |
| `The server does not support SSL connections` | The pool always uses SSL. Use a database that accepts SSL (Supabase, RDS), or enable SSL on your local Postgres |
| Migration 005 fails on `CREATE EXTENSION vector` | Install pgvector on your Postgres server, or use Supabase where it's available |
| `Docker daemon is not reachable` at startup | Start Docker Desktop, wait for "Engine running", restart the backend. On Windows, make sure Linux containers are enabled |
| Terminal prints `Shell connection failed. Is Docker running?` | Same as above. Then click **↺ Connect** in the terminal header |
| `Docker is not responding. Restart Docker Desktop...` | The daemon didn't answer within 10 s (ping) or 30 s (create). Restart Docker Desktop and check free disk space on the drive Docker uses |
| First Run takes minutes | Image download plus `npm install`. Later runs reuse the `cf-nm-<projectId>` and `cf-npm-cache` volumes. See [docs/DOCKER.md](docs/DOCKER.md#cleaning-up) to reset them |
| Dev server runs but no preview link | The app must listen on `0.0.0.0` and on `$PORT` (3000). Vite, Next, CRA, Flask, FastAPI and Django are configured automatically; custom servers must read `process.env.PORT` / `os.environ["PORT"]` |
| AI panel says the API key is not configured | Set `OPENAI_API_KEY` and restart the backend |
| AI errors with tool-call problems | Pick an `OPENAI_MODEL` that supports function calling |
| GitHub callback fails | The callback URL in the OAuth app must equal `GITHUB_CALLBACK_URL` exactly |
| Local deploy: `No available deployment ports` | All ports in 4000-4999 are taken by running deployments. Stop old ones or widen the range |

## Known limitations

- **Terminal changes are not saved to the project.** The shell works on a temporary copy of the files. Files you create or edit with shell commands are discarded when the shell container exits. Edit files in the editor (or via the AI) to keep them.
- The shell installs `git` and `curl` with `apk` every time it starts, which needs network access and adds a couple of seconds.
- The shell prompt string uses zsh-style colour codes, which `/bin/sh` prints literally.
- The `OUTPUT`, `DEBUG CONSOLE` and `PROBLEMS` terminal tabs, the top menu (File, Edit, ...) and the Search icon are visual only.
- Containers run as root inside the container (with `no-new-privileges`). The backend is meant to run on a machine you trust, not as a public multi-tenant service.
- GitHub access tokens and VM SSH keys are stored in the database unencrypted (see the comments in migrations 006 and 008). Only project env vars are encrypted.
