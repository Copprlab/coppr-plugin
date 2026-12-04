---
description: Parse a local datasheet PDF or HTTPS URL into verified specs and KiCad library files
argument-hint: "<MPN> <pdf_path_or_https_url> [manufacturer]"
---

Parse a component datasheet via Coppr Cloud using `$ARGUMENTS`.

1. Extract the `mpn`, PDF source (`file_path` if a local path, or `url` if starting with `https://`), and optional `manufacturer` and `category` from `$ARGUMENTS`. If required arguments are missing, ask the user before submitting.
2. First call `coppr_get_part` for the MPN to check whether the part is already published in Coppr Cloud (avoiding unnecessary parse credits if it already exists and meets the user's needs).
3. If parsing is needed, call `coppr_parse_datasheet` once (never duplicate-submit). Keep `wait: false` unless the user explicitly asks to wait, and report the `job_id`, status, and how to check progress with `coppr_get_parse_job`.
4. Once a job succeeds, summarize verified vs. `needs_review` specs, pins, package geometry, and cost, and offer to unpack the KiCad symbol/footprint archive into a local folder via `coppr_export_kicad_part` (highlighting any `NEEDS REVIEW` flags).
