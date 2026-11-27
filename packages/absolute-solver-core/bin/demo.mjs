#!/usr/bin/env node
import { runConformance } from '../harness/conformance.mjs';

try {
  const result = await runConformance({ log: (event) => console.log(JSON.stringify(event)) });
  console.log(JSON.stringify({ result: 'PASS', ...result }));
} catch (error) {
  console.error(JSON.stringify({ result: 'FAIL', simulated: true, physical: false, error: error.message }));
  process.exitCode = 1;
}
