// Node runner for the unit tests:  node scripts/run-tests.mjs
import { runTests } from '../js/tests.js';

const res = runTests();
let fail = 0;
for (const r of res) {
  if (!r.pass) fail++;
  console.log(`${r.pass ? '✔ PASS' : '✘ FAIL'}  ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
}
console.log(`\n${res.length - fail}/${res.length} tests passed`);
process.exit(fail ? 1 : 0);
