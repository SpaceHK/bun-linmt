# Bun Lint & Format

Formats and lints in VS Code with the `bun fmt` and `bun lint` that ship with [Bun](https://bun.com), instead of the Prettier and ESLint extensions. Needs Bun on your `PATH`; tested with 1.5.0.

Bun reads the `.prettierrc`, `eslint.config.js`, `.oxlintrc.json` and `.editorconfig` a project already has. Without them it uses `[fmt]` and `[lint]` in `bunfig.toml`, or its defaults.

## Install

Build the `.vsix` and install it:

```sh
git clone https://github.com/SpaceHK/bun-linmt.git
cd bun-linmt
bun install
bun run package
code --install-extension bun-linmt-0.0.3.vsix
```

## Settings

For one project, run **Bun: Initialize Workspace Settings** from the Command Palette (Ctrl+Shift+P). It writes the settings below to `.vscode/settings.json`, with an entry for each language that the project uses, and keeps what is already in the file. It turns on format on save; delete that line if you don't want it.

Files that Git ignores don't count. A project without any files that Bun formats gets an entry for every language. Run the command again when a language is added.

It then asks whether to list Bun's default rules too; press Esc to skip that.

To do it by hand, or for all projects in your user settings:

```jsonc
{
  // Format Document (Shift+Alt+F). Repeat for each language where another formatter is set.
  "[typescript]": { "editor.defaultFormatter": "SpaceHK.bun-linmt" },

  // Optional: format and fix lint problems on save.
  "editor.formatOnSave": true,
  "editor.codeActionsOnSave": { "source.fixAll.bun": "explicit" },

  // Stops the ESLint extension from reporting everything twice.
  "eslint.enable": false,
}
```

If `bun` is not on your `PATH`, set `bun.runtime` to its full path. That setting is shared with the official Bun extension.

To fix all lint problems with a key, add this to `keybindings.json`. In TypeScript files the **Fix All** command opens a menu instead, because VS Code has a fix-all of its own.

```json
{
  "key": "ctrl+alt+l",
  "command": "editor.action.codeAction",
  "args": { "kind": "source.fixAll.bun", "apply": "first" }
}
```

## Default rules

**Bun: Generate Default Rules** lists the defaults of the formatter, the linter or both in `bunfig.toml`, each with its value and what it does. The lines are commented out, so nothing changes until you uncomment one. They have to be: Bun turns some rules on only in TypeScript, React or test files, and an active line would turn them on everywhere.

If the project already has a Prettier, ESLint or oxlint config, or that section in `bunfig.toml`, Bun uses that and nothing is added.

## What it covers

- **Format**: JavaScript, TypeScript, JSX, JSON, CSS, SCSS, Less, HTML, Vue, Svelte, Markdown, MDX, YAML, TOML, GraphQL, Handlebars.
- **Lint**: JavaScript, TypeScript and JSX, while you type.

If formatting does nothing, look at **Output > Bun Lint & Format**. A syntax error or a mistake in a config is reported there.

## Limits

- No Format Selection, and no unsaved "Untitled" files.
- Bun looks for `bunfig.toml` from the workspace folder upward. In a monorepo opened at its root, a `bunfig.toml` inside a package is not used.
- With a Prettier config, Bun formats what Prettier does, so not TOML.
- Off in untrusted workspaces, because ESLint configs and plugins are code.

## Develop

```sh
bun install
bun run check    # types, lint, format
bun run test     # in a separate VS Code, downloaded on the first run
bun run package  # writes the .vsix
```
