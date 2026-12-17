import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BrowserError } from '../../contracts/src/index.js';
import { commitFiles, removeInstallationFile, snapshot } from './files.js';
import { windowsLauncherAsset } from './install.js';
import {
  deleteRegistryValue, parseWindowsRunValue, readRegistryValue, readWindowsProcess, sameWindowsPath,
  WINDOWS_BROKER_RUN_VALUE, WINDOWS_RUN_REGISTRATION_KEY,
  windowsServiceEntryPath, windowsRunValue, writeRegistryValue, type CommandRunner,
} from '../../platform/src/windows.js';

const execFileAsync = promisify(execFile);
export const SERVICE_LABEL = 'com.longmiaoo.dsh-native-browser.broker';

export interface BrokerServiceOptions {
  directory: string;
  cliPath: string;
  nodePath?: string;
  electronRunAsNode?: boolean;
  accessMode: 'restricted' | 'personal';
  allowedOrigins?: string[];
  uploadRoots?: string[];
  plistDirectory?: string;
  launchctl?: (args: string[]) => Promise<void>;
  registryRunner?: CommandRunner;
  startRunner?: (file: string) => Promise<void>;
  stopRunner?: (entry: string, directory: string) => Promise<void>;
}

export interface BrokerServiceResult {
  label: string;
  plist: string;
  scope: string;
  loaded: boolean;
  stdoutLog: string;
  stderrLog: string;
}

export function servicePlistDirectory(platform = process.platform, home = homedir()): string {
  if (platform !== 'darwin') throw new BrowserError('UNSUPPORTED_CAPABILITY', 'LaunchAgents directories are macOS-only');
  return path.join(home, 'Library', 'LaunchAgents');
}

const WINDOWS_RUN_KEY = WINDOWS_RUN_REGISTRATION_KEY;
const WINDOWS_RUN_VALUE = WINDOWS_BROKER_RUN_VALUE;
const windowsRunner = (options: { registryRunner?: CommandRunner }): CommandRunner | undefined => options.registryRunner;

async function startWindowsService(entry: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(entry, [], { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function stopWindowsService(_entry: string, directory: string): Promise<void> {
  const pidFile = path.win32.join(path.win32.resolve(directory), 'broker.pid');
  let pid: number;
  try { pid = Number((await readFile(pidFile, 'utf8')).trim()); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') return; }
  // A stale PID may have been reused by an unrelated process. Only stop a
  // process whose executable/command line still match this runtime's broker.
  let config: { node?: unknown; cli?: unknown };
  try {
    const configBefore = await snapshot(path.win32.join(path.win32.resolve(directory), 'broker-service.json'), 32768);
    if (!configBefore) return;
    config = JSON.parse(configBefore.bytes.toString('utf8')) as { node?: unknown; cli?: unknown };
  } catch { return; }
  if (typeof config.node !== 'string' || typeof config.cli !== 'string') return;
  const info = await readWindowsProcess(pid);
  if (!info) return;
  if (!sameWindowsPath(info.executable, config.node)) return;
  const commandLine = info.commandLine.toLowerCase();
  if (!commandLine.includes(config.cli.toLowerCase())
    || !commandLine.includes(`--runtime-dir=${path.win32.resolve(directory)}`.toLowerCase())) return;
  try { process.kill(pid, 'SIGTERM'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw error;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    let alive = true;
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') alive = false;
    }
    const pidStillPresent = await readFile(pidFile, 'utf8').then(value => value.trim() === String(pid)).catch(() => false);
    if (!alive && !pidStillPresent) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new BrowserError('INSTALLATION_FAILED', 'The Windows Broker process did not stop before the service update. Stop it manually and retry.');
}

async function removeWindowsPid(directory: string): Promise<void> {
  const file = path.win32.join(path.win32.resolve(directory), 'broker.pid');
  const before = await snapshot(file, 64);
  if (before) await removeInstallationFile(file, before, 64);
}

const xml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const validText = (value: string): boolean => value.length > 0 && value.length <= 8192 && !/[\0\r\n]/.test(value);

export function brokerServicePlist(options: { label: string; nodePath: string; cliPath: string; directory: string; electronRunAsNode?: boolean;
  accessMode: 'restricted' | 'personal'; allowedOrigins: string[]; uploadRoots?: string[]; stdoutLog: string; stderrLog: string }): string {
  const uploadRoots = options.uploadRoots ?? [];
  const values = [options.label, options.nodePath, options.cliPath, options.directory, options.stdoutLog, options.stderrLog, ...uploadRoots];
  if (values.some(value => !validText(value))) throw new BrowserError('INVALID_REQUEST', 'Service paths must be non-empty single-line strings');
  if (options.accessMode === 'restricted' && options.allowedOrigins.length === 0) {
    throw new BrowserError('INVALID_REQUEST', 'Restricted Broker service requires at least one --allow-origin');
  }
  const args = [options.nodePath, options.cliPath, 'broker', `--runtime-dir=${options.directory}`,
    `--access-mode=${options.accessMode}`, ...options.allowedOrigins.map(origin => `--allow-origin=${origin}`),
    ...uploadRoots.map(root => `--upload-root=${root}`)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>${xml(options.label)}</string>\n  <key>ProgramArguments</key>\n  <array>\n${args.map(value => `    <string>${xml(value)}</string>`).join('\n')}\n  </array>\n${options.electronRunAsNode ? '  <key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>\n' : ''}  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n  <key>ThrottleInterval</key><integer>5</integer>\n  <key>Umask</key><integer>63</integer>\n  <key>StandardOutPath</key><string>${xml(options.stdoutLog)}</string>\n  <key>StandardErrorPath</key><string>${xml(options.stderrLog)}</string>\n</dict>\n</plist>\n`;
}

async function launchctl(args: string[]): Promise<void> { await execFileAsync('/bin/launchctl', args, { timeout: 10000, maxBuffer: 65536 }); }

async function waitForServiceRemoval(): Promise<void> {
  const deadline = Date.now() + 5000;
  while (await serviceIsLoaded()) {
    if (Date.now() >= deadline) throw new BrowserError('INSTALLATION_FAILED', 'Previous Broker service is still stopping. Check service-status and rerun install after it stops.');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** One per-user service owns one runtime. A custom install must not replace or
 * stop the Broker serving another runtime/profile. */
export async function checkServiceOwner(directory: string, plistDirectory?: string, runner?: CommandRunner): Promise<void> {
  if (process.platform === 'win32') {
    const current = await readRegistryValue(WINDOWS_RUN_KEY, WINDOWS_RUN_VALUE, runner);
    const expected = windowsServiceEntryPath(directory);
    if (current && (!parseWindowsRunValue(current) || !sameWindowsPath(parseWindowsRunValue(current)!, expected))) {
      throw new BrowserError('POLICY_DENIED', 'The installed Broker service belongs to a different runtime. Uninstall that service with its original --runtime-dir before changing runtimes.');
    }
    return;
  }
  const plist = path.join(path.resolve(plistDirectory ?? servicePlistDirectory()), `${SERVICE_LABEL}.plist`);
  const before = await snapshot(plist, 32768);
  if (before && !before.bytes.toString('utf8').includes(`<string>--runtime-dir=${xml(path.resolve(directory))}</string>`)) {
    throw new BrowserError('POLICY_DENIED', 'The installed Broker service belongs to a different runtime. Uninstall that service with its original --runtime-dir before changing runtimes.');
  }
}

/** Install or refresh one user LaunchAgent. Existing file content is validated by
 * the shared bounded atomic writer; no root privilege or system-wide policy is used. */
export async function installBrokerService(options: BrokerServiceOptions): Promise<BrokerServiceResult> {
  if (process.platform === 'win32') {
    await checkServiceOwner(options.directory, options.plistDirectory, windowsRunner(options));
    const directory = path.win32.resolve(options.directory);
    const entry = windowsServiceEntryPath(directory);
    const configPath = path.win32.join(directory, 'broker-service.json');
    const serviceConfig = {
      node: path.win32.resolve(options.nodePath ?? process.execPath),
      cli: path.win32.resolve(options.cliPath),
      directory,
      electronRunAsNode: options.electronRunAsNode ?? false,
      accessMode: options.accessMode,
      allowedOrigins: options.allowedOrigins ?? [],
      uploadRoots: (options.uploadRoots ?? []).map(root => path.win32.resolve(root)),
    };
    if ((serviceConfig.accessMode !== 'restricted' && serviceConfig.accessMode !== 'personal')
      || (serviceConfig.accessMode === 'restricted' && serviceConfig.allowedOrigins.length === 0)
      || serviceConfig.allowedOrigins.some(origin => typeof origin !== 'string' || !origin)
      || serviceConfig.uploadRoots.some(root => !path.win32.isAbsolute(root))) {
      throw new BrowserError('INVALID_REQUEST', 'Invalid Windows Broker service configuration');
    }
    const current = await readRegistryValue(WINDOWS_RUN_KEY, WINDOWS_RUN_VALUE, options.registryRunner);
    if (current && (!parseWindowsRunValue(current) || !sameWindowsPath(parseWindowsRunValue(current)!, entry))) {
      throw new BrowserError('POLICY_DENIED', 'The installed Broker service belongs to a different runtime. Uninstall that service with its original --runtime-dir before changing runtimes.');
    }
    const [executable, oldExecutable, oldConfig] = await Promise.all([
      windowsLauncherAsset('broker-host.exe'), snapshot(entry, 8 * 1024 * 1024), snapshot(configPath, 32768),
    ]);
    await (options.stopRunner ?? stopWindowsService)(entry, directory);
    await commitFiles([
      { file: entry, before: oldExecutable, bytes: executable, mode: 0o700, limit: 8 * 1024 * 1024 },
      { file: configPath, before: oldConfig, bytes: Buffer.from(JSON.stringify(serviceConfig, null, 2) + '\n'), mode: 0o600 },
    ]);
    await writeRegistryValue(WINDOWS_RUN_KEY, windowsRunValue(entry, 'win32'), WINDOWS_RUN_VALUE, options.registryRunner).catch(() => {
      throw new BrowserError('INSTALLATION_FAILED', 'Could not register the Windows Broker login service in HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run.');
    });
    await (options.startRunner ?? startWindowsService)(entry).catch(() => {
      throw new BrowserError('INSTALLATION_FAILED', 'The Windows Broker login service was registered but could not be started now. Sign out and back in, or run install again.');
    });
    return { label: SERVICE_LABEL, plist: entry, scope: 'current-user', loaded: true, stdoutLog: path.join(directory, 'broker.stdout.log'), stderrLog: path.join(directory, 'broker.stderr.log') };
  }
  if (process.platform !== 'darwin') throw new BrowserError('UNSUPPORTED_CAPABILITY', 'Automatic Broker service is currently implemented for macOS and Windows only');
  await checkServiceOwner(options.directory, options.plistDirectory);
  const directory = path.resolve(options.directory);
  const nodePath = path.resolve(options.nodePath ?? process.execPath);
  const cliPath = path.resolve(options.cliPath);
  const plistDirectory = path.resolve(options.plistDirectory ?? servicePlistDirectory());
  await mkdir(plistDirectory, { recursive: true, mode: 0o700 });
  const folder = await lstat(plistDirectory);
  if (!folder.isDirectory() || folder.isSymbolicLink() || folder.uid !== process.getuid!() || (folder.mode & 0o022)) {
    throw new BrowserError('POLICY_DENIED', 'LaunchAgents directory must be owned by the current user and not writable by other users');
  }
  const stdoutLog = path.join(directory, 'broker.stdout.log');
  const stderrLog = path.join(directory, 'broker.stderr.log');
  const plist = path.join(plistDirectory, `${SERVICE_LABEL}.plist`);
  const content = Buffer.from(brokerServicePlist({ label: SERVICE_LABEL, nodePath, cliPath, directory,
    electronRunAsNode: options.electronRunAsNode ?? false, accessMode: options.accessMode, allowedOrigins: options.allowedOrigins ?? [],
    ...(options.uploadRoots?.length ? { uploadRoots: options.uploadRoots.map(root => path.resolve(root)) } : {}), stdoutLog, stderrLog }));
  const before = await snapshot(plist, 32768);
  await commitFiles([{ file: plist, before, bytes: content, mode: 0o600 }]);
  const scope = `gui/${userInfo().uid}`;
  const run = options.launchctl ?? launchctl;
  // Refreshing an existing generation is intentional: bootout stops only this
  // user's label and never signals an unrelated process. Not-loaded is harmless.
  await run(['bootout', `${scope}/${SERVICE_LABEL}`]).catch(() => {});
  // bootout can return before launchd has removed the old job. Re-registering
  // immediately intermittently fails with bootstrap error 5 during upgrades.
  if (!options.launchctl) await waitForServiceRemoval();
  await run(['bootstrap', scope, plist]);
  return { label: SERVICE_LABEL, plist, scope, loaded: true, stdoutLog, stderrLog };
}

export async function uninstallBrokerService(options: { directory: string; plistDirectory?: string; launchctl?: (args: string[]) => Promise<void>; registryRunner?: CommandRunner; stopRunner?: (entry: string, directory: string) => Promise<void> }): Promise<{ removed: boolean; plist: string }> {
  if (process.platform === 'win32') {
    await checkServiceOwner(options.directory, options.plistDirectory, options.registryRunner);
    const expected = windowsServiceEntryPath(options.directory);
    const current = await readRegistryValue(WINDOWS_RUN_KEY, WINDOWS_RUN_VALUE, options.registryRunner);
    if (!current) return { removed: false, plist: expected };
    const target = parseWindowsRunValue(current);
    if (!target || !sameWindowsPath(target, expected)) {
      throw new BrowserError('POLICY_DENIED', 'Refusing to remove a Windows Broker login entry owned by another runtime');
    }
    const configPath = path.win32.join(path.win32.resolve(options.directory), 'broker-service.json');
    const before = await snapshot(configPath, 32768);
    await (options.stopRunner ?? stopWindowsService)(expected, path.win32.resolve(options.directory));
    await deleteRegistryValue(WINDOWS_RUN_KEY, WINDOWS_RUN_VALUE, options.registryRunner);
    await removeWindowsPid(path.win32.resolve(options.directory)).catch(() => {});
    if (before) await removeInstallationFile(configPath, before, 32768);
    return { removed: true, plist: expected };
  }
  if (process.platform !== 'darwin') throw new BrowserError('UNSUPPORTED_CAPABILITY', 'Automatic Broker service is currently implemented for macOS and Windows only');
  await checkServiceOwner(options.directory, options.plistDirectory);
  const plist = path.join(path.resolve(options.plistDirectory ?? servicePlistDirectory()), `${SERVICE_LABEL}.plist`);
  if (!await snapshot(plist, 32768)) return { removed: false, plist };
  const run = options.launchctl ?? launchctl;
  await run(['bootout', `gui/${userInfo().uid}/${SERVICE_LABEL}`]).catch(() => {});
  if (!options.launchctl) await waitForServiceRemoval();
  try {
    const value = await lstat(plist);
    if (!value.isFile() || value.uid !== process.getuid!() || (value.mode & 0o077)) {
      throw new BrowserError('POLICY_DENIED', 'Refusing to remove an unsafe LaunchAgent file');
    }
    await unlink(plist);
    return { removed: true, plist };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { removed: false, plist };
    throw error;
  }
}

export async function serviceIsLoaded(launchctlRunner: (args: string[]) => Promise<void> = launchctl,
  registryRunner?: CommandRunner): Promise<boolean> {
  if (process.platform === 'win32') {
    const current = await readRegistryValue(WINDOWS_RUN_KEY, WINDOWS_RUN_VALUE, registryRunner).catch(() => undefined);
    return Boolean(current && parseWindowsRunValue(current));
  }
  if (process.platform !== 'darwin') return false;
  try {
    await launchctlRunner(['print', `gui/${userInfo().uid}/${SERVICE_LABEL}`]);
    return true;
  } catch { return false; }
}

