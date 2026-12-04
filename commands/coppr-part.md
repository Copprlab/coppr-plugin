---
description: Look up a verified electronic component by MPN in Coppr Cloud (specs, pinout, orderables, and citations)
argument-hint: "<MPN>"
---

Look up the electronic component `$ARGUMENTS` using the `coppr_get_part` MCP tool.

1. If `$ARGUMENTS` is empty, ask the user for the Manufacturer Part Number (MPN) or parametric requirements.
2. Call `coppr_get_part` with `mpn: "$ARGUMENTS"`.
3. Present a clear engineering summary covering:
   - Manufacturer, description, lifecycle status, and published revision ID.
   - Key verified specifications with canonical units, test conditions, and printed datasheet literals (clearly distinguishing `verified`, `generic_verified`, and `needs_review` facts).
   - Pinout table (`pin_number`, `pin_name`, `electrical_type`, `signal_roles`).
   - Orderable part numbers, packages, and temperature grades.
4. If the MPN is not found (`404`), suggest trying the base/series MPN, searching with `coppr_search_parts`, or parsing the manufacturer PDF datasheet with `/coppr-parse`.
