import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@vscode/test-cli";

// Outside this repository, because its .gitignore and configs would apply to the test files.
const workspace = mkdtempSync(join(tmpdir(), "bun-linmt-"));
process.on("exit", () =>
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }),
);
mkdirSync(join(workspace, ".vscode"));
writeFileSync(join(workspace, ".prettierrc"), JSON.stringify({ semi: false }));
writeFileSync(
  join(workspace, ".vscode/settings.json"),
  JSON.stringify({
    "editor.defaultFormatter": "SpaceHK.bun-linmt",
    "editor.formatOnSave": true,
    "files.associations": { "tpl.plugins": "json" },
    "editor.codeActionsOnSave": { "source.fixAll.bun": "explicit" },
  }),
);

export default defineConfig({
  files: "dist/*.test.js",
  workspaceFolder: workspace,
  launchArgs: ["--disable-extensions"],
  mocha: { timeout: 15_000 },
});
