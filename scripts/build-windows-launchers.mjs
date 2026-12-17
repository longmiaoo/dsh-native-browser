import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'launchers', 'windows', 'launcher.go');
const architectures = { x64: 'amd64', arm64: 'arm64' };

async function buildOne(goarch, outputName) {
  const outputDirectory = path.join(root, 'dist', 'windows', goarch);
  await mkdir(outputDirectory, { recursive: true });
  const output = path.join(outputDirectory, outputName);
  await execFileAsync('go', ['build', '-trimpath', '-ldflags=-s -w -H=windowsgui', '-o', output, source], {
    cwd: root,
    env: { ...process.env, GOOS: 'windows', GOARCH: architectures[goarch], CGO_ENABLED: '0' },
    timeout: 120000,
    maxBuffer: 1024 * 1024,
  });
  return output;
}

for (const goarch of Object.keys(architectures)) {
  for (const name of ['native-host.exe', 'broker-host.exe']) {
    await buildOne(goarch, name);
  }
}
console.log('Built Windows Native Messaging and Broker launchers for x64 and arm64.');
