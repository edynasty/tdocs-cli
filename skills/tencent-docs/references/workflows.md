# Common Workflows & Recipes

## 1. Sync a Local Project Directory with a Team Shared Space

```bash
# Step 1: Find the shared space ID
tdocs space list --json

# Step 2: Initialize sync binding (creates .tdocs-sync.json — safe, contains no tokens)
tdocs sync init --dir ./docs --parent <SHARED_SPACE_OR_FOLDER_ID> --json

# Step 3: Preview changes before writing
tdocs sync push --dir ./docs --dry-run --json

# Step 4: Push *.md (in-place SmartCanvas update preserves teammate URLs!) + binaries (.pdf/.docx/.xlsx)
tdocs sync push --dir ./docs --share edit --json

# Step 5: Pull teammate edits verbatim (MDX) and auto-discover new teammate docs in the folder
tdocs sync pull --dir ./docs --json
```

If `sync push` reports a conflict (`Remote document changed since last sync`):
1. Run `tdocs sync pull --dir ./docs` or `tdocs read <file-id>` to inspect teammate edits.
2. Merge locally, then re-run `tdocs sync push`. Only pass `--force` after explicit confirmation.

## 2. Lock Down Document Sharing Without Breaking Admin Rights

```bash
# Inspect current rules first
tdocs share get https://corp.docs.qq.com/aio/DQ123456 --json

# Enterprise members can edit online; enable watermark; block download & copy for viewer+editor (admin stays intact)
tdocs share set https://corp.docs.qq.com/aio/DQ123456 \
  --enter-rule edit --watermark on --download off --copy off --json

# Verify updated privileges
tdocs share get https://corp.docs.qq.com/aio/DQ123456 --json
```

## 3. Safe Document Deletion

```bash
# Always preview first (dry-run shows title and does NOT delete)
tdocs rm DQ999999 --json

# Only after confirming the right document and user intent:
tdocs rm DQ999999 --yes --json
```

## 4. Edit a SmartCanvas Containing `<Unsupported .../>` Attachments

If `tdocs read <id>` returns `<Unsupported .../>` tags, `tdocs update` (which calls `smartcanvas.overwrite_page`) will fail fast to protect attachments. Use block-level editing instead:

```bash
# 1. Inspect block IDs
tdocs read <id> --blocks --json

# 2. Check exact smartcanvas.edit schema
tdocs schema smartcanvas.edit --json

# 3. Insert or update targeted block (action: 1=BEFORE, 2=AFTER, 3=DELETE, 4=UPDATE)
tdocs call smartcanvas.edit --json '{"file_id":"<id>","action":2,"id":"<anchor-block-id>","content":"## New Section\nDetails here."}'
```

## 5. Operate SmartSheet / Sheet / Doc / Slide via the 280-Tool Escape Hatch

Never guess tool parameter names. Discover → inspect schema → call:

```bash
# 1. Find relevant tools
tdocs tools smartsheet --json

# 2. Read exact required fields for table/field/record tools
tdocs schema smartsheet.list_tables --json
tdocs schema smartsheet.list_fields --json
tdocs schema smartsheet.list_records --json
tdocs schema smartsheet.add_records --json

# 3. Inspect tables & fields first, then query or write records
tdocs call smartsheet.list_tables --json '{"file_id":"DQ888888"}'
tdocs call smartsheet.list_fields --json '{"file_id":"DQ888888","sheet_id":"<sheet_id>"}'
tdocs call smartsheet.list_records --json '{"file_id":"DQ888888","sheet_id":"<sheet_id>"}'
tdocs call smartsheet.add_records --json '{"file_id":"DQ888888","sheet_id":"<sheet_id>","records":[{"values":{"<field>":"<value>"}}]}'
```

## 6. Onboard a Teammate (macOS / Linux / Windows)

```bash
npm install -g tdocs-cli
tdocs skill install --target all
# Or install directly from GitHub:
# npm install -g git+https://github.com/edynasty/tdocs-cli.git
# Then paste token from https://saas.docs.qq.com/scenario/open-claw.html:
printf '%s' '<TOKEN>' | tdocs auth set-token --profile enterprise --default
tdocs doctor
```
