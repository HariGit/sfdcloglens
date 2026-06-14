// Pure graph-model builder (no DOM). Shared by the browser UI and Node tests.
// Transforms a parsed execution tree into:
//   - a class/component-level call graph (nodes + weighted edges)
//   - each unit tagged with execution order (first-seen) and depth (call level)
//   - entry points (LWC/Aura actions, triggers)
// Exposed as window.LogLensGraph in the browser and module.exports in Node.
(function (root) {
  const STD = new Set([
    'system', 'schema', 'database', 'apexpages', 'test', 'messaging', 'approval',
    'auth', 'cache', 'eventbus', 'flow', 'quickaction', 'reports', 'connectapi',
    'json', 'encodingutil', 'crypto', 'blob', 'userinfo', 'limits', 'http',
    'httprequest', 'httpresponse', 'math', 'url', 'address', 'pattern', 'matcher',
    'datetime', 'date', 'time', 'decimal', 'pagereference', 'restcontext',
    'restrequest', 'restresponse',
  ]);
  function isStandard(name) {
    if (!name) return false;
    return STD.has(String(name).split('.')[0].toLowerCase());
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
        u = {
          key: info.key, label: info.cls || info.key, kind: info.kind,
          order: ++seq, depth: udepth,
          calls: 0, totalMs: 0, soql: 0, dml: 0, callouts: 0, hasError: false,
          methods: new Map(), sampleId,
        };
        nodes.set(info.key, u);
      } else {
        u.depth = Math.min(u.depth, udepth);
      }
      if (info.kind === 'lwc' || info.kind === 'trigger') u.kind = info.kind;
      return u;
    };

    (function walk(node, parentUnit, udepth) {
      const info = unitInfo(node);
      let unit = parentUnit;
      let childDepth = udepth;
      if (info) {
        unit = getUnit(info, node.id, udepth);
        childDepth = udepth + 1;
        unit.totalMs += node.selfMs || 0;
        if (node.threwHere || node.hasError) unit.hasError = true;
        if (info.entry && !entries.includes(node.id)) entries.push(node.id);
        const mName = info.method || node.methodName;
        if (mName) {
          const mm = unit.methods.get(mName) ||
            { name: mName, calls: 0, ms: 0, id: node.id, soql: 0, dml: 0, err: false };
          mm.calls++; mm.ms += node.durationMs || 0;
          mm.soql += node.soqlCount || 0; mm.dml += node.dmlCount || 0;
          if (node.threwHere) mm.err = true;
          unit.methods.set(mName, mm);
        }
        if (parentUnit && parentUnit.key !== unit.key) {
          const lk = parentUnit.key + '→' + unit.key;
          const l = links.get(lk) ||
            { source: parentUnit.key, target: unit.key, weight: 0, ms: 0, err: false };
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

  const api = { unitInfo, buildGraph, isStandard };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.LogLensGraph = api;
})(typeof window !== 'undefined' ? window : globalThis);
