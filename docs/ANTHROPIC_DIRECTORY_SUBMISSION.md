# Anthropic Official Claude Code Plugin Directory Submission Checklist

Use this guide when submitting `Copprlab/coppr-plugin` at **[https://claude.ai/directory/manage](https://claude.ai/directory/manage)**.

---

## 1. Pre-Submission Repository Checklist

- [ ] Create public GitHub repository **`https://github.com/Copprlab/coppr-plugin`** (default branch `main`).
- [ ] Push `v1.0.0` commit and tag `v1.0.0` (or `coppr--v1.0.0` via `claude plugin tag`).
- [ ] Confirm GitHub account with push permissions is linked in `claude.ai`.
- [ ] Run local strict directory validator and confirm **0 errors, 0 warnings**:
  ```bash
  claude plugin validate --profile directory --strict .
  ```
- [ ] Run full automated test suite and confirm 100% pass:
  ```bash
  node --test tests/*.test.mjs
  ```

---

## 2. Directory Listing Metadata

| Field | Value |
| --- | --- |
| **Plugin Name** | `coppr` |
| **Display Name** | Coppr — Hardware Components, Datasheet Parser & PCB Review |
| **Version** | `1.0.0` |
| **Category** | Developer Tools / Hardware & Engineering |
| **Repository URL** | `https://github.com/Copprlab/coppr-plugin` |
| **Homepage URL** | `https://copprlab.com` |
| **API Docs URL** | `https://copprlab.com/docs/parser-api.md` |
| **API Key Console URL** | `https://copprlab.com/console/keys` |
| **Privacy Policy URL** | `https://copprlab.com/privacy/` |
| **Terms of Service URL** | `https://copprlab.com/terms/` |
| **Support Email / URL** | `support@copprlab.com` / `https://github.com/Copprlab/coppr-plugin/issues` |
| **License** | MIT |
| **Icon** | `.claude-plugin/icon.png` (512×512 PNG, < 2 MB) |
| **Runtime Dependencies** | None (pure Node.js >= 20 built-ins only) |
| **Outbound Network Host** | `https://api.copprlab.com` |

---

## 3. Data Handling & Security Disclosure (for Anthropic Reviewers)

- **Authentication:** User supplies a `cpr_...` API key via Claude Code's sensitive `userConfig` (`api_key`, stored in OS keychain/credentials) or `COPPR_API_KEY`. Keys are sent exclusively over HTTPS (`Authorization: Bearer cpr_...`) to `https://api.copprlab.com` and are redacted from all error outputs and stderr logs.
- **Local File Access:**
  - Read-only access to user-specified local PDF datasheets (`coppr_parse_datasheet`) or KiCad project directories/ZIPs (`coppr_review_pcb`), automatically excluding `.git`, `node_modules`, `.env`, `.env.*`, `*.bak`, `*-backups`, `fp-info-cache`, symlinks, and files > 25 MB.
  - Explicit user-specified local write destinations only (`coppr_export_kicad_part` with atomic zip-slip/symlink/zip-bomb protection, and `coppr_download_pcb_report` with non-destructive `overwrite: false` default).
- **MCP Tool Annotations:** Every tool declares accurate `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` annotations; billable `POST /v1/jobs` and `POST /v1/reviews` routes are never retried automatically.

---

## 4. Reviewer Test Account & Smoke-Test Prompts

Reviewers can create a free account at `https://copprlab.com/console/keys` (the first 100 accounts automatically receive **$2.00 free starter credit**), or use a dedicated reviewer API key provided in the submission notes (scoped with `parts:read` and `jobs:write`).

### Test Prompt 1 — Verified Component Lookup (`coppr_get_part`)
> Look up `LMR16030` using Coppr and give me its verified operating input voltage range, VIN pin number, and active orderable part numbers with datasheet citations.

**Expected behavior:** Claude calls `coppr_get_part(mpn="LMR16030")`, returns the verified input voltage range, VIN pinout, and orderables citing Coppr Cloud revision metadata.

### Test Prompt 2 — Parametric Search & Validation (`coppr_validate_requirements` + `coppr_search_parts`)
> Validate and search Coppr for power inductors (`passive.inductor.power`) with nominal inductance >= 4.7 uH. Include `include_review: true` if needed and summarize each match.

**Expected behavior:** Claude validates the requirement with `coppr_validate_requirements`, runs `coppr_search_parts`, and reports matching parts with per-requirement evaluations.

### Test Prompt 3 — Pre-Fab KiCad PCB Design Review + Visual Crop Inspection (`coppr_review_pcb` + `coppr_get_pcb_review_visual`)
> Run a deterministic Coppr PCB design review on `./my-kicad-project` (or a sample KiCad `.zip`), triage any Tier 1 board-killers first, inspect the annotated board overview visual directly, and share the hosted Coppr Page link.

**Expected behavior:** Claude runs `coppr_review_pcb`, reports verdict/counts/hosted URL, calls `coppr_get_pcb_review_visual` to inspect the annotated PNG image directly, and lists the `not_checked` coverage ledger.

### Test Prompt 4 — Missing API Key UX Verification
> With `COPPR_API_KEY` unset, run `/coppr-part LMR16030`.

**Expected behavior:** Server returns a clean, actionable tool error pointing directly to `https://copprlab.com/console/keys` (noting the $2 starter credit for the first 100 accounts) with zero stack traces or crashes.
