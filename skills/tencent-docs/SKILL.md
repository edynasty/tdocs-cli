---
name: tencent-docs
description: Use when working with Tencent Docs (腾讯文档 / 企业版腾讯文档 / docs.qq.com / saas.docs.qq.com) via the tdocs CLI to read, create, update, search, share, manage permissions, sync local project Markdown or Office/PDF files with team shared spaces, or invoke any of the 280 Tencent Docs MCP tools (SmartCanvas, SmartSheet, Sheet, Doc, Slide, Mind, Flowchart, Wiki).
---

# Tencent Docs (`tdocs`)

Use the installed `tdocs` CLI instead of raw `curl` OpenAPI calls or mounting the 280-tool MCP schema into context. Always pass `--json` when parsing structured output.

## Quick Start & Auth

1. Check connectivity first:
   ```bash
   tdocs doctor --json
   ```
2. Default profile is `enterprise` (`https://saas.docs.qq.com/api/v6/open/agent/mcp`). Switch with `--profile personal` (`https://docs.qq.com/openapi/mcp`) when the user targets personal docs.
3. If unauthenticated, tell the user to run `tdocs auth login --profile enterprise` or paste a token from `https://saas.docs.qq.com/scenario/open-claw.html` via `printf '%s' '<TOKEN>' | tdocs auth set-token --profile enterprise --default`. **Never** write tokens into repos, `.tdocs-sync.json`, or logs.

## Command Routing

| Task | Command |
|---|---|
| List team shared spaces / members | `tdocs space list --json` / `tdocs space members <space-id> --json` |
| Browse folder or shared space | `tdocs ls <space-or-folder-id-or-url> [--all] --json` |
| Search docs (keyword / AI) | `tdocs search "<q>" [--ai] [--content] --json` |
| Read SmartCanvas / doc | `tdocs read <id-or-url> [--page <id>] [--all-pages] [--out file.md] --json` |
| Create doc from Markdown / Mermaid | `tdocs create --title "<t>" [--type smartcanvas\|doc\|sheet\|smartsheet\|slide\|mind\|flowchart] [--from file.md] [--parent <id>] --json` |
| Update existing doc in place (keeps URL!) | `tdocs update <id-or-url> --from file.md [--append] --json` |
| Upload local binary / Office / PDF | `tdocs upload <file> [--parent <id>] [--to-smartcanvas] --json` |
| Export doc to PDF / DOCX | `tdocs export <id-or-url> --format pdf\|docx --out <path> --json` |
| Inspect / set share & security rules | `tdocs share get <id-or-url> --json` / `tdocs share set <id-or-url> --enter-rule edit --watermark on --download off --copy off --json` |
| Sync local project dir ↔ shared folder | `tdocs sync init --dir <dir> --parent <id>` → `tdocs sync push` / `tdocs sync pull` |
| Knowledge base (`space.*`) | `tdocs wiki list\|create\|tree\|search\|read\|rag ... --json` |
| Any of the 280 MCP tools (SmartSheet, Sheet, Doc, Slide, etc.) | `tdocs tools <filter>` → `tdocs schema <tool>` → `tdocs call <tool> --json '{...}'` |

## Hard Safety Rules

1. **Preserve shared URLs:** Update existing SmartCanvas docs in place with `tdocs update` or `tdocs sync push` (`smartcanvas.overwrite_page`). Never delete + re-create unless asked.
2. **Never break admin permissions:** `tdocs share set` automatically performs read-modify-write via `manage.get_file_privilege` and targets `viewer,editor` by default (leaving `admin` intact). Pass `--role` only when explicitly changing a specific role.
3. **Preview before deleting:** `tdocs rm <id-or-url>` is a dry-run preview by default. Verify the file title first and pass `--yes` only after explicit user intent.
4. **Respect sync conflicts:** Never pass `--force` on `tdocs sync push` or `tdocs sync pull` without inspecting conflicts and confirming with the user.
5. **Respect SmartCanvas MDX constraints:**
   - `<Unsupported .../>` tags returned by `read` cannot be sent to `overwrite_page`; use `tdocs read <id> --blocks` + `tdocs call smartcanvas.edit` instead.
   - External `http(s)` image URLs are rejected by SmartCanvas; `tdocs` uploads local relative images automatically and downgrades external image URLs to links.
   - `sync pull` preserves SmartCanvas MDX verbatim for lossless round-trips and auto-discovers newly created remote teammate docs by default (`--no-discover` to opt out).
6. **Never guess undocumented 280-tool payloads:** For `smartsheet.*`, `sheet.*`, `doc.*`, `slide.*`, always run `tdocs tools <prefix>` and `tdocs schema <tool-name>` before `tdocs call`.

## References

- Full command flags, privilege enums, and exit codes: [references/commands.md](references/commands.md)
- Step-by-step team sync, permission, and SmartSheet/Slide recipes: [references/workflows.md](references/workflows.md)
