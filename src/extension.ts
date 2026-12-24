import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";

let client: LanguageClient | undefined;
let fileWatcher: vscode.FileSystemWatcher | undefined;
let outputChannel: vscode.OutputChannel | undefined;
let lifecycleChain: Promise<void> = Promise.resolve();

function enqueueLifecycle(fn: () => Promise<void>): Promise<void> {
  const next = lifecycleChain.then(fn, fn);
  lifecycleChain = next.catch(() => {});
  return next;
}

function candidateCompilerRoots(): string[] {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const normalized = path.resolve(dir);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      roots.push(normalized);
    }
  };

  // Priority order: direct `tess` repo root, umbrella repo (`<workspace>/tess`), sibling repo (`<workspace>/../tess`).
  for (const folder of folders) {
    add(folder.uri.fsPath);
  }
  for (const folder of folders) {
    add(path.join(folder.uri.fsPath, "tess"));
  }
  for (const folder of folders) {
    add(path.resolve(folder.uri.fsPath, "..", "tess"));
  }
  return roots;
}

function isCliDriverBinary(command: string): boolean {
  const base = path.basename(command).toLowerCase();
  return (
    base === "tess" ||
    base === "tess.exe" ||
    base === "tess-min" ||
    base === "tess-min.exe" ||
    base === "tessc" ||
    base === "tessc.exe"
  );
}

function resolveTessBinary(config: vscode.WorkspaceConfiguration): string {
  const configuredPath = (config.get<string>("path", "tess") || "tess").trim();
  const firstWorkspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const compilerRoots = candidateCompilerRoots();

  let command = configuredPath;
  if (firstWorkspace && command.includes("${workspaceFolder}")) {
    command = command.replace(/\$\{workspaceFolder\}/g, firstWorkspace);
  }
  if (
    firstWorkspace &&
    !path.isAbsolute(command) &&
    (command.includes("/") || command.includes("\\"))
  ) {
    command = path.resolve(firstWorkspace, command);
  }

  // When using default `tess`, check local `tess-out/bin/tess` (falling back to `tess-min`) first for compiler dev ergonomics.
  if (command === "tess" || command === "tess-lsp") {
    const ext = process.platform === "win32" ? ".exe" : "";
    let foundLocal = false;
    for (const root of compilerRoots) {
      const candidateCli = path.join(root, "tess-out", "bin", `tess${ext}`);
      if (fs.existsSync(candidateCli)) {
        command = candidateCli;
        foundLocal = true;
        break;
      }
      const candidateMin = path.join(root, "tess-out", "bin", `tess-min${ext}`);
      if (fs.existsSync(candidateMin)) {
        command = candidateMin;
        foundLocal = true;
        break;
      }
    }
    if (!foundLocal && command === "tess-lsp") {
      command = "tess";
    }
  }
  return command;
}

function resolveStdlibRoot(config: vscode.WorkspaceConfiguration): string {
  const configuredStdlibRoot = (config.get<string>("stdlibRoot", "") || "").trim();
  let stdlibRoot = configuredStdlibRoot;
  const firstWorkspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const compilerRoots = candidateCompilerRoots();

  if (stdlibRoot.length > 0) {
    if (firstWorkspace) {
      stdlibRoot = stdlibRoot.replace(/\$\{workspaceFolder\}/g, firstWorkspace);
      if (!path.isAbsolute(stdlibRoot)) {
        stdlibRoot = path.resolve(firstWorkspace, stdlibRoot);
      }
    }
    if (!fs.existsSync(stdlibRoot)) {
      outputChannel?.appendLine(
        `Warning: configured tess.lsp.stdlibRoot does not exist: ${stdlibRoot}`
      );
    }
  } else {
    // Auto-detect local `base/` (or legacy `std/`) for local dev ergonomics.
    const stdRoots: string[] = [];
    const seenStd = new Set<string>();
    const addStd = (p: string) => {
      const norm = path.resolve(p);
      if (!seenStd.has(norm)) {
        seenStd.add(norm);
        stdRoots.push(norm);
      }
    };
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      addStd(path.join(folder.uri.fsPath, "base"));
      addStd(path.resolve(folder.uri.fsPath, "..", "base"));
    }
    for (const root of compilerRoots) {
      addStd(path.join(root, "base"));
      addStd(path.resolve(root, "..", "base"));
      addStd(path.join(root, "std"));
    }
    for (const candidateStd of stdRoots) {
      if (fs.existsSync(path.join(candidateStd, "ctrl.tess"))) {
        stdlibRoot = candidateStd;
        break;
      }
    }
  }
  return stdlibRoot;
}

function resolveServerCommand(config: vscode.WorkspaceConfiguration): {
  command: string;
  args: string[];
} {
  const extraArgs = config.get<string[]>("args", []);
  const stdlibRoot = resolveStdlibRoot(config);
  const frontendOnly = config.get<boolean>("frontendOnly", false);
  const lintEnable = config.get<boolean>("lint.enable", true);
  const configuredJobs = config.get<number>("jobs", 0);

  const command = resolveTessBinary(config);

  const args: string[] = [];
  if (isCliDriverBinary(command)) {
    args.push("lsp");
  }
  if (stdlibRoot.length > 0) {
    args.push("--stdlib-root", stdlibRoot);
  }
  if (frontendOnly) {
    args.push("--frontend-only");
  }
  if (!lintEnable) {
    args.push("--no-lint");
  }
  if (Number.isInteger(configuredJobs) && configuredJobs > 0) {
    args.push("--jobs", String(configuredJobs));
  }
  args.push(...extraArgs);

  return { command, args };
}

async function stopClientInner(): Promise<void> {
  if (fileWatcher) {
    fileWatcher.dispose();
    fileWatcher = undefined;
  }
  if (client) {
    const current = client;
    client = undefined;
    try {
      await current.stop();
    } catch (err) {
      outputChannel?.appendLine(`Error stopping Tess Language Server: ${String(err)}`);
    }
  }
}

async function startClientInner(): Promise<boolean> {
  const config = vscode.workspace.getConfiguration("tess.lsp");
  if (!config.get<boolean>("enable", true)) {
    return false;
  }

  const { command, args } = resolveServerCommand(config);
  outputChannel?.appendLine(`Starting Tess Language Server: ${command} ${args.join(" ")}`);

  const serverOptions: ServerOptions = {
    command,
    args,
    transport: TransportKind.stdio,
  };

  const watcher = vscode.workspace.createFileSystemWatcher("**/*.tess");
  fileWatcher = watcher;

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: "file", language: "tess" },
      { scheme: "untitled", language: "tess" },
    ],
    outputChannel,
    synchronize: {
      fileEvents: watcher,
    },
  };

  const nextClient = new LanguageClient(
    "tess.lsp",
    "Tess Language Server",
    serverOptions,
    clientOptions
  );
  client = nextClient;

  try {
    await nextClient.start();
    return true;
  } catch (err) {
    outputChannel?.appendLine(`Failed to start Tess Language Server: ${String(err)}`);
    if (client === nextClient) {
      client = undefined;
    }
    if (fileWatcher === watcher) {
      fileWatcher.dispose();
      fileWatcher = undefined;
    }
    vscode.window.showErrorMessage(
      `Failed to start Tess Language Server (${command}): ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
}

function affectsServerProcessConfig(event: vscode.ConfigurationChangeEvent): boolean {
  return (
    event.affectsConfiguration("tess.lsp.enable") ||
    event.affectsConfiguration("tess.lsp.path") ||
    event.affectsConfiguration("tess.lsp.args") ||
    event.affectsConfiguration("tess.lsp.stdlibRoot") ||
    event.affectsConfiguration("tess.lsp.frontendOnly") ||
    event.affectsConfiguration("tess.lsp.lint.enable") ||
    event.affectsConfiguration("tess.lsp.jobs")
  );
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel("Tess Language Server");
  context.subscriptions.push(outputChannel);
  context.subscriptions.push(
    vscode.commands.registerCommand("tess.lsp.restart", async () => {
      await enqueueLifecycle(async () => {
        await stopClientInner();
        const started = await startClientInner();
        if (started) {
          vscode.window.showInformationMessage("Tess Language Server restarted.");
        } else {
          const enabled = vscode.workspace.getConfiguration("tess.lsp").get<boolean>("enable", true);
          if (!enabled) {
            vscode.window.showInformationMessage("Tess Language Server is disabled (`tess.lsp.enable = false`).");
          }
        }
      });
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (affectsServerProcessConfig(event)) {
        void enqueueLifecycle(async () => {
          await stopClientInner();
          await startClientInner();
        });
      }
    })
  );

  context.subscriptions.push(
    vscode.debug.registerDebugAdapterDescriptorFactory("tess", {
      createDebugAdapterDescriptor(_session: vscode.DebugSession): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
        const config = vscode.workspace.getConfiguration("tess.lsp");
        const command = resolveTessBinary(config);
        const stdlibRoot = resolveStdlibRoot(config);
        const dapArgs = ["debug", "--dap"];
        if (stdlibRoot.length > 0) {
          dapArgs.push("--stdlib-root", stdlibRoot);
        }
        outputChannel?.appendLine(`Starting Tess Debug Adapter: ${command} ${dapArgs.join(" ")}`);
        return new vscode.DebugAdapterExecutable(command, dapArgs);
      },
    })
  );

  await enqueueLifecycle(async () => {
    await startClientInner();
  });
}

export async function deactivate(): Promise<void> {
  await enqueueLifecycle(async () => {
    await stopClientInner();
  });
}
