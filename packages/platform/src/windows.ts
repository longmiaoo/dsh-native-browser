import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface CommandResult { stdout: string; stderr?: string }
export type CommandRunner = (file: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<CommandResult>;

export const defaultCommandRunner: CommandRunner = async (file, args, env) => {
  const result = await execFileAsync(file, args, { env, timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
};

export const WINDOWS_LOCAL_SYSTEM_SID = 'S-1-5-18';
export const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544';

function pathFor(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path;
}

/** Convert a Windows path when the current Node process is not running on Windows,
 * so injected platform tests and packaging code compute the same path semantics. */
export function windowsPath(value: string, platform = process.platform): string {
  return platform === 'win32' ? path.win32.resolve(value) : path.win32.normalize(value);
}

export function sameWindowsPath(a: string, b: string, platform = process.platform): boolean {
  if (platform !== 'win32') return a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0;
  return path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();
}

export function windowsLocalAppData(env: NodeJS.ProcessEnv = process.env, home = homedir(), platform = process.platform): string {
  const paths = pathFor(platform);
  return env.LOCALAPPDATA?.trim() || paths.join(home, 'AppData', 'Local');
}

export function windowsDefaultRuntimeDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir(), platform = process.platform): string {
  return pathFor(platform).join(windowsLocalAppData(env, home, platform), 'dsh-native-browser');
}

export function windowsDefaultManifestDirectory(brand: 'chrome' | 'edge', env: NodeJS.ProcessEnv = process.env,
  home = homedir(), platform = process.platform): string {
  return pathFor(platform).join(windowsDefaultRuntimeDirectory(env, home, platform), 'native-messaging', brand);
}

export function windowsIdentity(env: NodeJS.ProcessEnv = process.env): string {
  let username = env.USERNAME ?? env.USER ?? '';
  try { username = userInfo().username || username; } catch { /* A service account may have no passwd entry. */ }
  return `${env.USERDOMAIN ?? env.USERDNSDOMAIN ?? ''}\\${username}`.toLowerCase();
}

/** Named pipes are scoped by both the runtime directory and the current user. */
export function windowsPipeName(directory: string, identity = windowsIdentity(), platform = process.platform): string {
  const canonical = pathFor(platform).resolve(directory).replace(/[\\/]+$/, '').toLowerCase();
  const digest = createHash('sha256').update(`${identity.toLowerCase()}\0${canonical}`).digest('hex').slice(0, 32);
  return `\\\\.\\pipe\\dsh-native-browser-${digest}`;
}

export function registryQueryArgs(key: string, valueName?: string): string[] {
  if (valueName === undefined || valueName === '') return ['query', key, '/ve'];
  return ['query', key, '/v', valueName];
}

export function registrySetArgs(key: string, value: string, valueName?: string): string[] {
  if (valueName === undefined || valueName === '') return ['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f'];
  return ['add', key, '/v', valueName, '/t', 'REG_SZ', '/d', value, '/f'];
}

export function registryDeleteArgs(key: string, valueName?: string): string[] {
  if (valueName === undefined || valueName === '') return ['delete', key, '/ve', '/f'];
  return ['delete', key, '/v', valueName, '/f'];
}

function registryValue(result: string): string {
  const line = result.split(/\r?\n/).find(candidate => /\bREG_[A-Z0-9_]+\b/.test(candidate));
  if (!line) throw new Error('Registry query returned no value');
  const match = /\b(REG_[A-Z0-9_]+)\b(.*)$/.exec(line);
  if (!match) throw new Error('Registry query returned an unrecognized value');
  if (match[1] !== 'REG_SZ') throw new Error(`Unexpected registry value type: ${match[1]}`);
  return match[2]!.trim();
}

/** Read one HKCU value. A missing key/value is represented by undefined; other failures stay failures. */
export async function readRegistryValue(key: string, valueName: string | undefined, runner: CommandRunner = defaultCommandRunner): Promise<string | undefined> {
  try {
    const result = await runner('reg.exe', registryQueryArgs(key, valueName));
    return registryValue(result.stdout);
  } catch (error) {
    if (isMissingRegistryError(error)) return undefined;
    throw error;
  }
}

function isMissingRegistryError(error: unknown): boolean {
  const value = error as { code?: number | string; stderr?: string; message?: string };
  const text = `${value.stderr ?? ''}\n${value.message ?? ''}`;
  return (value.code === 1 || value.code === '1') && /unable to find|not found|找不到|系统找不到|registry key/i.test(text);
}

export async function writeRegistryValue(key: string, value: string, valueName?: string, runner: CommandRunner = defaultCommandRunner): Promise<void> {
  await runner('reg.exe', registrySetArgs(key, value, valueName));
}

export async function deleteRegistryValue(key: string, valueName?: string, runner: CommandRunner = defaultCommandRunner): Promise<void> {
  try { await runner('reg.exe', registryDeleteArgs(key, valueName)); }
  catch (error) { if (!isMissingRegistryError(error)) throw error; }
}

export interface WindowsAclRule {
  sid: string;
  type: string;
  inherited: boolean;
  rights: string;
  inheritance: string;
  propagation: string;
}
export interface WindowsAclSnapshot {
  current: string;
  owner: string;
  protected: boolean;
  rules: WindowsAclRule[];
}

/** Keep Windows PowerShell 5.1 isolated from a parent PowerShell 7 module path. */
export function windowsPowerShellEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized = { ...env };
  for (const key of Object.keys(sanitized)) {
    if (key.toLowerCase() === 'psmodulepath') delete sanitized[key];
  }
  return sanitized;
}

function powershell(script: string, env: NodeJS.ProcessEnv): Promise<CommandResult> {
  return defaultCommandRunner('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], windowsPowerShellEnvironment(env));
}

const aclReadScript = String.raw`
$ErrorActionPreference='Stop'
function Get-Sid($id) {
  if ($null -eq $id) { throw 'Missing Windows identity' }
  if ($id -is [System.Security.Principal.SecurityIdentifier]) { return $id.Value }
  if ($id -is [System.Security.Principal.NTAccount]) { return $id.Translate([System.Security.Principal.SecurityIdentifier]).Value }
  $text=[string]$id
  if ($text -match '^S-\d-\d+(?:-\d+)+$') { return $text }
  return (New-Object System.Security.Principal.NTAccount($text)).Translate([System.Security.Principal.SecurityIdentifier]).Value
}
$p=$env:DSH_NATIVE_BROWSER_PATH
$a=Get-Acl -LiteralPath $p
$rules=@($a.Access | ForEach-Object {
  [pscustomobject]@{
    sid=(Get-Sid $_.IdentityReference)
    type=$_.AccessControlType.ToString()
    inherited=$_.IsInherited
    rights=$_.FileSystemRights.ToString()
    inheritance=$_.InheritanceFlags.ToString()
    propagation=$_.PropagationFlags.ToString()
  }
})
[pscustomobject]@{ current=(Get-Sid ([System.Security.Principal.WindowsIdentity]::GetCurrent().User)); owner=(Get-Sid $a.Owner); protected=$a.AreAccessRulesProtected; rules=$rules } | ConvertTo-Json -Compress -Depth 4
`;

export async function readWindowsAcl(target: string, runner: (script: string, env: NodeJS.ProcessEnv) => Promise<CommandResult> = powershell): Promise<WindowsAclSnapshot> {
  const result = await runner(aclReadScript, { ...process.env, DSH_NATIVE_BROWSER_PATH: target });
  return parseWindowsAcl(result.stdout);
}

export function parseWindowsAcl(stdout: string): WindowsAclSnapshot {
  const raw = JSON.parse(stdout.replace(/^\uFEFF/, '')) as { current?: unknown; owner?: unknown; protected?: unknown; rules?: unknown };
  const isSid = (value: unknown): value is string => typeof value === 'string' && /^S-\d-\d+(?:-\d+)+$/.test(value);
  if (!isSid(raw.current) || !isSid(raw.owner) || typeof raw.protected !== 'boolean' || !Array.isArray(raw.rules)) {
    throw new Error('Windows ACL query returned malformed data');
  }
  const rules = raw.rules.map(value => {
    const rule = value as Record<string, unknown>;
    if (typeof rule.sid !== 'string' || typeof rule.type !== 'string' || typeof rule.inherited !== 'boolean'
      || typeof rule.rights !== 'string' || typeof rule.inheritance !== 'string' || typeof rule.propagation !== 'string') {
      throw new Error('Windows ACL rule is malformed');
    }
    return { sid: rule.sid, type: rule.type, inherited: rule.inherited, rights: rule.rights,
      inheritance: rule.inheritance, propagation: rule.propagation };
  });
  return { current: raw.current, owner: raw.owner, protected: raw.protected, rules };
}

export function allowedWindowsSid(sid: string, current: string): boolean {
  return sid === current || sid === WINDOWS_LOCAL_SYSTEM_SID || sid === WINDOWS_ADMINISTRATORS_SID;
}

function hasWriteAccess(rights: string): boolean {
  const values = new Set(rights.split(',').map(value => value.trim().toLowerCase()));
  return values.has('fullcontrol') || values.has('modify') || values.has('write')
    || values.has('writekey') || values.has('writeattributes') || values.has('changepermissions');
}

export function validateWindowsAcl(snapshot: WindowsAclSnapshot): void {
  if (!/^S-\d-\d+(?:-\d+)+$/.test(snapshot.current)
    || (snapshot.owner !== snapshot.current && snapshot.owner !== WINDOWS_ADMINISTRATORS_SID)) {
    throw new Error('Windows ACL owner is not an allowed user');
  }
  let currentCanWrite = false;
  for (const rule of snapshot.rules) {
    if (!allowedWindowsSid(rule.sid, snapshot.current)) throw new Error(`Windows ACL grants access to an unexpected principal: ${rule.sid}`);
    if (rule.type !== 'Allow') throw new Error('Windows ACL contains a deny rule');
    if (rule.sid === snapshot.current && hasWriteAccess(rule.rights)) currentCanWrite = true;
  }
  if (!currentCanWrite) throw new Error('Windows ACL does not grant the current user write access');
}

export async function validateWindowsPrivatePath(target: string,
  runner: (script: string, env: NodeJS.ProcessEnv) => Promise<CommandResult> = powershell): Promise<void> {
  validateWindowsAcl(await readWindowsAcl(target, runner));
}

const aclSecureScript = String.raw`
$ErrorActionPreference='Stop'
$p=$env:DSH_NATIVE_BROWSER_PATH
$kind=$env:DSH_NATIVE_BROWSER_KIND
$owner=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
if ($kind -eq 'directory') {
  $acl=New-Object System.Security.AccessControl.DirectorySecurity
  $flags=[System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
} else {
  $acl=New-Object System.Security.AccessControl.FileSecurity
  $flags=[System.Security.AccessControl.InheritanceFlags]::None
}
$acl.SetOwner($owner)
$acl.SetAccessRuleProtection($true,$false)
foreach ($sid in @($owner, (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')), (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')))) {
  $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,[System.Security.AccessControl.FileSystemRights]::FullControl,$flags,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)
  $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $p -AclObject $acl
`;

export async function secureWindowsPrivatePath(target: string, kind: 'directory' | 'file',
  runner: (script: string, env: NodeJS.ProcessEnv) => Promise<CommandResult> = powershell): Promise<void> {
  await runner(aclSecureScript, { ...process.env, DSH_NATIVE_BROWSER_PATH: target, DSH_NATIVE_BROWSER_KIND: kind });
}

export interface WindowsProcessInfo { pid: number; executable: string; commandLine: string }

const processReadScript = String.raw`
$ErrorActionPreference='Stop'
$p=Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$env:DSH_NATIVE_BROWSER_PID)
if ($null -eq $p) { '' } else {
  [pscustomobject]@{ pid=[int]$p.ProcessId; executable=[string]$p.ExecutablePath; commandLine=[string]$p.CommandLine } | ConvertTo-Json -Compress
}
`;

export function parseWindowsProcess(stdout: string): WindowsProcessInfo | undefined {
  const text = stdout.replace(/^\uFEFF/, '').trim();
  if (!text) return undefined;
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (!Number.isSafeInteger(raw.pid) || (raw.pid as number) <= 0
    || typeof raw.executable !== 'string' || typeof raw.commandLine !== 'string') {
    throw new Error('Windows process query returned malformed data');
  }
  return { pid: raw.pid as number, executable: raw.executable, commandLine: raw.commandLine };
}

export async function readWindowsProcess(pid: number,
  runner: (script: string, env: NodeJS.ProcessEnv) => Promise<CommandResult> = powershell): Promise<WindowsProcessInfo | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const result = await runner(processReadScript, { ...process.env, DSH_NATIVE_BROWSER_PID: String(pid) });
  return parseWindowsProcess(result.stdout);
}

export function windowsServiceEntryPath(directory: string, platform = process.platform): string {
  return pathFor(platform).join(pathFor(platform).resolve(directory), 'broker-host.exe');
}

export const WINDOWS_RUN_REGISTRATION_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const WINDOWS_BROKER_RUN_VALUE = 'com.longmiaoo.dsh-native-browser.broker';

export function windowsNativeMessagingRegistryKey(brand: 'chrome' | 'edge', hostName: string): string {
  return brand === 'chrome'
    ? `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`
    : `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${hostName}`;
}

export function windowsRunValue(launcher: string, platform = process.platform): string {
  const paths = pathFor(platform);
  return `"${paths.resolve(launcher)}"`;
}

export function parseWindowsRunValue(value: string, platform = process.platform): string | undefined {
  const paths = pathFor(platform);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let pathValue: string;
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    if (end < 1) return undefined;
    pathValue = trimmed.slice(1, end);
  } else {
    const match = /^(.+?\.exe)(?:\s|$)/i.exec(trimmed);
    if (!match) return undefined;
    pathValue = match[1]!;
  }
  return paths.isAbsolute(pathValue) ? paths.normalize(pathValue) : undefined;
}
