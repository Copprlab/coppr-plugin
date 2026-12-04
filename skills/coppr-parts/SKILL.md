---
name: coppr-parts
description: Look up verified electronic component specifications, pinouts, ratings, orderable part numbers, and parametric search matches in Coppr Cloud. Use whenever designing schematics, checking component pinouts, verifying voltage/current/thermal limits, selecting alternative parts, or building a BOM.
---

# Verified Electronic Component Lookup & Parametric Selection

Use the Coppr MCP tools to ground every hardware decision in page-cited datasheet facts instead of memory.

## Core Rules

1. **Never fabricate or guess component facts.** Do not assume pin numbers, pin functions, absolute maximum ratings, operating ranges, thermal resistance, or package codes from memory—always query Coppr Cloud first.
2. **Distinguish verification statuses clearly.** Every fact carries a status:
   - `verified`: Confirmed against the cited datasheet page via deterministic code checks or independent dual-reader consensus.
   - `generic_verified`: Confirmed against a family/series source rather than an exact orderable variant datasheet.
   - `needs_review`: Extracted and cited, but at least one check remains open—tell the user and quote the `printed` literal and conditions so they can double-check.
   - `withheld`: Blocked by a fail-closed gate; never infer a replacement value.
3. **Always cite provenance.** When reporting a spec or pinout, state the Coppr Cloud MPN, revision ID, canonical value with unit, key test conditions (`spec_type`, `test_condition`), and the `printed` datasheet literal when available.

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
