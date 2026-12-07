# How CloudOne uses Docker

CloudOne uses Docker in three places:

| Feature | Code | Container lifetime |
|---|---|---|
| [IDE terminal](#1-the-ide-terminal-wsshell) | `execution/shellService.ts`, `websocket/shellSocket.ts` | While the IDE tab is open |
| [Run button](#2-the-run-button-wsexecution) | `execution/dockerService.ts`, `execution/projectDetector.ts`, `websocket/executionSocket.ts` | Until the program exits or you press Stop |
| [Deployments](#3-deployments) | `deployment/deploymentService.ts` (local), `deployment/sshDeployService.ts` (EC2) | Until stopped or replaced by a new deploy |

The backend talks to the Docker Engine API through [dockerode](https://github.com/apocas/dockerode). It never shells out to the `docker` CLI on your machine. On the EC2 VM it does run `docker` CLI commands over SSH.

---

## Contents

- [Connecting to Docker](#connecting-to-docker)
- [Shared pattern: files → temp folder → container](#shared-pattern-files--temp-folder--container)
- [1. The IDE terminal (/ws/shell)](#1-the-ide-terminal-wsshell)
- [2. The Run button (/ws/execution)](#2-the-run-button-wsexecution)
- [3. Deployments](#3-deployments)
- [Resource limits and isolation](#resource-limits-and-isolation)
- [Inspecting and debugging with the Docker CLI](#inspecting-and-debugging-with-the-docker-cli)
- [Cleaning up](#cleaning-up)

---

## Connecting to Docker

At startup `index.ts` calls `checkDocker()` and `initDeploymentDocker()`.

- **Linux / macOS:** dockerode uses the default socket (`/var/run/docker.sock`, or `DOCKER_HOST` if set).
- **Windows:** it tries these named pipes in order and keeps the first one that answers a ping:
  1. `//./pipe/dockerDesktopLinuxEngine`
  2. `//./pipe/docker_engine`
  3. `//./pipe/dockerBackend`

If Docker answers, the backend logs `Docker daemon is reachable` and pulls the base images in the background if they aren't cached: `node:22-alpine`, `python:3.12-alpine`, `python:3.12-slim`.

If Docker doesn't answer, the backend still starts and logs a warning. The terminal and Run button then fail with an error until Docker is running. The shell service retries the connection each time a terminal opens, so you don't need to restart the backend after starting Docker.

To check by hand:

```bash
docker info          # daemon reachable?
docker version       # client and server versions
```

## Shared pattern: files → temp folder → container

Project files are stored in PostgreSQL, so every container starts the same way:

1. Load all of the project's files from the `project_files` table.
2. Write them to a new temp folder (`<os tmpdir>/cloudforge-…`).
3. Bind-mount that folder into the container.
4. When the container ends, force-remove it and delete the temp folder.

Consequence: **anything a container writes is thrown away** unless it goes through the editor, the AI tools, or the files API.

---

## 1. The IDE terminal (`/ws/shell`)

The terminal at the bottom of the IDE is a real `/bin/sh` running inside a Docker container. xterm.js in the browser only draws characters; the shell, the TTY, line editing and echo all live in the container.

### Step by step

```
Browser (xterm.js)          Backend (shellSocket.ts / shellService.ts)        Docker
──────────────────          ──────────────────────────────────────────        ──────
IDE opens, terminal mounts
GET /api/auth/token  ─────►  returns JWT
open ws://…/ws/shell ─────►  (Vite proxies /ws to :3001; index.ts routes
                              the HTTP upgrade to the shell server)
send {type:'init',
      projectId, token,
      cols, rows}    ─────►  1. verify JWT
                             2. check the user owns the project
                             3. load project files from Postgres
                             4. write them to cloudforge-shell-XXXX/
                             5. createContainer ───────────────────────────► image by language
                                                                              Tty: true, OpenStdin
                                                                              bind tmp → /app (rw)
                             6. attach (stdin+stdout+stderr, hijack) ──────► raw TTY stream
                             7. start ─────────────────────────────────────► sh -c "apk add git curl
                                                                                     && exec /bin/sh"
                             8. after 600 ms: resize to cols×rows ────────►
keystroke ──► {type:'input', data} ─► write to the attached stream ──────► container stdin
                                     ◄── raw bytes from the TTY ◄──────── shell output
◄── {type:'output', data} ◄──
window resized ──► {type:'resize', cols, rows} ─► container.resize() ───►
tab closed / ws closes ───►  container.kill()  → wait() returns → remove(force) + delete temp folder
                     ◄─────  {type:'exit'}  (if the shell exits on its own, e.g. `exit`)
```

### Container settings

| Setting | Value | Why |
|---|---|---|
| Image | `node:22-alpine` for JavaScript, TypeScript, HTML (and anything unknown); `python:3.12-alpine` for Python | Small Alpine images |
| Command | `/bin/sh -c 'apk add --no-cache git curl 2>&1 && exec /bin/sh'` | Adds git and curl, then replaces itself with an interactive shell |
| Working dir | `/app` | The project root |
| Mount | `<temp folder>:/app`, writable | So `npm install` can create `node_modules` |
| TTY | `Tty: true`, `OpenStdin: true`, `StdinOnce: false` | Real terminal: colours, Ctrl+C, line editing, programs that check `isatty` |
| Env | `TERM=xterm-256color` | Colour support |
| Network | `bridge` | `npm install`, `pip install`, `git clone`, `curl` work |
| Memory | 256 MB (no extra swap) | |
| CPU | 0.5 CPU (`CpuQuota 50000 / CpuPeriod 100000`) | |
| Security | `no-new-privileges` | Blocks privilege escalation via setuid binaries |

### Details that matter

- **Attach before start.** With `Tty: true`, dockerode must attach before `start()`. In the other order, early output is lost and the attach options can leak into the stream.
- **Keystrokes typed before the container is ready are buffered** and flushed right after attach, so nothing is lost.
- **One shell per WebSocket.** A second `init` on the same socket is rejected with `Shell already running`.
- **Shared terminal.** The terminal panel is shared between the shell and the Run button. While a Run is active, keystrokes go to the Run container. Otherwise they go to the shell.
- **Reconnect.** If the shell exits or errors, the terminal header shows **↺ Connect**, which opens a new socket and a new container with a fresh copy of the files.

### What you can do in the terminal

```sh
ls -la                    # see the project files
npm install && npm test   # Node projects
python main.py            # Python projects
git status                # git is installed at shell start
curl -I https://example.com
```

### Limitations

- **Changes are not saved to the project.** The container works on a temporary copy. Files created or edited with shell commands are lost when the shell ends, and edits saved in the editor while the shell is open don't show up in it. Reconnect to get a fresh copy.
- `apk add git curl` runs on every shell start: it needs internet and adds about 2 seconds.
- The prompt variable uses zsh-style codes (`%F{green}`), which `/bin/sh` shows literally. The default Alpine prompt is used in practice.
- No ports are published from the shell container. To preview a server, use the Run button.

---

## 2. The Run button (`/ws/execution`)

Run saves all unsaved tabs, clears the terminal, and asks the backend to run the project in a fresh container. Output appears in the same terminal and you can type into the running program (for example to answer `input()` prompts).

### Step by step

```
Browser                            Backend (executionSocket.ts → dockerService.ts)            Docker
───────                            ─────────────────────────────────────────────              ──────
Run clicked: save dirty tabs,
GET /api/auth/token,
open /ws/execution,
send {type:'run', projectId,
      token, cols, rows}  ───────► 1. verify JWT, check ownership, load files
                                   2. projectDetector.buildRunPlan() → image + script
                                   3. print "[CloudOne] Detected: <plan>"
                                   4. ping Docker (10 s timeout)
                                   5. pull image if missing ─────────────────────────────────► docker pull
                                   6. write files to cloudforge-XXXX/
                                   7. createContainer (30 s timeout) ───────────────────────► bind tmp → /src (read-only)
                                                                                               + cache volumes
                                                                                               publish 3000 → 127.0.0.1:<random>
                                   8. attach, then start ───────────────────────────────────► sh -c "<script>"
                                   9. servers: find the host port, poll
                                      http://127.0.0.1:<port> every 1.5 s
◄── {type:'output'} (stream) ◄────    container output
◄── {type:'preview', url} ◄──────  10. first HTTP answer (any status) → preview URL
Stop ──► {type:'stop'} ──────────► 11. abort → container.kill()
◄── {type:'exit', code} ◄────────  12. wait() → exit code; remove container + temp folder
```

### How the run plan is chosen (`projectDetector.ts`)

The project's language is only a hint. The detector looks at the files and picks what a developer would type:

| Project contains | Image | Command (inside `/app`) | Server? |
|---|---|---|---|
| `package.json` with a `dev` script using **vite** | `node:22-alpine` | `npm install`, then `npm run dev -- --host 0.0.0.0 --port 3000 --strictPort` | yes |
| `package.json` with a `dev` script using **next** | `node:22-alpine` | `npm install`, then `npm run dev -- -H 0.0.0.0 -p 3000` | yes |
| `package.json` with another `dev` script | `node:22-alpine` | `npm install`, then `npm run dev` | yes |
| `package.json` with `start` (e.g. Create React App) | `node:22-alpine` | `npm install` (+ `ajv@8` fix for CRA), then `npm start` | yes |
| `package.json` without scripts | `node:22-alpine` | `npm install`, then `node <main or index.js…>` (`npx tsx` for `.ts`) | yes |
| `manage.py` | `python:3.12-slim` | `pip install -r requirements.txt` if present, then `python manage.py runserver 0.0.0.0:3000` | yes |
| Python file importing **flask** | `python:3.12-slim` | install flask if needed, then `python -m flask --app <module> run --host 0.0.0.0 --port 3000 --debug` | yes |
| Python file importing **fastapi** | `python:3.12-slim` | install fastapi + uvicorn if needed, then `python -m uvicorn <module>:app --host 0.0.0.0 --port 3000 --reload` | yes |
| Other Python (`main.py`, `app.py`, `server.py`, `run.py`, or the first `.py`) | `python:3.12-alpine` (`-slim` if `requirements.txt` exists) | `python -u <entry>` | only if the code looks like a server |
| HTML project, or only `.html` files | `node:22-alpine` | `npx serve -l tcp://0.0.0.0:3000 .` | yes |
| Plain JS (`index.js`, `main.js`, `app.js`, `server.js`, `src/index.js`) | `node:22-alpine` | `node <entry>` | only if the code looks like a server |
| Plain TS (`index.ts`, `main.ts`, `src/index.ts`) | `node:22-alpine` | `npx --yes tsx <entry>` | only if the code looks like a server |

"Looks like a server" means the entry file contains `createServer`, `.listen(`, `express(`, `fastify`, `koa`, `http.server`, `socketserver` or `serve_forever`.

Every script starts with:

```sh
set -e
mkdir -p /app && cp -a /src/. /app/ && cd /app
```

The source is mounted read-only at `/src` and copied into the container's own filesystem. Installing `node_modules` there is much faster than writing into a folder shared from Windows.

### Environment inside the Run container

| Variable | Value | Purpose |
|---|---|---|
| `PORT` | `3000` | Servers should listen on this |
| `HOST` | `0.0.0.0` | Listen on all interfaces so Docker can forward traffic |
| `BROWSER` | `none` | Stops CRA from trying to open a browser |
| `WDS_SOCKET_PORT` | `0` | CRA hot reload uses the page's port (the random host port) |
| `DANGEROUSLY_DISABLE_HOST_CHECK` | `true` | CRA accepts requests for `localhost:<random port>` |
| `PYTHONUNBUFFERED` | `1` | Python output appears immediately |
| `NODE_ENV` | `development` | |
| `TERM`, `FORCE_COLOR` | `xterm-256color`, `1` | Coloured output |

If your own server doesn't use `$PORT` and `0.0.0.0`, it will run but no preview link will appear.

### Ports and the preview URL

- The container port is always `3000`.
- Docker publishes it to a **random free host port bound to 127.0.0.1** (`HostPort: ''`), so it isn't reachable from your LAN.
- The backend polls that port until it gets any HTTP response, then prints `➜ Local: http://localhost:<port>` and sends a `preview` message. The IDE shows the URL as a button in the toolbar.

### Caching between runs

| Volume | Mounted at | Used when |
|---|---|---|
| `cf-nm-<projectId>` | `/app/node_modules` | The project has a `package.json`. One volume per project |
| `cf-npm-cache` | `/root/.npm` | The project has a `package.json`. Shared by all projects |
| `cf-pip-cache` | `/root/.cache/pip` | Python plans that use the network. Shared |

The first `npm install` of a project can take 1-3 minutes. Later runs reuse these volumes and only install what changed.

### Limits

| | Scripts | Servers |
|---|---|---|
| Memory (no swap) | 256 MB | 1.5 GB (webpack/CRA dev servers need more than 512 MB) |
| CPU | 0.5 | 2 |
| Network | `none`, unless the plan needs it (TS via npx, installs, servers) | `bridge` |
| Time limit | 5 minutes | 4 hours |

When the time limit is hit, the terminal shows `[CloudOne] Stopped after N minutes` and the container is killed.

### Errors you may see

- `Docker is not responding. Restart Docker Desktop...` means the daemon didn't answer the ping within 10 s or container creation within 30 s.
- `Already running` means a second `run` was sent on a socket that already has a container.
- `No runtime for language: X` means the project's language isn't in `runtimes.ts`.
- `[CloudOne] Process exited with code N` (red when N ≠ 0) is the program's own exit code.

---

## 3. Deployments

Deployments are long-running containers that stay up after you close the IDE. The target is chosen in `deploymentController.deploy`:

- A connected VM in Settings → **EC2 deploy** over SSH.
- No VM → **local deploy** on the backend's Docker.

`POST /api/projects/:id/deploy` always deploys to the VM and fails if none is connected.

Each deploy creates a numbered version in `deployments`. Log lines go to `deployment_logs`, and the Deployment page streams them from `GET /api/deployments/:id/logs`.

### 3a. Local deploy (`deploymentService.ts`)

1. Set status to `building` and load the project and files.
2. Stop and remove the project's currently running deployment, if any.
3. Write the files to `cloudforge-deploy-XXXX/` and generate a `Dockerfile` for the language:

   | Language | Base | Install | Start |
   |---|---|---|---|
   | javascript / typescript | `node:22-alpine` | `npm install --production` if `package.json` exists | `node index.js` |
   | python | `python:3.12-alpine` | `pip install -r requirements.txt` if present | `python main.py` |
   | html | `node:22-alpine` + global `serve` | | `serve -s . -l 3000` |
   | other | `node:22-alpine` | | `node index.js` |

4. Build the image `cloudforge-<projectId[0:8]>:<deploymentId[0:8]>` with the Docker build API. Build output goes into the deployment log.
5. Pick the lowest free host port in `DEPLOY_PORT_MIN`-`DEPLOY_PORT_MAX` (4000-4999), skipping ports used by running deployments.
6. Create and start the container `cf-<slug>-<deploymentId[0:8]>` with port `3000 → <host port>`, 256 MB memory, 0.5 CPU, restart policy `unless-stopped`, and `NODE_ENV=production`.
7. Health check: check every 2 s, up to 15 times, that the container is still running. If it exited, remove it and mark the deployment `failed`.
8. Save the URL (`http://localhost:<port>`, or `https://<slug>.<DEPLOY_HOST>` when `DEPLOY_HOST` isn't `localhost`) and set status to `running`.

Stopping a deployment runs `stop` (5 s grace period) and then `remove --force`, and sets status to `stopped`.

Note: unlike Run containers, the deploy port binding doesn't set a host IP, so Docker publishes it on all interfaces.

### 3b. EC2 deploy (`sshDeployService.ts`)

Here the backend runs `docker` CLI commands on the VM over SSH. Nothing runs in your local Docker.

**One-time VM requirements:** an Ubuntu EC2 instance (Nginx is installed with `apt-get`), an SSH user with `sudo`, your private key saved in Settings → VM, and inbound access to port 22 (SSH), 80 (Nginx) and the app ports from 4000 up.

**Flow for projects created in the IDE:**

1. **Connect** with SSH (`echo ok`).
2. **Bootstrap** (safe to repeat): install Docker with `curl -fsSL https://get.docker.com | sudo sh` and add the user to the `docker` group if Docker is missing. Install and start Nginx if it's missing.
3. **Allocate** a host port starting at 4000. The container port is 80 for React/HTML (served by Nginx in the image) and 3000 otherwise.
4. **Stop the previous version:** `sudo docker stop <old>` and `sudo docker rm <old>`.
5. **Upload** each file base64-encoded over SSH into `/app/<container-name>/`, plus a generated Dockerfile. React projects get a two-stage build (`npm run build` in Node, then served by `nginx:alpine`).
6. **Build, detached** so a dropped SSH connection doesn't kill it:
   ```sh
   setsid nohup sh -c 'cd <ctx> && sudo docker build --progress=plain -t <name>:latest . > build.log 2>&1; echo $? > build.exit' &
   ```
   The backend reads new lines of `build.log` every 4 s until `build.exit` appears. The build times out after 25 minutes.
7. **Self-repair on failure** (up to 5 attempts):
   - First, without AI: for every relative import that points to a missing file, create an empty stylesheet or a placeholder React component.
   - Then send the last 3,500 characters of the build log to the AI agent. It reads and rewrites files with its tools.
   - Re-upload the files and build again.
8. **Run:**
   ```sh
   sudo docker run -d --name <name> --restart unless-stopped \
     -p <hostPort>:<containerPort> -e NODE_ENV=production -e PORT=<containerPort> \
     --memory=512m --cpus=1 <name>:latest
   ```
9. **Nginx:** write `/etc/nginx/sites-available/<name>`, which proxies to `localhost:<hostPort>` with WebSocket upgrade headers. Symlink it into `sites-enabled`, then run `nginx -t` and reload.
10. **Health check:** `curl` `http://localhost:<hostPort>/` on the VM every 3 s, up to 15 times. Any HTTP status counts as healthy.
11. Save the URL `http://<vm-host>:<hostPort>` and set status to `running`.

**Flow for projects imported from GitHub:** steps 1, 2 and 4 are the same. Then:

- Fetch the latest commit of the branch and record its SHA and message on the deployment.
- Detect the framework (`frameworkDetector.ts`). If the repo has its own `Dockerfile`, it's used as is (assumed to listen on 3000). Otherwise a Dockerfile is generated for Next.js, Vite, CRA, Node, Django, FastAPI, Flask, Python or static sites, using the repo's lockfile (`npm ci`, `yarn`, or `pnpm`).
- Upload the repo tarball in one SFTP transfer and run `tar -xzf … --strip-components=1`. For monorepos, the root directory is the build context.
- Run a detached build (no AI repair for imported repos).
- Write project env vars to `/app/<name>.env` (`chmod 600`), sent as base64 so secrets never appear in a command line or the build log, and pass them with `--env-file`.
- Run, configure Nginx and health-check as above (20 tries). If the check fails, the last 30 lines of `docker logs` are added to the deployment log.

---

## Resource limits and isolation

| | Shell | Run (script) | Run (server) | Local deploy | EC2 deploy |
|---|---|---|---|---|---|
| Memory | 256 MB | 256 MB | 1.5 GB | 256 MB | 512 MB |
| CPU | 0.5 | 0.5 | 2 | 0.5 | 1 |
| Network | bridge | none unless needed | bridge | bridge | default bridge |
| Port | none | none | 3000 → 127.0.0.1:random | 3000 → 4000-4999 | 3000 or 80 → 4000+ |
| Source mount | temp folder at `/app` (rw) | temp folder at `/src` (ro) | temp folder at `/src` (ro) | copied into the image | copied into the image |
| Removed | when the socket closes | on exit or Stop | on exit or Stop | on stop or redeploy | on stop or redeploy |

All local containers set `no-new-privileges`, except local deploys. Processes run as root inside the container. This setup is suitable for running your own code on your own machine. It is not a hardened sandbox for running untrusted users' code on shared infrastructure.

---

## Inspecting and debugging with the Docker CLI

Shell and Run containers have no names, so filter them by image. Deployments are named `cf-<slug>-<id>`.

```bash
# What's running right now
docker ps
docker ps --filter ancestor=node:22-alpine
docker ps --filter ancestor=python:3.12-slim
docker ps --filter name=cf-                       # local deployments

# Follow a container's output
docker logs -f <container-id>

# Open a second shell inside a running Run, shell or deploy container
docker exec -it <container-id> sh

# See the limits, mounts and ports a container was given
docker inspect <container-id> --format '{{json .HostConfig.Memory}} {{json .HostConfig.NanoCpus}} {{json .Mounts}}'
docker port <container-id>

# Live CPU and memory usage
docker stats

# Images built by local deploys
docker images 'cloudforge-*'

# Dependency caches used by Run
docker volume ls --filter name=cf-
```

On the EC2 VM (over SSH):

```bash
sudo docker ps
sudo docker logs --tail 100 <container-name>
cat /app/<container-name>/build.log           # last build output
cat /app/<container-name>/build.exit          # build exit code
ls /etc/nginx/sites-enabled/                  # one site per deployment
sudo nginx -t && sudo systemctl reload nginx
```

To check that the backend can run containers at all, reproduce what it does:

```bash
docker run --rm -it node:22-alpine sh -c "node -v && echo ok"
```

---

## Cleaning up

Shell and Run containers and their temp folders are removed automatically. If the backend crashes mid-run, a container can be left behind. To clean up:

```bash
# Leftover shell / run containers (careful: this stops every container using these images)
docker ps -aq --filter ancestor=node:22-alpine | xargs docker rm -f
docker ps -aq --filter ancestor=python:3.12-alpine | xargs docker rm -f
docker ps -aq --filter ancestor=python:3.12-slim | xargs docker rm -f

# Reset one project's node_modules cache (next Run reinstalls from scratch)
docker volume rm cf-nm-<projectId>

# Reset the shared npm / pip caches
docker volume rm cf-npm-cache cf-pip-cache

# Remove old local-deploy images
docker images 'cloudforge-*' -q | xargs docker rmi

# General reclaim of stopped containers, dangling images and unused volumes
docker system prune --volumes
```

`docker system prune --volumes` also deletes the cache volumes, so the next Run of each project reinstalls its dependencies.

On Windows PowerShell, replace `| xargs docker rm -f` with `| ForEach-Object { docker rm -f $_ }`.
