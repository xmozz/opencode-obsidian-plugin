# OpenCode Sync for Obsidian

Chat with [OpenCode](https://opencode.ai) directly inside Obsidian — with sessions that are **shared live with your terminal, not copied into extra files**.

Open `opencode` in your vault folder, then open a session in the plugin (or vice versa): both sides always see and continue the *same* native sessions.

## Installation (1 minute)

No GitHub setup needed — the plugin is already published here. You only need the link.

1. Install and enable the community plugin **BRAT** (`Obsidian42 - BRAT`).
2. Open BRAT settings → **Add Beta plugin** → enter:
   ```
   xmozz/opencode-obsidian-plugin
   ```
   → **Add Plugin**.
3. Enable **OpenCode Sync** under Settings → Community plugins, then open it via the ribbon icon (🤖) or command palette.
4. BRAT notifies you automatically whenever a new version is released.

Requirements: **desktop** Obsidian plus an installed `opencode` CLI (2.x) with at least one configured provider/model.

## How it works

The plugin talks to the **same shared opencode background service as the CLI**, so every client operates on the same session database:

- `/session` (or the ☰ button) lists the vault's sessions — including ones created in the terminal — and switches to them.
- Sending, renaming, forking or deleting acts on the native session, so the CLI sees it too.
- Turns started in the CLI stream live into open plugin tabs.
- Nothing is stored in vault files: only UI state (open tabs, selected model/agent) lives in Obsidian's plugin `data.json`.

## Features

- **Tabs**: numbered, with working indicator (spinner + pulsing border) while the agent writes; hover-× and middle-click to close; right-click menu (rename/fork/reload/delete); shrink-to-fit instead of scrolling.
- **Composer box**: file chips on top (focused note or PDF auto-attached, `+ Add` vault picker for notes and PDFs, 📎 system explorer for any file, drag & drop, paste images via Ctrl+V), full Obsidian Markdown rendering (callouts, tables, tasks, highlights, LaTeX), slash-command menu (`/`), model/agent/effort pickers, Safe/Auto-approve toggle, send/stop.
- **Working collapser**: thinking and tool calls (read/edit/write/shell) are folded into one collapsed “Working” block per answer, so only the reply text is visible. Click the header to expand/collapse; “Always expand working details” in the settings keeps it open by default.
- **Tool transparency**: shell/edit/read calls stream live; file edits render as GitHub-style diffs with `+N −M` stats (new files all-green).
- **Inline change review**: toggle 👁 in the composer and agent edits appear directly in the note editor — inserted words highlighted green, deleted words red struck-through, changed lines tinted. Every change group and every line has its own ✓ (keep) / ↩ (revert) buttons; file-level “Keep all / Revert all” sits in a bar above the note. Multiple changes on one line can be accepted or reverted individually. Reading mode is never touched and the note file itself contains no markers.
- **Turn metadata**: timestamp plus working duration (`· 1m 24s`) under every answer; per-message copy button; tokens · cost · context-window % at the top of the composer.
- **Permissions & questions**: approval cards and structured question cards inline; Safe mode asks, Auto-approve accepts.
- **Settings**: binary path, extra env, auto-approve, working-details default, max tabs, font size, LaTeX/Obsidian-syntax session hint, auto-attach, send behavior, reconnect + connection diagnostics export.

## Manual install / build

```sh
npm install
npm run build   # -> main.js
```

Copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/opencode-sync/` and enable the plugin. `npm run dev` starts watch mode.

## Inline change review

The 👁 toggle in the composer captures the pre-turn state of every open note (plus attached vault files), then compares it with the file contents when the agent turn finishes. The resulting diff is rendered as CodeMirror decorations:

- **Inserted** text: green highlight. **Deleted** text: red struck-through inline widget. **Changed** lines: tinted background.
- **✓ / ↩ per change group** and **per line** (line actions accept/revert every group on that line, including several small edits within one line).
- **Keep all / Revert all** in the review bar above the note; the chat shows a pending-changes badge with a per-file menu.
- **Reading mode never shows review markers.** Decorations exist only inside the editor; the note file is never modified with markers.
- Pending review state is session-only. The agent writes files immediately, so “accept” keeps a change and “revert” writes the old text back. Use **Safe** permission mode if you want approval *before* edits happen.

Settings: master toggle, “always show review buttons” (instead of hover-only), and “open changed notes automatically”. Commands: toggle review, accept/revert the current note, review next change.

## Notes

- Design is inspired by [Grimoire](https://github.com/sandsaber/Grimoire) — all code here is an original implementation against the public `@opencode/client` API.
- License: MIT, see [LICENSE](LICENSE).
