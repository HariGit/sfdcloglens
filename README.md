# Apex LogLens

Local-first tooling to **parse and visualize Salesforce Apex debug logs** —
interactive execution graph, collapsible flow tree, and an outbound-callout
inspector — so developers can see *where things went wrong* instead of reading
raw logs.

## Contents
- [`loglens/`](loglens) — the standalone web app (zero-dependency Node server + browser UI).
  - `node src/server/server.js --project <sfdx-project>` then open http://localhost:4477
- [`loglens-vscode/`](loglens-vscode) — the same tool packaged as a **VS Code extension**
  (reuses the parser + UI). See [`loglens-vscode/README.md`](loglens-vscode/README.md)
  and [`loglens-vscode/PUBLISHING.md`](loglens-vscode/PUBLISHING.md).

## Features
- Execution graph (LWC → class → method) with step ordering
- Collapsible execution-flow call tree with timings, SOQL/DML counts, exceptions
- Callouts tab: request, response, status code
- Click a node to open the Apex class at the exact line
- Salesforce platform/system classes excluded; ANSI-colored `sf` logs auto-cleaned

## License
MIT
