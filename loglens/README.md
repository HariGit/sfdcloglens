# Apex LogLens

Local-first tool that parses Salesforce **Apex debug logs** and turns them into an
interactive visual execution view, so you can see *where things went wrong* instead
of scrolling raw logs.

This is **v1**: log parser → execution model → interactive call tree + metrics
dashboard + exception highlighting, with Salesforce DX awareness (reads your local
`force-app` classes and can pull missing ones on demand via the `sf` CLI).

## Quick start

```bash
cd loglens

# Option A — drag & drop in the browser
node src/server/server.js --project /path/to/your/sfdx-project
# open http://localhost:4477  and drop a .log file

# Option B — summarize a log in the terminal, then open the UI
node src/cli.js samples/sample.log

# Option C — just the parser, JSON out
node src/cli.js parse samples/sample.log
```

Run the bundled sample to see it working immediately:

```bash
node src/cli.js samples/sample.log
```

The `--project` flag points LogLens at your SFDX project root (the folder containing
`sfdx-project.json`). It auto-detects by walking up from the current directory, so
running it from inside your project usually needs no flag.

## What it shows

- **Call tree** — collapsible hierarchy of code units, methods, SOQL, DML, callouts
  and flows, with per-node duration. Frames containing an exception are highlighted
  in red and the error propagates up the tree so you can trace the failure path.
- **Metrics dashboard** — total time, SOQL / DML counts, rows, methods, exceptions.
- **Governor limits** — CPU, SOQL, query rows, DML, heap usage with bars (red ≥90%).
- **Slowest methods** — ranked by self (exclusive) time; click to jump to the node.
- **Loop hotspots** — repeated SOQL/DML/method calls under one frame (e.g. SOQL in a
  loop) are flagged automatically.
- **Search & filter** — by method, class, query text, event type, min duration, or
  errors-only.
- **Node detail** — raw log lines for the selected frame, plus the linked Salesforce
  source (pulled from your local `force-app`). Missing classes can be retrieved on
  demand from a connected org.
- **Keyboard nav** — ↑/↓ to move, →/← to expand/collapse.

## How it works

```
.log file
  └─ src/parser/logParser.js   line-by-line parse → execution tree + metrics
        uses src/parser/eventTypes.js  (Apex event vocabulary)
  └─ src/sf/sfProject.js       SFDX detection, class index, on-demand `sf retrieve`
  └─ src/server/server.js      zero-dependency local API + static UI host
  └─ public/                   dark-mode interactive UI (no build step, no deps)
```

Supported events include `CODE_UNIT_STARTED/FINISHED`, `METHOD_ENTRY/EXIT`,
`SOQL_/SOSL_EXECUTE_BEGIN/END`, `DML_BEGIN/END`, `CALLOUT_REQUEST/RESPONSE`,
`FLOW_*`, `USER_DEBUG`, `EXCEPTION_THROWN`, `FATAL_ERROR`, `LIMIT_USAGE*`,
`HEAP_ALLOCATE`, constructors and system methods. Unknown events are retained on
their frame rather than dropped, so coverage is easy to extend in `eventTypes.js`.

## Pulling missing components

When a class referenced in the log isn't in your local project, the **Components**
panel lists it and offers a **Pull missing classes** button. It runs:

```bash
sf project retrieve start --metadata ApexClass:<Name> --target-org <org>
```

This requires the [Salesforce CLI](https://developer.salesforce.com/tools/salesforcecli)
(`sf`) on your PATH and an authenticated org (`sf org login web`). The top bar shows
whether the CLI and a project were detected.

## Tests

```bash
node test/parser.test.js
```

## Roadmap → VS Code extension

The code is deliberately layered so v2 can become a VS Code extension with minimal
change. See `VSCODE_EXTENSION.md`. In short: the parser and model are pure and
portable as-is; the server's HTTP endpoints map 1:1 to a webview message protocol,
and `sfProject.js` is the only module touching the shell (swap `execFile` for the
VS Code Salesforce extension APIs).

Planned v2 additions: sequence-diagram and horizontal-timeline views, multi-log
comparison mode, and streaming parse for very large (>100 MB) logs.
