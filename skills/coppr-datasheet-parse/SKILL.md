---
name: coppr-datasheet-parse
description: Parse a local PDF datasheet or manufacturer HTTPS PDF URL into verified page-cited specs, pin tables, package geometry, and KiCad symbols/footprints using Coppr Cloud. Use when a component is missing from the Coppr catalogue or when generating verified KiCad library files from a datasheet.
---

# Datasheet Parsing & KiCad Library Export Workflow

Use Coppr's 5-stage fail-closed datasheet parser (`ingest` -> `extract || figures` -> `verify` -> `package_geometry`) to turn any manufacturer PDF into verified specs and KiCad `.kicad_sym` / `.kicad_mod` files.

## Core Rules

1. **Check the catalogue first.** Before submitting a billable parse job, call `coppr_get_part` to confirm the component is not already published in Coppr Cloud.
2. **Never duplicate-submit a parse job.** `coppr_parse_datasheet` calls `POST /v1/jobs`, which reserves credits and counts against daily parse quotas. Never blindly resubmit if a job is still running or timed out while polling—poll the existing `job_id` instead.
3. **Respect `needs_review` and `NEEDS REVIEW` flags.** If a parsed spec, pin, or exported KiCad footprint is marked `needs_review` or stamped `NEEDS REVIEW`, surface the open checks and cited datasheet page to the user before they place the part on a fabrication-bound PCB.
4. **Never invent missing geometry or pin types.** If the datasheet has no land pattern or omits pin electrical types, Coppr explicitly withholds the footprint or marks pins `unspecified` rather than guessing. Report what is missing from `export.coppr.reason` and `export.kicad.reason`.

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
