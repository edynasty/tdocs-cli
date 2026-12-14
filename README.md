# `tdocs-cli` — Tencent Docs CLI + Agent Skill

Zero-dependency, cross-platform Node.js (`>=20`) CLI and Agent Skill for managing, syncing, and sharing project documents via **Tencent Docs Enterprise (`saas.docs.qq.com`)** and **Personal (`docs.qq.com`)** official Streamable HTTP MCP endpoints.

## Quick Start (macOS / Linux / Windows)

### 1. Install `tdocs` CLI

Requires Node.js `>=20`. Zero external npm dependencies.

```bash
# Option A: Install from npm
npm install -g tdocs-cli

# Option B: Install directly from GitHub
npm install -g git+https://github.com/edynasty/tdocs-cli.git

# Verify installation
tdocs --version
```

> On Windows (PowerShell or CMD), `npm install -g` creates `tdocs.cmd` automatically in your global npm bin folder.

### 2. Install the `tencent-docs` Agent Skill

```bash
# Default: ~/.agents/skills/tencent-docs (Antigravity / universal agents)
tdocs skill install

# Or install into Claude Code / Codex / all at once
tdocs skill install --target claude
tdocs skill install --target codex
tdocs skill install --target all

# Or via skills.sh directly from GitHub
npx skills add edynasty/tdocs-cli
```

### 3. Authenticate (Enterprise default, or Personal)

**Option A — Static Bearer Token (fastest, 10 seconds):**
1. Enterprise: open `https://saas.docs.qq.com/scenario/open-claw.html`, log in, and copy your token.
2. Personal: open `https://docs.qq.com/open/auth/mcp.html`, log in, and copy your token.
3. Save locally (`~/.config/tdocs/config.json` on macOS/Linux with mode `0600`; `%APPDATA%\tdocs\config.json` on Windows):

```bash
# macOS / Linux
printf '%s' '<YOUR_TOKEN>' | tdocs auth set-token --profile enterprise --default

# Windows PowerShell
'<YOUR_TOKEN>' | tdocs auth set-token --profile enterprise --default
```

**Option B — OAuth 2.1 Browser Login (PKCE + auto-refresh):**

```bash
tdocs auth login --profile enterprise --default
# Personal profile also supports device code flow:
tdocs auth login --profile personal --device
```

Verify connectivity:

```bash
tdocs doctor
tdocs space list
```

## Common Team Workflows

### Share a Local Project Docs Directory with Your Team

```bash
# 1. List team shared spaces to find your target space/folder ID
tdocs space list

# 2. (Optional) Create a project folder inside the shared space
tdocs mkdir "项目文档" --parent <SHARED_SPACE_ID>

# 3. Bind your local docs/ folder (creates .tdocs-sync.json — contains no secrets)
tdocs sync init --dir ./docs --parent <PROJECT_FOLDER_ID>

# 4. Push *.md (as SmartCanvas + embedded local images) and binaries (.docx/.xlsx/.pdf)
tdocs sync push --dir ./docs --share edit

# 5. Pull teammate edits (MDX verbatim) + auto-discover new teammate docs in the folder
tdocs sync pull --dir ./docs
```

### Permissions & Sharing

```bash
# Enterprise: allow org members to edit, enable watermark, disable download/copy for viewers & editors (preserves admin)
tdocs share set <doc-id-or-url> --enter-rule edit --watermark on --download off --copy off

# Inspect current permissions
tdocs share get <doc-id-or-url>
```

### Full 280-Tool MCP Escape Hatch

Access any Tencent Docs MCP tool (`smartsheet.*`, `sheet.*`, `doc.*`, `slide.*`, `flowchart.*`, `mind.*`, `space.*`, etc.) on demand without bloating agent context:

```bash
tdocs tools smartsheet
tdocs schema smartsheet.list_tables
tdocs call smartsheet.list_tables --json '{"file_id":"<id>"}'
```

## Security Notes

- Tokens are stored only in your local user config (`~/.config/tdocs/config.json` / `%APPDATA%\tdocs\config.json`), never inside repositories or `.tdocs-sync.json`.
- Token resolution precedence: `--token` > `TDOCS_TOKEN` > `TENCENT_DOCS_TOKEN` > active profile in config.
- `tdocs rm` defaults to dry-run preview; pass `--yes` to actually delete.

## Development & Tests

```bash
npm test
```
