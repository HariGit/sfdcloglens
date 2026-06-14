// Apex LogLens — AgentLens-style UI controller.
// Layered execution graph (steps by depth) + LWC -> class -> method flow.
// Playback animates the steps in order; nodes link to local source and open
// at the exact line in VS Code via the vscode:// handler.

const $ = (id) => document.getElementById(id);
const SVGNS = 'http://www.w3.org/2000/svg';
const el = (n) => document.createElementNS(SVGNS, n);
// Graph model inlined (no external dependency / load-order risk).
const STD_NS = new Set([
  'system','schema','database','apexpages','test','messaging','approval','auth',
  'cache','eventbus','flow','quickaction','reports','connectapi','json','encodingutil',
  'crypto','blob','userinfo','limits','http','httprequest','httpresponse','math','url',
  'address','pattern','matcher','datetime','date','time','decimal','pagereference',
  'restcontext','restrequest','restresponse',
]);
function isStandard(name) {
  if (!name) return false;
  return STD_NS.has(String(name).split('.')[0].toLowerCase());
}
function isPlatformNode(node) {
  if (!node) return false;
  return isStandard(node.className || node.label || '');
}
function unitInfo(node) {
  const label = node.label || '';
  const apex = /apex:\/\/([A-Za-z0-9_]+)\/ACTION\$([A-Za-z0-9_]+)/.exec(label);
  if (apex) return { key: apex[1], cls: apex[1], kind: 'lwc', method: apex[2], entry: true };
  if (node.details && node.details.triggerObject) {
    return { key: node.className, cls: node.className, kind: 'trigger', entry: true };
  }
  if (node.className) {
    const kind = isStandard(node.className) ? 'system' : 'class';
    return { key: node.className, cls: node.className, kind };
  }
  if (node.kind === 'code_unit') return { key: label, cls: null, kind: 'lwc', entry: true };
  return null;
}
function buildGraph(model) {
  const nodes = new Map();
  const links = new Map();
  const entries = [];
  let seq = 0;
  const getUnit = (info, sampleId, udepth) => {
    let u = nodes.get(info.key);
    if (!u) {
      u = { key: info.key, label: info.cls || info.key, kind: info.kind, order: ++seq,
        depth: udepth, calls: 0, totalMs: 0, soql: 0, dml: 0, callouts: 0, hasError: false,
        methods: new Map(), sampleId };
      nodes.set(info.key, u);
    } else { u.depth = Math.min(u.depth, udepth); }
    if (info.kind === 'lwc' || info.kind === 'trigger') u.kind = info.kind;
    return u;
  };
  (function walk(node, parentUnit, udepth) {
    const info = unitInfo(node);
    let unit = parentUnit;
    let childDepth = udepth;
    if (info && info.kind !== 'system') {
      unit = getUnit(info, node.id, udepth);
      childDepth = udepth + 1;
      unit.totalMs += node.selfMs || 0;
      if (node.threwHere || node.hasError) unit.hasError = true;
      if (info.entry && !entries.includes(node.id)) entries.push(node.id);
      const mName = info.method || node.methodName;
      if (mName) {
        const mm = unit.methods.get(mName) || { name: mName, calls: 0, ms: 0, id: node.id, soql: 0, dml: 0, err: false };
        mm.calls++; mm.ms += node.durationMs || 0; mm.soql += node.soqlCount || 0; mm.dml += node.dmlCount || 0;
        if (node.threwHere) mm.err = true;
        unit.methods.set(mName, mm);
      }
      if (parentUnit && parentUnit.key !== unit.key) {
        const lk = parentUnit.key + '>' + unit.key;
        const l = links.get(lk) || { source: parentUnit.key, target: unit.key, weight: 0, ms: 0, err: false };
        l.weight++; l.ms += node.durationMs || 0;
        if (node.threwHere || node.hasError) l.err = true;
        links.set(lk, l);
      }
      unit.calls++;
    }
    if (node.kind === 'soql' && unit) unit.soql++;
    if (node.kind === 'dml' && unit) unit.dml++;
    if (node.kind === 'callout' && unit) unit.callouts++;
    for (const c of node.children) walk(c, unit, childDepth);
  })(model.root, null, 0);
  return { nodes: [...nodes.values()], links: [...links.values()], entries };
}

const state = {
  model: null, classStatus: null, orgs: [],
  nodeById: new Map(),
  graph: null,
  unitByKey: new Map(),
  selectedUnit: null,
  hoverUnit: null,
  flowEntry: null,
  flowSel: null,
  hidePlatform: true,
  layout: 'layered',
  layoutDirty: true,
  gView: { x: 0, y: 0, k: 1 },
  fView: { k: 1 },
  collapsed: new Set(),
  flowCollapsed: new Set(),
  playing: false,
  playIdx: -1,
  playSeq: [],
  playTimer: null,
  playSpeed: 700,
};

init();
async function init() {
  wireTabs();
  wireToolbar();
  await loadProject();
}

// ---------------- tabs & toolbar ----------------
function wireTabs() {
  document.querySelectorAll('.tab').forEach((t) => {
    t.onclick = () => {
      document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
      t.classList.add('active');
      const v = t.dataset.view;
      $('view-graph').classList.toggle('active', v === 'main');
      $('view-callouts').classList.toggle('active', v === 'callouts');
      if (v === 'main' && state.graph) { state.layoutDirty = true; requestAnimationFrame(renderGraph); requestAnimationFrame(renderFlow); }
    };
  });
}

function renderCallouts() {
  const body = $('calloutsBody');
  if (!body) return;
  const cos = (state.model && state.model.metrics.callouts) || [];
  const tc = document.getElementById('coCount');
  if (tc) tc.textContent = cos.length ? String(cos.length) : '';
  if (!cos.length) { body.innerHTML = '<div class="mini" style="padding:16px">No outbound callouts in this log.</div>'; return; }
  body.innerHTML = cos.map((c) => {
    const code = c.statusCode;
    const ok = code && code < 400;
    const badge = code
      ? '<span class="cocode ' + (ok ? 'ok' : 'err') + '">' + code + (c.status ? ' ' + esc(c.status) : '') + '</span>'
      : (c.error ? '<span class="cocode err">failed</span>' : '<span class="cocode">—</span>');
    return '<div class="cocard' + (c.error || (code && code >= 400) ? ' err' : '') + '">' +
      '<div class="cohead"><span class="comethod">' + esc(c.method || 'CALL') + '</span>' +
      '<span class="coep">' + esc(c.endpoint || c.label || 'callout') + '</span>' +
      badge + '<span class="codur">' + fmtMs(c.durationMs) + '</span></div>' +
      (c.named ? '<div class="comini">Named Credential: ' + esc(c.named) + '</div>' : '') +
      '<div class="cosec"><div class="colbl">Request</div><pre class="copre">' + esc(c.request || '(body not in log)') + '</pre></div>' +
      '<div class="cosec"><div class="colbl">Response</div><pre class="copre">' + esc(c.response || '(body not in log)') + '</pre></div>' +
      '</div>';
  }).join('');
}

function wireToolbar() {
  $('openBtn').onclick = () => $('fileInput').click();
  $('fileInput').onchange = (e) => { const f = e.target.files[0]; if (f) readFile(f); };
  $('clearBtn').onclick = clearAll;
  $('search').oninput = onSearch;

  const dz = $('dropzone'), gb = $('graphBody');
  ['dragenter', 'dragover'].forEach((ev) => gb.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => gb.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  gb.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) readFile(f); });

  $('playBtn').onclick = startPlay;
  $('replayBtn').onclick = resetPlay;

  $('layoutBtn').onclick = () => {
    state.layout = state.layout === 'layered' ? 'force' : 'layered';
    $('layoutBtn').textContent = state.layout === 'layered' ? 'Layered' : 'Force';
    state.layoutDirty = true; renderGraph();
  };

  $('gZoomIn').onclick = () => zoomGraph(1.2);
  $('gZoomOut').onclick = () => zoomGraph(1 / 1.2);
  $('gZoomReset').onclick = () => { state.gView = { x: 0, y: 0, k: 1 }; applyGraphTransform(); };
  $('fZoomIn').onclick = () => { state.fView.k *= 1.15; renderFlow(); };
  $('fZoomOut').onclick = () => { state.fView.k /= 1.15; renderFlow(); };
  $('fZoomReset').onclick = () => { state.fView.k = 1; renderFlow(); };

  setupGraphPanZoom();
}

async function loadProject() {
  try {
    const r = await fetch('/api/project').then((x) => x.json());
    state.orgs = r.orgs || [];
    const pc = $('projectChip');
    if (r.project) { pc.innerHTML = `<span class="dot ok"></span> ${r.localClassCount} classes`; pc.title = r.project.root; }
    else { pc.innerHTML = `<span class="dot warn"></span> no SFDX project`; }
    const sc = $('sfChip');
    if (r.sf && r.sf.available) { sc.innerHTML = `<span class="dot ok"></span> sf CLI`; sc.title = r.sf.version; }
    else sc.innerHTML = `<span class="dot warn"></span> sf CLI`;
  } catch { $('projectChip').innerHTML = `<span class="dot err"></span> offline`; }
}

function clearAll() {
  pausePlay();
  state.model = null; state.graph = null; state.selectedUnit = null; state.flowEntry = null; state.playIdx = -1;
  $('graphSvg').innerHTML = ''; $('flowBody').innerHTML = ''; $('graphEmpty').classList.remove('hidden');
  $('logName').textContent = 'No log loaded'; $('stepsBody').textContent = 'Load a log to see ordered steps.';
  $('playLabel').textContent = '0 / 0';
  ['mNodes', 'mTime', 'mSoql', 'mDml', 'mExc'].forEach((id) => ($(id).textContent = '0'));
  showDetail(null);
}

// ---------------- load + parse ----------------
function readFile(file) {
  const reader = new FileReader();
  reader.onload = () => parse(reader.result, file.name);
  reader.readAsText(file);
}

async function parse(text, name) {
  const res = await fetch('/api/parse', { method: 'POST', body: text }).then((r) => r.json());
  pausePlay();
  state.model = res.model;
  state.classStatus = res.classStatus;
  state.nodeById = new Map();
  index(state.model.root);
  state.graph = buildGraph(state.model);
  state.unitByKey = new Map(state.graph.nodes.map((n) => [n.key, n]));
  state.flowEntry = state.graph.entries[0] || (state.model.root.children[0] || {}).id || null;
  state.collapsed = new Set();
  state.flowCollapsed = new Set();
  state.layoutDirty = true;
  state.playIdx = -1;

  $('graphEmpty').classList.add('hidden');
  $('logName').textContent = name || 'log';
  const m = state.model.metrics;
  $('mNodes').textContent = state.model.nodes ? state.model.nodes.length : countNodes(state.model.root);
  $('mTime').textContent = m.totalMs.toFixed(0);
  $('mSoql').textContent = m.soqlCount;
  $('mDml').textContent = m.dmlCount;
  $('mExc').textContent = m.exceptionCount;
  updateGraphCrumb();

  state.gView = { x: 0, y: 0, k: 1 };
  renderGraph();
  renderSteps();
  renderFlow();
  renderCallouts();
  updatePlayLabel();
  const entryNode = state.nodeById.get(state.flowEntry);
  if (entryNode) selectUnit(unitInfo(entryNode).key);
}

function index(n) { state.nodeById.set(n.id, n); for (const c of n.children) index(c); }
function countNodes(n) { let c = 1; for (const k of n.children) c += countNodes(k); return c; }

function visibleGraph() {
  let nodes = state.graph.nodes;
  if (state.hidePlatform) nodes = nodes.filter((n) => n.kind !== 'system');
  const keys = new Set(nodes.map((n) => n.key));
  const links = state.graph.links.filter((l) => keys.has(l.source) && keys.has(l.target));
  return { nodes, links };
}
function updateGraphCrumb() {
  const v = visibleGraph();
  const hidden = state.graph.nodes.length - v.nodes.length;
  $('graphCrumb').textContent = `${v.nodes.length} units · ${v.links.length} calls` + (hidden ? ` · ${hidden} platform hidden` : '');
}

// ---------------- layouts ----------------
function ensureLayout(nodes, links, w, h) {
  if (!state.layoutDirty) return;
  if (state.layout === 'layered') layoutLayered(nodes, w, h);
  else runForce(nodes, links, w, h);
  state.layoutDirty = false;
}

function layoutLayered(nodes, w, h) {
  const byDepth = new Map();
  let maxd = 0;
  for (const n of nodes) {
    const d = n.depth || 0; maxd = Math.max(maxd, d);
    if (!byDepth.has(d)) byDepth.set(d, []);
    byDepth.get(d).push(n);
  }
  const cols = maxd + 1;
  const colW = Math.max(165, (w - 110) / cols);
  for (const [d, arr] of byDepth) {
    arr.sort((a, b) => a.order - b.order);
    const rowH = Math.max(60, (h - 60) / Math.max(arr.length, 1));
    arr.forEach((n, i) => { n.x = 64 + d * colW; n.y = 40 + i * rowH + rowH / 2; });
  }
}

function runForce(nodes, links, w, h) {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const L = links.map((l) => ({ s: byKey.get(l.source), t: byKey.get(l.target) })).filter((l) => l.s && l.t);
  nodes.forEach((n, i) => {
    const a = (i / nodes.length) * Math.PI * 2;
    n.x = w / 2 + Math.cos(a) * Math.min(w, h) * 0.3;
    n.y = h / 2 + Math.sin(a) * Math.min(w, h) * 0.3;
    n.vx = 0; n.vy = 0;
  });
  const iters = Math.min(400, 120 + nodes.length * 4);
  for (let it = 0; it < iters; it++) {
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j];
      let dx = a.x - b.x, dy = a.y - b.y; let d2 = dx * dx + dy * dy + 0.01; let d = Math.sqrt(d2);
      const f = 4200 / d2; a.vx += (dx / d) * f; a.vy += (dy / d) * f; b.vx -= (dx / d) * f; b.vy -= (dy / d) * f;
    }
    for (const l of L) {
      let dx = l.t.x - l.s.x, dy = l.t.y - l.s.y; let d = Math.sqrt(dx * dx + dy * dy) + 0.01;
      const f = (d - 110) * 0.04; l.s.vx += (dx / d) * f; l.s.vy += (dy / d) * f; l.t.vx -= (dx / d) * f; l.t.vy -= (dy / d) * f;
    }
    for (const n of nodes) { n.vx += (w / 2 - n.x) * 0.004; n.vy += (h / 2 - n.y) * 0.004; n.vx *= 0.85; n.vy *= 0.85; n.x += n.vx; n.y += n.vy; }
  }
}

function nodeRadius(u) { return Math.max(13, Math.min(30, 13 + Math.sqrt(u.calls) * 2.6 + (u.totalMs ? Math.log10(u.totalMs + 1) * 2 : 0))); }
function unitFill(u) {
  if (u.hasError) return 'fill-err';
  return { lwc: 'fill-lwc', trigger: 'fill-trigger', class: 'fill-class', method: 'fill-method', system: 'fill-system' }[u.kind] || 'fill-class';
}

// ---------------- graph render ----------------
function renderGraph() {
  const svg = $('graphSvg'), body = $('graphBody');
  if (!state.graph) return;
  const w = body.clientWidth || 800, h = body.clientHeight || 400;
  const { nodes, links } = visibleGraph();
  ensureLayout(nodes, links, w, h);
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  svg.innerHTML = '';
  const g = el('g'); g.setAttribute('id', 'gRoot'); svg.appendChild(g);

  const defs = el('defs');
  defs.innerHTML = `<marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="#3a4760"/></marker>`;
  g.appendChild(defs);

  for (const l of links) {
    const p = el('path');
    p.setAttribute('class', 'edge' + (l.err ? ' err' : ''));
    p.setAttribute('data-s', l.source); p.setAttribute('data-t', l.target);
    p.setAttribute('marker-end', 'url(#arr)');
    g.appendChild(p);
  }
  drawEdges(byKey);

  for (const u of nodes) {
    const grp = el('g'); grp.setAttribute('class', 'gnode'); grp.setAttribute('data-key', u.key);
    grp.setAttribute('transform', `translate(${u.x},${u.y})`);
    const r = nodeRadius(u);
    const c = el('circle'); c.setAttribute('r', r); c.setAttribute('class', unitFill(u)); grp.appendChild(c);
    const num = el('text'); num.setAttribute('text-anchor', 'middle'); num.setAttribute('dy', '3.5'); num.setAttribute('class', 'stepnum'); num.textContent = u.order; grp.appendChild(num);
    const t = el('text'); t.setAttribute('text-anchor', 'middle'); t.setAttribute('y', r + 13); t.setAttribute('class', 'glabel'); t.textContent = shorten(u.label, 24); grp.appendChild(t);
    const sub = el('text'); sub.setAttribute('text-anchor', 'middle'); sub.setAttribute('y', r + 24); sub.setAttribute('class', 'glabel sub'); sub.textContent = `${u.methods.size}m · ${u.soql}q · ${u.dml}dml`; grp.appendChild(sub);
    grp.addEventListener('click', (e) => { e.stopPropagation(); selectUnit(u.key); });
    grp.addEventListener('mouseenter', () => { if (state.playing) return; state.hoverUnit = u.key; applyHighlight(); });
    grp.addEventListener('mouseleave', () => { if (state.playing) return; state.hoverUnit = null; applyHighlight(); });
    enableNodeDrag(grp, u, byKey);
    g.appendChild(grp);
  }
  applyGraphTransform();
  if (state.playing || state.playIdx >= 0) applyPlayStyles(); else applyHighlight();
}

function drawEdges(byKey) {
  document.querySelectorAll('#gRoot .edge').forEach((e) => {
    const s = byKey.get(e.getAttribute('data-s')), t = byKey.get(e.getAttribute('data-t'));
    if (!s || !t) return;
    if (state.layout === 'layered' && Math.abs(s.x - t.x) > 2) {
      const mx = (s.x + t.x) / 2;
      e.setAttribute('d', `M${s.x},${s.y} C${mx},${s.y} ${mx},${t.y} ${t.x},${t.y}`);
    } else {
      e.setAttribute('d', `M${s.x},${s.y} L${t.x},${t.y}`);
    }
  });
}

function applyHighlight() {
  const focus = state.hoverUnit || state.selectedUnit;
  const near = new Set();
  if (focus) {
    near.add(focus);
    for (const l of state.graph.links) { if (l.source === focus) near.add(l.target); if (l.target === focus) near.add(l.source); }
  }
  document.querySelectorAll('#gRoot .gnode').forEach((g) => {
    const key = g.getAttribute('data-key');
    const u = state.unitByKey.get(key);
    const on = !focus || near.has(key);
    g.style.opacity = on ? '1' : '0.14';
    g.classList.toggle('sel', key === state.selectedUnit);
    const showLabel = key === state.selectedUnit || key === state.hoverUnit ||
      (focus ? near.has(key) : (u && (u.kind === 'lwc' || u.kind === 'trigger')));
    g.querySelectorAll('.glabel').forEach((t) => (t.style.display = showLabel ? '' : 'none'));
  });
  document.querySelectorAll('#gRoot .edge').forEach((e) => {
    const s = e.getAttribute('data-s'), t = e.getAttribute('data-t');
    const on = !focus || s === focus || t === focus;
    e.style.opacity = on ? '1' : '0.1';
    e.classList.toggle('hot', !!focus && (s === focus || t === focus));
  });
}

function applyGraphTransform() {
  const g = $('gRoot'); if (!g) return;
  const v = state.gView;
  g.setAttribute('transform', `translate(${v.x},${v.y}) scale(${v.k})`);
}
function zoomGraph(f) { state.gView.k = Math.max(0.2, Math.min(4, state.gView.k * f)); applyGraphTransform(); }

function setupGraphPanZoom() {
  const svg = $('graphSvg');
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  svg.addEventListener('mousedown', (e) => {
    if (e.target.closest('.gnode')) return;
    dragging = true; sx = e.clientX; sy = e.clientY; ox = state.gView.x; oy = state.gView.y;
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    state.gView.x = ox + (e.clientX - sx); state.gView.y = oy + (e.clientY - sy); applyGraphTransform();
  });
  window.addEventListener('mouseup', () => { dragging = false; });
  svg.addEventListener('wheel', (e) => { e.preventDefault(); zoomGraph(e.deltaY < 0 ? 1.1 : 1 / 1.1); }, { passive: false });
}

function enableNodeDrag(grp, u, byKey) {
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  grp.addEventListener('mousedown', (e) => { e.stopPropagation(); dragging = true; sx = e.clientX; sy = e.clientY; ox = u.x; oy = u.y; });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    u.x = ox + (e.clientX - sx) / state.gView.k; u.y = oy + (e.clientY - sy) / state.gView.k;
    grp.setAttribute('transform', `translate(${u.x},${u.y})`);
    drawEdges(byKey);
  });
  window.addEventListener('mouseup', () => { dragging = false; });
}

// ---------------- playback (animate steps in order) ----------------
function playSequence() {
  let units = state.graph.nodes.filter((u) => !state.hidePlatform || u.kind !== 'system');
  return units.sort((a, b) => a.order - b.order).map((u) => u.key);
}
function startPlay() {
  if (!state.graph) return;
  if (state.playing) { pausePlay(); return; }
  state.playSeq = playSequence();
  if (!state.playSeq.length) return;
  if (state.playIdx >= state.playSeq.length - 1) state.playIdx = -1;
  state.playing = true;
  $('playBtn').textContent = 'Pause';
  $('playBtn').classList.add('on');
  playTick();
}
function playTick() {
  if (!state.playing) return;
  state.playIdx++;
  if (state.playIdx >= state.playSeq.length) { pausePlay(); state.playIdx = state.playSeq.length - 1; return; }
  selectUnit(state.playSeq[state.playIdx]);
  updatePlayLabel();
  state.playTimer = setTimeout(playTick, state.playSpeed);
}
function pausePlay() {
  state.playing = false;
  clearTimeout(state.playTimer);
  const b = $('playBtn'); if (b) { b.textContent = 'Play'; b.classList.remove('on'); }
}
function resetPlay() {
  pausePlay(); state.playIdx = -1; updatePlayLabel();
  renderGraph(); renderSteps();
}
function updatePlayLabel() {
  const n = state.playSeq.length || (state.graph ? playSequence().length : 0);
  $('playLabel').textContent = (state.playIdx >= 0 ? state.playIdx + 1 : 0) + ' / ' + n;
}
function applyPlayStyles() {
  const curKey = state.playIdx >= 0 ? state.playSeq[state.playIdx] : null;
  const visited = new Set(state.playSeq.slice(0, state.playIdx + 1));
  document.querySelectorAll('#gRoot .gnode').forEach((g) => {
    const key = g.getAttribute('data-key');
    const isCur = key === curKey;
    const isVisited = visited.has(key);
    g.classList.toggle('current', isCur);
    g.classList.toggle('visited', isVisited && !isCur);
    g.classList.toggle('sel', false);
    g.style.opacity = isVisited ? '1' : '0.16';
    g.querySelectorAll('.glabel').forEach((t) => (t.style.display = (isCur || isVisited) ? '' : 'none'));
  });
  document.querySelectorAll('#gRoot .edge').forEach((e) => {
    const s = e.getAttribute('data-s'), t = e.getAttribute('data-t');
    const on = visited.has(s) && visited.has(t);
    e.style.opacity = on ? '1' : '0.07';
    e.classList.toggle('hot', t === curKey && visited.has(s));
  });
  // mirror progress on the steps list
  document.querySelectorAll('#stepsBody .steprow').forEach((r) => {
    r.classList.toggle('cur', r.dataset.key === curKey);
    r.classList.toggle('done', visited.has(r.dataset.key) && r.dataset.key !== curKey);
  });
}

// ---------------- sequence (steps) panel ----------------
function renderSteps() {
  const body = $('stepsBody');
  if (!state.graph) { body.textContent = '—'; return; }
  let units = [...state.graph.nodes];
  if (state.hidePlatform) units = units.filter((u) => u.kind !== 'system');
  units.sort((a, b) => a.order - b.order);
  body.innerHTML = units.map((u, i) =>
    `<div class="steprow${u.key === state.selectedUnit ? ' sel' : ''}${u.hasError ? ' err' : ''}" data-key="${esc(u.key)}">
      <span class="stepn sk-${u.kind}">${i + 1}</span>
      <span class="stepname">${esc(shorten(u.label, 26))}</span>
      <span class="steptime">${fmtMs(u.totalMs)}</span></div>`
  ).join('');
  body.querySelectorAll('.steprow').forEach((r) => {
    r.onclick = () => selectUnit(r.dataset.key);
    r.onmouseenter = () => { if (state.playing) return; state.hoverUnit = r.dataset.key; applyHighlight(); };
    r.onmouseleave = () => { if (state.playing) return; state.hoverUnit = null; applyHighlight(); };
  });
}
function updateStepSel() {
  document.querySelectorAll('#stepsBody .steprow').forEach((r) =>
    r.classList.toggle('sel', r.dataset.key === state.selectedUnit));
}

// ---------------- flow (collapsible indented call tree) ----------------
function isFlowKid(n) {
  return ['method', 'code_unit', 'soql', 'sosl', 'dml', 'callout', 'flow'].includes(n.kind);
}
function toggleFlow(id) {
  state.flowCollapsed.has(id) ? state.flowCollapsed.delete(id) : state.flowCollapsed.add(id);
  renderFlow();
}
function flowTreeNode(node, depth) {
  const kids = node.children.filter(isFlowKid);
  const has = kids.length > 0;
  const exp = !state.flowCollapsed.has(node.id);
  const tw = has ? `<span class="fttw">${exp ? '▾' : '▸'}</span>` : `<span class="fttw leaf">·</span>`;
  const badges = [];
  if (node.soqlCount) badges.push(`<span class="fb soql">${node.soqlCount} SOQL</span>`);
  if (node.dmlCount) badges.push(`<span class="fb dml">${node.dmlCount} DML</span>`);
  if (node.threwHere) badges.push(`<span class="fb err">✖</span>`);
  const d = node.durationMs || 0;
  const dcls = d >= 200 ? 'crit' : d >= 50 ? 'hot' : '';
  const rowCls = 'ftrow' + ((node.threwHere || node.hasError) ? ' err' : '') + (node.id === state.flowSel ? ' sel' : '');
  const row = `<div class="${rowCls}" data-id="${node.id}" style="padding-left:${depth * 16 + 6}px">` +
    `${tw}<span class="ftlabel k-${node.kind}">${esc(shorten(node.label, 110))}</span>` +
    `${badges.join('')}<span class="ftdur ${dcls}">${fmtMs(d)}</span></div>`;
  let inner = '';
  if (has && exp) inner = kids.map((c) => flowTreeNode(c, depth + 1)).join('');
  return row + inner;
}
function renderFlow() {
  const body = $('flowBody');
  body.innerHTML = '';
  if (!state.model) return;
  const entry = state.nodeById.get(state.flowEntry) || state.model.root;
  const roots = (entry === state.model.root) ? entry.children : [entry];
  const wrap = document.createElement('div');
  wrap.className = 'flowtree';
  wrap.style.fontSize = (12.5 * state.fView.k) + 'px';
  wrap.innerHTML = roots.map((n) => flowTreeNode(n, 0)).join('') || '<div class="mini" style="padding:10px">No execution frames.</div>';
  body.appendChild(wrap);
  wrap.querySelectorAll('.ftrow').forEach((row) => {
    const id = Number(row.dataset.id);
    row.onclick = (e) => {
      if (e.target.classList.contains('fttw')) { toggleFlow(id); return; }
      state.flowSel = id;
      const node = state.nodeById.get(id);
      const u = unitInfo(node);
      if (u && u.kind !== 'system') selectUnit(u.key, id);
      else { showRaw(id); renderFlow(); }
    };
  });
  $('flowCrumb').textContent = (entry === state.model.root) ? 'full execution' : shorten(entry.label, 60);
}


// ---------------- selection + detail ----------------
function selectUnit(key, flowNodeId) {
  state.selectedUnit = key;
  const unit = state.unitByKey.get(key);
  if (unit && flowNodeId == null) state.flowEntry = unit.sampleId;
  state.layoutDirty = false;
  renderGraph();
  renderFlow();
  updateStepSel();
  if (unit) showUnitDetail(unit, flowNodeId);
}

function showDetail(node) {
  if (!node) {
    $('detailEmpty').classList.remove('hidden'); $('detailBody').classList.add('hidden');
    ['varsSec', 'srcSec', 'rawSec'].forEach((s) => $(s).classList.add('hidden'));
  }
}

async function showUnitDetail(unit, focusNodeId) {
  $('detailEmpty').classList.add('hidden');
  $('detailBody').classList.remove('hidden');
  $('dName').textContent = unit.label;
  $('dSub').textContent = { lwc: 'LWC / Aura entry → Apex', trigger: 'Apex Trigger', class: 'Apex class', method: 'method', system: 'Standard Salesforce class' }[unit.kind] || 'unit';
  const kv = [];
  const add = (k, v, cls = '') => kv.push(`<div class="k">${k}</div><div class="v ${cls}">${esc(String(v))}</div>`);
  add('Step', '#' + unit.order);
  add('Type', unit.kind);
  add('Depth', unit.depth);
  add('Methods', unit.methods.size);
  add('Calls', unit.calls);
  add('Self time', fmtMs(unit.totalMs), unit.totalMs > 1000 ? 'crit' : unit.totalMs > 200 ? 'warn' : '');
  add('SOQL', unit.soql, unit.soql > 5 ? 'warn' : '');
  add('DML', unit.dml);
  if (unit.callouts) add('Callouts', unit.callouts);
  add('Status', unit.hasError ? 'ERROR' : 'ok', unit.hasError ? 'crit' : 'ok');
  $('dKv').innerHTML = kv.join('');

  const ms = [...unit.methods.values()].sort((a, b) => b.ms - a.ms);
  $('varsSec').classList.toggle('hidden', ms.length === 0);
  $('varsTitle').textContent = `Methods (${ms.length})`;
  $('varsBody').innerHTML = ms.map((m) =>
    `<div class="varrow"><div class="vn">${esc(m.name)}()${m.err ? ' <span style="color:var(--red)">✖</span>' : ''}</div>` +
    `<div class="vv">${fmtMs(m.ms)} · ${m.calls}× · ${m.soql}q · ${m.dml}dml</div></div>`
  ).join('');

  await showSource(unit);
  showRaw(focusNodeId || unit.sampleId);
}

async function showSource(unit) {
  const sec = $('srcSec'), st = $('srcStatus'), code = $('srcCode');
  sec.classList.remove('hidden'); code.innerHTML = '';
  if (unit.kind === 'lwc' && !unit.label) { st.textContent = 'No source mapping.'; return; }
  if (unit.kind === 'system') { st.textContent = 'Standard Salesforce class (platform code) — no local source.'; st.className = 'src-status'; return; }
  const cls = unit.label.split('.')[0];
  st.textContent = 'Looking up source…'; st.className = 'src-status';
  try {
    const r = await fetch(`/api/source?class=${encodeURIComponent(cls)}`).then((x) => x.json());
    if (r.found) {
      const node = state.nodeById.get(unit.sampleId);
      const focusLine = (node && node.line) || 1;
      st.className = 'src-status local'; st.title = r.path;
      st.innerHTML = `✓ local: ${esc(cls)}.cls <button class="sm vsbtn" id="vsBtn">Open in VS Code</button>`;
      code.innerHTML = `<div class="src">${srcWindow(r.source, focusLine)}</div>`;
      const vb = $('vsBtn'); if (vb) vb.onclick = () => openInVscode(r.path, focusLine);
      const hl = code.querySelector('.src .hl'); if (hl) hl.onclick = () => openInVscode(r.path, focusLine);
    } else {
      st.className = 'src-status missing';
      st.innerHTML = `⬇ <b>${esc(cls)}</b> not found locally `;
      const orgOpts = state.orgs.length
        ? `<select id="orgSel" class="sm">${state.orgs.map((o) => `<option>${esc(o.alias || o.username)}</option>`).join('')}</select>`
        : '';
      code.innerHTML = `<div style="margin-top:6px">${orgOpts} <button class="sm" id="pullBtn">Pull ${esc(cls)}</button></div>`;
      const pb = $('pullBtn');
      if (pb) pb.onclick = () => pullClass(cls, pb);
    }
  } catch { st.textContent = 'Source lookup failed (server offline?).'; }
}

function openInVscode(path, line) {
  if (!path) return;
  const p = String(path).replace(/\\/g, '/');
  window.location.href = `vscode://file/${p}:${line || 1}:1`;
}

async function pullClass(cls, btn) {
  btn.disabled = true; btn.textContent = 'Pulling…';
  const targetOrg = $('orgSel') ? $('orgSel').value : undefined;
  try {
    const r = await fetch('/api/retrieve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ classes: [cls], targetOrg }),
    }).then((x) => x.json());
    const ok = r.result && r.result.ok;
    btn.textContent = ok ? 'Pulled ✓' : 'Failed';
    await loadProject();
    if (ok) { const u = state.unitByKey.get(state.selectedUnit); if (u) showSource(u); }
  } catch (e) { btn.textContent = 'Error'; }
}

function showRaw(nodeId) {
  const sec = $('rawSec'), body = $('rawBody');
  const node = state.nodeById.get(nodeId);
  if (!node) { sec.classList.add('hidden'); return; }
  sec.classList.remove('hidden');
  const lines = state.model.rawLines;
  const from = Math.max(0, node.startLine ?? 0), to = Math.min(lines.length - 1, node.endLine ?? from);
  const max = 200; const out = [];
  for (let i = from; i <= to && out.length < max; i++) {
    const exc = /EXCEPTION_THROWN|FATAL_ERROR/.test(lines[i]);
    out.push(`<div class="l ${exc ? 'exc' : ''}">${esc(lines[i])}</div>`);
  }
  body.innerHTML = out.join('') || '<div class="mini">No lines.</div>';
}

function srcWindow(source, focus) {
  const lines = source.split(/\r?\n/);
  const from = Math.max(0, focus - 8), to = Math.min(lines.length, focus + 8);
  const out = [];
  for (let i = from; i < to; i++) out.push(`<div class="${i + 1 === focus ? 'hl' : ''}"><span class="ln">${i + 1}</span>${esc(lines[i])}</div>`);
  return out.join('') || `<div><span class="ln">1</span>${esc(lines[0] || '')}</div>`;
}

// ---------------- search ----------------
function onSearch() {
  const q = $('search').value.trim().toLowerCase();
  document.querySelectorAll('#gRoot .gnode').forEach((g) => {
    const u = state.unitByKey.get(g.getAttribute('data-key')); if (!u) return;
    const hit = !q || u.label.toLowerCase().includes(q) || [...u.methods.keys()].some((m) => m.toLowerCase().includes(q));
    g.style.opacity = hit ? '1' : '0.12';
    g.querySelectorAll('.glabel').forEach((t) => { if (q && hit) t.style.display = ''; });
  });
}

// ---------------- call tree (secondary tab) ----------------
function renderTree() {
  const wrap = $('treeWrap');
  if (!wrap) return;
  if (!state.model) { wrap.innerHTML = ''; return; }
  wrap.innerHTML = state.model.root.children.map((c) => treeNode(c)).join('');
  wrap.querySelectorAll('.trow').forEach((row) => {
    const id = Number(row.dataset.id);
    row.onclick = (e) => {
      if (e.target.classList.contains('twisty')) { toggleTree(id); return; }
      const node = state.nodeById.get(id); const u = unitInfo(node);
      if (u) selectUnit(u.key, id); else showRaw(id);
    };
  });
}
function treeNode(node) {
  const has = node.children.length > 0;
  const exp = !state.collapsed.has(node.id);
  const dur = node.durationMs; const dc = dur >= 1000 ? 'crit' : dur >= 200 ? 'hot' : '';
  const badges = [];
  if (node.soqlCount) badges.push(`<span class="tbadge soql">${node.soqlCount} SOQL</span>`);
  if (node.dmlCount) badges.push(`<span class="tbadge dml">${node.dmlCount} DML</span>`);
  if (node.threwHere) badges.push(`<span class="tbadge err">✖</span>`);
  const tw = has ? `<span class="twisty">${exp ? '▾' : '▸'}</span>` : `<span class="twisty leaf">·</span>`;
  const row = `<div class="trow ${node.threwHere || node.hasError ? 'err' : ''}" data-id="${node.id}">${tw}<span>${esc(shorten(node.label, 70))}</span>${badges.join('')}<span class="tdur ${dc}">${fmtMs(dur)}</span></div>`;
  let kids = '';
  if (has && exp) kids = `<div class="tchildren">${node.children.map(treeNode).join('')}</div>`;
  return `<div class="tnode">${row}${kids}</div>`;
}
function toggleTree(id) { state.collapsed.has(id) ? state.collapsed.delete(id) : state.collapsed.add(id); renderTree(); }

// ---------------- utils ----------------
function fmtMs(ms) { if (ms == null) return ''; if (ms >= 1000) return (ms / 1000).toFixed(2) + 's'; if (ms >= 1) return ms.toFixed(1) + 'ms'; return ms.toFixed(2) + 'ms'; }
function shorten(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
window.addEventListener('resize', () => { if (state.graph) { state.layoutDirty = true; renderGraph(); } });

// Surface any uncaught error in the meta strip instead of failing silently.
window.addEventListener('error', (e) => {
  const ln = document.getElementById('logName');
  if (ln) { ln.textContent = 'Error: ' + (e.message || 'see console'); ln.style.color = 'var(--red)'; }
});
window.addEventListener('unhandledrejection', (e) => {
  const ln = document.getElementById('logName');
  if (ln) { ln.textContent = 'Error: ' + ((e.reason && e.reason.message) || e.reason || 'request failed'); ln.style.color = 'var(--red)'; }
});

// Robust file loading: immediate feedback, re-select same file, surfaced errors.
(function () {
  const fi = document.getElementById('fileInput');
  if (!fi) return;
  fi.onchange = (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const ln = document.getElementById('logName');
    if (ln) { ln.textContent = 'Loading ' + f.name + ' …'; ln.style.color = ''; }
    const reader = new FileReader();
    reader.onload = () => {
      Promise.resolve()
        .then(() => parse(reader.result, f.name))
        .catch((err) => { if (ln) { ln.textContent = 'Error: ' + (err && err.message || err); ln.style.color = 'var(--red)'; } });
    };
    reader.onerror = () => { if (ln) { ln.textContent = 'Could not read file'; ln.style.color = 'var(--red)'; } };
    reader.readAsText(f);
    e.target.value = '';
  };
})();

// ---------------- diagnostics: console + in-memory log buffer ----------------
window.LL_DEBUG = true;
window.LLLOG = [];
function lllog(...a) {
  const line = '[LogLens] ' + a.map((x) => (x && typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');
  window.LLLOG.push(new Date().toISOString().slice(11, 23) + ' ' + line);
  if (window.LL_DEBUG) console.log('[LogLens]', ...a);
}
// Re-bind file loading with full step-by-step logging (supersedes earlier handler).
(function () {
  const fi = document.getElementById('fileInput');
  if (!fi) return;
  fi.onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const ln = document.getElementById('logName');
    lllog('file selected:', f.name, f.size + ' bytes');
    if (ln) { ln.textContent = 'Loading ' + f.name + ' …'; ln.style.color = ''; }
    try {
      const text = await f.text();
      lllog('read complete:', text.length + ' chars');
      const t0 = performance.now();
      await parse(text, f.name);
      lllog('render done in ' + Math.round(performance.now() - t0) + 'ms',
        '| units=' + (state.graph ? state.graph.nodes.length : 0),
        'nodes=' + (state.model ? state.model.nodes.length : 0),
        'soql=' + (state.model ? state.model.metrics.soqlCount : 0),
        'dml=' + (state.model ? state.model.metrics.dmlCount : 0),
        'exceptions=' + (state.model ? state.model.metrics.exceptionCount : 0));
    } catch (err) {
      lllog('LOAD FAILED:', (err && err.stack) || err);
      if (ln) { ln.textContent = 'Error: ' + ((err && err.message) || err); ln.style.color = 'var(--red)'; }
    }
    e.target.value = '';
  };
  lllog('UI ready — to copy all logs run:  copy(LLLOG.join("\\n"))   |  server log: GET /api/logtail');
})();

// Make the whole empty graph area a click target to open the file picker.
(function () {
  const dz = document.getElementById('dropzone');
  const ge = document.getElementById('graphEmpty');
  const fi = document.getElementById('fileInput');
  const open = () => fi && fi.click();
  if (dz) { dz.style.cursor = 'pointer'; dz.onclick = open; }
  if (ge) { ge.style.cursor = 'pointer'; ge.onclick = open; }
  lllog('click-to-open wired on drop area');
})();

// ---------------- resizable panes ----------------
(function () {
  // vertical split: graph (top) vs flow (bottom)
  const gh = document.getElementById('gfSplit');
  const graphPane = document.querySelector('#view-graph .pane.graph');
  const flowPane = document.querySelector('#view-graph .pane.flow');
  if (gh && graphPane && flowPane) {
    let dragging = false;
    gh.addEventListener('mousedown', (e) => { dragging = true; gh.classList.add('drag'); e.preventDefault(); });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const c = document.getElementById('view-graph').getBoundingClientRect();
      let w = Math.max(260, Math.min(c.width - 260, e.clientX - c.left));
      graphPane.style.flex = '0 0 ' + w + 'px';
      flowPane.style.flex = '1 1 auto';
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false; gh.classList.remove('drag');
      state.layoutDirty = true; if (state.graph) renderGraph(); renderFlow();
    });
  }
  // horizontal split: sidebar vs right
  const vh = document.getElementById('sbSplit');
  const sb = document.getElementById('sidebar');
  if (vh && sb) {
    let dragging = false;
    vh.addEventListener('mousedown', (e) => { dragging = true; vh.classList.add('drag'); e.preventDefault(); });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      sb.style.width = Math.max(200, Math.min(620, e.clientX)) + 'px';
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false; vh.classList.remove('drag');
      state.layoutDirty = true; if (state.graph) renderGraph();
    });
  }
})();
