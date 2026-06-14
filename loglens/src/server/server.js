// Zero-dependency local server for Apex LogLens.
//
// Endpoints:
//   GET  /                         -> static UI
//   GET  /api/project              -> sfdx project info, sf CLI status, orgs
//   POST /api/parse                -> { text } => parsed execution model
//   GET  /api/source?class=Name    -> local source file contents (if present)
//   POST /api/retrieve             -> { classes:[], targetOrg? } pull via sf CLI
//   GET  /api/logtail              -> last lines of the server log (for debugging)
//
// Diagnostics: every request is logged to console AND appended to
// loglens-server.log in the loglens/ folder, so issues can be read after the fact.
//
// Run: node src/server/server.js [--project <dir>] [--port 4477]

import http from 'http';
import { promises as fs } from 'fs';
import { appendFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseApexLog } from '../parser/logParser.js';
import {
  findSfdxProject,
  indexLocalApex,
  resolveLocal,
  classesStatus,
  retrieveMissingClasses,
  sfAvailable,
  listOrgs,
} from '../sf/sfProject.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const LOG_FILE = path.resolve(__dirname, '../../loglens-server.log');

const argv = process.argv.slice(2);
const opt = (flag, def) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const PORT = Number(opt('--port', process.env.PORT || 4477));
const START_DIR = path.resolve(opt('--project', process.cwd()));

// ---- logging ----
function log(level, msg, extra) {
  const line = `${new Date().toISOString()} [${level}] ${msg}` +
    (extra ? ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : '');
  try { appendFileSync(LOG_FILE, line + '\n'); } catch {}
  (level === 'ERROR' ? console.error : console.log)(line);
}

let ctx = { project: null, index: new Map() };

async function loadProject() {
  const project = await findSfdxProject(START_DIR);
  const index = project ? await indexLocalApex(project.root) : new Map();
  ctx = { project, index };
  return ctx;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function send(res, code, body, type = 'application/json') {
  const payload = type.startsWith('application/json') ? JSON.stringify(body) : body;
  res.writeHead(code, { 'Content-Type': type });
  res.end(payload);
}

function readBody(req, limitBytes = 256 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  if (urlPath === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) return send(res, 403, { error: 'Forbidden' });
  try {
    const data = await fs.readFile(filePath);
    send(res, 200, data, MIME[path.extname(filePath)] || 'application/octet-stream');
  } catch {
    send(res, 404, { error: 'Not found' });
  }
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  const url = new URL(req.url, `http://localhost:${PORT}`);
  res.setHeader('Cache-Control', 'no-store');
  res.on('finish', () => {
    // Avoid noise for static assets; log API + errors.
    if (url.pathname.startsWith('/api/') || res.statusCode >= 400) {
      log(res.statusCode >= 400 ? 'ERROR' : 'INFO',
        `${req.method} ${url.pathname} -> ${res.statusCode} (${Date.now() - t0}ms)`);
    }
  });
  try {
    if (req.method === 'GET' && url.pathname === '/api/project') {
      const [sf, orgs] = await Promise.all([sfAvailable(), listOrgs()]);
      return send(res, 200, {
        project: ctx.project ? { root: ctx.project.root } : null,
        localClassCount: ctx.index.size, sf, orgs, startDir: START_DIR,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/parse') {
      const text = await readBody(req);
      log('INFO', `parse: received ${text.length} chars`);
      let model;
      try {
        model = parseApexLog(text);
      } catch (err) {
        log('ERROR', 'parse FAILED', err.stack || err.message);
        return send(res, 500, { error: 'Parse failed: ' + err.message });
      }
      const referenced = collectReferencedClasses(model.nodes);
      const status = classesStatus(ctx.index, referenced);
      log('INFO', 'parse: ok', {
        nodes: model.nodes.length, soql: model.metrics.soqlCount,
        dml: model.metrics.dmlCount, exceptions: model.metrics.exceptionCount,
        localClasses: status.local.length, missing: status.missing.length,
        issues: model.issues.length,
      });
      return send(res, 200, { model: serializeModel(model), classStatus: status });
    }

    if (req.method === 'GET' && url.pathname === '/api/source') {
      const className = url.searchParams.get('class');
      const hit = resolveLocal(ctx.index, className);
      if (!hit) return send(res, 404, { found: false, className });
      const src = await fs.readFile(hit.path, 'utf8');
      return send(res, 200, { found: true, className, path: hit.path, type: hit.type, source: src });
    }

    if (req.method === 'POST' && url.pathname === '/api/retrieve') {
      if (!ctx.project) return send(res, 400, { error: 'No SFDX project found.' });
      const { classes = [], targetOrg } = JSON.parse((await readBody(req)) || '{}');
      log('INFO', 'retrieve', { classes, targetOrg });
      const result = await retrieveMissingClasses(ctx.project.root, classes, targetOrg);
      await loadProject();
      return send(res, 200, { result, localClassCount: ctx.index.size });
    }

    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      await loadProject();
      return send(res, 200, { ok: true, localClassCount: ctx.index.size });
    }

    // Tail the server log from the browser for quick debugging.
    if (req.method === 'GET' && url.pathname === '/api/logtail') {
      let txt = '';
      try { txt = await fs.readFile(LOG_FILE, 'utf8'); } catch {}
      const n = Number(url.searchParams.get('n') || 200);
      const tail = txt.split('\n').slice(-n).join('\n');
      return send(res, 200, tail, 'text/plain; charset=utf-8');
    }

    return serveStatic(req, res);
  } catch (err) {
    log('ERROR', `${req.method} ${url.pathname} threw`, err.stack || err.message);
    send(res, 500, { error: err.message });
  }
});

function collectReferencedClasses(nodes) {
  const set = new Set();
  for (const n of nodes) if (n.className) set.add(n.className.split('.')[0]);
  return [...set];
}

function serializeModel(model) {
  return {
    header: model.header, issues: model.issues, metrics: model.metrics,
    root: model.root, rawLines: model.rawLines,
  };
}

process.on('uncaughtException', (err) => log('ERROR', 'uncaughtException', err.stack || err.message));
process.on('unhandledRejection', (err) => log('ERROR', 'unhandledRejection', (err && err.stack) || String(err)));

(async () => {
  log('INFO', `=== LogLens server starting on :${PORT} ===`);
  await loadProject();
  server.listen(PORT, () => {
    console.log(`\n  Apex LogLens running:  http://localhost:${PORT}`);
    if (ctx.project) {
      console.log(`  SFDX project:          ${ctx.project.root}`);
      console.log(`  Local Apex classes:    ${ctx.index.size}`);
    } else {
      console.log(`  No SFDX project found under ${START_DIR} (log parsing still works).`);
    }
    console.log(`  Server log file:       ${LOG_FILE}`);
    console.log('');
    log('INFO', `ready; project=${ctx.project ? ctx.project.root : 'none'} classes=${ctx.index.size}`);
  });
})();
