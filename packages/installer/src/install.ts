import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { BrowserError } from '../../contracts/src/index.js';
import { localState } from '../../broker/src/local-state.js';
import { acquireBrokerOwnership, type BrokerOwnership } from '../../broker/src/ownership.js';
import { launcherPaths, launcherText } from './launcher.js';
import { commitFiles, snapshot, type FileSnapshot } from './files.js';
import {
  deleteRegistryValue, readRegistryValue, registryDeleteArgs, secureWindowsPrivatePath,
  sameWindowsPath, validateWindowsPrivatePath, windowsDefaultManifestDirectory, windowsNativeMessagingRegistryKey,
  windowsServiceEntryPath, writeRegistryValue, type CommandRunner,
} from '../../platform/src/windows.js';

export const HOST_NAME = 'com.longmiaoo.dsh_native_browser';
export const WINDOWS_LAUNCHER_MARKER = 'DSH-NATIVE-BROWSER-WINDOWS-LAUNCHER-V1';
export const windows = () => process.platform === 'win32';

export function manifestDirectory(brand: 'chrome' | 'edge', platform = process.platform, home = homedir()): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support',
    ...(brand === 'chrome' ? ['Google', 'Chrome'] : ['Microsoft Edge']), 'NativeMessagingHosts');
  if (platform === 'linux') return path.join(home, '.config', brand === 'chrome' ? 'google-chrome' : 'microsoft-edge', 'NativeMessagingHosts');
  if (platform === 'win32') return windowsDefaultManifestDirectory(brand, process.env, home, platform);
  throw new BrowserError('UNSUPPORTED_CAPABILITY', 'Installer supports macOS, Linux and Windows paths only');
}

export async function installHost(options: { directory: string; extensionId: string; brand: 'chrome' | 'edge';
  cliPath: string; manifestDir?: string; nodePath?: string; electronRunAsNode?: boolean; registryRunner?: CommandRunner }) {
  if (options.brand !== 'chrome' && options.brand !== 'edge') throw new BrowserError('INVALID_REQUEST', 'Browser must be chrome or edge');
  if (!/^[a-p]{32}$/.test(options.extensionId)) throw new BrowserError('INVALID_REQUEST', 'Invalid Chromium extension ID');
  const resolvePath = (value: string) => windows() ? path.win32.resolve(value) : path.resolve(value);
  const directory = resolvePath(options.directory), cli = resolvePath(options.cliPath), node = resolvePath(options.nodePath ?? process.execPath);
  const manifestDir = resolvePath(options.manifestDir ?? manifestDirectory(options.brand));
  if (!(await stat(node)).isFile() || !(await stat(cli)).isFile()) throw new BrowserError('INVALID_REQUEST', 'Node and CLI must be regular files');
  await access(cli, constants.R_OK);
  if (windows()) await access(node, constants.F_OK);
  else await access(node, constants.X_OK);
  await localState(directory, true);
  let manifestDirectoryExisted = true;
  try { await lstat(manifestDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    manifestDirectoryExisted = false;
  }
  await mkdir(manifestDir, { recursive: true });
  if (windows() && !manifestDirectoryExisted) await secureWindowsPrivatePath(manifestDir, 'directory').catch(() => {
    throw new BrowserError('POLICY_DENIED', 'Native Messaging directory must have a private Windows ACL for the current user');
  });
  await nativeDirectory(manifestDir);
  return withInstallationLocks(directory, manifestDir, () =>
    installLocked({ directory, cli, node, manifestDir, extensionId: options.extensionId, brand: options.brand,
      electronRunAsNode: options.electronRunAsNode ?? false, ...(options.registryRunner ? { registryRunner: options.registryRunner } : {}) }));
}

export async function nativeDirectory(directory: string): Promise<boolean> {
  let s;
  try { s = await lstat(directory); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
  if (!s.isDirectory() || s.isSymbolicLink()) {
    throw new BrowserError('POLICY_DENIED', 'Native Messaging directory must be user-owned and not writable by other users');
  }
  if (windows()) await validateWindowsPrivatePath(directory).catch(() => {
    throw new BrowserError('POLICY_DENIED', 'Native Messaging directory must have a private Windows ACL for the current user');
  });
  else if (s.uid !== process.getuid!() || (s.mode & 0o022)) {
    throw new BrowserError('POLICY_DENIED', 'Native Messaging directory must be user-owned and not writable by other users');
  }
  return true;
}

export async function withInstallationLocks<T>(directory: string, manifestDir: string, work: () => Promise<T>, lockRuntime = true): Promise<T> {
  // Runtime lock prevents lost combined-origin updates across brands; manifest lock
  // prevents separate runtime directories racing to own the same browser registration.
  // Dedicated directories reuse the proven OS-released SQLite lock, never the live
  // Broker ownership inode and never its socket-recovery operation.
  const locks: BrokerOwnership[] = [];
  try {
    const join = windows() ? path.win32.join : path.join;
    const locations = [join(manifestDir, '.dsh-host-install-lock'), ...(lockRuntime ? [join(directory, '.host-install-lock')] : [])];
    for (const location of [...new Set(locations)].sort()) {
      try { locks.push(await acquireBrokerOwnership(location)); }
      catch (error) {
        if (error instanceof BrowserError && error.code === 'BROKER_BUSY') throw new BrowserError('INSTALLATION_BUSY', 'Another installation owns this runtime or browser registration');
        throw error;
      }
    }
    return await work();
  } finally { for (const lock of locks.reverse()) lock.close(); }
}

const invalid = () => new BrowserError('POLICY_DENIED', 'Existing host files are malformed or belong to another installation; nothing was overwritten');
function object(value: FileSnapshot): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.bytes));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* Do not expose untrusted file contents or parser errors. */ }
  throw invalid();
}
function origins(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 64 || new Set(value).size !== value.length
    || value.some(v => typeof v !== 'string' || !/^chrome-extension:\/\/[a-p]{32}\/$/.test(v))) throw invalid();
  return value;
}
function windowsHostConfig(value: FileSnapshot, directory: string): { allowedOrigins: string[]; node: string; cli: string; electronRunAsNode: boolean } {
  const config = object(value);
  const keys = Object.keys(config).sort();
  const expected = ['allowedOrigins', 'cli', 'directory', 'electronRunAsNode', 'node'];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])
    || typeof config.node !== 'string' || typeof config.cli !== 'string' || typeof config.directory !== 'string'
    || typeof config.electronRunAsNode !== 'boolean'
    || !path.win32.isAbsolute(config.node) || !path.win32.isAbsolute(config.cli) || !sameWindowsPath(config.directory, directory)) throw invalid();
  return { allowedOrigins: origins(config.allowedOrigins), node: config.node, cli: config.cli,
    electronRunAsNode: config.electronRunAsNode };
}
export function ownedManifest(value: FileSnapshot, directory: string): Record<string, unknown> & { allowed_origins: string[] } {
  const m = object(value);
  const join = windows() ? path.win32.join : path.join;
  const launcher = join(directory, windows() ? 'native-host.exe' : 'native-host');
  if (m.name !== HOST_NAME || m.type !== 'stdio' || m.path !== launcher
    || m.description !== undefined && typeof m.description !== 'string'
    || Object.keys(m).some(key => !['name', 'description', 'path', 'type', 'allowed_origins'].includes(key))) throw invalid();
  return { ...m, allowed_origins: origins(m.allowed_origins) };
}
async function installLocked(options: { directory: string; cli: string; node: string; manifestDir: string; extensionId: string; brand: 'chrome' | 'edge'; electronRunAsNode: boolean; registryRunner?: CommandRunner }) {
  const { directory, manifestDir } = options;
  const callerOrigin = `chrome-extension://${options.extensionId}/`;
  const paths = windows() ? path.win32 : path;
  const configPath = paths.join(directory, 'native-host.json');
  const launcher = paths.join(directory, windows() ? 'native-host.exe' : 'native-host');
  const manifest = paths.join(manifestDir, `${HOST_NAME}.json`);
  // All three target files are read and validated before publishing any change.
  const [oldConfig, oldLauncher, oldManifest] = await Promise.all([snapshot(configPath), snapshot(launcher), snapshot(manifest)]);
  const allowedOrigins = new Set<string>(), browserOrigins = new Set<string>();
  if (oldConfig) {
    if (windows()) {
      for (const origin of windowsHostConfig(oldConfig, directory).allowedOrigins) allowedOrigins.add(origin);
    } else {
      const config = object(oldConfig);
      if (Object.keys(config).some(key => key !== 'allowedOrigins')) throw invalid();
      for (const origin of origins(config.allowedOrigins)) allowedOrigins.add(origin);
    }
  }
  if (oldLauncher && windows()) {
    if (oldLauncher.bytes.length < 2 || oldLauncher.bytes[0] !== 0x4d || oldLauncher.bytes[1] !== 0x5a
      || !oldLauncher.bytes.includes(Buffer.from(WINDOWS_LAUNCHER_MARKER))) throw invalid();
  }
  if (oldLauncher && !windows()) {
    const parsed = launcherPaths(oldLauncher.bytes.toString('utf8'));
    if (!parsed || ![parsed.node, parsed.cli, parsed.directory].every(path.isAbsolute) || path.resolve(parsed.directory) !== directory) throw invalid();
  }
  if (oldManifest) {
    for (const origin of ownedManifest(oldManifest, directory).allowed_origins) { browserOrigins.add(origin); allowedOrigins.add(origin); }
  }
  allowedOrigins.add(callerOrigin);
  browserOrigins.add(callerOrigin);
  if (allowedOrigins.size > 64 || browserOrigins.size > 64) throw new BrowserError('INVALID_REQUEST', 'Native host origin limit reached');
  const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const registryKey = windows() ? windowsNativeMessagingRegistryKey(options.brand, HOST_NAME) : undefined;
  if (windows() && registryKey) {
    const registered = await readRegistryValue(registryKey, undefined, options.registryRunner);
    if (registered !== undefined && !sameWindowsPath(registered, manifest)) throw invalid();
  }
  const launcherBytes = windows()
    ? await windowsLauncherAsset('native-host.exe')
    : Buffer.from(launcherText(options.node, options.cli, directory, options.electronRunAsNode));
  const config = windows()
    ? { allowedOrigins: [...allowedOrigins].sort(), node: options.node, cli: options.cli,
      directory, electronRunAsNode: options.electronRunAsNode }
    : { allowedOrigins: [...allowedOrigins].sort() };
  await commitFiles([
    { file: launcher, before: oldLauncher, bytes: launcherBytes, mode: 0o700, limit: 8 * 1024 * 1024 },
    { file: configPath, before: oldConfig, bytes: json(config), mode: 0o600 },
    { file: manifest, before: oldManifest, bytes: json({ name: HOST_NAME, description: 'DSH user-authorized browser bridge',
      path: launcher, type: 'stdio', allowed_origins: [...browserOrigins].sort() }), mode: 0o600 },
  ]);
  if (windows()) {
    await writeRegistryValue(registryKey!, manifest, undefined, options.registryRunner).catch(() => {
      throw new BrowserError('INSTALLATION_FAILED', 'Could not register the Windows Native Messaging host; the manifest was written but Chrome/Edge may not see it yet.');
    });
  }
  return { manifest, launcher, browser: options.brand };
}

export async function windowsLauncherAsset(name: 'native-host.exe' | 'broker-host.exe'): Promise<Buffer> {
  const architecture = process.arch === 'arm64' ? 'arm64' : 'x64';
  const asset = fileURLToPath(new URL(`../../../../dist/windows/${architecture}/${name}`, import.meta.url));
  const bytes = await readFile(asset);
  if (bytes.length > 8 * 1024 * 1024) throw new BrowserError('INSTALLATION_FAILED', 'Windows launcher asset exceeds its size limit');
  return bytes;
}

export async function removeWindowsHostRegistration(key: string, manifest: string, runner?: CommandRunner): Promise<void> {
  const current = runner ? await readRegistryValue(key, undefined, runner) : await readRegistryValue(key, undefined);
  if (current !== undefined && !sameWindowsPath(current, manifest)) {
    throw new BrowserError('POLICY_DENIED', 'Windows Native Messaging registration belongs to another manifest; it was not removed');
  }
  if (current !== undefined) await deleteRegistryValue(key, undefined, runner);
}

export { registryDeleteArgs, windowsServiceEntryPath };
