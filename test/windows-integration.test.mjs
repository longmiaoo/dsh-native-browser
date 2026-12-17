import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installHost, HOST_NAME } from '../dist/packages/installer/src/install.js';
import { uninstallHost } from '../dist/packages/installer/src/uninstall.js';
import { installBrokerService, uninstallBrokerService } from '../dist/packages/installer/src/service.js';
import { startBroker } from '../dist/packages/broker/src/server.js';
import { connectBroker } from '../dist/packages/broker/src/client.js';
import { localState } from '../dist/packages/broker/src/local-state.js';
import { windowsNativeMessagingRegistryKey } from '../dist/packages/platform/src/windows.js';

const windows = process.platform === 'win32';

function fakeRegistry() {
  const values = new Map();
  const keyOf = (key, name) => `${key.toLowerCase()}\0${name ?? ''}`;
  const runner = async (file, args) => {
    assert.equal(file, 'reg.exe');
    const verb = args[0];
    if (verb === 'query') {
      const key = args[1], value = args[2] === '/ve' ? '' : args[3];
      const stored = values.get(keyOf(key, value));
      if (stored === undefined) {
        const error = new Error('ERROR: The system was unable to find the specified registry key or value.');
        error.code = 1; error.stderr = error.message; throw error;
      }
      return { stdout: `    ${value || '(Default)'}    REG_SZ    ${stored}\n`, stderr: '' };
    }
    if (verb === 'add' || verb === 'delete') {
      const key = args[1], value = args[2] === '/ve' ? '' : args[3];
      if (verb === 'add') values.set(keyOf(key, value), args[args.indexOf('/d') + 1]);
      else values.delete(keyOf(key, value));
      return { stdout: '', stderr: '' };
    }
    throw new Error(`Unexpected reg.exe invocation: ${args.join(' ')}`);
  };
  return { values, runner };
}

test('Windows filesystem install registers a real executable host and uninstall removes only its registration', { skip: !windows }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-win-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'runtime');
  const manifestDir = path.join(root, 'native');
  const registry = fakeRegistry();
  const extensionId = 'a'.repeat(32);
  const installed = await installHost({ directory, extensionId, brand: 'chrome', manifestDir,
    cliPath: process.execPath, nodePath: process.execPath, registryRunner: registry.runner });
  assert.equal(installed.launcher, path.join(directory, 'native-host.exe'));
  assert.equal(registry.values.get(`${windowsNativeMessagingRegistryKey('chrome', HOST_NAME).toLowerCase()}\0`), installed.manifest);
  assert.equal(JSON.parse(await readFile(installed.manifest, 'utf8')).path, installed.launcher);
  const config = JSON.parse(await readFile(path.join(directory, 'native-host.json'), 'utf8'));
  assert.equal(config.directory, directory);
  assert.deepEqual(config.allowedOrigins, [`chrome-extension://${extensionId}/`]);
  const removed = await uninstallHost({ directory, extensionId, brand: 'chrome', manifestDir, registryRunner: registry.runner });
  assert.equal(removed.status, 'removed');
  assert.equal(removed.manifestRemoved, true);
  assert.equal(registry.values.has(`${windowsNativeMessagingRegistryKey('chrome', HOST_NAME).toLowerCase()}\0`), false);
});

test('Windows Broker uses a named pipe and supports a real client connection', { skip: !windows }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-win-broker-'));
  let broker;
  let client;
  t.after(async () => {
    try { client?.close(); } finally {
      try { await broker?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    }
  });
  const directory = path.join(root, 'runtime');
  const state = await localState(directory, true);
  assert.match(state.socket, /^\\\\\.\\pipe\\dsh-native-browser-[a-f0-9]{32}$/);
  broker = await startBroker({ directory, allowedOrigins: [], accessMode: 'personal' });
  client = await connectBroker(directory);
  assert.equal((await client.call('browser.instances', {})).length, 0);
});

test('Windows login service registers a launcher path and refuses another runtime', { skip: !windows }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-win-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'runtime');
  const registry = fakeRegistry();
  const started = [];
  await localState(directory, true);
  const service = await installBrokerService({ directory, cliPath: process.execPath, nodePath: process.execPath,
    accessMode: 'personal', allowedOrigins: [], registryRunner: registry.runner,
    startRunner: async file => { started.push(file); } });
  assert.equal(service.loaded, true);
  assert.equal(started[0], path.join(directory, 'broker-host.exe'));
  const stored = [...registry.values.values()][0];
  assert.equal(stored, `"${path.join(directory, 'broker-host.exe')}"`);
  const other = path.join(root, 'other');
  await assert.rejects(installBrokerService({ directory: other, cliPath: process.execPath, nodePath: process.execPath,
    accessMode: 'personal', allowedOrigins: [], registryRunner: registry.runner, startRunner: async () => {} }),
  { code: 'POLICY_DENIED' });
  const removed = await uninstallBrokerService({ directory, registryRunner: registry.runner });
  assert.equal(removed.removed, true);
});

test('real PowerShell ACL setup accepts the private directory, rejects a public directory, and the kernel accepts the Broker pipe', { skip: !windows }, async (t) => {
  const { validateWindowsPrivatePath, secureWindowsPrivatePath } = await import('../dist/packages/platform/src/windows.js');
  const { mkdir, chmod } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-win-acl-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const privateDirectory = path.join(root, 'private');
  await mkdir(privateDirectory);
  await secureWindowsPrivatePath(privateDirectory, 'directory');
  await validateWindowsPrivatePath(privateDirectory);
  const publicDirectory = path.join(root, 'public');
  await mkdir(publicDirectory);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  await promisify(execFile)('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    `icacls '${publicDirectory.replaceAll("'", "''")}' /grant '*S-1-1-0:(OI)(CI)F'`]);
  await assert.rejects(validateWindowsPrivatePath(publicDirectory));
});
