---
name: coppr-datasheet-parse
description: Parse a local PDF datasheet or manufacturer HTTPS PDF URL into verified page-cited specs, pin tables, package geometry, and KiCad symbols/footprints using Coppr Cloud. Use when a component is missing from the Coppr catalogue or when generating verified KiCad library files from a datasheet.
---

# Datasheet Parsing & KiCad Library Export Workflow

Use Coppr's 5-stage fail-closed datasheet parser (`ingest` -> `extract || figures` -> `verify` -> `package_geometry`) to turn any manufacturer PDF into verified specs and KiCad `.kicad_sym` / `.kicad_mod` files.

## Core Rules & Two-Layer Trust Policy

1. **Check the catalogue first.** Before submitting a billable parse job, call `coppr_get_part` to confirm the component is not already published in Coppr Cloud (and check any existing `ORG OVERRIDE` entries for your organization).
2. **Never duplicate-submit a parse job.** `coppr_parse_datasheet` calls `POST /v1/jobs`, which reserves credits and counts against daily parse quotas. Never blindly resubmit if a job is still running or timed out while polling—poll the existing `job_id` instead.
3. **Layer 1 — Global Coppr Cloud (`catalog.*`) stays strictly deterministic & fail-closed.** Never fabricate or guess component ratings, pinouts, or land-pattern geometry from memory. If the datasheet omits a land pattern or pin electrical types, Coppr explicitly withholds the footprint or marks pins `unspecified` rather than guessing; report what is missing from `export.coppr.reason` and `export.kicad.reason`.
4. **Layer 2 — Resolving `needs_review` / `withheld` items via Private Org Overrides (`coppr_set_org_override`).** When an extracted spec, pin, package, or exported KiCad footprint is marked `needs_review`, `withheld`, or stamped `NEEDS REVIEW`:
   - You **ARE explicitly allowed** to inspect the actual datasheet PDF page yourself (read the cited page / table / mechanical drawing directly), verify the exact printed value, pin function, or pad geometry, and patch the user's local KiCad project files (`.kicad_sym` / `.kicad_mod`) cleanly.
   - **Persist your verified resolution to the team's private org overlay** by calling `coppr_set_org_override` with `cited_page` (>= 1), a verbatim `datasheet_quote` copied from that page, and a concise `reason` (plus `base_part_revision_id` when known). This syncs across devices, teammates, the KiCad Plugin, and MCP **without ever mutating global Coppr Cloud**.
   - Always label these items clearly as **`ORG OVERRIDE`** (distinct from Coppr Cloud `verified`), citing the verified page and verbatim quote.
   - Use `coppr_list_org_overrides` to inspect existing org overrides and `coppr_delete_org_override` to revert an override back to Coppr Cloud's base status.

## Workflow

### 1. Submit the Datasheet
- Gather the target `mpn`, `manufacturer` (strongly recommended), optional `category` hint, and **either** a local PDF `file_path` **or** a manufacturer `https://` PDF `url`.
- Call `coppr_parse_datasheet`:
  - Keep `wait: false` (default) for multi-page datasheets so you get the `job_id` immediately without hitting tool timeouts.
  - Use `wait: true` only for short datasheets or when the user explicitly wants bounded waiting.

### 2. Monitor Progress & Inspect Verified Output
- Call `coppr_get_parse_job` with `job_id`, `include_cost: true`, and `include_result: true`.
- While `status` is `queued` or `running`, report the active step (`ingest`, `extract`, `figures`, `verify`, `package_geometry`), progress percentage, estimated seconds remaining, and live accrued cost (`cost.total_usd`).
- Once `status` is `succeeded`, summarize:
  - Verification tallies (`labels.verified`, `labels.needs_review`) and any `refused_spec_values`.
  - Key verified specs with datasheet page citations.
  - Extracted pins and package geometry (`body`, `pads`, `open_checks`).
  - Final model-free cost (`cost.total_usd`).

### 3. Export KiCad Symbol, Footprint & Coppr Metadata
- Ask or confirm the local target directory (`output_dir`) and call `coppr_export_kicad_part`.
- Report every unpacked `.kicad_sym`, `.kicad_mod`, and `coppr/` metadata file.
- If `needs_review_files` is non-empty, explicitly warn the engineer which files carry `NEEDS REVIEW` markers and cite the page number from `README.md` / `part.json` so they can verify pads before fab.
