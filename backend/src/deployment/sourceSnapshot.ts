import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as tar from 'tar';
import { safePath } from './repairWorkspace';

type File = { path: string; content: string };

export async function writeSnapshot(dir: string, files: File[]) {
  for (const f of files) {
    if (!safePath(f.path) || (process.platform === 'win32' && /[:<>|*?"]/.test(f.path)))
      throw new Error('Invalid project file path.');
    const dest = path.join(dir, f.path);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, f.content, { flag: 'wx' });
  }
}

export async function archiveSnapshot(files: File[]) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudforge-source-'));
  try {
    const dir = path.join(scratch, 'source');
    await fs.mkdir(dir);
    await writeSnapshot(dir, files);
    const file = path.join(scratch, 'source.tar.gz');
    await tar.c({ cwd: dir, gzip: true, file }, ['.']);
    return await fs.readFile(file);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
