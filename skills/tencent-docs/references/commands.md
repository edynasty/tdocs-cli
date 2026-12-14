# `tdocs` Command Reference

All commands accept global flags:
- `--profile <enterprise|personal>` (default: active profile in config, initially `enterprise`)
- `--token <token>` (override token for one call; precedence: `--token` > `TDOCS_TOKEN` > `TENCENT_DOCS_TOKEN` > config)
- `--json` (structured JSON stdout; errors return non-zero exit code with `{ "ok": false, "code": "...", "error": "..." }`)

## Auth & Diagnostics

- `tdocs auth status [--json]` — Show configured profiles, masked tokens, and active default.
- `tdocs auth login [--profile enterprise|personal] [--device] [--default]` — OAuth 2.1 PKCE loopback login (or `--device` flow on Personal).
- `tdocs auth set-token [--profile enterprise|personal] [--default]` — Read Bearer token from stdin (or `--token`) and save to `~/.config/tdocs/config.json` (`0600`).
- `tdocs auth use <enterprise|personal>` — Switch default profile.
- `tdocs auth logout [--profile ...]` — Clear stored credentials for profile.
- `tdocs whoami [--json]` — Current authenticated user (`manage.get_user_info`).
- `tdocs doctor [--json]` — Full health check: MCP initialize + user info + masked token source.

## Files, Folders & Content

- `tdocs ls [mine|shared|spaces|recent|star|trash|<folder-or-space-id-or-url>] [--all] [--count 20] [--offset 0]`
  - Passing a shared space ID or folder ID/URL uses `manage.list_file(list_type=1, parent_id=<id>)`.
- `tdocs search <query> [--ai] [--content] [--owner] [--limit 20] [--offset 0]`
- `tdocs info <id-or-url>` — Metadata, policy, and space info (`manage.query_file_info`).
- `tdocs mkdir <name> [--parent <id-or-url>] [--space <space-id>]` — Title auto-truncated to `<= 36` chars.
- `tdocs read <id-or-url> [--page <page-id>] [--all-pages] [--blocks] [--out <file>]`
  - Auto-paginates `smartcanvas.read`; falls back to `manage.get_content` for non-SmartCanvas docs.
- `tdocs create --title <t> [--type smartcanvas|doc|sheet|smartsheet|slide|mind|flowchart|folder|board] [--from <file>] [--content "<text>"] [--parent <id-or-url>] [--mdx]`
  - Automatically falls back to `manage.create_file(type=8)` + `smartcanvas.overwrite_page` if `create_smartcanvas_by_mdx` rejects a shared-space `parent_id`.
- `tdocs update <id-or-url> --from <file.md> [--append] [--page <page-id>]`
  - Default overwrites page in place (`smartcanvas.overwrite_page`, preserving URL, subpages, attachments). `--append` uses `smartcanvas.edit(action=2)`.
- `tdocs upload <local-file> [--parent <id-or-url>] [--to-smartcanvas] [--raw]`
- `tdocs export <id-or-url> [--format pdf|docx] [--out <path>] [--with-attachments|--text-only]`
- `tdocs mv <id-or-url> <target-folder-id-or-url>`
- `tdocs rename <id-or-url> <new-title>`
- `tdocs cp <id-or-url> [--parent <id-or-url>] [--title <new-title>] [--structure-only]`
- `tdocs rm <id-or-url> [--yes] [--recursive] [--delete-type 1|2|3|4]` — Dry-run unless `--yes`.

## Sharing, Spaces & Wiki

- `tdocs space list` / `tdocs space create <name>` / `tdocs space members <space-id-or-url>`
- `tdocs wiki list` / `create <title> [--desc <d>]` / `tree <space-id> [--parent <id>]` / `search <space-id> <q>` / `read <space-id> <id...>` / `rag <space-id> <q>`
- `tdocs share get <id-or-url>`
- `tdocs share set <id-or-url>` options:
  - Enterprise `--enter-rule`: `edit` (`0`), `view` (`1`), `member-review` (`2`), `admin-review` (`3`), `write` (`4`)
  - Personal/C-side `--policy`: `private` (`0`), `members` (`1`), `public-read` (`2`), `public-write` (`3`), `internal-read` (`6`), `internal-edit` (`7`), `collab-approve` (`8`), `admin-approve` (`9`)
  - Role targeting `--role`: `viewer`, `editor`, `admin`, `non-admin` (default = `viewer,editor`), `all`
  - Security toggles (`on|off`): `--watermark`, `--download`, `--copy`, `--print`, `--comment`, `--duplicate`

## Project Sync (`tdocs sync`)

- `tdocs sync init --dir <dir> --parent <folder-or-space-id-or-url>` — Creates non-secret `.tdocs-sync.json`.
- `tdocs sync status [--dir <dir>]` — Lists clean, locally modified, untracked, and missing files.
- `tdocs sync push [path] [--dir <dir>] [--force] [--dry-run] [--share <enter-rule>]`
  - Mirrors folders, pushes `*.md` as SmartCanvas (embedding local relative images via `manage.upload_image`), and uploads non-Markdown files (`.docx`, `.xlsx`, `.pdf`, etc.).
  - Honors `.gitignore`; skips `.git`, `node_modules`, `.tdocs-sync.json`, hidden dotfiles.
  - Exits `1` if remote conflicts are detected (unless `--force`).
- `tdocs sync pull [path] [--dir <dir>] [--force] [--dry-run] [--no-discover]`
  - Pulls mapped SmartCanvas docs verbatim (lossless MDX) with local conflict protection.
  - Auto-discovers newly created remote teammate folders, SmartCanvas/Doc files (`.md`), and binary files by default (`--no-discover` disables discovery).

## 280-Tool Escape Hatch & Skill Management

- `tdocs tools [pattern] [--refresh]` — Search cached MCP tools (`~/.cache/tdocs/tools-<profile>.json`).
- `tdocs schema <tool-name> [--refresh]` — Print full JSON `inputSchema` + `outputSchema`.
- `tdocs call <tool-name> --json '{"key":"value"}'` (or `--args-file payload.json`) — Invoke any MCP tool directly.
- `tdocs skill path` / `tdocs skill install [--target agents|claude|codex|all|<dir>]`
