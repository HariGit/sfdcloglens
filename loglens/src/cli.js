#!/usr/bin/env node
// Apex LogLens CLI.
//
//   loglens <file.log>            parse a log, print a summary, open the UI
//   loglens serve                 just start the server (drag-drop in browser)
//   loglens parse <file.log>      print the parsed model as JSON (no UI)
//
// The default action parses a file and launches the local server so the
// interactive view opens in the browser.

import { promises as fs } from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { parseApexLog } from './parser/logParser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

async function summarize(file) {
  const text = await fs.readFile(file, 'utf8');
  const model = parseApexLog(text);
  const m = model.metrics;
  console.log(`\nApex LogLens — ${path.basename(file)}`);
  console.log('─'.repeat(48));
  console.log(`Total time      ${m.totalMs} ms`);
  console.log(`Methods         ${m.methodCount}`);
  console.log(`SOQL queries    ${m.soqlCount}`);
  console.log(`DML statements  ${m.dmlCount}`);
  console.log(`Rows processed  ${m.rowsProcessed}`);
  console.log(`Exceptions      ${m.exceptionCount}`);
  if (m.governor.cpuTime)
    console.log(`CPU time        ${m.governor.cpuTime.used}/${m.governor.cpuTime.max} ms`);
  if (m.slowest.length) {
    console.log('\nSlowest methods (self time):');
    for (const s of m.slowest.slice(0, 5)) {
      console.log(`  ${String(s.selfMs).padStart(8)} ms  ${s.label}`);
    }
  }
  if (m.exceptionCount) {
    console.log('\n⚠ Exceptions:');
    for (const ex of m.exceptions) console.log(`  ${ex.message}`);
  }
  console.log('');
  return model;
}

function startServer(extra = []) {
  const server = path.join(__dirname, 'server', 'server.js');
  const child = spawn(process.execPath, [server, ...extra], { stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
}

(async () => {
  const cmd = args[0];

  if (!cmd || cmd === 'serve') {
    startServer(['--project', process.cwd()]);
    return;
  }

  if (cmd === 'parse' && args[1]) {
    const text = await fs.readFile(args[1], 'utf8');
    console.log(JSON.stringify(parseApexLog(text), null, 2));
    return;
  }

  // Treat the first arg as a log file: summarize then launch UI.
  try {
    await fs.access(cmd);
    await summarize(cmd);
    console.log('Opening interactive view…');
    startServer(['--project', process.cwd()]);
  } catch {
    console.error(`Unknown command or missing file: ${cmd}`);
    console.error('Usage: loglens <file.log> | serve | parse <file.log>');
    process.exit(1);
  }
})();
