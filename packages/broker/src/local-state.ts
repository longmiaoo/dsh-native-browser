import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { BrowserError } from '../../contracts/src/index.js';
import { secureWindowsPrivatePath, validateWindowsPrivatePath, windowsDefaultRuntimeDirectory, windowsPipeName } from '../../platform/src/windows.js';

export function defaultDirectory(platform = process.platform, home = homedir()): string {
  return platform === 'win32' ? windowsDefaultRuntimeDirectory(process.env, home, platform)
    : path.join(home, '.local', 'state', 'dsh-native-browser');
}

export async function localState(directory: string, create = false) {
  const windows = process.platform === 'win32';
  let existed = true;
  try { await lstat(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    existed = false;
  }
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new BrowserError('POLICY_DENIED', 'Runtime directory must be a regular directory owned by the current user');
  if (windows) {
    try {
      if (create && !existed) await secureWindowsPrivatePath(directory, 'directory');
      await validateWindowsPrivatePath(directory);
    }
    catch { throw new BrowserError('POLICY_DENIED', 'Runtime directory must have a private Windows ACL for the current user'); }
  } else if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new BrowserError('POLICY_DENIED', 'Runtime directory must be owned by the current user with mode 0700');
  }
  const tokenPath = path.join(directory, 'auth-token');
  let createdToken = false;
  if (create) {
    try {
      const fd = await open(tokenPath, 'wx', 0o600);
      createdToken = true;
      try { await fd.writeFile(randomBytes(32).toString('hex')); await fd.sync(); } finally { await fd.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const tokenStat = await lstat(tokenPath);
  if (!tokenStat.isFile() || tokenStat.isSymbolicLink() || tokenStat.nlink !== 1) {
    throw new BrowserError('POLICY_DENIED', 'Runtime token must be a private regular file');
  }
  if (windows) {
    try {
      if (create && createdToken) await secureWindowsPrivatePath(tokenPath, 'file');
      await validateWindowsPrivatePath(tokenPath);
    }
    catch { throw new BrowserError('POLICY_DENIED', 'Runtime token must have a private Windows ACL for the current user'); }
  } else if (tokenStat.uid !== stat.uid || (tokenStat.mode & 0o077)) {
    throw new BrowserError('POLICY_DENIED', 'Runtime token must be a private, user-owned regular file');
  }
  const token = (await readFile(tokenPath, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new BrowserError('POLICY_DENIED', 'Invalid runtime token');
  const socket = windows ? windowsPipeName(path.win32.resolve(directory)) : path.join(directory, 'broker.sock');
  if (!windows && Buffer.byteLength(socket) > 100) throw new BrowserError('INVALID_REQUEST', 'Runtime socket path is too long');
  return { token, socket };
}
