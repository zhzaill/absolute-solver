#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const packageSource = join(repository, 'packages', 'absolute-solver-core');
const boardSource = join(repository, 'packages', 'absolute-solver-board');
const worldSource = join(repository, 'packages', 'cortico-world-absolute-solver');
const cardputerSource = join(repository, 'packages', 'cortico-world-cardputer');
const microduckArgument = process.argv.slice(2).find(value => value.startsWith('--microduck='));
const microduckSource = microduckArgument ? resolve(repository, microduckArgument.slice('--microduck='.length)) : null;
const npmCli = process.env.npm_execpath
  || (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : null);
if (npmCli) assert.ok(existsSync(npmCli), 'npm CLI not found; invoke this check through npm run test:pack');

function run(command, args, cwd, capture = false) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    if (capture) {
      process.stdout.write(result.stdout || '');
      process.stderr.write(result.stderr || '');
    }
    throw result.error || new Error(`${command} ${args[0]} failed (exit ${result.status}, signal ${result.signal})`);
  }
  return result.stdout;
}

function npm(args, cwd, capture = false) {
  return npmCli
    ? run(process.execPath, [npmCli, ...args], cwd, capture)
    : run('npm', args, cwd, capture);
}

function pack(source, destination) {
  const packed = JSON.parse(npm([
    'pack', source, '--json', '--offline', '--ignore-scripts',
    '--workspaces=false', '--pack-destination', destination,
  ], destination, true));
  assert.equal(packed.length, 1);
  assert.equal(packed[0].filename, basename(packed[0].filename), 'npm pack must return a plain archive filename');
  const archive = join(destination, packed[0].filename);
  assert.equal(statSync(archive).size, packed[0].size, 'the archive byte count must equal npm pack metadata');
  return archive;
}

function assertWorldDependencies(manifest, fixtureVersions) {
  // Keep the accepted release convention explicit; no registry/cache resolution
  // may make an omitted runtime dependency look installable in this fixture.
  const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  for (const [name, version] of Object.entries(fixtureVersions)) {
    const range = manifest.dependencies?.[name];
    assert.equal(typeof range, 'string', `world dependencies must declare ${name}`);
    assert.match(range, /^\^\d+\.\d+\.\d+$/, `${name} must declare a distributable stable caret version range`);
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} fixture must have a stable release version`);
    const minimum = range.slice(1).split('.').map(Number);
    const actual = version.split('.').map(Number);
    const upper = [...minimum];
    const boundary = minimum[0] > 0 ? 0 : minimum[1] > 0 ? 1 : 2;
    upper[boundary] += 1;
    for (let i = boundary + 1; i < upper.length; i += 1) upper[i] = 0;
    assert.ok(compare(actual, minimum) >= 0 && compare(actual, upper) < 0,
      `${name}@${version} fixture must satisfy the world's ${range} dependency`);
  }
}

const temporaryDirectory = await realpath(await mkdtemp(join(tmpdir(), 'absolute-solver-pack-')));
try {
  const externalPath = relative(repository, await realpath(temporaryDirectory));
  assert.ok(isAbsolute(externalPath) || externalPath.startsWith(`..${sep}`), 'package check requires a directory outside the repository');
  const coreConsumer = join(temporaryDirectory, 'core-consumer');
  const worldConsumer = join(temporaryDirectory, 'world-consumer');
  await mkdir(coreConsumer);
  await mkdir(worldConsumer);
  await writeFile(join(coreConsumer, 'package.json'), JSON.stringify({
    name: 'absolute-solver-external-consumer',
    private: true,
    type: 'module',
  }));

  console.log('Packing absolute-solver-core and installing its archive outside the repository.');
  const archive = pack(packageSource, temporaryDirectory);
  npm([
    'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--package-lock=false', '--workspaces=false', archive,
  ], coreConsumer);

  const installedPackage = join(coreConsumer, 'node_modules', 'absolute-solver-core');
  assert.equal(await realpath(installedPackage), installedPackage, 'installed package must not link to the source checkout');
  const metadata = JSON.parse(await readFile(join(installedPackage, 'package.json'), 'utf8'));
  assert.equal(metadata.name, 'absolute-solver-core');
  await writeFile(join(coreConsumer, 'verify-exports.mjs'), `
import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DeviceHub, BoundedSemanticEventQueue, normalizeDeviceDescriptor } from 'absolute-solver-core';

const directory = new URL('./node_modules/absolute-solver-core/', import.meta.url);
const metadata = JSON.parse(await readFile(new URL('package.json', directory), 'utf8'));
for (const subpath of Object.keys(metadata.exports)) {
  const specifier = subpath === '.' ? metadata.name : metadata.name + subpath.slice(1);
  const resolved = await realpath(fileURLToPath(import.meta.resolve(specifier)));
  assert.ok(resolved.startsWith(fileURLToPath(directory)), specifier + ' must resolve inside the installed archive');
  await import(specifier, subpath === './package.json' ? { with: { type: 'json' } } : {});
}
assert.equal(typeof normalizeDeviceDescriptor, 'function');
assert.equal(typeof BoundedSemanticEventQueue, 'function');
const queue = new BoundedSemanticEventQueue({ capacity: 1, intervalMs: 100 });
queue.offer({ type: 'probe' });
queue.offer({ type: 'next' });
assert.equal(queue.stats().dropped, 1);
queue.close();
const hub = new DeviceHub();
hub.close();
assert.equal(hub.closed, true);
console.log('Installed package: all ' + Object.keys(metadata.exports).length + ' public exports, bounded queue and DeviceHub construction passed.');
`);
  run(process.execPath, ['verify-exports.mjs'], coreConsumer);

  const testFiles = (await readdir(join(installedPackage, 'test')))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => join(installedPackage, 'test', name));
  assert.ok(testFiles.length > 0, 'the installed archive must contain its contract tests');
  if (!process.argv.includes('--adapters-only')) {
    run(process.execPath, ['--test', ...testFiles], coreConsumer);
    run(process.execPath, [join(installedPackage, 'bin', 'demo.mjs')], coreConsumer);
    run(process.execPath, [join(installedPackage, 'bin', 'doctor.mjs')], coreConsumer);
    console.log('Packaged core passed external installation, public exports, tests, demo and doctor (simulated; physical acceptance not run).');
  }

  // core is not published by this check. Supply its archive as a dependency fixture,
  // alongside the exact ws version already installed by the root lockfile.
  const require = createRequire(import.meta.url);
  const wsSource = await realpath(dirname(require.resolve('ws/package.json')));
  const wsMetadata = JSON.parse(await readFile(join(wsSource, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(repository, 'package-lock.json'), 'utf8'));
  assert.equal(wsMetadata.version, lock.packages?.['node_modules/ws']?.version, 'ws fixture must match the root lockfile; run npm ci first');
  const boardMetadata = JSON.parse(await readFile(join(boardSource, 'package.json'), 'utf8'));
  const fixtureVersions = { 'absolute-solver-core': metadata.version, 'absolute-solver-board': boardMetadata.version, ws: wsMetadata.version };
  assertWorldDependencies(JSON.parse(await readFile(join(worldSource, 'package.json'), 'utf8')), fixtureVersions);
  const boardArchive = pack(boardSource, temporaryDirectory);
  const wsArchive = pack(wsSource, temporaryDirectory);
  const worldArchive = pack(worldSource, temporaryDirectory);
  const cardputerArchive = pack(cardputerSource, temporaryDirectory);
  const microduckArchive = microduckSource ? pack(microduckSource, temporaryDirectory) : null;
  await writeFile(join(worldConsumer, 'package.json'), JSON.stringify({
    name: 'absolute-solver-external-world-consumer', private: true, type: 'module',
  }));
  console.log('Installing the world + board + core + locked ws archives in an empty external project (offline fixtures; registry availability is not checked).');
  npm([
    'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--package-lock=false', '--workspaces=false', '--omit=optional', '--legacy-peer-deps',
    '--cache', join(temporaryDirectory, 'empty-npm-cache'),
    archive, boardArchive, wsArchive, worldArchive, cardputerArchive, ...(microduckArchive ? [microduckArchive] : []),
  ], worldConsumer);
  for (const name of ['absolute-solver-core', 'absolute-solver-board', 'cortico-world-absolute-solver', 'ws']) {
    const installed = join(worldConsumer, 'node_modules', name);
    assert.equal(await realpath(installed), installed, `${name} must be installed from its archive, never linked to the checkout`);
    const installedMetadata = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
    if (name === 'cortico-world-absolute-solver') assertWorldDependencies(installedMetadata, fixtureVersions);
    else assert.equal(installedMetadata.version, fixtureVersions[name], `${name} must match the supplied archive version`);
    for (const group of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [dependency, version] of Object.entries(installedMetadata[group] || {})) {
        assert.doesNotMatch(version, /^(?:file:|link:|workspace:|\.\.?[\\/]|[A-Za-z]:|[\\/])/, `${name} ${dependency} must use a distributable dependency specifier`);
      }
    }
  }
  await copyFile(join(repository, 'tools', 'world-package-smoke.mjs'), join(worldConsumer, 'world-package-smoke.mjs'));
  if (!process.argv.includes('--adapters-only')) run(process.execPath, ['world-package-smoke.mjs'], worldConsumer);
  await copyFile(join(repository, 'tools', 'adapters-package-smoke.mjs'), join(worldConsumer, 'adapters-package-smoke.mjs'));
  run(process.execPath, ['adapters-package-smoke.mjs', ...(microduckArchive ? ['--microduck'] : [])], worldConsumer);
  console.log(process.argv.includes('--adapters-only')
    ? 'Packaged adapter combination passed external installation, Cardputer shell, built-in sim/KISS exports, unfamiliar device kind and optional Microduck contract check (focused run: core tests/demo/doctor and World transport smoke skipped; simulated; physical acceptance not run; not published).'
    : 'Packaged world passed external archive installation and definition/create/start + WebSocket hello/message/delta/robot intent/semantic events/receipt, plus adapter combination checks (simulated; physical acceptance not run; npm publication remains a separate release step).');
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
