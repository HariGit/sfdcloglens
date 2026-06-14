// Core Apex debug log parser.
//
// Input : raw text of a Salesforce Apex debug log.
// Output: a structured execution model (a tree of frames with timing,
//         SOQL/DML counts, exceptions and raw line refs).
//
// Design notes:
//  - Streaming-friendly: parses line-by-line, holds only the open frame stack.
//  - Defensive: tolerates truncated logs, interleaved/unmatched frames, and
//    unknown event types (they're attached as "events" on the current frame).
//  - Robust to ANSI color codes that the `sf` CLI writes into redirected logs.
//  - Pure: no I/O here. The CLI/server feed it text; this returns plain objects.

const { OPEN_EVENTS, CLOSE_EVENTS, CLOSE_TO_OPEN, KIND, kindForOpenEvent } = require('./eventTypes.cjs');

// A single parsed log line.
// Format: "HH:MM:SS.mmm (elapsedNanos)|EVENT_TYPE|field|field|..."
const LINE_RE = /^(\d{2}:\d{2}:\d{2}\.\d+)\s+\((\d+)\)\|([A-Z0-9_]+)\|?(.*)$/;

// Salesforce CLI (and some terminals) colorize log output with ANSI escape
// sequences. When the output is redirected to a file those codes get written
// into it and render as garbage (boxes, "[94m", "[39m"...). They would also
// break line parsing, so we strip every escape sequence up front. This is a
// safe no-op for clean logs.
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|\x1b/g;
function stripAnsi(text) {
  return text
    .replace(/^\uFEFF/, '')          // strip UTF-8 BOM
    .replace(ANSI_RE, '')             // strip real ANSI escape sequences
    .replace(/\[[0-9;]{1,4}m/g, ''); // strip orphaned color codes (ESC already lost)
}

function parseLine(raw, index) {
  const m = LINE_RE.exec(raw);
  if (!m) return { raw, index, continuation: true };
  const [, timeStr, nanosStr, event, rest] = m;
  return {
    raw,
    index,
    timeStr,
    nanos: Number(nanosStr),
    event,
    parts: rest.length ? rest.split('|') : [],
    continuation: false,
  };
}

let _id = 0;
function makeNode(kind, label, opts = {}) {
  return {
    id: ++_id,
    kind,
    label,
    className: opts.className || null,
    methodName: opts.methodName || null,
    line: opts.line ?? null,
    startNanos: opts.startNanos ?? null,
    endNanos: null,
    durationMs: 0,
    selfMs: 0,
    openEvent: opts.openEvent || null,
    startLine: opts.startLine ?? null,
    endLine: null,
    children: [],
    soqlCount: 0,
    soslCount: 0,
    dmlCount: 0,
    rowsProcessed: 0,
    calloutCount: 0,
    debugCount: 0,
    hasError: false,
    threwHere: false,
    details: {},
    debugs: [],
    exceptions: [],
  };
}

function classMethodFromSignature(sig) {
  if (!sig) return { className: null, methodName: null };
  const paren = sig.indexOf('(');
  const head = paren >= 0 ? sig.slice(0, paren) : sig;
  const dot = head.lastIndexOf('.');
  if (dot > 0) return { className: head.slice(0, dot), methodName: head.slice(dot + 1) };
  return { className: head || null, methodName: null };
}

function intFromTag(str, tag) {
  const re = new RegExp(tag + ':(\\d+)');
  const m = re.exec(str || '');
  return m ? Number(m[1]) : 0;
}

function parseApexLog(rawText) {
  _id = 0;
  const text = stripAnsi(rawText);
  const rawLines = text.split(/\r?\n/);

  const root = makeNode(KIND.ROOT, 'Execution', { startNanos: 0, startLine: 0 });
  const stack = [root];
  const allNodes = [root];

  let header = null;
  const issues = [];
  const top = () => stack[stack.length - 1];

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    if (!rawLine.trim()) continue;
    const ln = parseLine(rawLine, i);

    if (ln.continuation) {
      if (!header && /^\d+\.\d+\s+[A-Z]/.test(rawLine)) {
        header = rawLine.trim();
        continue;
      }
      const cur = top();
      if (cur.exceptions.length) cur.exceptions[cur.exceptions.length - 1].stack.push(rawLine.trim());
      continue;
    }

    const { event, parts, nanos } = ln;
    const lineNo = parseLineNumber(parts);

    if (OPEN_EVENTS.has(event)) {
      const node = openFrame(event, parts, nanos, i, lineNo);
      top().children.push(node);
      stack.push(node);
      allNodes.push(node);
      continue;
    }
    if (event === 'CALLOUT_RESPONSE' || event === 'NAMED_CREDENTIAL_RESPONSE') {
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].openEvent === 'CALLOUT_REQUEST' || stack[s].openEvent === 'NAMED_CREDENTIAL_REQUEST') {
          const resp = parts[parts.length - 1] || '';
          stack[s].details.response = resp;
          stack[s].details.statusCode = Number((/StatusCode=(\d+)/.exec(resp) || [])[1]) || null;
          stack[s].details.status = (/Status=([^,\]]+)/.exec(resp) || [])[1] || '';
          break;
        }
      }
    }
    if (CLOSE_EVENTS.has(event)) {
      closeFrame(stack, event, nanos, i, issues);
      continue;
    }
    handleLeafEvent(top(), event, parts, nanos, i, rawLine);
  }

  while (stack.length > 1) {
    const n = stack.pop();
    n.endNanos = n.endNanos ?? lastNanos(rawLines);
    n.endLine = n.endLine ?? rawLines.length - 1;
    issues.push(`Frame "${n.label}" was not closed (log may be truncated).`);
  }
  root.endLine = rawLines.length - 1;
  root.endNanos = lastNanos(rawLines);

  finalize(root);

  return {
    header,
    root,
    nodes: allNodes,
    rawLines,
    issues,
    metrics: collectMetrics(root, allNodes, rawLines),
  };
}

function parseLineNumber(parts) {
  if (!parts.length) return null;
  const m = /^\[(\d+)\]$/.exec(parts[0]);
  return m ? Number(m[1]) : null;
}

function openFrame(event, parts, nanos, rawIndex, lineNo) {
  const kind = kindForOpenEvent(event);
  let label = '';
  let className = null;
  let methodName = null;
  const details = {};

  switch (event) {
    case 'CODE_UNIT_STARTED': {
      const name = parts[parts.length - 1] || 'Code Unit';
      label = name;
      details.codeUnit = name;
      const trig = /^(\w+)\s+on\s+\w+\s+trigger/i.exec(name);
      if (trig) {
        className = trig[1];
        details.triggerObject = (/on\s+(\w+)\s+trigger/i.exec(name) || [])[1] || null;
      } else if (name.includes('.')) {
        ({ className, methodName } = classMethodFromSignature(name));
      }
      break;
    }
    case 'METHOD_ENTRY':
    case 'SYSTEM_METHOD_ENTRY':
    case 'CONSTRUCTOR_ENTRY': {
      const sig = parts[parts.length - 1] || 'method';
      label = sig;
      ({ className, methodName } = classMethodFromSignature(sig));
      details.signature = sig;
      break;
    }
    case 'SOQL_EXECUTE_BEGIN': {
      const query = parts[parts.length - 1] || '';
      label = truncate(query, 90);
      details.query = query;
      details.aggregations = intFromTag(parts.join('|'), 'Aggregations');
      break;
    }
    case 'SOSL_EXECUTE_BEGIN': {
      const query = parts[parts.length - 1] || '';
      label = truncate(query, 90);
      details.query = query;
      break;
    }
    case 'DML_BEGIN': {
      const joined = parts.join('|');
      const op = (/Op:(\w+)/.exec(joined) || [])[1] || 'DML';
      const type = (/Type:([\w.]+)/.exec(joined) || [])[1] || '';
      const rows = intFromTag(joined, 'Rows');
      label = `${op} ${type} (${rows} row${rows === 1 ? '' : 's'})`;
      details.op = op;
      details.objectType = type;
      details.rows = rows;
      break;
    }
    case 'CALLOUT_REQUEST':
    case 'NAMED_CREDENTIAL_REQUEST': {
      const reqStr = parts[parts.length - 1] || '';
      label = truncate(reqStr || 'Callout', 90);
      details.request = reqStr;
      details.endpoint = (/Endpoint=([^,\]]+)/.exec(reqStr) || [])[1] || '';
      details.method = (/Method=([A-Za-z]+)/.exec(reqStr) || [])[1] || '';
      details.named = (/callout:([^,\s\]]+)/.exec(reqStr) || [])[1] || '';
      break;
    }
    case 'FLOW_START_INTERVIEWS_BEGIN':
    case 'FLOW_ELEMENT_BEGIN': {
      label = parts.join(' ').trim() || 'Flow';
      details.flow = parts.join(' ').trim();
      break;
    }
    default:
      label = parts.join(' ').trim() || event;
  }

  const node = makeNode(kind, label, {
    className,
    methodName,
    line: lineNo,
    startNanos: nanos,
    openEvent: event,
    startLine: rawIndex,
  });
  node.details = details;
  return node;
}

function closeFrame(stack, event, nanos, rawIndex, issues) {
  const openEvent = CLOSE_TO_OPEN[event];
  let idx = -1;
  for (let s = stack.length - 1; s >= 1; s--) {
    if (stack[s].openEvent === openEvent) {
      idx = s;
      break;
    }
  }
  if (idx === -1) {
    issues.push(`Unmatched ${event} at log line ${rawIndex + 1}.`);
    return;
  }
  while (stack.length - 1 >= idx) {
    const n = stack.pop();
    if (n.endNanos == null) n.endNanos = nanos;
    if (n.endLine == null) n.endLine = rawIndex;
  }
}

function handleLeafEvent(frame, event, parts, nanos, rawIndex, rawLine) {
  switch (event) {
    case 'USER_DEBUG': {
      const level = parts.length >= 2 ? parts[1] : 'DEBUG';
      const msg = parts[parts.length - 1] || '';
      frame.debugs.push({ level, message: msg, nanos, rawIndex });
      frame.debugCount++;
      break;
    }
    case 'EXCEPTION_THROWN':
    case 'FATAL_ERROR': {
      const msg = parts.join('|') || rawLine;
      frame.exceptions.push({ type: event, message: msg, nanos, rawIndex, stack: [] });
      frame.threwHere = true;
      break;
    }
    case 'SOQL_EXECUTE_END': {
      frame.rowsProcessed += intFromTag(parts.join('|'), 'Rows');
      break;
    }
    case 'LIMIT_USAGE_FOR_NS':
    case 'CUMULATIVE_LIMIT_USAGE':
    case 'LIMIT_USAGE': {
      frame.details.limits = frame.details.limits || [];
      frame.details.limits.push(rawLine);
      break;
    }
    case 'HEAP_ALLOCATE': {
      frame.details.heapBytes = (frame.details.heapBytes || 0) + intFromTag(parts.join('|'), 'Bytes');
      break;
    }
    case 'STATEMENT_EXECUTE':
    case 'VARIABLE_ASSIGNMENT':
    case 'VARIABLE_SCOPE_BEGIN':
      break;
    default: {
      frame.details.other = frame.details.other || [];
      if (frame.details.other.length < 50) frame.details.other.push({ event, rawIndex });
    }
  }
}

function finalize(root) {
  walk(root, (node) => {
    if (node.startNanos != null && node.endNanos != null) {
      node.durationMs = (node.endNanos - node.startNanos) / 1e6;
    }
    let childMs = 0;
    for (const c of node.children) {
      node.soqlCount += c.soqlCount + (c.kind === KIND.SOQL ? 1 : 0);
      node.soslCount += c.soslCount + (c.kind === KIND.SOSL ? 1 : 0);
      node.dmlCount += c.dmlCount + (c.kind === KIND.DML ? 1 : 0);
      node.calloutCount += c.calloutCount + (c.kind === KIND.CALLOUT ? 1 : 0);
      node.rowsProcessed += c.rowsProcessed;
      node.debugCount += c.debugCount;
      childMs += c.durationMs;
      if (c.hasError || c.threwHere) node.hasError = true;
    }
    if (node.threwHere) node.hasError = true;
    node.selfMs = Math.max(0, node.durationMs - childMs);
  }, true);

  detectLoops(root);
}

function detectLoops(root) {
  walk(root, (node) => {
    const counts = new Map();
    for (const c of node.children) {
      const key = `${c.kind}:${c.className || ''}.${c.methodName || ''}:${c.details.query || c.label}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const [key, n] of counts) {
      if (n >= 5) {
        node.details.loopHotspots = node.details.loopHotspots || [];
        node.details.loopHotspots.push({ signature: key.split(':')[1] || key, repeats: n });
      }
    }
  });
}

function walk(node, fn, postOrder = false) {
  if (!postOrder) fn(node);
  for (const c of node.children) walk(c, fn, postOrder);
  if (postOrder) fn(node);
}

function collectMetrics(root, allNodes, rawLines) {
  const methods = allNodes.filter((n) => n.kind === KIND.METHOD || n.kind === KIND.CODE_UNIT);
  const soql = allNodes.filter((n) => n.kind === KIND.SOQL);
  const dml = allNodes.filter((n) => n.kind === KIND.DML);
  const callouts = allNodes.filter((n) => n.kind === KIND.CALLOUT);
  const exceptions = [];
  walk(root, (n) => {
    for (const ex of n.exceptions) exceptions.push({ ...ex, node: n.id, label: n.label });
  });

  const slowest = [...methods]
    .filter((n) => n.kind === KIND.METHOD)
    .sort((a, b) => b.selfMs - a.selfMs)
    .slice(0, 10)
    .map((n) => ({
      id: n.id,
      label: n.label,
      className: n.className,
      methodName: n.methodName,
      selfMs: round(n.selfMs),
      totalMs: round(n.durationMs),
    }));

  const governor = parseGovernorLimits(rawLines);

  const calloutDetails = callouts.map((n) => ({
    endpoint: n.details.endpoint || '',
    method: n.details.method || '',
    named: n.details.named || '',
    request: n.details.request || '',
    response: n.details.response || '',
    statusCode: n.details.statusCode || null,
    status: n.details.status || '',
    durationMs: round(n.durationMs),
    label: n.label,
    error: !!(n.hasError || n.threwHere),
  }));

  return {
    totalMs: round(root.durationMs),
    methodCount: methods.length,
    soqlCount: soql.length,
    dmlCount: dml.length,
    calloutCount: callouts.length,
    callouts: calloutDetails,
    rowsProcessed: root.rowsProcessed,
    exceptionCount: exceptions.length,
    exceptions,
    slowest,
    governor,
  };
}

function parseGovernorLimits(rawLines) {
  const g = {};
  const grab = (label, re) => {
    for (const l of rawLines) {
      const m = re.exec(l);
      if (m) g[label] = { used: Number(m[1]), max: Number(m[2]) };
    }
  };
  grab('cpuTime', /Maximum CPU time:\s*(\d+)\s+out of\s+(\d+)/);
  grab('soqlQueries', /Number of SOQL queries:\s*(\d+)\s+out of\s+(\d+)/);
  grab('dmlStatements', /Number of DML statements:\s*(\d+)\s+out of\s+(\d+)/);
  grab('dmlRows', /Number of DML rows:\s*(\d+)\s+out of\s+(\d+)/);
  grab('heapSize', /Maximum heap size:\s*(\d+)\s+out of\s+(\d+)/);
  grab('queryRows', /Number of query rows:\s*(\d+)\s+out of\s+(\d+)/);
  return g;
}

function lastNanos(rawLines) {
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const m = LINE_RE.exec(rawLines[i]);
    if (m) return Number(m[2]);
  }
  return 0;
}

function truncate(s, n) {
  s = (s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '...' : s;
}

function round(n) {
  return Math.round(n * 1000) / 1000;
}

module.exports = { parseApexLog, stripAnsi };
