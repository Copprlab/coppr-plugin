---
name: coppr-parts
description: Look up verified electronic component specifications, pinouts, ratings, orderable part numbers, and parametric search matches in Coppr Cloud. Use whenever designing schematics, checking component pinouts, verifying voltage/current/thermal limits, selecting alternative parts, or building a BOM.
---

# Verified Electronic Component Lookup & Parametric Selection

Use the Coppr MCP tools to ground every hardware decision in page-cited datasheet facts instead of memory.

## Core Rules & Two-Layer Trust Policy

1. **Layer 1 — Global Coppr Cloud (`catalog.*`) is strictly deterministic; never fabricate or guess from memory.** Do not assume pin numbers, pin functions, absolute maximum ratings, operating ranges, thermal resistance, or package dimensions from memory—always query Coppr Cloud first with `coppr_get_part` or `coppr_search_parts`.
2. **Distinguish verification statuses & provenance clearly.** Every fact or item carries its verification state:
   - `verified`: Confirmed against the cited datasheet page via Coppr's deterministic code checks or independent dual-reader consensus.
   - `generic_verified`: Confirmed against a family/series source rather than an exact orderable variant datasheet.
   - `needs_review`: Extracted and cited, but at least one deterministic check remains open—quote the `printed` literal, conditions, and open checks.
   - `withheld`: Blocked by a fail-closed gate in global Coppr Cloud; never invent a value from memory.
   - **`ORG OVERRIDE`** (`effective_status: "org_override"` / `org_overrides[]`): A **private, organization-scoped resolution** verified directly against the cited datasheet PDF page by a teammate or coding agent. Always distinguish `ORG OVERRIDE` from Coppr Cloud `verified`, report the `cited_page`, verbatim `datasheet_quote`, and resolver, and warn the user whenever `stale_against_cloud_revision: true` (Coppr Cloud later published a newer revision).
3. **Layer 2 — Resolving `needs_review` or `withheld` items against the actual PDF.** When a needed spec, pin, package, or orderable is `needs_review` or `withheld`, you **ARE explicitly allowed** to inspect the actual datasheet PDF page yourself, verify the exact printed value/pin/geometry, patch the user's local KiCad project files (`.kicad_sym` / `.kicad_mod`), **and** save the page-cited resolution to the user's private org overlay with `coppr_set_org_override` (requiring `cited_page >= 1`, verbatim `datasheet_quote`, and `reason`). This syncs across devices, teammates, the KiCad Plugin, and MCP without ever mutating global Coppr Cloud. Use `coppr_list_org_overrides` to review active overrides and `coppr_delete_org_override` to revert one.
4. **Always cite provenance.** When reporting a spec or pinout, state the Coppr Cloud MPN, revision ID, canonical value with unit, key test conditions (`spec_type`, `test_condition`), the `printed` datasheet literal, and whether it comes from Coppr Cloud (`verified`) or a private `ORG OVERRIDE`.

## Workflow

### 1. Direct MPN Lookup
- Call `coppr_get_part` with the base or published MPN (e.g., `LMR16030`, `NRS4018T2R2MDGJ`).
- If an exact orderable suffix (e.g., tape-and-reel code) returns `404 not_found`, retry with the base series MPN or inspect `orderables` from a family search.
- If the part is not yet in the published catalogue, offer to parse the manufacturer datasheet using `coppr_parse_datasheet` (see the `coppr-datasheet-parse` skill).

### 2. Parametric Part Selection
1. When searching by electrical/mechanical constraints, call `coppr_validate_requirements` first if you are unsure of the canonical `fact_key`, allowed `operator` (`eq`, `gt`, `gte`, `lt`, `lte`, `range_contains`, `min_gte`, `max_lte`), or unit dimension.
2. Call `coppr_search_parts` with `category`, validated `requirements`, and an appropriate `limit`.
3. If strict search (`include_review: false`) returns zero matches, re-run with `include_review: true` and clearly flag any `needs_review` facts in your comparison table.
4. Review each candidate's `evaluation[]` array closely—note any requirement marked `not evaluable` (for example, when a datasheet prints only a typical value without min/max bounds).
5. Call `coppr_get_part` on top candidates to verify full pinouts, absolute maximum ratings, and active orderable codes before recommending a part.
