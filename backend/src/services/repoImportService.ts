import { Readable } from 'stream';
import zlib from 'zlib';
import path from 'path';
import * as tar from 'tar';
import { githubService } from './githubService';
import { projectRepository, Project } from '../repositories/projectRepository';
import { fileRepository } from '../repositories/fileRepository';
import { envVarRepository, ENV_KEY_RE } from '../repositories/envVarRepository';
import { detectFramework, FRAMEWORK_LABELS, type Framework } from '../deployment/frameworkDetector';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { query } from '../db/query';
import { blindIndex } from '../utils/crypto';

/**
 * Imports a GitHub repo as a CloudOne project, Vercel-style.
 *
 * - The project card shows up on the dashboard like any other project.
 * - Source files are copied into project_files so the IDE can open them.
 *   Skipped: dependency/build folders, binaries, files > 512KB, beyond 2000 files.
 *   Deploys don't depend on this copy: they download the full repo from GitHub.
 * - Framework is detected from the repo root and stored on the link.
 */

const MAX_FILE_BYTES = 512 * 1024;
const MAX_IMPORT_FILES = 2000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage', '__pycache__', '.venv', 'venv', '.turbo', '.cache']);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|svgz|pdf|zip|gz|tgz|tar|rar|7z|mp3|mp4|mov|avi|webm|wav|ogg|woff2?|ttf|otf|eot|exe|dll|so|dylib|bin|class|jar|pyc|db|sqlite|lock\.b)$/i;

/** Map a detected framework to the IDE's project language (drives the Run button). */
function languageFor(framework: Framework, files: string[]): string {
  if (['vite', 'cra', 'nextjs'].includes(framework)) return 'react';
  if (['flask', 'fastapi', 'django', 'python'].includes(framework)) return 'python';
  if (framework === 'static') return 'html';
  return files.some(f => f.endsWith('.ts') || f === 'tsconfig.json') ? 'typescript' : 'javascript';
}

/** Detect the framework for a repo directory using the GitHub API (no download). */
export async function detectRepoFramework(accessToken: string, fullName: string, branch: string, rootDirectory = '') {
  const dir = rootDirectory.replace(/^\/+|\/+$/g, '');
  const join = (f: string) => (dir ? `${dir}/${f}` : f);
  const files = await githubService.listRootFiles(accessToken, fullName, branch, dir);
  const [packageJson, requirements] = await Promise.all([
    files.includes('package.json') ? githubService.getFileText(accessToken, fullName, branch, join('package.json')) : Promise.resolve(null),
    files.includes('requirements.txt') ? githubService.getFileText(accessToken, fullName, branch, join('requirements.txt')) : Promise.resolve(null),
  ]);
  const pyEntry = ['main.py', 'app.py', 'server.py', 'run.py'].find(f => files.includes(f));
  const pythonEntryCode = pyEntry ? await githubService.getFileText(accessToken, fullName, branch, join(pyEntry)) : null;
  const plan = detectFramework({ files, packageJson, requirements, pythonEntryCode });
  return { files, plan };
}

/**
 * Fetch the repo's source files for the IDE without downloading the whole repo.
 *
 * The git tree API returns every path + size in one request. We keep only files
 * the IDE can edit (text, ≤512KB, not in node_modules/build folders) and fetch
 * those individually, 8 at a time. A repo with large videos/images in public/
 * imports in seconds instead of downloading hundreds of MB.
 *
 * If GitHub truncates the tree (huge repos), fall back to the tarball.
 */
async function fetchSourceFiles(
  accessToken: string, fullName: string, sha: string, rootDirectory: string
): Promise<Array<{ path: string; content: string }>> {
  const root = rootDirectory.replace(/^\/+|\/+$/g, '');
  const tree = await githubService.getTree(accessToken, fullName, sha);
  if (tree.truncated) {
    const tarball = await githubService.downloadTarball(accessToken, fullName, sha);
    return extractTextFiles(tarball, rootDirectory);
  }

  const wanted = tree.files
    .filter(f => !root || f.path.startsWith(`${root}/`))
    .map(f => ({ ...f, rel: root ? f.path.slice(root.length + 1) : f.path }))
    .filter(f => {
      const parts = f.rel.split('/');
      return !parts.some(p => SKIP_DIRS.has(p))
        && !BINARY_EXT.test(f.rel)
        && f.size <= MAX_FILE_BYTES
        && parts[0] !== '.env' && parts[0] !== '.env.local';
    })
    .slice(0, MAX_IMPORT_FILES);

  const out: Array<{ path: string; content: string }> = [];
  const CONCURRENCY = 8;
  for (let i = 0; i < wanted.length; i += CONCURRENCY) {
    const batch = wanted.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async f => {
      const buf = await githubService.getRawFile(accessToken, fullName, sha, f.path);
      if (buf.includes(0)) return null; // binary file without a known extension
      return { path: path.posix.normalize(f.rel), content: buf.toString('utf8') };
    }));
    for (const r of results) if (r) out.push(r);
  }
  return out;
}

/** Extract text files from a GitHub tarball. Paths are made relative to rootDirectory. */
async function extractTextFiles(tarball: Buffer, rootDirectory: string): Promise<Array<{ path: string; content: string }>> {
  const root = rootDirectory.replace(/^\/+|\/+$/g, '');
  const out: Array<{ path: string; content: string }> = [];

  await new Promise<void>((resolve, reject) => {
    const parser = new tar.Parser();
    parser.on('entry', (entry: tar.ReadEntry) => {
      // GitHub tarballs wrap everything in one "<owner>-<repo>-<sha>/" folder.
      let rel = entry.path.split('/').slice(1).join('/');
      const skip = () => entry.resume();

      if (entry.type !== 'File' || !rel) return skip();
      if (root) {
        if (!rel.startsWith(`${root}/`)) return skip();
        rel = rel.slice(root.length + 1);
      }
      const parts = rel.split('/');
      if (parts.some(p => SKIP_DIRS.has(p))) return skip();
      if (BINARY_EXT.test(rel) || (entry.size ?? 0) > MAX_FILE_BYTES || out.length >= MAX_IMPORT_FILES) return skip();
      // The IDE refuses to create root .env files, and real secrets belong in Environment Variables.
      if (parts[0] === '.env' || parts[0] === '.env.local') return skip();

      const chunks: Buffer[] = [];
      entry.on('data', (c: Buffer) => chunks.push(c));
      entry.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (buf.includes(0)) return; // NUL byte: binary file without a known extension
        out.push({ path: path.posix.normalize(rel), content: buf.toString('utf8') });
      });
    });
    parser.on('end', () => resolve());
    parser.on('error', reject);
    Readable.from(tarball).pipe(zlib.createGunzip()).on('error', reject).pipe(parser);
  });

  return out;
}

async function saveFiles(projectId: string, files: Array<{ path: string; content: string }>): Promise<void> {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  await fileRepository.createMany(projectId, [
    ...[...dirs].sort().map(d => ({ path: d, name: path.posix.basename(d), content: '', isDirectory: true })),
    // Postgres TEXT can't hold NUL; binaries are already skipped, this is a safety net.
    ...files.map(f => ({ path: f.path, name: path.posix.basename(f.path), content: f.content.replace(/\u0000/g, ''), isDirectory: false })),
  ]);
}

export async function importRepo(userId: string, input: {
  repo: string; branch?: string; name?: string; rootDirectory?: string;
  envVars?: Array<{ key: string; value: string }>;
}): Promise<{ project: Project; framework: string; importedFiles: number; alreadyImported: boolean }> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repo)) throw ApiError.badRequest('repo must look like "owner/name"');
  const rootDirectory = (input.rootDirectory ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (rootDirectory.split('/').some(p => p === '..')) throw ApiError.badRequest('Invalid root directory');
  for (const e of input.envVars ?? []) {
    if (!ENV_KEY_RE.test(e.key)) throw ApiError.badRequest(`Invalid environment variable name: ${e.key}`);
  }

  const conn = await githubService.getConnection(userId);
  if (!conn) throw ApiError.badRequest('Connect your GitHub account first');

  // One project per repo (+ root directory). Importing again returns the existing project.
  const existing = await existingImport(userId, input.repo, rootDirectory);
  if (existing) return existing;

  // Lock so two simultaneous imports of the same repo can't both create a project.
  // A lock older than 15 minutes is from a crashed import and is taken over.
  // Stored as a keyed hash so the repo name is not kept in plaintext.
  const repoKey = blindIndex(`${input.repo}|${rootDirectory}`);
  await query(`DELETE FROM import_locks WHERE user_id = $1 AND repo_key = $2 AND created_at < NOW() - INTERVAL '15 minutes'`, [userId, repoKey]);
  const locked = await query(
    `INSERT INTO import_locks (user_id, repo_key) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING repo_key`,
    [userId, repoKey]
  );
  if (locked.rowCount === 0) throw ApiError.conflict(`${input.repo} is already being imported. Wait a moment and refresh.`);

  try {
    // Re-check under the lock: an import may have finished between the first check and the lock.
    const raced = await existingImport(userId, input.repo, rootDirectory);
    if (raced) return raced;
    return await createImport(userId, conn.accessToken, input, rootDirectory);
  } finally {
    await query('DELETE FROM import_locks WHERE user_id = $1 AND repo_key = $2', [userId, repoKey]).catch(() => {});
  }
}

async function existingImport(userId: string, repo: string, rootDirectory: string) {
  const id = await githubService.findImportedProject(userId, repo, rootDirectory);
  if (!id) return null;
  const project = await projectRepository.findByIdAndUser(id, userId);
  if (!project) return null;
  const linked = await githubService.getLinkedRepo(id);
  const fw = (linked?.framework ?? 'static') as Framework;
  return { project, framework: FRAMEWORK_LABELS[fw] ?? fw, importedFiles: 0, alreadyImported: true };
}

async function createImport(
  userId: string,
  accessToken: string,
  input: { repo: string; branch?: string; name?: string; envVars?: Array<{ key: string; value: string }> },
  rootDirectory: string
): Promise<{ project: Project; framework: string; importedFiles: number; alreadyImported: boolean }> {
  const conn = { accessToken };
  const branch = input.branch?.trim() || (await githubService.listRepos(conn.accessToken)).find(r => r.fullName === input.repo)?.defaultBranch || 'main';

  // 1. Everything that talks to GitHub happens first, before any DB write.
  //    If GitHub fails here, no project is created at all.
  const { files: rootFiles, plan } = await detectRepoFramework(conn.accessToken, input.repo, branch, rootDirectory);
  const commit = await githubService.getLatestCommit(conn.accessToken, input.repo, branch);
  const textFiles = await fetchSourceFiles(conn.accessToken, input.repo, commit.sha, rootDirectory);

  // 2. Create the project hidden ('importing'): it is not listed on the dashboard
  //    and the API treats it as not found until step 3 succeeds.
  const name = (input.name?.trim() || input.repo.split('/')[1]).slice(0, 100);
  const draft = await projectRepository.create({
    userId, name,
    description: `Imported from github.com/${input.repo}`,
    language: languageFor(plan.framework, rootFiles),
    status: 'importing',
  });

  try {
    await githubService.linkImportedRepo(draft.id, input.repo, branch, plan.framework, rootDirectory);
    for (const e of input.envVars ?? []) await envVarRepository.upsert(draft.id, e.key, e.value);
    await saveFiles(draft.id, textFiles);

    // 3. Fully imported: now it appears on the dashboard.
    const project = await projectRepository.setStatus(draft.id, userId, 'active');
    if (!project) throw new Error('Failed to activate imported project');

    logger.info('Imported GitHub repo', { userId, repo: input.repo, branch, framework: plan.framework, files: textFiles.length });
    return { project, framework: FRAMEWORK_LABELS[plan.framework], importedFiles: textFiles.length, alreadyImported: false };
  } catch (err) {
    // Never surface a half-imported project.
    await projectRepository.setStatus(draft.id, userId, 'deleted').catch(() => {});
    throw err;
  }
}
