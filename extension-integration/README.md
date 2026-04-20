# Integrating SQL Transform Agent into an Existing VS Code Extension

This folder contains the drop-in pieces to add an "Analyze SQL → Transformation
Rules" command to a VS Code extension you already maintain.

## What gets added

- **One TypeScript file** — `src/commands/analyzeSql.ts` (the command handler)
- **Four JSON blocks** — merged into your existing `package.json`
- **One folder of Python code** — `resources/parser/` bundled with the .vsix

The extension does not re-implement SQL parsing. It spawns the existing
`parser/main.py` as a child process and surfaces progress + output in VS Code.

## Step 1 — Copy the TypeScript file

Copy `src/commands/analyzeSql.ts` into your extension at exactly that path.
No other source files need to change besides your existing `extension.ts`.

## Step 2 — Register the command from activate()

In your existing `src/extension.ts`, add one import and one call inside the
`activate` function:

```ts
import { registerAnalyzeSqlCommand } from './commands/analyzeSql';

export function activate(context: vscode.ExtensionContext) {
    // ... your existing registrations ...

    registerAnalyzeSqlCommand(context);
}
```

That's the only change to `extension.ts`.

## Step 3 — Merge package.json blocks

Open `package.json.patch` in this folder. It shows four sections:

1. **`contributes.commands`** — two new commands (full run, lineage-only)
2. **`contributes.menus`** — right-click entries for `.sql` files in three
   places (Explorer, editor, editor tab)
3. **`contributes.configuration`** — one setting: `sqlTransformAgent.pythonPath`
4. **`activationEvents`** — load the extension when either command is invoked
   or when a SQL file is opened

**Do not replace your entire `package.json`**. Merge each block into the
corresponding key of your existing manifest. If you already have commands,
menus, or configuration properties, append to those arrays/objects rather
than overwriting.

## Step 4 — Bundle the Python parser

Copy the entire `parser/` folder (from the `sql-transform-agent.zip` you
already have) into your extension at:

```
<your-extension-root>/resources/parser/
```

Resulting layout:

```
your-extension/
├── src/
│   ├── extension.ts                (updated in Step 2)
│   └── commands/
│       └── analyzeSql.ts           (copied in Step 1)
├── resources/
│   └── parser/
│       ├── main.py
│       ├── plsql_splitter.py
│       ├── lineage.py
│       ├── llm_enricher.py
│       └── excel_writer.py
├── package.json                    (merged in Step 3)
└── ...
```

### If your build is esbuild or webpack

Static asset folders like `resources/` are **not** bundled by default. Two
options:

**Option A — exclude `resources/` from bundling, let vsce copy it.**
Most setups already ship `resources/` verbatim. Confirm by adding to your
`.vscodeignore`:

```
# Do NOT ignore resources
!resources/**
```

**Option B — explicit copy step in your build script.**
If you have a `build` script in `package.json`, add a copy step:

```json
"scripts": {
  "build": "esbuild src/extension.ts --bundle --outfile=out/extension.js --external:vscode --platform=node && cp -r resources out/"
}
```

(On Windows, replace `cp -r resources out/` with `xcopy /E /I /Y resources out\\resources`.)

## Step 5 — Add runtime checks to your extension README

Users still need the Python dependencies installed in whichever Python the
extension calls. Add to your extension's user-facing README:

> **Requirements**
> - Python 3.10+
> - `pip install sqlglot openpyxl`
> - A running llama-cpp-python server at `http://127.0.0.1:8080` (for the
>   full LLM enrichment; not needed for "Lineage Only" mode)
>
> **Setting**: `sqlTransformAgent.pythonPath` — leave blank to use `python`
> from PATH, or point at a venv (`C:\\path\\to\\.venv\\Scripts\\python.exe`).

## Step 6 — Build and test

```
npm install
npm run compile      # or 'npm run build' depending on your setup
```

Press **F5** in VS Code to launch the Extension Development Host. In the new
window:

1. Open a `.sql` file
2. `Ctrl+Shift+P` → "SQL: Analyze → Transformation Rules (Excel)"
3. Or right-click the file in Explorer → same menu

You should see:
- A cancellable progress notification
- Live output in the "SQL Transform Agent" output channel
- On success, a notification with "Open Excel" / "Reveal in Explorer" buttons

## What the command does, concretely

1. Resolves Python (setting first, then `python` from PATH)
2. Resolves `<extension>/resources/parser/main.py`
3. Spawns: `python resources/parser/main.py <your_file.sql> --server http://127.0.0.1:8080 --out <same_dir>/<name>_rules.xlsx`
4. Pipes stdout to the output channel AND parses `[i/N]` lines for progress
5. On exit code 0, offers to open the .xlsx
6. On non-zero exit, shows an error with a hint specific to common failures
   (missing sqlglot, server unreachable)

## Common errors users will hit and what the extension tells them

| Symptom | Extension response |
|---|---|
| `python` not on PATH and no setting | "Could not start Python. Check the sqlTransformAgent.pythonPath setting." |
| `ModuleNotFoundError: sqlglot` | "… Install dependencies: pip install sqlglot openpyxl" |
| Qwen server down | "… Is the Qwen server running at http://127.0.0.1:8080?" |
| User clicks Cancel | Child process killed (taskkill /f /t on Windows), no error dialog |
| Non-.sql file | "Not a .sql file: <name>" warning, no command run |

## Not included, by design

- **No LSP / language server** — this is a one-shot command, not continuous analysis
- **No web view** — the Excel IS the deliverable; a web preview would duplicate effort
- **No telemetry** — nothing sent anywhere; runs entirely local
- **No auto-install of Python deps** — too fragile behind BBH Nexus; failure is explicit
