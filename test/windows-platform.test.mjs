import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseWindowsAcl, readRegistryValue, sameWindowsPath, validateWindowsAcl,
  windowsDefaultManifestDirectory, windowsNativeMessagingRegistryKey, windowsPipeName,
  windowsRunValue, parseWindowsRunValue, windowsServiceEntryPath,
  parseWindowsProcess, windowsPowerShellEnvironment,
} from '../dist/packages/platform/src/windows.js';
import { defaultDirectory } from '../dist/packages/broker/src/local-state.js';
import { setupOpenCommands } from '../dist/packages/installer/src/open-setup.js';
import { createSetupController } from '../dist/packages/dsh-adapter/src/setup.js';
import { HOST_NAME, WINDOWS_LAUNCHER_MARKER, windowsLauncherAsset } from '../dist/packages/installer/src/install.js';

test('Windows defaults use LOCALAPPDATA and stable user-scoped named pipes', () => {
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = 'C:\\Users\\Ada\\AppData\\Local';
  try {
    assert.equal(defaultDirectory('win32', 'C:\\Users\\Ada'), 'C:\\Users\\Ada\\AppData\\Local\\dsh-native-browser');
    assert.equal(windowsDefaultManifestDirectory('chrome', process.env, 'C:\\Users\\Ada', 'win32'),
      'C:\\Users\\Ada\\AppData\\Local\\dsh-native-browser\\native-messaging\\chrome');
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous;
  }
  const first = windowsPipeName('C:\\Users\\Ada\\Runtime', 'domain\\ada', 'win32');
  assert.match(first, /^\\\\\.\\pipe\\dsh-native-browser-[a-f0-9]{32}$/);
  assert.equal(first, windowsPipeName('c:\\users\\ada\\runtime', 'DOMAIN\\ADA', 'win32'));
  assert.notEqual(first, windowsPipeName('C:\\Users\\Ada\\Other', 'domain\\ada', 'win32'));
  assert.notEqual(first, windowsPipeName('C:\\Users\\Ada\\Runtime', 'domain\\bob', 'win32'));
});

test('Windows registry grammar is argument-based and parses REG_SZ only', async () => {
  const calls = [];
  const runner = async (file, args) => {
    calls.push([file, args]);
    return { stdout: '    (Default)    REG_SZ    C:\\Users\\Ada\\native-host.json\r\n', stderr: '' };
  };
  const key = windowsNativeMessagingRegistryKey('chrome', HOST_NAME);
  assert.equal(key, `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`);
  assert.equal(windowsNativeMessagingRegistryKey('edge', HOST_NAME),
    `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`);
  assert.equal(await readRegistryValue(key, undefined, runner), 'C:\\Users\\Ada\\native-host.json');
  assert.deepEqual(calls[0], ['reg.exe', ['query', key, '/ve']]);
  const missing = async () => { const error = new Error('ERROR: The system was unable to find the specified registry key or value.'); error.code = 1; error.stderr = error.message; throw error; };
  assert.equal(await readRegistryValue(key, undefined, missing), undefined);
  const denied = async () => { const error = new Error('access is denied'); error.code = 5; error.stderr = error.message; throw error; };
  await assert.rejects(readRegistryValue(key, undefined, denied), /access is denied/);
});

test('Windows ACL validation accepts only current user, SYSTEM and Administrators with private rights', () => {
  const current = 'S-1-5-21-1000';
  const allow = { sid: current, type: 'Allow', inherited: false, rights: 'FullControl',
    inheritance: 'ContainerInherit, ObjectInherit', propagation: 'None' };
  const system = { ...allow, sid: 'S-1-5-18' };
  const admins = { ...allow, sid: 'S-1-5-32-544' };
  const snapshot = { current, owner: current, protected: true, rules: [allow, system, admins] };
  assert.doesNotThrow(() => validateWindowsAcl(snapshot));
  assert.doesNotThrow(() => validateWindowsAcl({ ...snapshot, owner: 'S-1-5-32-544' }));
  assert.throws(() => validateWindowsAcl({ ...snapshot, owner: 'S-1-5-18' }), /owner/);
  assert.throws(() => validateWindowsAcl({ ...snapshot, rules: [...snapshot.rules, { ...allow, sid: 'S-1-1-0' }] }), /unexpected principal/);
  assert.throws(() => validateWindowsAcl({ ...snapshot, rules: [system, admins] }), /write access/);
  assert.throws(() => validateWindowsAcl({ ...snapshot, rules: [{ ...allow, type: 'Deny' }] }), /deny rule/);
  assert.throws(() => validateWindowsAcl({ ...snapshot, current: 'not-a-sid' }), /owner/);
});

test('Windows ACL JSON parser rejects malformed principal output', () => {
  const valid = parseWindowsAcl(JSON.stringify({ current: 'S-1-5-21-1', owner: 'S-1-5-21-1', protected: true,
    rules: [{ sid: 'S-1-5-21-1', type: 'Allow', inherited: false, rights: 'Modify', inheritance: 'None', propagation: 'None' }] }));
  assert.equal(valid.rules[0].rights, 'Modify');
  assert.throws(() => parseWindowsAcl('{}'));
  assert.throws(() => parseWindowsAcl(JSON.stringify({ current: 'S-1-5-21-1', owner: 'S-1-5-21-1', protected: true, rules: [{}] })));
});

test('Windows Run values are quoted paths and only parsed as absolute executables', () => {
  assert.equal(windowsRunValue('C:\\Users\\Ada\\dsh\\broker-host.exe', 'win32'),
    '"C:\\Users\\Ada\\dsh\\broker-host.exe"');
  assert.equal(windowsServiceEntryPath('C:\\Users\\Ada\\dsh', 'win32'), 'C:\\Users\\Ada\\dsh\\broker-host.exe');
  assert.equal(parseWindowsRunValue('"C:\\Users\\Ada\\dsh\\broker-host.exe"', 'win32'),
    'C:\\Users\\Ada\\dsh\\broker-host.exe');
  assert.equal(parseWindowsRunValue('C:\\Users\\Ada\\dsh\\broker-host.exe --foo', 'win32'),
    'C:\\Users\\Ada\\dsh\\broker-host.exe');
  assert.equal(parseWindowsRunValue('not-absolute.exe', 'win32'), undefined);
  assert.equal(sameWindowsPath('C:\\Users\\Ada\\Runtime', 'c:\\users\\ada\\runtime', 'win32'), true);
});

test('Windows setup opener uses fixed executables and Explorer selection argument', () => {
  assert.deepEqual(setupOpenCommands({ platform: 'win32', brand: 'chrome', extensionPath: 'C:\\Users\\Ada\\runtime\\extension\\chrome' }), [
    { file: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '', 'chrome://extensions/'] },
    { file: 'explorer.exe', args: ['/select,C:\\Users\\Ada\\runtime\\extension\\chrome'] },
  ]);
});

test('setup status exposes Windows automatic setup support', async (t) => {
  const root = path.join(tmpdir(), `dsh-windows-setup-${process.pid}`);
  const controller = createSetupController(root, {
    platform: 'win32',
    diagnose: async () => ({ status: 'failed', checks: [], connection: { connected: false, instanceCount: 0, matchingBrowserCount: 0 } }),
    quickInstall: async () => ({ extensionPath: 'C:\\runtime\\extension\\chrome' }),
    openSetup: async () => ({ openedBrowser: false, revealedExtension: false }),
    verifyRuntime: async () => ({ nodePath: process.execPath, electronRunAsNode: false }),
  });
  const result = await controller('setup.status', {}, new AbortController().signal);
  assert.equal(result.ok, true);
  assert.equal(result.value.platform, 'win32');
  assert.equal(result.value.supported, true);
});

test('Windows launcher assets are cross-compiled PE files and contain the ownership marker', async () => {
  const marker = Buffer.from(WINDOWS_LAUNCHER_MARKER);
  for (const arch of ['x64', 'arm64']) {
    for (const name of ['native-host.exe', 'broker-host.exe']) {
      const file = new URL(`../dist/windows/${arch}/${name}`, import.meta.url);
      const bytes = await readFile(file);
      assert.equal(bytes.subarray(0, 2).toString('ascii'), 'MZ');
      assert.ok(bytes.includes(marker), `${arch}/${name} must carry the launcher marker`);
    }
  }
  assert.ok((await windowsLauncherAsset('native-host.exe')).includes(marker));
});

test('Windows registry and ACL helpers reject malformed PowerShell output and unsupported value types', async () => {
  const { readRegistryValue, registrySetArgs, registryDeleteArgs } = await import('../dist/packages/platform/src/windows.js');
  assert.deepEqual(registrySetArgs('HKCU\\Software\\X', 'C:\\A B\\host.json'), ['add', 'HKCU\\Software\\X', '/ve', '/t', 'REG_SZ', '/d', 'C:\\A B\\host.json', '/f']);
  assert.deepEqual(registryDeleteArgs('HKCU\\Software\\X'), ['delete', 'HKCU\\Software\\X', '/ve', '/f']);
  await assert.rejects(readRegistryValue('HKCU\\Software\\X', undefined, async () => ({ stdout: 'REG_DWORD 1\n' })), /Unexpected registry value type/);
  await assert.rejects(readRegistryValue('HKCU\\Software\\X', undefined, async () => ({ stdout: 'no value line\n' })), /Registry query returned no value/);
});

test('Windows process query parsing rejects malformed PID/command data', () => {
  assert.equal(parseWindowsProcess(''), undefined);
  assert.deepEqual(parseWindowsProcess('\uFEFF{"pid":42,"executable":"C:\\\\node.exe","commandLine":"node cli.mjs"}'),
    { pid: 42, executable: 'C:\\node.exe', commandLine: 'node cli.mjs' });
  assert.throws(() => parseWindowsProcess('{"pid":0,"executable":"x","commandLine":"x"}'));
  assert.throws(() => parseWindowsProcess('{"pid":"42","executable":"x","commandLine":"x"}'));
});

test('Windows PowerShell child processes do not inherit a PowerShell 7 module path', () => {
  const clean = windowsPowerShellEnvironment({ PATH: 'C:\\Windows\\System32', PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules' });
  assert.equal(clean.PSModulePath, undefined);
  assert.equal(clean.PATH, 'C:\\Windows\\System32');
});
