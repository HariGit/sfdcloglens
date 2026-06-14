// Apex LogLens — VS Code extension host.
// Reuses the pure log parser (src/parser/logParser.cjs) and hosts the same
// webview UI (media/). The UI talks to the host via postMessage instead of HTTP.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { parseApexLog } = require('./src/parser/logParser.cjs');

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('apexLogLens.open', async (uri) => {
      let fileUri = uri && uri.fsPath ? uri : null;
      if (!fileUri) {
        const ed = vscode.window.activeTextEditor;
        if (ed && ed.document.fileName.toLowerCase().endsWith('.log')) fileUri = ed.document.uri;
      }
      openPanel(context, fileUri);
    })
  );
}

function openPanel(context, fileUri) {
  const panel = vscode.window.createWebviewPanel(
    'apexLogLens', 'Apex LogLens', vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    }
  );
  panel.webview.html = getHtml(panel.webview, context);

  panel.webview.onDidReceiveMessage(async (msg) => {
    try {
      if (msg.type === 'ready') {
        const ws = (vscode.workspace.workspaceFolders || [])[0];
        panel.webview.postMessage({ type: 'project', workspace: ws ? path.basename(ws.uri.fsPath) : 'no workspace' });
        if (fileUri) sendModel(panel, fileUri.fsPath, fs.readFileSync(fileUri.fsPath, 'utf8'));
      } else if (msg.type === 'parseText') {
        sendModelFromText(panel, msg.name || 'log', msg.text || '');
      } else if (msg.type === 'pickLog') {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false, filters: { 'Apex debug logs': ['log', 'txt'] },
        });
        if (picked && picked[0]) sendModel(panel, picked[0].fsPath, fs.readFileSync(picked[0].fsPath, 'utf8'));
      } else if (msg.type === 'getSource') {
        const hit = await findClassFile(msg.cls);
        if (hit) panel.webview.postMessage({ type: 'source', reqId: msg.reqId, found: true, className: msg.cls, path: hit, source: fs.readFileSync(hit, 'utf8') });
        else panel.webview.postMessage({ type: 'source', reqId: msg.reqId, found: false, className: msg.cls });
      } else if (msg.type === 'openSource') {
        const target = msg.path || (await findClassFile(msg.cls));
        if (!target) { vscode.window.showWarningMessage('Apex LogLens: class not found in workspace: ' + (msg.cls || '')); return; }
        const doc = await vscode.workspace.openTextDocument(target);
        const editor = await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.One });
        const line = Math.max(0, (msg.line || 1) - 1);
        const pos = new vscode.Position(line, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      } else if (msg.type === 'pull') {
        const cls = (msg.cls || '').split('.')[0];
        if (!cls) return;
        const term = vscode.window.createTerminal('Apex LogLens — retrieve');
        term.show(true);
        term.sendText('sf project retrieve start --metadata ApexClass:' + cls);
      }
    } catch (e) {
      vscode.window.showErrorMessage('Apex LogLens: ' + e.message);
    }
  });
}

function sendModel(panel, fsPath, text) {
  sendModelFromText(panel, path.basename(fsPath), text);
}
function sendModelFromText(panel, name, text) {
  let model;
  try { model = parseApexLog(text); }
  catch (e) { panel.webview.postMessage({ type: 'error', message: e.message }); return; }
  panel.webview.postMessage({
    type: 'model', name,
    model: {
      header: model.header, issues: model.issues, metrics: model.metrics,
      root: model.root, rawLines: model.rawLines,
    },
    classStatus: { local: [], missing: [] },
  });
}

async function findClassFile(cls) {
  if (!cls) return null;
  const top = String(cls).split('.')[0];
  const found = await vscode.workspace.findFiles('**/' + top + '.cls', '**/node_modules/**', 1);
  return found.length ? found[0].fsPath : null;
}

function getHtml(webview, context) {
  const mediaUri = (f) => webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', f));
  const tpl = fs.readFileSync(path.join(context.extensionPath, 'media', 'index.html'), 'utf8');
  const csp = "default-src 'none'; img-src " + webview.cspSource + " data:; " +
    "style-src " + webview.cspSource + " 'unsafe-inline'; " +
    "script-src " + webview.cspSource + ";";
  return tpl
    .replace(/{{CSP}}/g, csp)
    .replace(/{{STYLES}}/g, mediaUri('styles.css'))
    .replace(/{{APP}}/g, mediaUri('app.js'));
}

function deactivate() {}
module.exports = { activate, deactivate };
