#!/usr/bin/env node
import assert from 'node:assert/strict';
import { builtinModules } from 'node:module';
import { readFile, readdir } from 'node:fs/promises';
import { runConformance } from '../harness/conformance.mjs';

const checks = [];
try {
  assert.ok(Number(process.versions.node.split('.')[0]) >= 22, 'Node 22+ required');
  checks.push({ name: 'node', ok: true, version: process.versions.node });
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.equal(Object.keys(metadata[key] || {}).length, 0, `${key} must be empty`);
  }
  const builtins = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
  const source = new URL('../src/', import.meta.url);
  const files = (await readdir(source)).filter((name) => name.endsWith('.js'));
  for (const file of files) {
    const code = await readFile(new URL(file, source), 'utf8');
    const imports = code.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["']([^"']+)["']/g);
    for (const [, specifier] of imports) {
      const local = /^\.\/[^/]+\.js$/.test(specifier) && files.includes(specifier.slice(2));
      assert.ok(local || builtins.has(specifier.replace(/^node:/, '')), `${file}: nonportable import ${specifier}`);
    }
  }
  checks.push({ name: 'portable-imports', ok: true, files: files.length, runtimeDependencies: 0 });
  const conformance = await runConformance();
  checks.push(...conformance.checks);
  console.log(JSON.stringify({ ok: true, checks, simulated: true, physical: false, physicalAcceptance: 'not_run' }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, checks, simulated: true, physical: false, error: error.message }, null, 2));
  process.exitCode = 1;
}
