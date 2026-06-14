// Minimal assertions for the parser. Run: node test/parser.test.js
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseApexLog } from '../src/parser/logParser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = readFileSync(path.join(__dirname, '../samples/sample.log'), 'utf8');
const model = parseApexLog(log);

let pass = 0, fail = 0;
function eq(name, got, want) {
  if (got === want) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}: got ${got}, want ${want}`); }
}
function ok(name, cond) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
}

const m = model.metrics;
console.log('Parser metrics:', JSON.stringify(m.governor), 'soql=', m.soqlCount, 'dml=', m.dmlCount);

eq('SOQL count', m.soqlCount, 7);
eq('DML count', m.dmlCount, 1);
eq('exception count', m.exceptionCount, 2);
ok('total time > 60ms', m.totalMs > 60);
ok('governor cpu parsed', m.governor.cpuTime && m.governor.cpuTime.used === 4200);
ok('governor soql parsed', m.governor.soqlQueries && m.governor.soqlQueries.used === 7);

// Tree shape: root has one code unit child (the trigger)
eq('root children', model.root.children.length, 1);
const trigger = model.root.children[0];
ok('trigger is code_unit', trigger.kind === 'code_unit');
ok('trigger has error propagated', trigger.hasError === true);

// Loop hotspot: the repeated Case SOQL should be flagged on enrichAccounts
let loopFound = false;
(function walk(n){ if (n.details && n.details.loopHotspots) loopFound = true; n.children.forEach(walk); })(model.root);
ok('loop hotspot detected', loopFound);

// Slowest should include the callout-containing method or DML method
ok('slowest list non-empty', m.slowest.length > 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
