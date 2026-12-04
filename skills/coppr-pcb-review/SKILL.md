---
name: coppr-pcb-review
description: Run automated pre-fabrication KiCad PCB design reviews, triage Tier 1 board-killers through Tier 4 info findings, visually inspect annotated PCB board overviews and per-finding crops, and share hosted Coppr Page reports. Use whenever reviewing a KiCad board, checking pre-fab readiness, inspecting PCB layout issues, or downloading PDF/Markdown/ZIP review artifacts.
---

# Pre-Fabrication KiCad PCB Design Review Workflow

Use Coppr's 3-layer progressive PCB review pipeline to catch board-killing electrical, protection, interface, power, and assembly bugs before sending Gerbers to fabrication.

## Core Rules

1. **Triage strictly by severity tier.** Always address **Tier 1 (`board_killer`)** findings first, then **Tier 2 (`high_risk`)**, then **Tier 3 (`medium`)**, and summarize **Tier 4 (`info`)** last.
2. **Visually inspect annotated PCB crops before recommending layout edits.** Whenever a Tier 1 or Tier 2 finding includes `visuals[]` (or board overviews exist in `overview_visuals[]`), call `coppr_get_pcb_review_visual` to inspect the actual annotated PNG directly. Confirm component orientation, trace routing, pad proximity, and callout locations visually instead of relying on text alone.
3. **Cite millimeter coordinates and evidence.** For every finding you discuss or fix, cite its `id`, `tier_label`, affected `components[]` and `nets[]`, `location_mm` (`x`, `y`, `layer`), measured vs. limit values, and datasheet/Coppr Cloud `evidence.citation`.
4. **Always surface the `not_checked` coverage ledger.** Be transparent about any components, nets, or land patterns Coppr could not verify so the engineer knows what still requires manual sign-off.
5. **Share the hosted Coppr Page URL.** When `hosted_report.url` is present, highlight that clickable link so human hardware engineers can open the interactive board map, inspect callouts, and download reports.

## Workflow

### 1. Submit the KiCad Project
- Point `coppr_review_pcb` at either:
  - `project_dir`: a local KiCad project directory containing a `.kicad_pcb` (plus optional `.kicad_sch`, `.kicad_pro`, netlist, BOM, requirements `.md`). Coppr automatically zips the project safely while excluding `.git`, `node_modules`, `*.bak`, `*-backups`, `fp-info-cache`, `.env`, symlinks, and oversized files.
  - `zip_path`: an existing KiCad project `.zip`.
- Choose `mode: "full"` (default, full deterministic + AI review) or `mode: "deterministic"` (fast offline-rule/geometry check only).
- Leave `wait: true` (default) to receive the full structured Layer-A result once the review completes, or set `wait: false` and poll later via `coppr_get_pcb_review`.

### 2. Analyze Verdict & Tiered Findings
- Report the top-level verdict (`ship`, `fix_before_fab`, or `do_not_fab`), tiered counts, and hosted Coppr Page URL.
- Walk through Tier 1 (`board_killer`) and Tier 2 (`high_risk`) findings with concrete, actionable KiCad fixes (refdes, net, exact `(x, y)` mm location, layer, and datasheet justification).
- If you want a compact Markdown brief for PR comments or docs, call `coppr_get_pcb_review` with `format: "markdown"`.

### 3. Inspect Annotated Visuals Directly
- Call `coppr_get_pcb_review_visual` with `review_id` and `asset_name` (such as `top_annotated.png`, `bottom_annotated.png`, or a finding's `fig_..._crop.png`).
- Use what you see in the returned image to validate the exact geometry and refine your recommended fix.

### 4. Export Shareable Reports (Optional)
- When the engineer asks for offline deliverables or release artifacts, call `coppr_download_pcb_report` to save `report.md`, `report.pdf`, or `bundle.zip` locally.
