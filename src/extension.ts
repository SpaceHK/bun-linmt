import { spawn } from "node:child_process";
import { basename, dirname, matchesGlob } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";

// Keep in step with activationEvents in package.json.
const LINT_LANGUAGES = [
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
];
/** Each language that is formatted, with the name of its parser in `bun fmt`. */
const FORMAT_PARSERS: Record<string, string | undefined> = {
  javascript: "babel",
  javascriptreact: "babel",
  typescript: "typescript",
  typescriptreact: "typescript",
  json: "json",
  jsonc: "jsonc",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  vue: "vue",
  svelte: "svelte",
  markdown: "markdown",
  mdx: "mdx",
  yaml: "yaml",
  toml: undefined, // --parser does not take it
  graphql: "graphql",
  handlebars: "glimmer",
};
/** From https://bun.com/docs/runtime/bunfig#formatter, because bun cannot print them. */
const FORMAT_DEFAULTS = `printWidth = 80 # Wrap lines at this column
tabWidth = 2 # Spaces per indentation level
useTabs = false # Indent with tabs
semi = true # Print semicolons
singleQuote = false # Use single quotes
jsxSingleQuote = false # Use single quotes in JSX
quoteProps = "as-needed" # Quote object keys: "as-needed", "consistent" or "preserve"
trailingComma = "all" # "all", "es5" or "none"
bracketSpacing = true # { a } or {a}
bracketSameLine = false # Put the > of a multi-line element at the end of the last line
arrowParens = "always" # (x) => x or, with "avoid", x => x
objectWrap = "preserve" # "collapse" puts an object on one line whenever it fits
singleAttributePerLine = false # One attribute per line in HTML, Vue and JSX
proseWrap = "preserve" # Wrap Markdown text: "always", "never" or "preserve"
endOfLine = "lf" # "lf", "crlf", "cr" or "auto"
htmlWhitespaceSensitivity = "css" # "css", "strict" or "ignore"
vueIndentScriptAndStyle = false # Indent the code in <script> and <style> of Vue files
embeddedLanguageFormatting = "auto" # "off" leaves embedded code alone
experimentalTernaries = false # Prettier's new style for nested ternaries
experimentalOperatorPosition = "end" # "start" puts an operator at the start of the next line
sortImports = false # Sort, group and merge imports
sortTailwindcss = false # Sort Tailwind CSS classes
sortPackageJson = false # Sort the keys of package.json
jsdoc = false # Format JSDoc comments
svelte = true # Format Svelte components`;
const LINT_DELAY_MS = 200;
const FIX_ALL = vscode.CodeActionKind.SourceFixAll.append("bun");

const onDisk = (language: string) => ({ language, scheme: "file" });
const LINT_SELECTOR = LINT_LANGUAGES.map(onDisk);

/** The parts of ESLint's JSON report that are used here. Lines and columns start at 1. */
interface LintResult {
  messages: {
    ruleId: string | null;
    severity: 1 | 2;
    message: string;
    line?: number;
    column?: number;
    endLine?: number;
    endColumn?: number;
    fix?: { range: [number, number]; text: string };
  }[];
  /** The fixed code. Absent if there was nothing to fix. */
  output?: string;
}

/** The parts of `bun lint --rules -f json` that are used here. */
interface Rule {
  id: string;
  description: string;
  docs_url: string;
  on_by_default: false | "warn" | "error";
}

/** An entry of `contributes.languages` in the package.json of an extension. */
interface ContributedLanguage {
  id: string;
  extensions?: string[];
  filenames?: string[];
  filenamePatterns?: string[];
}

interface Fix {
  diagnostic: vscode.Diagnostic;
  edit: vscode.TextEdit;
}

async function pickFolder() {
  const active = vscode.window.activeTextEditor?.document.uri;
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length)
    void vscode.window.showErrorMessage("Open a folder first.");
  return (
    (active && vscode.workspace.getWorkspaceFolder(active)) ??
    (folders.length > 1
      ? await vscode.window.showWorkspaceFolderPick()
      : folders[0])
  );
}

/** Makes Bun the formatter and linter of one folder, in its .vscode/settings.json. */
async function initSettings(
  folder: vscode.WorkspaceFolder,
  languages: string[],
  extensionId: string,
) {
  const target = vscode.ConfigurationTarget.WorkspaceFolder;
  // One entry per language, because an entry for a language in the user settings beats a general one here.
  for (const languageId of languages) {
    await vscode.workspace
      .getConfiguration("editor", { uri: folder.uri, languageId })
      .update("defaultFormatter", extensionId, target, true);
  }

  const config = vscode.workspace.getConfiguration(undefined, folder.uri);
  await config.update("editor.formatOnSave", true, target);
  const onSave = "editor.codeActionsOnSave";
  await config.update(
    onSave,
    {
      ...config.inspect<object>(onSave)?.workspaceFolderValue,
      [FIX_ALL.value]: "explicit",
    },
    target,
  );
  // VS Code refuses to write a setting of an extension that is not installed.
  if (config.inspect("eslint.enable")?.defaultValue !== undefined)
    await config.update("eslint.enable", false, target);

  await vscode.window.showTextDocument(
    vscode.Uri.joinPath(folder.uri, ".vscode", "settings.json"),
  );
}

export function activate(context: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel("Bun Lint & Format");
  const diagnostics = vscode.languages.createDiagnosticCollection("bun");
  const runs = new Map<string, AbortController>();
  const fixes = new Map<string, { version: number; fixes: Fix[] }>();
  let toldBunIsMissing = false;

  /**
   * Runs `bun` with `input` on stdin. If it fails, `stdout` is undefined and `stderr` says why.
   * Both are empty if it was aborted or could not start.
   */
  function runBun(
    args: string[],
    cwd: string,
    input: string,
    signal?: AbortSignal,
  ) {
    return new Promise<{ stdout?: string; stderr: string }>((resolve) => {
      // The setting belongs to the official Bun extension.
      const bun =
        vscode.workspace
          .getConfiguration("bun")
          .get<string | null>("runtime") || "bun";
      const child = spawn(bun, args, { cwd, signal, windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout
        .setEncoding("utf8")
        .on("data", (chunk: string) => (stdout += chunk));
      child.stderr
        .setEncoding("utf8")
        .on("data", (chunk: string) => (stderr += chunk));
      child.on("error", (error: NodeJS.ErrnoException) => {
        resolve({ stderr: "" });
        if (error.name === "AbortError") return;
        log.appendLine(`Could not start ${bun}: ${error.message}`);
        if (toldBunIsMissing) return;
        toldBunIsMissing = true;
        void vscode.window.showErrorMessage(
          `Could not start "${bun}". Install Bun 1.5 or later, or set "bun.runtime" to its path. (${error.message})`,
        );
      });
      child.on("close", (code) => {
        // `bun lint` exits with 1 when it reports errors. 2 is a failure for both commands.
        if (code === 0 || (code === 1 && args[0] === "lint"))
          resolve({ stdout, stderr });
        else resolve({ stderr: stderr || `exited with code ${code}` });
      });
      // Writing fails if bun exits before it has read everything. "close" reports that case.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    });
  }

  function logFailure(args: string[], stderr: string) {
    if (stderr) log.appendLine(`bun ${args.join(" ")}\n${stderr}`);
  }

  const cwdOf = (document: vscode.TextDocument) =>
    vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ??
    dirname(document.fileName);

  async function runLint(
    document: vscode.TextDocument,
    flags: string[],
    signal?: AbortSignal,
  ) {
    const args = [
      "lint",
      "--no-script",
      "--no-color",
      "--no-warn-ignored",
      "-f",
      "json",
      ...flags,
    ];
    args.push("--stdin", "--stdin-filename", document.fileName);
    const { stdout, stderr } = await runBun(
      args,
      cwdOf(document),
      document.getText(),
      signal,
    );
    if (stdout === undefined) return logFailure(args, stderr);
    try {
      return (JSON.parse(stdout) as LintResult[])[0];
    } catch {
      log.appendLine(
        `bun ${args.join(" ")}\nprinted something that is not JSON:\n${stdout}`,
      );
      return undefined;
    }
  }

  const replaceAll = (document: vscode.TextDocument, text: string) =>
    vscode.TextEdit.replace(
      new vscode.Range(
        document.positionAt(0),
        document.positionAt(document.getText().length),
      ),
      text,
    );

  const rules = runBun(
    ["lint", "--no-script", "--rules", "-f", "json"],
    context.extensionPath,
    "",
  ).then(({ stdout }) => JSON.parse(stdout || "[]") as Rule[]);
  const ruleDocs = rules.then(
    (all) =>
      new Map(all.map((rule) => [rule.id, vscode.Uri.parse(rule.docs_url)])),
  );

  /** The languages that VS Code gives to the files that bun formats in this folder. */
  async function usedLanguages(folder: vscode.WorkspaceFolder) {
    const args = ["fmt", "--no-script", "--no-color", "--list-files"];
    const { stdout, stderr } = await runBun(args, folder.uri.fsPath, "");
    if (stdout === undefined) logFailure(args, stderr);

    const associations = Object.entries(
      vscode.workspace
        .getConfiguration("files", folder.uri)
        .get<Record<string, string>>("associations") ?? {},
    );
    const contributed = vscode.extensions.all.flatMap(
      (extension): ContributedLanguage[] =>
        extension.packageJSON.contributes?.languages ?? [],
    );
    const names = new Map(
      contributed.flatMap(({ id, filenames = [] }) =>
        filenames.map((name) => [name.toLowerCase(), id] as const),
      ),
    );
    const patterns = contributed.flatMap(({ id, filenamePatterns = [] }) =>
      filenamePatterns.map((pattern) => [pattern, id] as const),
    );
    const suffixes = contributed
      .flatMap(({ id, extensions = [] }) =>
        extensions.map((suffix) => [suffix.toLowerCase(), id] as const),
      )
      .sort(([a], [b]) => b.length - a.length);

    const used = new Set<string | undefined>();
    for (const line of stdout?.split(/\r?\n/) ?? []) {
      const path = line.toLowerCase();
      // Not the project's code, and this command writes there itself.
      if (!path || path.startsWith(".vscode/")) continue;
      const name = basename(path);
      const byPattern = ([pattern]: readonly [string, string]) =>
        matchesGlob(pattern.includes("/") ? path : name, pattern.toLowerCase());
      // The same order as in VS Code.
      used.add(
        associations.find(byPattern)?.[1] ??
          names.get(name) ??
          patterns.find(byPattern)?.[1] ??
          suffixes.find(([suffix]) => name.endsWith(suffix))?.[1],
      );
    }
    // bun does not list a file whose language only VS Code knows.
    for (const [pattern, id] of associations) {
      if (used.has(id) || !(id in FORMAT_PARSERS)) continue;
      const [file] = await vscode.workspace.findFiles(
        new vscode.RelativePattern(
          folder,
          pattern.includes("/") ? pattern : `**/${pattern}`,
        ),
        "**/{node_modules,vendor}/**",
        1,
      );
      if (file) used.add(id);
    }
    return Object.keys(FORMAT_PARSERS).filter((id) => used.has(id));
  }

  /**
   * Lists the defaults in bunfig.toml, commented out. As active lines they would change the result:
   * rules that are on for some files only would be on for all, and .editorconfig would be overruled.
   */
  async function generateRules(folder: vscode.WorkspaceFolder) {
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: "Both",
          description: "Formatter and linter",
          commands: ["fmt", "lint"],
        },
        {
          label: "Format",
          description: "Options of bun fmt",
          commands: ["fmt"],
        },
        { label: "Lint", description: "Rules of bun lint", commands: ["lint"] },
      ],
      {
        title: "Generate default rules in bunfig.toml",
        placeHolder: "Which defaults do you want to list? Esc to skip",
      },
    );
    if (!choice) return;

    const file = vscode.Uri.joinPath(folder.uri, "bunfig.toml");
    const read = async () => {
      try {
        return new TextDecoder().decode(
          await vscode.workspace.fs.readFile(file),
        );
      } catch {
        return ""; // There is no such file yet.
      }
    };
    let written = false;
    for (const command of choice.commands) {
      const before = await read();
      const args = [command, "--no-script", "--no-color", "--init"];
      const { stdout, stderr } = await runBun(args, folder.uri.fsPath, "");
      if (stdout === undefined) {
        logFailure(args, stderr);
        void vscode.window.showErrorMessage(
          `bun ${command} --init failed. See Output > Bun Lint & Format.`,
        );
        return;
      }
      // Bun adds nothing if it uses another config, such as .prettierrc, or has this section already.
      if ((await read()) === before) {
        void vscode.window.showInformationMessage(
          `bun ${command}: ${(stdout || stderr).trim()}`,
        );
        continue;
      }

      const section =
        command === "fmt"
          ? `[fmt]
# The defaults. Uncomment a line to change it.
${FORMAT_DEFAULTS.replace(/^/gm, "# ")}
`
          : `[lint]
# typeAware = false # Also run the rules that need types

[lint.rules]
# The rules that are on by default. Uncomment a line to change it to "off", "warn" or "error".
# Bun runs some of them only where they apply, such as in TypeScript, React or test files.
# An uncommented rule runs in every file.
${(await rules)
  .filter((rule) => rule.on_by_default)
  .map(
    (rule) => `# "${rule.id}" = "${rule.on_by_default}" # ${rule.description}`,
  )
  .join("\n")}
`;
      const gap = !before ? "" : before.endsWith("\n") ? "\n" : "\n\n";
      const eol = before.includes("\r\n") ? "\r\n" : "\n";
      await vscode.workspace.fs.writeFile(
        file,
        new TextEncoder().encode(
          before + (gap + section).replaceAll("\n", eol),
        ),
      );
      written = true;
    }
    if (written) await vscode.window.showTextDocument(file);
  }

  /** Every edit calls this again, which aborts the run before it, so a report always fits the text. */
  async function lint(document: vscode.TextDocument, delay = 0) {
    if (!vscode.languages.match(LINT_SELECTOR, document)) return;
    const key = document.uri.toString();
    runs.get(key)?.abort();
    const run = new AbortController();
    runs.set(key, run);

    if (delay)
      await sleep(delay, undefined, { signal: run.signal }).catch(() => {});
    if (run.signal.aborted) return;
    const result = await runLint(document, [], run.signal);
    const docs = await ruleDocs;
    if (run.signal.aborted) return;

    const found: Fix[] = [];
    diagnostics.set(
      document.uri,
      (result?.messages ?? []).map((message) => {
        const start = new vscode.Position(
          (message.line ?? 1) - 1,
          (message.column ?? 1) - 1,
        );
        const end =
          message.endLine && message.endColumn
            ? new vscode.Position(message.endLine - 1, message.endColumn - 1)
            : start;
        const diagnostic = new vscode.Diagnostic(
          new vscode.Range(start, end),
          message.message,
          message.severity === 2
            ? vscode.DiagnosticSeverity.Error
            : vscode.DiagnosticSeverity.Warning,
        );
        diagnostic.source = "bun";
        if (message.ruleId) {
          const target = docs.get(message.ruleId);
          diagnostic.code = target
            ? { value: message.ruleId, target }
            : message.ruleId;
        }
        if (message.fix) {
          const [from, to] = message.fix.range;
          const range = new vscode.Range(
            document.positionAt(from),
            document.positionAt(to),
          );
          found.push({
            diagnostic,
            edit: vscode.TextEdit.replace(range, message.fix.text),
          });
        }
        return diagnostic;
      }),
    );
    fixes.set(key, { version: document.version, fixes: found });
  }

  function forget(document: vscode.TextDocument) {
    const key = document.uri.toString();
    runs.get(key)?.abort();
    runs.delete(key);
    fixes.delete(key);
    diagnostics.delete(document.uri);
  }

  context.subscriptions.push(
    log,
    diagnostics,
    { dispose: () => runs.forEach((run) => run.abort()) },

    vscode.commands.registerCommand("bun-linmt.initSettings", async () => {
      const folder = await pickFolder();
      if (!folder) return;
      let languages = await usedLanguages(folder);
      if (!languages.length) {
        const known = await vscode.languages.getLanguages();
        languages = known.filter((id) => id in FORMAT_PARSERS);
      }
      await initSettings(folder, languages, context.extension.id);
      await generateRules(folder);
    }),
    vscode.commands.registerCommand("bun-linmt.generateRules", async () => {
      const folder = await pickFolder();
      if (folder) await generateRules(folder);
    }),

    vscode.languages.registerDocumentFormattingEditProvider(
      Object.keys(FORMAT_PARSERS).map(onDisk),
      {
        async provideDocumentFormattingEdits(document, _options, token) {
          const run = new AbortController();
          token.onCancellationRequested(() => run.abort());
          const args = [
            "fmt",
            "--no-script",
            "--no-color",
            "--stdin-filepath",
            document.fileName,
          ];
          const format = () =>
            runBun(args, cwdOf(document), document.getText(), run.signal);
          let result = await format();
          // bun goes by the file name, but "files.associations" can give any name a language.
          const parser = FORMAT_PARSERS[document.languageId];
          if (parser && result.stderr.includes("No parser could be inferred")) {
            args.push("--parser", parser);
            result = await format();
          }
          if (result.stdout !== undefined)
            return [replaceAll(document, result.stdout)];
          logFailure(args, result.stderr);
          return [];
        },
      },
    ),

    vscode.languages.registerCodeActionsProvider(
      LINT_SELECTOR,
      {
        async provideCodeActions(document, range, { only }, token) {
          const actions: vscode.CodeAction[] = [];

          const known = fixes.get(document.uri.toString());
          if (
            known?.version === document.version &&
            (!only || only.contains(vscode.CodeActionKind.QuickFix))
          ) {
            for (const { diagnostic, edit } of known.fixes) {
              if (!diagnostic.range.intersection(range)) continue;
              const rule =
                typeof diagnostic.code === "object"
                  ? diagnostic.code.value
                  : diagnostic.code;
              const action = new vscode.CodeAction(
                `Fix this ${rule} problem`,
                vscode.CodeActionKind.QuickFix,
              );
              action.diagnostics = [diagnostic];
              action.edit = new vscode.WorkspaceEdit();
              action.edit.set(document.uri, [edit]);
              actions.push(action);
            }
          }

          // Costs a run of its own, so only when asked for: on save, or by the Fix All command.
          if (only?.contains(FIX_ALL)) {
            const run = new AbortController();
            token.onCancellationRequested(() => run.abort());
            const output = (
              await runLint(document, ["--fix-dry-run"], run.signal)
            )?.output;
            if (output !== undefined) {
              const action = new vscode.CodeAction(
                "Fix all bun lint problems",
                FIX_ALL,
              );
              action.edit = new vscode.WorkspaceEdit();
              action.edit.set(document.uri, [replaceAll(document, output)]);
              actions.push(action);
            }
          }
          return actions;
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, FIX_ALL] },
    ),

    vscode.workspace.onDidOpenTextDocument((document) => lint(document)),
    vscode.workspace.onDidChangeTextDocument(({ document }) =>
      lint(document, LINT_DELAY_MS),
    ),
    vscode.workspace.onDidCloseTextDocument(forget),
    // Picks up a config that was edited in another tab.
    vscode.window.onDidChangeActiveTextEditor(
      (editor) => editor && lint(editor.document),
    ),
  );
  for (const document of vscode.workspace.textDocuments) void lint(document);
}
