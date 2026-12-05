# Coppr — Official Claude Code Plugin & MCP Server

Verified electronic component specs, fail-closed datasheet parsing into KiCad libraries, and automated pre-fabrication KiCad PCB design reviews—directly inside Claude Code, Cursor, Codex, Antigravity, or any MCP client.

- **Zero runtime dependencies:** Pure Node.js ESM (`node >= 20`, no `npm install` required; cold start in < 30 ms on Windows, macOS, and Linux).
- **Grounded hardware engineering:** Every component spec, pinout, and PCB review finding cites the source datasheet page or verified Coppr Cloud revision—never hallucinated ratings or pad coordinates.
- **Native visual PCB inspection:** `coppr_get_pcb_review_visual` returns annotated PCB overview and per-finding crop PNGs as native MCP `image` content blocks so your agent visually inspects traces, pads, and callouts directly.
- **Interactive hosted Coppr Pages:** Share clickable, token-gated interactive PCB review reports (`https://copprlab.com/r/<slug>/?t=...`) with human hardware engineers.

---

## Get an API Key ($2 Starter Credit — First 100 Accounts)

1. Sign in with Google at **[copprlab.com/console/keys](https://copprlab.com/console/keys)** — the first 100 accounts include **$2.00 free starter credit**.
2. Create an API key (`cpr_...`) with:
   - `parts:read` — catalogue lookup, parametric search, requirement validation, and reading PCB review results/visuals.
   - `jobs:write` — submitting datasheet parse jobs and PCB reviews.

---

## Installation

### 1. Claude Code (Official Plugin)

Install directly inside Claude Code:

```text
/plugin install coppr --marketplace Copprlab/coppr-plugin
```

Or from your terminal via the Anthropic Claude Code Plugin Directory:

```bash
claude plugin install coppr
claude plugin configure coppr
```

When prompted by `claude plugin configure coppr`, enter your `cpr_...` API key (stored securely via Claude Code's sensitive `userConfig`).

Alternatively, test locally from a cloned checkout:

```bash
git clone https://github.com/Copprlab/coppr-plugin.git
claude --plugin-dir ./coppr-plugin
```

### 2. Cursor

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "coppr": {
      "command": "node",
      "args": ["/absolute/path/to/coppr-plugin/server/index.mjs"],
      "env": {
        "COPPR_API_KEY": "cpr_your_api_key_here"
      }
    }
  }
}
```

### 3. OpenAI Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.coppr]
command = "node"
args = ["/absolute/path/to/coppr-plugin/server/index.mjs"]

[mcp_servers.coppr.env]
COPPR_API_KEY = "cpr_your_api_key_here"
```

### 4. Antigravity & Standalone MCP Clients

Any MCP-compatible client (`2024-11-05` or `2025-03-26` stdio JSON-RPC 2.0) can launch the server directly with zero package installation:

```json
{
  "mcpServers": {
    "coppr": {
      "command": "node",
      "args": ["/absolute/path/to/coppr-plugin/server/index.mjs"],
      "env": {
        "COPPR_API_KEY": "cpr_your_api_key_here"
      }
    }
  }
}
```

### Automatic API Key Resolution Order

The MCP server resolves your API key in this order (and **never** logs or echoes it):

1. Claude Code plugin configuration (`CLAUDE_PLUGIN_OPTION_API_KEY` / `userConfig.api_key`)
2. `COPPR_API_KEY` environment variable
3. Shared local config file (`~/.config/coppr/config.json`)
4. **Coppr for KiCad** config file (`%APPDATA%\coppr-kicad\config.json` on Windows, `~/.config/coppr-kicad/config.json` on macOS/Linux) — if you already use Coppr for KiCad, authentication works automatically!

Set `COPPR_API_BASE_URL` to override the API host (defaults to `https://api.copprlab.com`; HTTPS is enforced for all non-loopback hosts).

---

## MCP Tools (13)

| Tool | Endpoint | Description |
| --- | --- | --- |
| `coppr_get_part` | `GET /v1/parts` | Look up a verified component by MPN (specs, pinout, categories, orderables, citations, and private `ORG OVERRIDE` overlays). |
| `coppr_search_parts` | `POST /v1/search` | Parametric component search by category and requirements with per-requirement evaluations. |
| `coppr_validate_requirements` | `POST /v1/requirements/validate` | Validate fact keys, operators, and units against Coppr's canonical vocabulary. |
| `coppr_parse_datasheet` | `POST /v1/jobs` | Submit a local PDF (`file_path`) or HTTPS PDF URL (`url`) to Coppr's 5-stage fail-closed parser. |
| `coppr_get_parse_job` | `GET /v1/jobs/{id}`, `/cost`, `/result` | Inspect live parse progress, model-free USD cost, and verified extracted results. |
| `coppr_export_kicad_part` | `GET /v1/jobs/{id}/export` | Safely unpack `.kicad_sym`, `.kicad_mod`, `coppr/` metadata, `part.json`, and `facts.csv`. |
| `coppr_review_pcb` | `POST /v1/reviews` | Auto-zip a local KiCad project directory (or upload an existing `.zip`) for pre-fab PCB review. |
| `coppr_get_pcb_review` | `GET /v1/reviews/{id}/result` | Fetch compact tiered JSON (`coppr.pcb_review_api_result/1`) or Markdown brief + hosted Coppr Page URL. |
| `coppr_get_pcb_review_visual` | `GET /v1/reviews/{id}/assets/{name}` | Fetch an annotated PCB overview or finding crop as a native MCP `image` content block. |
| `coppr_download_pcb_report` | `GET /v1/reviews/{id}/report.*` | Download `report.md`, `report.pdf`, or `bundle.zip` locally. |
| `coppr_list_org_overrides` | `GET /v1/overrides`, `GET /v1/parts/{mpn}/overrides` | List private organization-scoped datasheet overrides (optionally filtered by MPN). |
| `coppr_set_org_override` | `PUT /v1/parts/{mpn}/overrides` | Save a page-cited private organization override (`cited_page`, verbatim `datasheet_quote`, `reason`) without mutating global Coppr Cloud. |
| `coppr_delete_org_override` | `DELETE /v1/parts/{mpn}/overrides/{id}` | Delete a private organization override and restore Coppr Cloud's base status. |

---

## Slash Commands & Skills (Claude Code)

### Slash Commands
- `/coppr-part <MPN>` — Look up a verified component's specs, pinout, and orderables.
- `/coppr-parse <MPN> <pdf_path_or_https_url> [manufacturer]` — Parse a datasheet into verified specs and KiCad files.
- `/coppr-review [kicad_project_dir_or_zip] [--deterministic]` — Run a pre-fab KiCad PCB design review, visually inspect annotated crops, and triage Tier 1 board-killers.

### Auto-Triggered Skills
- **`coppr-parts`** — Grounds schematic design, pinout checks, and parametric part selection in verified Coppr Cloud facts.
- **`coppr-datasheet-parse`** — Guides safe datasheet submission, polling, cost visibility, and KiCad library export while respecting `NEEDS REVIEW` flags.
- **`coppr-pcb-review`** — Guides tiered pre-fab triage, direct visual crop inspection, `not_checked` transparency, and hosted report sharing.

---

## Security & Local Safety Guarantees

- **Zero credential leakage:** API keys are masked/redacted from every error message and diagnostic line and are never written to stdout or project folders.
- **HTTPS enforcement:** Plaintext HTTP is rejected for any non-loopback host (`localhost`, `127.0.0.1`, `::1` only).
- **Safe KiCad project packing (`coppr_review_pcb`):** Automatically skips `.git`, `node_modules`, `*.bak`, `*-backups`, `fp-info-cache`, `.env`, `.env.*`, lockfiles, symlinks, files > 25 MB, and enforces a 45 MB / 500-file cap.
- **Hardened archive extraction (`coppr_export_kicad_part`):** Atomically validates every ZIP entry in memory before writing to disk—rejecting zip-slip (`..`), absolute paths, drive letters, symbolic links, encrypted entries, CRC mismatches, and decompression bombs.
- **No duplicate billable submissions:** `POST /v1/jobs` and `POST /v1/reviews` are never retried automatically.

---

## Testing & Development

Requires Node.js >= 20 (`npm install` is not needed):

```bash
node --test tests/*.test.mjs
```

Validate the Claude Code plugin manifest and directory rules:

```bash
claude plugin validate --profile directory --strict .
```

---

## Links & Policies

- **API Console & Keys:** [https://copprlab.com/console/keys](https://copprlab.com/console/keys)
- **Parser & Review API Docs:** [https://copprlab.com/docs/parser-api.md](https://copprlab.com/docs/parser-api.md)
- **Privacy Policy:** [https://copprlab.com/privacy/](https://copprlab.com/privacy/)
- **Terms of Service:** [https://copprlab.com/terms/](https://copprlab.com/terms/)
- **Support:** [support@copprlab.com](mailto:support@copprlab.com)
- **License:** [MIT](./LICENSE)
