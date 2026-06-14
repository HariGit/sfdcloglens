// Salesforce DX project awareness + on-demand component retrieval.
//
// Responsibilities:
//  1. Locate the enclosing SFDX project (walk up for sfdx-project.json).
//  2. Index local Apex classes (and triggers) -> absolute file paths.
//  3. Resolve a class referenced in a log to its local source file.
//  4. If a class is NOT local, pull it on demand via the `sf` CLI.
//
// All shell access is isolated here so the rest of the app stays pure/portable.
// When this becomes a VS Code extension, swap execFile() for the VS Code API
// and the public functions keep the same shape.

import { promises as fs } from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const pexec = promisify(execFile);

// Walk up from a starting dir until we find sfdx-project.json.
export async function findSfdxProject(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, 'sfdx-project.json');
    if (await exists(candidate)) {
      return { root: dir, configPath: candidate };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// Read package directories from sfdx-project.json.
export async function getPackageDirs(projectRoot) {
  try {
    const cfg = JSON.parse(
      await fs.readFile(path.join(projectRoot, 'sfdx-project.json'), 'utf8')
    );
    const dirs = (cfg.packageDirectories || []).map((d) => d.path).filter(Boolean);
    return dirs.length ? dirs : ['force-app'];
  } catch {
    return ['force-app'];
  }
}

// Build an index: className/triggerName (lowercased) -> { path, type }.
export async function indexLocalApex(projectRoot) {
  const pkgDirs = await getPackageDirs(projectRoot);
  const index = new Map();
  for (const pkg of pkgDirs) {
    await collect(path.join(projectRoot, pkg), index);
  }
  return index;
}

async function collect(dir, index) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await collect(full, index);
    } else if (e.name.endsWith('.cls')) {
      index.set(base(e.name, '.cls'), { path: full, type: 'ApexClass' });
    } else if (e.name.endsWith('.trigger')) {
      index.set(base(e.name, '.trigger'), { path: full, type: 'ApexTrigger' });
    }
  }
}

// Resolve a class name from a log to a local file (case-insensitive).
export function resolveLocal(index, className) {
  if (!className) return null;
  const top = className.split('.')[0];
  return index.get(top.toLowerCase()) || null;
}

// Standard Salesforce namespaces/classes are part of the platform — they are
// never local source and cannot be retrieved, so we exclude them from the
// "missing" report and from the pull UI.
const STANDARD_NS = new Set([
  'system', 'schema', 'database', 'apexpages', 'test', 'messaging', 'approval',
  'auth', 'cache', 'eventbus', 'flow', 'quickaction', 'reports', 'datacloud',
  'functions', 'dataweave', 'connectapi', 'metadata', 'process', 'sandbox',
  'site', 'support', 'template', 'user', 'wave', 'einstein', 'search', 'sfc',
]);
const STANDARD_CLASS = new Set([
  'json', 'encodingutil', 'crypto', 'blob', 'userinfo', 'limits', 'http',
  'httprequest', 'httpresponse', 'math', 'url', 'address', 'pattern', 'matcher',
  'datetime', 'date', 'time', 'decimal', 'double', 'integer', 'long', 'string',
  'id', 'boolean', 'list', 'map', 'set', 'sobject', 'exception', 'pagereference',
  'cookie', 'savepoint', 'restrequest', 'restresponse', 'restcontext', 'version',
  'businesshours', 'location',
]);

export function isStandardApex(name) {
  if (!name) return false;
  const top = name.split('.')[0].toLowerCase();
  return STANDARD_NS.has(top) || STANDARD_CLASS.has(top);
}

// Given the set of classes referenced in a parsed log, report which are
// present locally and which are missing (standard-library classes excluded).
export function classesStatus(index, referencedClassNames) {
  const local = [];
  const missing = [];
  for (const name of referencedClassNames) {
    if (!name || isStandardApex(name)) continue;
    if (resolveLocal(index, name)) local.push(name);
    else missing.push(name);
  }
  return { local: dedupe(local), missing: dedupe(missing) };
}

// On-demand pull of one or more metadata components via the sf CLI.
export async function retrieveComponents(projectRoot, metadata, targetOrg) {
  if (!metadata.length) return { ran: false, message: 'Nothing to retrieve.' };
  const args = ['project', 'retrieve', 'start'];
  for (const m of metadata) args.push('--metadata', m);
  if (targetOrg) args.push('--target-org', targetOrg);
  args.push('--json');
  try {
    const { stdout } = await pexec('sf', args, {
      cwd: projectRoot,
      maxBuffer: 1024 * 1024 * 32,
    });
    return { ran: true, ok: true, result: safeJson(stdout) };
  } catch (err) {
    return {
      ran: true,
      ok: false,
      message: err.stderr || err.message,
      result: safeJson(err.stdout),
    };
  }
}

// Convenience: pull every missing class found in a log.
export async function retrieveMissingClasses(projectRoot, missingClassNames, targetOrg) {
  const metadata = dedupe(missingClassNames)
    .map((n) => n && n.split('.')[0])
    .filter(Boolean)
    .map((n) => `ApexClass:${n}`);
  return retrieveComponents(projectRoot, metadata, targetOrg);
}

// Check the sf CLI is installed and reachable.
export async function sfAvailable() {
  try {
    const { stdout } = await pexec('sf', ['--version'], { maxBuffer: 1 << 20 });
    return { available: true, version: stdout.trim() };
  } catch (err) {
    return { available: false, error: err.message };
  }
}

// List authenticated orgs so the UI can offer a target for retrieval.
export async function listOrgs() {
  try {
    const { stdout } = await pexec('sf', ['org', 'list', '--json'], {
      maxBuffer: 1 << 22,
    });
    const data = safeJson(stdout);
    const result = data?.result || {};
    const orgs = [...(result.nonScratchOrgs || []), ...(result.scratchOrgs || [])];
    return orgs.map((o) => ({
      alias: o.alias,
      username: o.username,
      isDefault: !!o.isDefaultUsername,
    }));
  } catch {
    return [];
  }
}

// ---- helpers ----
async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
function base(name, ext) {
  return name.slice(0, -ext.length).toLowerCase();
}
function dedupe(arr) {
  return [...new Set(arr)];
}
function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
