/**
 * analyzeSql.ts
 *
 * VS Code command that runs the SQL Transform Agent Python pipeline
 * against the active .sql file and opens the resulting .xlsx.
 *
 * Drop this file into your existing extension at:
 *   src/commands/analyzeSql.ts
 *
 * Register it from your extension's activate() function:
 *   import { registerAnalyzeSqlCommand } from './commands/analyzeSql';
 *   registerAnalyzeSqlCommand(context);
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { spawn, ChildProcess } from 'child_process';

const SERVER_URL = 'http://127.0.0.1:8080';
const COMMAND_ID = 'sqlTransformAgent.analyzeSql';
const COMMAND_ID_SKIP_LLM = 'sqlTransformAgent.analyzeSqlLineageOnly';
const CHANNEL_NAME = 'SQL Transform Agent';

let outputChannel: vscode.OutputChannel | undefined;

function getChannel(): vscode.OutputChannel {
    if (!outputChannel) {
        outputChannel = vscode.window.createOutputChannel(CHANNEL_NAME);
    }
    return outputChannel;
}

/** Resolve Python executable: user setting first, then "python" from PATH. */
function resolvePython(): string {
    const cfg = vscode.workspace.getConfiguration('sqlTransformAgent');
    const configured = cfg.get<string>('pythonPath');
    if (configured && configured.trim().length > 0) {
        return configured;
    }
    return 'python';
}

/** Resolve bundled parser/main.py inside the extension's resources folder. */
function resolveParserScript(context: vscode.ExtensionContext): string {
    const bundled = path.join(context.extensionPath, 'resources', 'parser', 'main.py');
    if (!fs.existsSync(bundled)) {
        throw new Error(
            `SQL Transform Agent: parser/main.py not found at ${bundled}. ` +
            `Make sure the 'resources/parser' folder is bundled with the extension.`
        );
    }
    return bundled;
}

/** Build the output .xlsx path next to the source .sql file. */
function buildOutputPath(sqlPath: string, skipLlm: boolean): string {
    const dir = path.dirname(sqlPath);
    const base = path.basename(sqlPath, path.extname(sqlPath));
    const suffix = skipLlm ? '_lineage' : '_rules';
    return path.join(dir, `${base}${suffix}.xlsx`);
}

/** Run the Python CLI with cancellable progress; resolves with the output path. */
async function runPipeline(
    context: vscode.ExtensionContext,
    sqlPath: string,
    skipLlm: boolean,
): Promise<string> {
    const python = resolvePython();
    const script = resolveParserScript(context);
    const outputPath = buildOutputPath(sqlPath, skipLlm);

    const args = [script, sqlPath, '--out', outputPath];
    if (skipLlm) {
        args.push('--skip-llm');
    } else {
        args.push('--server', SERVER_URL);
    }

    const channel = getChannel();
    channel.show(true);
    channel.appendLine('─'.repeat(60));
    channel.appendLine(`> ${python} ${args.join(' ')}`);
    channel.appendLine('─'.repeat(60));

    return vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: skipLlm
                ? 'Analyzing SQL (lineage only)'
                : 'Analyzing SQL → Transformation Rules',
            cancellable: true,
        },
        (progress, token) => new Promise<string>((resolve, reject) => {
            let proc: ChildProcess;
            try {
                proc = spawn(python, args, {
                    cwd: path.dirname(script),
                    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
                });
            } catch (err) {
                reject(new Error(`Failed to spawn Python: ${err}`));
                return;
            }

            let lastStderr = '';
            let columnsTotal = 0;
            let columnsDone = 0;

            token.onCancellationRequested(() => {
                channel.appendLine('[cancelled by user]');
                if (process.platform === 'win32') {
                    // kill the whole tree on Windows; spawn doesn't on its own
                    spawn('taskkill', ['/pid', String(proc.pid), '/f', '/t']);
                } else {
                    proc.kill('SIGTERM');
                }
            });

            proc.stdout?.on('data', (chunk: Buffer) => {
                const text = chunk.toString();
                channel.append(text);
                // Parse progress hints: "Enriching N records ..." and "[i/N]"
                const totalMatch = text.match(/Enriching\s+(\d+)\s+records/);
                if (totalMatch) {
                    columnsTotal = parseInt(totalMatch[1], 10);
                    progress.report({ message: `0 / ${columnsTotal} columns` });
                }
                const stepMatch = text.match(/\[(\d+)\/(\d+)\]/);
                if (stepMatch) {
                    columnsDone = parseInt(stepMatch[1], 10);
                    const total = parseInt(stepMatch[2], 10);
                    const increment = (1 / total) * 100;
                    progress.report({
                        increment,
                        message: `${columnsDone} / ${total} columns`,
                    });
                }
            });

            proc.stderr?.on('data', (chunk: Buffer) => {
                const text = chunk.toString();
                channel.append(text);
                lastStderr += text;
                if (lastStderr.length > 4000) {
                    lastStderr = lastStderr.slice(-4000);
                }
            });

            proc.on('error', (err) => {
                reject(new Error(
                    `Could not start Python ('${python}'). ` +
                    `Check the sqlTransformAgent.pythonPath setting. Details: ${err.message}`
                ));
            });

            proc.on('close', (code) => {
                if (token.isCancellationRequested) {
                    reject(new Error('Cancelled'));
                    return;
                }
                if (code === 0) {
                    resolve(outputPath);
                } else {
                    // Common cases: missing sqlglot/openpyxl, server down
                    let hint = '';
                    if (/ModuleNotFoundError.*sqlglot/.test(lastStderr)) {
                        hint = ' Install dependencies: pip install sqlglot openpyxl';
                    } else if (/ConnectionRefusedError|URLError/.test(lastStderr)) {
                        hint = ` Is the Qwen server running at ${SERVER_URL}?`;
                    }
                    reject(new Error(
                        `SQL Transform Agent failed (exit code ${code}).${hint} ` +
                        `See the "${CHANNEL_NAME}" output panel for details.`
                    ));
                }
            });
        })
    );
}

/** Shared entry point for both command variants. */
async function analyze(
    context: vscode.ExtensionContext,
    uri: vscode.Uri | undefined,
    skipLlm: boolean,
): Promise<void> {
    // Prefer the explicit URI (right-click), fall back to active editor.
    let sqlPath: string | undefined;
    if (uri?.fsPath) {
        sqlPath = uri.fsPath;
    } else if (vscode.window.activeTextEditor) {
        sqlPath = vscode.window.activeTextEditor.document.uri.fsPath;
    }

    if (!sqlPath) {
        vscode.window.showWarningMessage('Open a .sql file first, or right-click one in the Explorer.');
        return;
    }
    if (!sqlPath.toLowerCase().endsWith('.sql')) {
        vscode.window.showWarningMessage(`Not a .sql file: ${path.basename(sqlPath)}`);
        return;
    }

    try {
        const outputPath = await runPipeline(context, sqlPath, skipLlm);
        const open = 'Open Excel';
        const reveal = 'Reveal in Explorer';
        const picked = await vscode.window.showInformationMessage(
            `Transformation rules written: ${path.basename(outputPath)}`,
            open, reveal,
        );
        if (picked === open) {
            await vscode.env.openExternal(vscode.Uri.file(outputPath));
        } else if (picked === reveal) {
            await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(outputPath));
        }
    } catch (err: any) {
        if (err?.message === 'Cancelled') {
            return;
        }
        vscode.window.showErrorMessage(err?.message ?? String(err));
    }
}

/** Public API: call this once from your extension's activate(). */
export function registerAnalyzeSqlCommand(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand(
            COMMAND_ID,
            (uri?: vscode.Uri) => analyze(context, uri, /*skipLlm*/ false),
        ),
        vscode.commands.registerCommand(
            COMMAND_ID_SKIP_LLM,
            (uri?: vscode.Uri) => analyze(context, uri, /*skipLlm*/ true),
        ),
    );
}
