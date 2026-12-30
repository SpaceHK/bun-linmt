import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";

const root = vscode.workspace.workspaceFolders![0]!.uri.fsPath;

/** Writes a file to the workspace and shows it. */
async function open(name: string, text: string) {
  const path = join(root, name);
  writeFileSync(path, text);
  const document = await vscode.workspace.openTextDocument(path);
  return vscode.window.showTextDocument(document);
}

/** Waits for a report with this many problems. */
async function problems(document: vscode.TextDocument, count: number) {
  const ours = () =>
    vscode.languages
      .getDiagnostics(document.uri)
      .filter((d) => d.source === "bun");
  for (let tries = 0; ours().length !== count && tries < 100; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(ours().length, count, JSON.stringify(ours()));
  return ours();
}

const format = () =>
  vscode.commands.executeCommand("editor.action.formatDocument");

// Format Document does nothing until a formatter is registered.
suiteSetup(() =>
  vscode.extensions.getExtension("SpaceHK.bun-linmt")!.activate(),
);

suite("format", () => {
  test("Format Document formats TypeScript the way .prettierrc says", async () => {
    const { document } = await open("format.ts", "export const   a = {b:1};\n");
    await format();
    assert.equal(document.getText(), "export const a = { b: 1 }\n");
  });

  test("keeps emoji and CRLF line endings", async () => {
    const { document } = await open(
      "crlf.ts",
      'export const a="é😀"\r\nexport const   b=1\r\n',
    );
    await format();
    assert.equal(
      document.getText(),
      'export const a = "é😀"\r\nexport const b = 1\r\n',
    );
  });

  test("formats CSS", async () => {
    const { document } = await open("format.css", "a{color:red}\n");
    await format();
    assert.equal(document.getText(), "a {\n  color: red;\n}\n");
  });

  test("formats a file that only files.associations gives a language", async () => {
    const { document } = await open("tpl.plugins", '{"a":1}\n');
    await format();
    assert.equal(document.getText(), '{ "a": 1 }\n');
  });

  test("leaves a file with a syntax error alone", async () => {
    const { document } = await open("broken.ts", "const   = ;\n");
    await format();
    assert.equal(document.getText(), "const   = ;\n");
  });
});

suite("lint", () => {
  test("reports problems, and clears them once the code is fixed", async () => {
    const editor = await open("lint.ts", 'export const a = "😀"; debugger\n');
    const [problem] = await problems(editor.document, 1);
    assert.equal(problem!.severity, vscode.DiagnosticSeverity.Error);
    assert.deepEqual(problem!.range, new vscode.Range(0, 23, 0, 31));
    const code = problem!.code as { value: string; target: vscode.Uri };
    assert.equal(code.value, "no-debugger");
    assert.equal(
      code.target.toString(),
      "https://bun.com/docs/lint/rules/eslint/no-debugger",
    );

    await editor.edit((edit) => edit.delete(problem!.range));
    await problems(editor.document, 0);
  });

  test("offers a quick fix", async () => {
    const { document } = await open(
      "quickfix.ts",
      'let a = "😀"; let b = 1\nexport { a, b }\n',
    );
    const found = await problems(document, 2);
    const request = async () =>
      vscode.commands.executeCommand<vscode.CodeAction[]>(
        "vscode.executeCodeActionProvider",
        document.uri,
        found[1]!.range,
        vscode.CodeActionKind.QuickFix.value,
      );
    // VS Code cancels the request if another extension registers its actions meanwhile, as the
    // built-in TypeScript one does while it starts.
    const actions = await request().catch((error: Error) => {
      if (error.name !== "Canceled") throw error;
      return request();
    });
    const ours = actions.filter(
      (action) => action.title === "Fix this prefer-const problem",
    );
    assert.equal(ours.length, 1);
    await vscode.workspace.applyEdit(ours[0]!.edit!);
    assert.equal(
      document.getText(),
      'let a = "😀"; const b = 1\nexport { a, b }\n',
    );
  });

  test("Fix All fixes every problem and nothing else", async () => {
    const { document } = await open(
      "fixall.ts",
      "let   a = 1\nlet   b = 2\nexport { a, b }\n",
    );
    // Not editor.action.fixAll: for TypeScript that opens a menu, because VS Code has a fix-all of its own.
    await vscode.commands.executeCommand("editor.action.codeAction", {
      kind: "source.fixAll.bun",
      apply: "first",
    });
    // The command does not wait for its edit.
    for (let tries = 0; !document.isDirty && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(
      document.getText(),
      "const   a = 1\nconst   b = 2\nexport { a, b }\n",
    );
  });

  test("saving fixes, then formats, and keeps the cursor in place", async () => {
    const editor = await open(
      "save.ts",
      "let   a = 1\nexport { a }\nexport const last = 1\n",
    );
    editor.selection = new vscode.Selection(2, 13, 2, 13);
    await editor.edit((edit) => edit.insert(new vscode.Position(2, 21), ";"));
    editor.selection = new vscode.Selection(2, 13, 2, 13);
    await editor.document.save();
    const saved = readFileSync(editor.document.fileName, "utf8");
    assert.equal(saved, "const a = 1\nexport { a }\nexport const last = 1\n");
    assert.deepEqual(editor.selection.active, new vscode.Position(2, 13));
  });
});

// Last, because it replaces the settings that the other tests use.
suite("Initialize Workspace Settings", () => {
  const path = join(root, ".vscode", "settings.json");
  const formatters = () =>
    [
      ...readFileSync(path, "utf8").matchAll(
        /"\[(\w+)\]": \{\s+"editor.defaultFormatter": "SpaceHK.bun-linmt"/g,
      ),
    ]
      .map((match) => match[1])
      .sort();

  async function init() {
    const done = vscode.commands.executeCommand("bun-linmt.initSettings");
    for (let n = 0; !readFileSync(path, "utf8").includes("formatOnSave"); n++) {
      assert.ok(n < 200, "the settings were not written");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // It ends with the prompt for the default rules.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
    await done;
  }

  test("sets up Bun for the languages in use and keeps the rest of the file", async () => {
    // TypeScript and CSS are there from the other tests.
    writeFileSync(join(root, "tsconfig.app.json"), "{}\n");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "ignored.html"), "<p></p>\n");
    writeFileSync(
      path,
      `{
  // a comment
  "editor.tabSize": 3,
  "files.associations": { "tpl.plugins": "json" },
  "editor.codeActionsOnSave": { "source.organizeImports": "never" },
  "[css]": { "editor.defaultFormatter": "esbenp.prettier-vscode", "editor.wordWrap": "on" }
}
`,
    );
    const config = (languageId: string) =>
      vscode.workspace.getConfiguration("editor", {
        uri: vscode.Uri.file(root),
        languageId,
      });
    for (let n = 0; config("css").get("tabSize") !== 3 && n < 100; n++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    await init();
    assert.ok(!existsSync(join(root, "bunfig.toml")));

    const text = readFileSync(path, "utf8");
    if (process.env.SHOW_SETTINGS) console.log(text);
    assert.match(text, /\/\/ a comment/);
    assert.equal(vscode.window.activeTextEditor?.document.getText(), text);
    assert.deepEqual(formatters(), ["css", "json", "jsonc", "typescript"]);
    for (const language of ["css", "typescript", "json"]) {
      const inspected = config(language).inspect("defaultFormatter");
      assert.equal(
        inspected?.workspaceFolderLanguageValue ??
          inspected?.workspaceLanguageValue,
        "SpaceHK.bun-linmt",
        language,
      );
    }
    assert.equal(config("css").get("wordWrap"), "on");
    assert.equal(config("css").get("tabSize"), 3);
    assert.equal(config("css").get("formatOnSave"), true);
    assert.deepEqual(config("css").get("codeActionsOnSave"), {
      "source.organizeImports": "never",
      "source.fixAll.bun": "explicit",
    });
  });

  test("sets up every language in an empty project", async () => {
    const kept = new Map<string, string>();
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile()) {
        kept.set(entry.name, readFileSync(join(root, entry.name), "utf8"));
        rmSync(join(root, entry.name));
      }
    }
    writeFileSync(path, "{}\n");
    // VS Code skips an entry that it still remembers from the file before this one.
    const remembered = () =>
      vscode.workspace
        .getConfiguration("editor", vscode.Uri.file(root))
        .get("formatOnSave");
    for (let n = 0; remembered() && n < 100; n++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await init();
    const languages = formatters();
    for (const [name, text] of kept) writeFileSync(join(root, name), text);
    // Without other extensions, VS Code does not know Vue, Svelte, MDX, TOML and GraphQL.
    assert.deepEqual(languages, [
      "css",
      "handlebars",
      "html",
      "javascript",
      "javascriptreact",
      "json",
      "jsonc",
      "less",
      "markdown",
      "scss",
      "typescript",
      "typescriptreact",
      "yaml",
    ]);
  });
});

suite("Generate Default Rules", () => {
  const path = join(root, "bunfig.toml");
  const bun = (...args: string[]) =>
    spawnSync("bun", args, { cwd: root, encoding: "utf8", input: "let a\n" });

  /** Runs the command and picks the entry at this index: both, format, lint. */
  async function generate(index: number) {
    const done = vscode.commands.executeCommand("bun-linmt.generateRules");
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (let n = 0; n < index; n++) {
      await vscode.commands.executeCommand(
        "workbench.action.quickOpenSelectNext",
      );
    }
    await vscode.commands.executeCommand(
      "workbench.action.acceptSelectedQuickOpenItem",
    );
    await done;
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }

  test("adds no format options next to a Prettier config", async () => {
    assert.equal(await generate(1), undefined);
  });

  test("lists only the lint rules", async () => {
    const text = await generate(2);
    assert.match(text!, /^\[lint\]\n/);
    assert.match(text!, /^# "no-debugger" = "error" # /m);
    assert.doesNotMatch(text!, /\[fmt\]/);
    rmSync(path);
  });

  test("lists only the format options", async () => {
    rmSync(join(root, ".prettierrc"));
    const text = await generate(1);
    assert.match(text!, /^\[fmt\]\n/);
    assert.match(text!, /^# printWidth = 80 # /m);
    assert.doesNotMatch(text!, /\[lint/);
    rmSync(path);
  });

  test("lists both, changes no result, and keeps the file", async () => {
    const mine = "# mine\r\n[install]\r\nexact = true\r\n";
    writeFileSync(path, mine);
    const config = () =>
      ["a.js", "a.ts", "a.d.ts"].map(
        (name) => bun("lint", "--no-script", "--print-config", name).stdout,
      );
    const before = config();
    assert.match(before[0]!, /no-debugger/);

    const text = await generate(0);
    assert.ok(text!.startsWith(mine + "\r\n[fmt]\r\n"));
    assert.doesNotMatch(text!, /[^\r]\n/);
    assert.deepEqual(config(), before);
    // VS Code reloads a file that is already open a moment after it changed.
    const shown = () => vscode.window.activeTextEditor?.document.getText();
    for (let n = 0; shown() !== text && n < 100; n++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(shown() === text, "the editor does not show the new file");

    // A second run adds nothing.
    assert.equal(await generate(0), text);

    // Bun knows every name and value once they are uncommented.
    const active = text!.replace(/^# (?=\S+ = )/gm, "");
    assert.ok(active.match(/^\S+ = /gm)!.length > 100);
    writeFileSync(path, active);
    const lint = bun("lint", "--no-script", "--print-config", "a.ts");
    assert.equal(lint.status, 0, lint.stderr);
    const fmt = bun("fmt", "--no-script", "--stdin-filepath", "a.ts");
    assert.equal(fmt.stdout, "let a;\n", fmt.stderr);
  });
});
