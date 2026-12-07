import type { ToolName } from '../ai/tools';

export type Remote = (cmd: string, onLog?: (line: string) => void, timeoutMs?: number) => Promise<string>;
export type DockerCommand = (
  args: string[],
  onLog?: (line: string) => void,
  timeoutMs?: number,
) => Promise<string>;
export class ApplicationFailure extends Error {}
export function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
export function failureKind(error: unknown) {
  const msg = messageOf(error);
  if (
    /no space left|ENOSPC|free (?:disk|on both)|disk quota|out of memory|OOMKilled|exit code:? 137|SSH |docker daemon|port is already allocated|cannot connect to the docker/i.test(
      msg,
    )
  )
    return 'infrastructure';
  if (
    /EAI_AGAIN|ENETUNREACH|ECONNRESET|registry.*(?:timeout|unavailable)|toomanyrequests|rate limit|TLS handshake|could not resolve|failed to fetch.*(?:token|metadata)|(?:401|403) unauthorized|AI provider|GitHub|HTTPS setup|missing.{0,24}(?:environment variable|API key)|(?:environment variable|API key).{0,40}(?:missing|not set|required)/i.test(
      msg,
    )
  )
    return 'external service or configuration';
  return error instanceof ApplicationFailure ? 'application' : 'infrastructure or external service';
}

export function redactor(secrets: string[]) {
  const values = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  return (input: string) => {
    let text = input;
    for (const value of values) text = text.split(value).join('[redacted]');
    return text
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[redacted]')
      .replace(/(?:github_pat_[\w]+|gh[pousr]_[\w]{12,}|sk-[\w-]{12,}|AKIA[0-9A-Z]{16})/g, '[redacted]')
      .replace(/(?:Bearer|Basic)\s+[a-zA-Z0-9+/_=.-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted]')
      .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[redacted]@')
      .replace(
        /((?:authorization|password|secret|token|api[_-]?key|database_url)["']?\s*[:=]\s*)(?:["'][^"'\n]*["']|(?:Bearer\s+)?[^\s,;]+)/gi,
        '$1[redacted]',
      );
  };
}

export const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
export function safePath(p: string) {
  return (
    p.length > 0 &&
    p.length <= 350 &&
    !/[\x00-\x1f\\]/.test(p) &&
    p.split('/').every((part) => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
  );
}
function visible(p: string) {
  return (
    safePath(p) &&
    !/(^|\/)(?:\.|node_modules\/|dist\/|build\/|coverage\/|__pycache__\/|venv\/)|(?:secret|credential|password|private[_-]?key)|\.(?:pem|key|p12|pfx)$/i.test(
      p,
    )
  );
}
function editable(p: string) {
  const manifest = /(?:^|\/)(?:package(?:-lock)?\.json|Dockerfile|requirements\.txt)$/.test(p);
  return (
    visible(p) &&
    (manifest || /\.(?:[cm]?[jt]sx?|py|html?|css|scss|sass|less|vue|svelte|go|rs|java)$/i.test(p)) &&
    !/(?:^|[./_-])(?:tests?|spec|__tests__|fixtures?|conftest|eslint|vitest|jest|playwright|cypress|webpack|vite\.config)(?:[./_-]|$)/i.test(
      p,
    )
  );
}

// These operations run with no networking in a disposable container. Only the
// deployment checkout is mounted. Never follow symlinks into a different file.
const fileTool = [
  "const fs=require('fs'),path=require('path');const [op,p,arg]=process.argv.slice(1);process.chdir('/source');",
  "if(op==='list'){const names=[];function walk(dir){for(const f of fs.readdirSync(dir,{withFileTypes:true})){if(f.name.startsWith('.')||['node_modules','dist','build','venv','__pycache__'].includes(f.name))continue;const n=path.join(dir,f.name);if(f.isDirectory())walk(n);else if(f.isFile())names.push(n);}}walk('.');process.stdout.write(JSON.stringify(names));}",
  "else{let dir='.';for(const part of p.split('/').slice(0,-1)){dir=path.join(dir,part);if(!fs.existsSync(dir)&&op==='write')fs.mkdirSync(dir);if(!fs.lstatSync(dir).isDirectory())throw Error('Unsafe directory');}",
  "try{const st=fs.lstatSync(p);if(!st.isFile()||st.nlink!==1||st.size>150000)throw Error('File cannot be edited');}catch(e){if(e.code!=='ENOENT'||op!=='write')throw e;}",
  "if(op==='read')process.stdout.write(fs.readFileSync(p));else fs.writeFileSync(p,arg==='-'?fs.readFileSync(0):Buffer.from(arg,'base64'));}",
].join('\n');

export async function openRepairWorkspace(
  docker: DockerCommand,
  dir: string,
  clean: (s: string) => string,
  user?: string,
) {
  const command = [
    'run',
    '--rm',
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...(user ? ['--user', user] : []),
    '-v',
    dir + ':/source',
    'node:22-alpine',
    'node',
    '-e',
    fileTool,
  ];
  const paths = (JSON.parse(await docker([...command, 'list'])) as string[]).filter(visible);
  const seen = new Set<string>();
  const manifests = new Map<string, string>();
  const changes = new Map<string, string>();
  return {
    paths,
    changes,
    async execute(tool: ToolName, args: Record<string, string>) {
      const p = args.path;
      if (tool === 'list_files') return paths.join('\n').slice(0, 50000);
      if (typeof p !== 'string' || !visible(p)) return 'This path is unavailable.';
      if (tool === 'read_file') {
        if (!paths.includes(p)) return 'File does not exist.';
        const value = await docker([...command, 'read', p]);
        if (clean(value) !== value || value.length > 50000 || value.includes('\0'))
          return 'File contains restricted content or exceeds the reading limit.';
        seen.add(p);
        if (/(?:^|\/)package\.json$/.test(p)) manifests.set(p, value);
        return value;
      }
      if (tool !== 'write_file' || !editable(p) || (paths.includes(p) && !seen.has(p)))
        return 'Read the file first. Only application source may be changed.';
      if (!paths.includes(p) && /(?:^|\/)(?:Dockerfile|package(?:-lock)?\.json|requirements\.txt)$/.test(p))
        return 'Preserve the existing build configuration.';
      const value = args.content;
      if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 50000 || clean(value) !== value)
        return 'Change rejected.';
      if (/(?:^|\/)package\.json$/.test(p)) {
        try {
          const settings = (json: string) =>
            Object.entries(JSON.parse(json))
              .filter(
                ([k]) =>
                  !['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].includes(k),
              )
              .sort(([a], [b]) => a.localeCompare(b));
          if (JSON.stringify(settings(manifests.get(p) ?? '{}')) !== JSON.stringify(settings(value)))
            return 'Preserve package scripts and project settings. Only dependencies may change here.';
        } catch {
          return 'Invalid package manifest.';
        }
      }
      if (!changes.has(p) && changes.size >= 16) return 'Too many files changed.';
      await docker([...command, 'write', p, Buffer.from(value).toString('base64')]);
      if (!paths.includes(p)) paths.push(p);
      changes.set(p, value);
      return 'Updated ' + p;
    },
  };
}
