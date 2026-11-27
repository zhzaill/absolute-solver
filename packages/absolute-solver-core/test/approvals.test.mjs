import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalStore } from '../src/approvals.js';
import { canonicalJson, isHighRiskAction, normalizeAction } from '../src/action.js';

const action = { tool: 'read.status', args: { z: 2, a: { b: true } }, target: 'simulator', risk: 'read', summary: 'Read simulated status' };

test('action digest is stable across key order and changes with any approved field', () => {
  const original = normalizeAction(action).digest;
  assert.equal(normalizeAction({ ...action, args: { a: { b: true }, z: 2 } }).digest, original);
  for (const changed of [
    { tool: 'read.other' }, { args: { z: 3 } }, { target: 'other' },
    { risk: 'write' }, { summary: 'Different action' },
  ]) assert.notEqual(normalizeAction({ ...action, ...changed }).digest, original);
});

test('non-JSON action parameters and unknown risks fail closed', () => {
  for (const value of [undefined, () => {}, Symbol('x'), Infinity, NaN]) {
    assert.throws(() => canonicalJson({ value }));
  }
  assert.throws(() => normalizeAction({ ...action, risk: 'safe' }));
  assert.equal(isHighRiskAction(action), false);
  assert.equal(isHighRiskAction({ ...action, tool: 'shell' }), true);
  assert.equal(isHighRiskAction({ ...action, risk: 'motion' }), true);
  assert.equal(isHighRiskAction(null), true);
});

test('only permanent approval memory survives reloading, and revocation persists', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'solver-approval-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'approvals.json');
  const store = new ApprovalStore(file);
  store.remember('read-session', 'session');
  store.remember('read-always', 'always');
  const reloaded = new ApprovalStore(file);
  assert.equal(reloaded.lookup('read-session'), null);
  assert.equal(reloaded.lookup('read-always'), 'always');
  assert.equal(readFileSync(file, 'utf8').includes('read-session'), false);
  assert.equal(reloaded.revoke('read-always'), true);
  assert.equal(new ApprovalStore(file).lookup('read-always'), null);
});

test('corrupt approval storage never manufactures approval', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'solver-approval-corrupt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'approvals.json');
  writeFileSync(file, '{broken', 'utf8');
  const store = new ApprovalStore(file);
  assert.equal(store.lookup('anything'), null);
  assert.ok(store.lastError);
});
