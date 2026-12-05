#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { verifyTrajectory } from '../src/trajectory.js';

try {
  const [tracePath, contractPath, ...extra] = process.argv.slice(2);
  if (!tracePath || !contractPath || extra.length) throw new Error('Usage: node bin/verify-trace.mjs TRACE.json CONTRACT.json');
  const [trace, contract] = await Promise.all([tracePath, contractPath].map(async path => JSON.parse(await readFile(path, 'utf8'))));
  const result = verifyTrajectory(trace, contract);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === 'achieved' ? 0 : result.status === 'not_achieved' ? 1 : 2;
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
