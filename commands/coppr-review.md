---
description: Run an automated pre-fabrication Coppr PCB design review on a KiCad project directory or ZIP
argument-hint: "[kicad_project_dir_or_zip] [--deterministic]"
---

Run a Coppr pre-fabrication PCB design review on `$ARGUMENTS`.

1. Determine the target KiCad project:
   - If `$ARGUMENTS` specifies a `.zip` file, pass it as `zip_path`.
   - If `$ARGUMENTS` specifies a directory, pass it as `project_dir`.
   - If no path is provided, check the current working directory for a `.kicad_pcb` file and use it as `project_dir` (or ask the user if none is found).
   - Use `mode: "deterministic"` if `--deterministic` is requested; otherwise use `mode: "full"`.
2. Call `coppr_review_pcb` with `wait: true` and `include_hosted_page: true`.
3. Present the results cleanly:
   - Verdict (`ship`, `fix_before_fab`, or `do_not_fab`), tiered counts, and the hosted interactive Coppr Page URL (`hosted_report.url`) if published.
   - Tier 1 (`board_killer`) and Tier 2 (`high_risk`) findings first, citing component refs, nets, `location_mm` coordinates, measured vs. limit values, datasheet/Coppr Cloud citations, and concrete fixes.
   - Call `coppr_get_pcb_review_visual` on the annotated board overview and top Tier 1/2 finding crops so you visually verify the layout before finalizing your recommendations.
   - Summarize Tier 3/4 findings and the honest `not_checked` coverage ledger.
   - Offer to download `report.pdf`, `report.md`, or `bundle.zip` via `coppr_download_pcb_report`.
