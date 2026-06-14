# Migrating LogLens to a VS Code extension (v2 plan)

The v1 architecture was chosen so this migration is mechanical, not a rewrite.

## What ports unchanged

- `src/parser/logParser.js` and `src/parser/eventTypes.js` — pure functions, no I/O.
  Import directly into the extension. **Zero changes.**
- The execution-model shape consumed by `public/app.js` — reuse the same renderer
  inside a webview.

## What changes

| v1 (local web app)                | v2 (VS Code extension)                                  |
|-----------------------------------|--------------------------------------------------------|
| `src/server/server.js` HTTP API   | `vscode.Webview.postMessage` / `onDidReceiveMessage`   |
| `public/index.html` served static | `webview.html` set via `webview.asWebviewUri`          |
| `fetch('/api/parse')`             | `vscode.postMessage({type:'parse', text})`             |
| `fetch('/api/source')`            | `vscode.workspace.openTextDocument` + reveal in editor |
| `sfProject.execFile('sf', …)`     | Salesforce Extension Pack APIs, or `vscode.tasks`      |
| `--project` flag                  | `vscode.workspace.workspaceFolders`                    |

## Concrete steps

1. `yo code` → TypeScript extension scaffold.
2. Copy `src/parser/` in as-is. Copy `public/` as the webview assets; replace the
   four `fetch()` calls in `app.js` with `acquireVsCodeApi().postMessage` and a
   `window.addEventListener('message', …)` handler.
3. Register commands:
   - `loglens.openLog` — pick a `.log`, run `parseApexLog`, post the model to the webview.
   - `loglens.analyzeActiveLog` — parse the file open in the active editor.
   - Context-menu entry on `.log` files in the Explorer.
4. Source navigation: on node click, instead of returning file text, call
   `vscode.window.showTextDocument(uri, { selection: lineRange })` to jump to the
   exact method line in the user's editor — better UX than the v1 inline preview.
5. Retrieval: prefer the official Salesforce Extension Pack command
   `sf.retrieve.source.path` via `vscode.commands.executeCommand`, falling back to a
   `vscode.tasks` shell task running `sf project retrieve start` (the logic already
   in `sfProject.retrieveComponents`).
6. Optional: register a `CodeLens`/decoration provider to annotate `.cls` files with
   "slowest method" / "SOQL-in-loop" markers sourced from the parsed model.

## Performance note for large logs

v1 parses synchronously. For v2, move `parseApexLog` into a worker
(`worker_threads`) so the extension host stays responsive on multi-hundred-MB logs,
and stream lines into the existing line-by-line loop (it already holds only the open
frame stack, so memory stays bounded except for the retained tree).
