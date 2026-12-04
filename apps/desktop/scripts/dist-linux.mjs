// Builds the Linux packages (AppImage, .deb, .rpm). They cannot be produced on Windows directly, so this runs
// electron-builder inside Docker (needs Docker; on Windows this script starts Docker Desktop if it is not running).
// On a Linux machine or in CI you can simply run
// `npx electron-builder --linux --x64 --config electron-builder.yml` after `npm run build`.
//
// The container gets a clean copy of the app, not the repo: the repo's node_modules hold Windows binaries.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const stage = resolve(root, '.linux-build');
// `npm` is a .cmd shim on Windows and needs a shell; `docker` is a real executable and must NOT go through one,
// otherwise the shell re-splits the `bash -c "a && b"` argument and runs half of it on the host.
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: root, shell: process.platform === 'win32' && cmd !== 'docker', ...options });

const dockerUp = () => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function ensureDocker() {
  if (dockerUp()) return;
  const desktop = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
  if (process.platform === 'win32' && existsSync(desktop)) {
    console.log('> Docker is not running, starting Docker Desktop (this can take a minute)');
    spawn(desktop, [], { detached: true, stdio: 'ignore' }).unref();
    for (let waited = 0; waited < 180_000; waited += 3000) {
      sleep(3000);
      if (dockerUp()) return;
    }
  }
  console.error('Docker is not running. Start Docker Desktop (Linux containers) or the docker daemon, then run this command again.');
  process.exit(1);
}

ensureDocker();

console.log('> compiling the app');
run('npm', ['run', 'build']);

console.log('> preparing a clean build folder');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const item of ['package.json', 'electron-builder.yml', 'dist', 'resources', 'build']) {
  if (existsSync(resolve(root, item))) cpSync(resolve(root, item), resolve(stage, item), { recursive: true });
}

console.log('> building in Docker (the first run downloads the builder image and Electron)');
try {
  run('docker', [
    'run', '--rm',
    '-v', `${stage}:/project`,
    '-w', '/project',
    '-e', 'ELECTRON_CACHE=/tmp/electron-cache',
    'electronuserland/builder:latest',
    '/bin/bash', '-c',
    'npm install --omit=dev --ignore-scripts --no-audit --no-fund && npx --yes electron-builder@26.18.0 --linux --x64 --config electron-builder.yml',
  ]);
} catch {
  console.error('Linux build failed in Docker (see the output above).');
  rmSync(stage, { recursive: true, force: true });
  process.exit(1);
}

const out = resolve(root, 'release');
mkdirSync(out, { recursive: true });
for (const name of readdirSync(resolve(stage, 'release'))) {
  if (/\.(AppImage|deb|rpm|yml|blockmap)$/.test(name)) cpSync(resolve(stage, 'release', name), resolve(out, name));
}
rmSync(stage, { recursive: true, force: true });
console.log('> Linux packages are in', out);
