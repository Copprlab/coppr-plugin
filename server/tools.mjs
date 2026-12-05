/**
 * The 13 Coppr MCP tool schemas and handlers.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CopprApiError } from "./client.mjs";
import { redactSecrets } from "./config.mjs";
import {
  packKicadProjectDir,
  safeExtractZipBuffer,
  validateKicadZipBuffer,
} from "./zip.mjs";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OVERRIDE_TARGET_KINDS = new Set(["spec", "pin", "package", "orderable"]);
const OVERRIDE_RESOLVED_BY_TYPES = new Set(["user", "agent"]);
const SAFE_ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(png|svg|jpg|jpeg|webp)$/i;
const MAX_PDF_UPLOAD_BYTES = 40 * 1024 * 1024; // 40 MB (matches server limit)
const MAX_ZIP_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB (matches server limit)
const MAX_REPORT_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100 MB safety cap
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const REQUIREMENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["fact_key", "operator", "value"],
  properties: {
    fact_key: {
      type: "string",
      description: "Canonical Coppr catalogue fact key, e.g. 'passive.inductance.nominal' or 'electrical.input_voltage.operating'.",
    },
    operator: {
      type: "string",
      description: "Comparison operator allowed for the fact kind, e.g. 'eq', 'gt', 'gte', 'lt', 'lte', 'range_contains', 'min_gte', 'max_lte'.",
    },
    value: {
      description: "Target value to compare against (number, string, boolean, or range array depending on operator).",
    },
    unit: {
      type: "string",
      description: "Optional physical unit matching the fact's dimension, e.g. 'uH', 'mA', 'V', 'kHz', 'degC'.",
    },
  },
};

export const TOOL_DEFINITIONS = [
  {
    name: "coppr_get_part",
    title: "Get Verified Electronic Component",
    description:
      "Look up a verified electronic component by MPN in the Coppr Cloud catalogue (GET /v1/parts). Returns page-cited electrical/thermal specs with canonical units, pinout with electrical types and signal roles, categories, orderable part numbers, and verification statuses.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mpn"],
      properties: {
        mpn: {
          type: "string",
          description: "Manufacturer Part Number (base/series or published MPN, e.g. 'LMR16030', 'NRS4018T2R2MDGJ').",
        },
      },
    },
    annotations: {
      title: "Get Verified Electronic Component",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_search_parts",
    title: "Search Coppr Component Catalogue",
    description:
      "Run a parametric search across verified electronic components in Coppr Cloud (POST /v1/search) by category and requirements. Returns matching parts with per-requirement evaluations (matched, not matched, or not evaluable with reason). Validate requirements first with coppr_validate_requirements if unsure about fact keys or operators.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        category: {
          type: "string",
          description: "Coppr category code, e.g. 'passive.inductor.power', 'passive.resistor', 'integrated_circuit.power_management.converter.buck_regulator'.",
        },
        requirements: {
          type: "array",
          items: REQUIREMENT_SCHEMA,
          description: "List of parametric requirements every returned part must satisfy.",
        },
        include_review: {
          type: "boolean",
          default: false,
          description: "When true, also return parts that still have some 'needs_review' rows. Recommended if strict search returns zero matches.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Maximum number of matching parts to return (1 to 200, default 50).",
        },
      },
    },
    annotations: {
      title: "Search Coppr Component Catalogue",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_validate_requirements",
    title: "Validate Component Requirements",
    description:
      "Validate component or design requirements against Coppr's canonical fact vocabulary (POST /v1/requirements/validate). Checks whether each fact_key exists, whether the operator applies to that fact kind, and whether the unit matches the fact's physical dimension, returning allowed operators and canonical units.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["requirements"],
      properties: {
        requirements: {
          type: "array",
          minItems: 1,
          items: REQUIREMENT_SCHEMA,
          description: "Requirements to check against Coppr's vocabulary.",
        },
        category: {
          type: "string",
          description: "Optional category code to validate fact keys against that category's vocabulary.",
        },
      },
    },
    annotations: {
      title: "Validate Component Requirements",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_parse_datasheet",
    title: "Parse Component Datasheet",
    description:
      "Submit a local PDF datasheet (file_path) or manufacturer HTTPS PDF URL (url) to Coppr's 5-stage fail-closed datasheet parser (POST /v1/jobs). Extracts and deterministically verifies specs, pins, tables, SPICE3 circuits, and package land patterns. Consumes parse quota/credits and is NEVER retried automatically. Set wait: true for bounded polling, or omit/false to get job_id immediately and poll with coppr_get_parse_job.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mpn"],
      properties: {
        mpn: {
          type: "string",
          description: "Manufacturer Part Number the datasheet is being parsed for, e.g. 'TPS54331' or 'RK73H'.",
        },
        manufacturer: {
          type: "string",
          description: "Component manufacturer name, e.g. 'Texas Instruments', 'Bourns', 'KOA Speer'. Strongly recommended (defaults to 'Unknown' if omitted).",
        },
        file_path: {
          type: "string",
          description: "Absolute or relative path to a local PDF datasheet (up to 40 MB). Provide exactly one of file_path or url.",
        },
        url: {
          type: "string",
          description: "Manufacturer HTTPS URL pointing directly to a PDF datasheet. Provide exactly one of file_path or url.",
        },
        category: {
          type: "string",
          description: "Optional Coppr category code hint to guide extraction (e.g. 'passive.resistor').",
        },
        wait: {
          type: "boolean",
          default: false,
          description: "If true, poll until completion or timeout_seconds. Default false (datasheet parsing can take several minutes; poll asynchronously with coppr_get_parse_job).",
        },
        timeout_seconds: {
          type: "number",
          minimum: 1,
          maximum: 600,
          default: 120,
          description: "Maximum seconds to poll when wait is true (default 120, max 600).",
        },
        poll_interval_seconds: {
          type: "number",
          minimum: 0.05,
          maximum: 30,
          default: 5,
          description: "Seconds between status polls when wait is true (default 5).",
        },
      },
    },
    annotations: {
      title: "Parse Component Datasheet",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_get_parse_job",
    title: "Get Datasheet Parse Job Status & Result",
    description:
      "Inspect a Coppr datasheet parse job's live status, active pipeline steps, progress estimate, model-free cost summary (/cost), and structured verified facts, pins, packages, and export manifest (/result) once succeeded.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "The job_id returned by coppr_parse_datasheet.",
        },
        include_cost: {
          type: "boolean",
          default: true,
          description: "Include the model-free USD cost and token/OCR metrics from /cost (default true).",
        },
        include_result: {
          type: "boolean",
          default: true,
          description: "When status is 'succeeded', also fetch verified specs, pins, packages, and export manifest from /result (default true).",
        },
      },
    },
    annotations: {
      title: "Get Datasheet Parse Job Status & Result",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_export_kicad_part",
    title: "Export Parsed Part to KiCad Files",
    description:
      "Download a succeeded parse job's export archive (GET /v1/jobs/{job_id}/export) and safely unpack .kicad_sym symbols, .kicad_mod footprints, coppr/ component metadata, part.json, facts.csv, and README.md into a local directory. Enforces strict zip-slip, symlink, drive-prefix, and size-bomb protection, and flags any draft NEEDS REVIEW footprints.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id", "output_dir"],
      properties: {
        job_id: {
          type: "string",
          description: "The succeeded parse job_id to export.",
        },
        output_dir: {
          type: "string",
          description: "Local directory path where the export files will be unpacked (created if missing).",
        },
        overwrite: {
          type: "boolean",
          default: false,
          description: "Whether to overwrite existing files in output_dir (default false).",
        },
      },
    },
    annotations: {
      title: "Export Parsed Part to KiCad Files",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_review_pcb",
    title: "Run Automated KiCad PCB Design Review",
    description:
      "Submit a KiCad PCB project for an automated pre-fabrication design review (POST /v1/reviews). Accepts either a local KiCad project directory (project_dir, cleanly zipped automatically while skipping .git, node_modules, *.bak, *-backups, fp-info-cache, .env, files >25 MB, total >45 MB) or an existing .zip archive (zip_path). By default waits for completion and returns tiered findings (Tier 1 board-killers through Tier 4 info), millimeter coordinates, datasheet/Coppr Cloud citations, annotated visual asset names, and a hosted interactive Coppr Page URL.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        project_dir: {
          type: "string",
          description: "Path to a local KiCad project directory containing a .kicad_pcb file. Provide exactly one of project_dir or zip_path.",
        },
        zip_path: {
          type: "string",
          description: "Path to an existing .zip archive containing a KiCad project (.kicad_pcb). Provide exactly one of project_dir or zip_path.",
        },
        mode: {
          type: "string",
          enum: ["full", "deterministic"],
          default: "full",
          description: "'full' runs complete deterministic + AI-assisted PCB review (default); 'deterministic' runs strictly rule/geometry checks only.",
        },
        title: {
          type: "string",
          description: "Optional display title override for the board review and hosted report.",
        },
        include_hosted_page: {
          type: "boolean",
          default: true,
          description: "Publish an interactive private hosted Coppr Page report (default true).",
        },
        share_mode: {
          type: "string",
          enum: ["private_token", "email_gated"],
          default: "private_token",
          description: "Access control mode for the hosted Coppr Page ('private_token' signed link or 'email_gated').",
        },
        wait: {
          type: "boolean",
          default: true,
          description: "Wait for the PCB review to finish and return the full Layer-A result (default true).",
        },
        timeout_seconds: {
          type: "number",
          minimum: 1,
          maximum: 600,
          default: 300,
          description: "Maximum seconds to wait for review completion when wait is true (default 300, max 600).",
        },
        poll_interval_seconds: {
          type: "number",
          minimum: 0.05,
          maximum: 30,
          default: 3,
          description: "Seconds between status polls when wait is true (default 3).",
        },
      },
    },
    annotations: {
      title: "Run Automated KiCad PCB Design Review",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_get_pcb_review",
    title: "Get PCB Review Status or Findings",
    description:
      "Retrieve a PCB review's live status or, once completed, its compact Layer-A review result (GET /v1/reviews/{review_id}/result) in structured JSON or agent-ready Markdown. Includes verdict ('ship', 'fix_before_fab', 'do_not_fab'), tiered counts, severity-ordered findings with location_mm, citations, visuals[] asset names, not_checked ledger, and hosted Coppr Page URL.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["review_id"],
      properties: {
        review_id: {
          type: "string",
          description: "The review_id returned by coppr_review_pcb (e.g. 'rev_...').",
        },
        format: {
          type: "string",
          enum: ["json", "markdown"],
          default: "json",
          description: "Output format for a completed review: 'json' (default, structured coppr.pcb_review_api_result/1) or 'markdown' (agent-ready Markdown brief).",
        },
      },
    },
    annotations: {
      title: "Get PCB Review Status or Findings",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_get_pcb_review_visual",
    title: "Inspect Annotated PCB Review Visual",
    description:
      "Fetch an annotated PCB board overview or per-finding cropped PNG visual (GET /v1/reviews/{review_id}/assets/{asset_name}) and return both a structured caption and a native MCP image content block so you can visually inspect traces, pads, callout boxes, and component placement directly.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["review_id", "asset_name"],
      properties: {
        review_id: {
          type: "string",
          description: "The review_id returned by coppr_review_pcb.",
        },
        asset_name: {
          type: "string",
          description: "Visual asset filename from overview_visuals or findings[].visuals (e.g. 'top_annotated.png', 'bottom_annotated.png', 'fig_review_power_buck_hot_loop_crop.png').",
        },
      },
    },
    annotations: {
      title: "Inspect Annotated PCB Review Visual",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_download_pcb_report",
    title: "Download PCB Review Report Artifact",
    description:
      "Download a completed PCB review artifact — Markdown brief (report.md), typeset PDF report (report.pdf), or complete artifact bundle (bundle.zip) — to a local output path.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["review_id", "artifact", "output_path"],
      properties: {
        review_id: {
          type: "string",
          description: "The succeeded review_id whose artifact should be downloaded.",
        },
        artifact: {
          type: "string",
          enum: ["report.md", "report.pdf", "bundle.zip"],
          description: "Artifact to download: 'report.md', 'report.pdf', or 'bundle.zip'.",
        },
        output_path: {
          type: "string",
          description: "Destination file path (or an existing directory path, in which case '<review_id>-<artifact>' is written inside it).",
        },
        overwrite: {
          type: "boolean",
          default: false,
          description: "Whether to overwrite an existing destination file (default false).",
        },
      },
    },
    annotations: {
      title: "Download PCB Review Report Artifact",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_list_org_overrides",
    title: "List Private Organization Part Overrides",
    description:
      "List private organization-scoped datasheet overrides saved for your team (GET /v1/overrides or GET /v1/parts/{mpn}/overrides). Optionally filter by MPN. Returns page-cited resolutions for specs, pins, packages, and orderables without ever mutating global Coppr Cloud.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        mpn: {
          type: "string",
          description: "Optional Manufacturer Part Number filter (case-insensitive, e.g. 'LMR16030'). Omit to list all org overrides.",
        },
      },
    },
    annotations: {
      title: "List Private Organization Part Overrides",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_set_org_override",
    title: "Save Private Organization Part Override",
    description:
      "Create or update a private organization-scoped override for a needs_review or withheld spec, pin, package, or orderable (PUT /v1/parts/{mpn}/overrides) after inspecting the actual datasheet PDF page yourself. Requires cited_page (>= 1), a verbatim datasheet_quote, and a reason. Syncs across devices, teammates, KiCad Plugin, and MCP without ever mutating global Coppr Cloud.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mpn", "target_kind", "target_key", "override_value", "cited_page", "datasheet_quote", "reason"],
      properties: {
        mpn: {
          type: "string",
          description: "Manufacturer Part Number (e.g. 'TPS54331DR', 'LMR16030').",
        },
        target_kind: {
          type: "string",
          enum: ["spec", "pin", "package", "orderable"],
          description: "Target item category: 'spec', 'pin', 'package', or 'orderable'.",
        },
        target_key: {
          type: "string",
          description: "Canonical identifier: fact_key for 'spec', pin_number for 'pin', package_name/drawing_id for 'package', or ordering_code for 'orderable'.",
        },
        override_value: {
          description: "Verified JSON value for the override (object, number, string, boolean, or array — e.g. {min: 510, typ: 570, max: 630, unit: 'kHz'} or {pin_name: 'VIN', electrical_type: 'power_in'}).",
        },
        cited_page: {
          type: "integer",
          minimum: 1,
          description: "1-based datasheet page number where the printed value was verified.",
        },
        datasheet_quote: {
          type: "string",
          description: "Verbatim text quote from the cited datasheet page proving the override value.",
        },
        reason: {
          type: "string",
          description: "Concise engineering reason explaining why this override resolves the needs_review or withheld item.",
        },
        resolved_by_type: {
          type: "string",
          enum: ["agent", "user"],
          default: "agent",
          description: "Who verified the override against the PDF ('agent' by default, or 'user').",
        },
        resolved_by_label: {
          type: "string",
          description: "Optional human or agent identifier (e.g. 'claude-code', 'cursor', 'codex', or engineer email).",
        },
        manufacturer: {
          type: "string",
          description: "Optional component manufacturer name (e.g. 'Texas Instruments').",
        },
        base_part_revision_id: {
          type: "integer",
          minimum: 1,
          description: "Optional Coppr Cloud part revision ID this override was created against (enables stale-revision detection if Cloud later publishes a newer revision).",
        },
      },
    },
    annotations: {
      title: "Save Private Organization Part Override",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "coppr_delete_org_override",
    title: "Delete Private Organization Part Override",
    description:
      "Delete a private organization-scoped part override by UUID (DELETE /v1/parts/{mpn}/overrides/{override_id}), restoring Coppr Cloud's base verification status for that item.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mpn", "override_id"],
      properties: {
        mpn: {
          type: "string",
          description: "Manufacturer Part Number the override belongs to.",
        },
        override_id: {
          type: "string",
          description: "UUID of the override to remove (from coppr_list_org_overrides or coppr_get_part).",
        },
      },
    },
    annotations: {
      title: "Delete Private Organization Part Override",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

function validateSafeId(id, fieldName) {
  const cleaned = typeof id === "string" ? id.trim() : "";
  if (!cleaned || !SAFE_ID_RE.test(cleaned) || cleaned.includes("..")) {
    throw new Error(`Invalid ${fieldName}: must contain only letters, digits, '.', '_', or '-'.`);
  }
  return cleaned;
}

function resolveSafeAssetName(reviewId, rawAssetName) {
  let candidate = typeof rawAssetName === "string" ? rawAssetName.trim() : "";
  // Convenience: if the caller copied visuals[].url verbatim (e.g. "/v1/reviews/<id>/assets/foo.png"),
  // accept ONLY the exact prefix for this same reviewId.
  const expectedPrefix = `/v1/reviews/${reviewId}/assets/`;
  if (candidate.startsWith(expectedPrefix)) {
    candidate = candidate.slice(expectedPrefix.length);
  }
  if (
    !candidate ||
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate.includes("..") ||
    candidate.includes("\0") ||
    !SAFE_ASSET_RE.test(candidate)
  ) {
    throw new Error(
      `Invalid asset_name ${JSON.stringify(rawAssetName)}. Expected an allowlisted filename such as 'top_annotated.png' or 'fig_..._crop.png'.`
    );
  }
  return candidate;
}

function extractAssetNameFromUrl(url) {
  if (typeof url !== "string") return null;
  const idx = url.lastIndexOf("/assets/");
  if (idx === -1) return null;
  const name = url.slice(idx + "/assets/".length).split("?")[0];
  return SAFE_ASSET_RE.test(name) ? name : null;
}

function readPngDimensions(buffer) {
  if (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 24 &&
    buffer.subarray(0, 8).equals(PNG_MAGIC) &&
    buffer.subarray(12, 16).toString("ascii") === "IHDR"
  ) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampNumber(value, defaultValue, min, max) {
  if (value === undefined || value === null || value === "") return defaultValue;
  const num = Number(value);
  if (!Number.isFinite(num)) return defaultValue;
  return Math.max(min, Math.min(max, num));
}

function enrichReviewResult(result) {
  if (!result || typeof result !== "object") return result;
  const overviewVisuals = Array.isArray(result.overview_visuals)
    ? result.overview_visuals.map((v) => ({
        ...v,
        asset_name: extractAssetNameFromUrl(v?.url),
      }))
    : [];
  const findings = Array.isArray(result.findings)
    ? result.findings.map((f) => ({
        ...f,
        visuals: Array.isArray(f?.visuals)
          ? f.visuals.map((v) => ({
              ...v,
              asset_name: extractAssetNameFromUrl(v?.url),
            }))
          : [],
      }))
    : [];

  const availableVisualAssets = [];
  for (const v of overviewVisuals) {
    if (v.asset_name) availableVisualAssets.push(v.asset_name);
  }
  for (const f of findings) {
    for (const v of f.visuals) {
      if (v.asset_name && !availableVisualAssets.includes(v.asset_name)) {
        availableVisualAssets.push(v.asset_name);
      }
    }
  }

  return {
    ...result,
    overview_visuals: overviewVisuals,
    findings,
    available_visual_assets: availableVisualAssets,
  };
}

function formatReviewSummaryHeader(result) {
  const counts = result.counts || {};
  const lines = [
    `PCB Review Complete — ${result.board_name || result.review_id}`,
    `Verdict: ${result.verdict || "unknown"}`,
    `Counts: ${counts.board_killers ?? 0} board_killers (Tier 1), ${counts.high_risk ?? 0} high_risk (Tier 2), ${counts.medium ?? 0} medium (Tier 3), ${counts.info ?? 0} info (Tier 4), ${counts.rule_errors ?? 0} rule_errors (total ${counts.total ?? 0})`,
  ];
  if (result.hosted_report?.url) {
    lines.push(`Hosted Coppr Page: ${result.hosted_report.url} (share_mode: ${result.hosted_report.share_mode || "private_token"})`);
  }
  if (Array.isArray(result.available_visual_assets) && result.available_visual_assets.length > 0) {
    lines.push(
      `Annotated visual assets (inspect with coppr_get_pcb_review_visual): ${result.available_visual_assets.join(", ")}`
    );
  }
  if (result.summary) {
    lines.push(`Summary: ${result.summary}`);
  }
  return lines.join("\n");
}

function textResult(text) {
  return {
    content: [{ type: "text", text }],
  };
}

function jsonTextResult(header, payload) {
  const body = JSON.stringify(payload, null, 2);
  return textResult(header ? `${header}\n\n${body}` : body);
}

function formatOrgOverrideLine(ov, cloudRevisionId = null) {
  const kind = ov?.target_kind || "item";
  const key = ov?.target_key || "?";
  const page = ov?.cited_page ? `p. ${ov.cited_page}` : "page ?";
  const actorType = ov?.resolved_by_type || "agent";
  const actorLabel = ov?.resolved_by_label ? ` (${ov.resolved_by_label})` : "";
  const quote = typeof ov?.datasheet_quote === "string" ? ov.datasheet_quote.trim().slice(0, 140) : "";
  const reason = typeof ov?.reason === "string" ? ov.reason.trim().slice(0, 140) : "";
  const stale = Boolean(ov?.stale_against_cloud_revision);
  const staleTag = stale
    ? ` [STALE: saved against Cloud rev #${ov?.base_part_revision_id ?? "?"}; current Cloud rev is #${cloudRevisionId ?? "?"}]`
    : "";
  const bits = [
    `- [ORG OVERRIDE] ${kind} '${key}' (${page}) | resolved by ${actorType}${actorLabel}`,
    quote ? `quote: "${quote}"` : "",
    reason ? `reason: ${reason}` : "",
  ].filter(Boolean);
  return `${bits.join(" | ")}${staleTag}`;
}

async function handleGetPart(args, client) {
  const mpn = typeof args?.mpn === "string" ? args.mpn.trim() : "";
  if (!mpn) {
    throw new Error("mpn is required (e.g. 'LMR16030').");
  }
  const part = await client.requestJson("GET", `/v1/parts?mpn=${encodeURIComponent(mpn)}`);
  const facts = Array.isArray(part.facts) ? part.facts : [];
  const statusCounts = {};
  for (const f of facts) {
    const st = f?.status || "unknown";
    statusCounts[st] = (statusCounts[st] || 0) + 1;
  }
  const overrides = Array.isArray(part.org_overrides) ? part.org_overrides : [];
  const revId = part.revision?.id ?? null;
  const headerLines = [
    `Verified Coppr Catalogue Part: ${part.mpn} (${part.manufacturer || "Unknown manufacturer"})`,
    part.description ? `Description: ${part.description}` : null,
    `Revision: #${revId ?? "?"} (${part.revision?.verification_status ?? "unknown"}) | Facts: ${facts.length} (${Object.entries(statusCounts).map(([k, v]) => `${v} ${k}`).join(", ") || "none"}) | Pins: ${(part.pins || []).length} | Orderables: ${(part.orderables || []).length}`,
  ].filter(Boolean);

  if (overrides.length > 0) {
    headerLines.push(
      `ORG OVERRIDE (${overrides.length} private org override(s) active — distinct from Coppr Cloud 'verified'; original Cloud statuses preserved):`
    );
    for (const ov of overrides) {
      headerLines.push(formatOrgOverrideLine(ov, revId));
    }
  }

  return jsonTextResult(headerLines.join("\n"), part);
}

async function handleSearchParts(args, client) {
  const payload = {
    category: typeof args?.category === "string" && args.category.trim() ? args.category.trim() : undefined,
    requirements: Array.isArray(args?.requirements) ? args.requirements : [],
    include_review: Boolean(args?.include_review),
    limit: clampNumber(args?.limit, 50, 1, 200),
  };
  const data = await client.requestJson("POST", "/v1/search", { json: payload });
  const header = `Coppr Parametric Search: ${data.count ?? (data.results || []).length} matching part(s)${payload.category ? ` in category '${payload.category}'` : ""}.`;
  return jsonTextResult(header, data);
}

async function handleValidateRequirements(args, client) {
  if (!Array.isArray(args?.requirements) || args.requirements.length === 0) {
    throw new Error("requirements must be a non-empty array of requirement objects.");
  }
  const payload = {
    requirements: args.requirements,
    ...(typeof args?.category === "string" && args.category.trim()
      ? { category: args.category.trim() }
      : {}),
  };
  const data = await client.requestJson("POST", "/v1/requirements/validate", { json: payload });
  const header = `Requirement Validation: valid=${Boolean(data.valid)} (${data.requirement_count ?? args.requirements.length} checked, ${data.invalid_count ?? 0} invalid).`;
  return jsonTextResult(header, data);
}

async function handleParseDatasheet(args, client) {
  const mpn = typeof args?.mpn === "string" ? args.mpn.trim() : "";
  if (!mpn) {
    throw new Error("mpn is required.");
  }
  const manufacturer =
    typeof args?.manufacturer === "string" && args.manufacturer.trim()
      ? args.manufacturer.trim()
      : "Unknown";
  const category =
    typeof args?.category === "string" && args.category.trim() ? args.category.trim() : undefined;

  const filePath = typeof args?.file_path === "string" ? args.file_path.trim() : "";
  const url = typeof args?.url === "string" ? args.url.trim() : "";
  if (Boolean(filePath) === Boolean(url)) {
    throw new Error("Provide exactly one of file_path (local PDF) or url (HTTPS datasheet PDF URL).");
  }

  let accepted;
  if (filePath) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Datasheet PDF file does not exist: ${resolved}`);
    }
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Datasheet file_path is not a regular file: ${resolved}`);
    }
    if (stat.size > MAX_PDF_UPLOAD_BYTES) {
      throw new Error(
        `Datasheet PDF exceeds the 40 MB API upload limit (${(stat.size / (1024 * 1024)).toFixed(1)} MB).`
      );
    }
    const pdfBytes = fs.readFileSync(resolved);
    if (pdfBytes.length < 5 || !pdfBytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
      throw new Error(`File does not appear to be a valid PDF (%PDF- header missing): ${resolved}`);
    }
    accepted = await client.requestJson("POST", "/v1/jobs", {
      timeoutMs: 120_000,
      multipart: {
        fields: {
          mpn,
          manufacturer,
          ...(category ? { category } : {}),
        },
        files: [
          {
            field: "file",
            filename: path.basename(resolved),
            contentType: "application/pdf",
            data: pdfBytes,
          },
        ],
      },
    });
  } else {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`Invalid datasheet url: ${url}`);
    }
    if (parsedUrl.protocol.toLowerCase() !== "https:") {
      throw new Error("Datasheet url must use https://.");
    }
    accepted = await client.requestJson("POST", "/v1/jobs", {
      json: {
        datasheet_url: url,
        mpn,
        manufacturer,
        ...(category ? { category } : {}),
      },
    });
  }

  const jobId = accepted.job_id;
  if (!args?.wait) {
    return jsonTextResult(
      `Datasheet parse job queued: ${jobId} (mpn=${mpn}, manufacturer=${manufacturer}). Poll with coppr_get_parse_job.`,
      accepted
    );
  }

  const timeoutMs = clampNumber(args?.timeout_seconds, 120, 1, 600) * 1000;
  const pollMs = clampNumber(args?.poll_interval_seconds, 5, 0.05, 30) * 1000;
  const deadline = Date.now() + timeoutMs;

  let latestStatus = accepted;
  while (true) {
    latestStatus = await client.requestJson(
      "GET",
      `/v1/jobs/${encodeURIComponent(jobId)}?include_cost=true`
    );
    if (latestStatus.status === "succeeded") {
      const result = await client.requestJson(
        "GET",
        `/v1/jobs/${encodeURIComponent(jobId)}/result?include_cost=true`
      );
      return jsonTextResult(
        `Datasheet parse job succeeded: ${jobId} (${result.mpn || mpn}). Verified items: ${result.labels?.verified ?? 0}, needs_review: ${result.labels?.needs_review ?? 0}.`,
        {
          job_id: jobId,
          status: latestStatus.status,
          cost: latestStatus.cost ?? result.cost ?? null,
          result,
        }
      );
    }
    if (latestStatus.status === "failed") {
      return jsonTextResult(
        `Datasheet parse job failed: ${jobId}${latestStatus.error ? ` — ${latestStatus.error}` : ""}.`,
        latestStatus
      );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return jsonTextResult(
        `Datasheet parse job ${jobId} is still ${latestStatus.status} (step: ${latestStatus.step || "pending"}) after waiting ${Math.round(timeoutMs / 1000)}s. Continue polling with coppr_get_parse_job.`,
        {
          timed_out: true,
          job_id: jobId,
          job: latestStatus,
        }
      );
    }
    await sleep(Math.min(pollMs, remaining));
  }
}

async function handleGetParseJob(args, client) {
  const jobId = validateSafeId(args?.job_id, "job_id");
  const includeCost = args?.include_cost !== false;
  const includeResult = args?.include_result !== false;

  const status = await client.requestJson(
    "GET",
    `/v1/jobs/${encodeURIComponent(jobId)}?include_cost=${includeCost ? "true" : "false"}`
  );

  let cost = status.cost ?? null;
  if (includeCost) {
    try {
      const costResp = await client.requestJson(
        "GET",
        `/v1/jobs/${encodeURIComponent(jobId)}/cost`
      );
      if (costResp && costResp.cost) {
        cost = costResp.cost;
      }
    } catch {
      // Fall back to status.cost if /cost is unavailable
    }
  }

  let result = null;
  if (status.status === "succeeded" && includeResult) {
    result = await client.requestJson(
      "GET",
      `/v1/jobs/${encodeURIComponent(jobId)}/result?include_cost=false`
    );
  }

  const pct =
    typeof status.progress?.fraction === "number"
      ? `${Math.round(status.progress.fraction * 100)}%`
      : "n/a";
  const costText =
    cost && typeof cost.total_usd === "number"
      ? ` | Cost: $${cost.total_usd.toFixed(4)} (${cost.estimated ? "estimated" : "final"})`
      : "";
  const header = `Parse Job ${jobId}: status=${status.status}, step=${status.step || "none"}, progress=${pct}${costText}`;

  return jsonTextResult(header, {
    job: { ...status, cost },
    ...(result ? { result } : {}),
  });
}

async function handleExportKicadPart(args, client) {
  const jobId = validateSafeId(args?.job_id, "job_id");
  const outputDir = typeof args?.output_dir === "string" ? args.output_dir.trim() : "";
  if (!outputDir) {
    throw new Error("output_dir is required.");
  }
  const overwrite = args?.overwrite === true;

  const { buffer } = await client.requestBinary(
    "GET",
    `/v1/jobs/${encodeURIComponent(jobId)}/export`
  );

  const extracted = safeExtractZipBuffer(buffer, outputDir, { overwrite });

  const kicadSymbols = [];
  const kicadFootprints = [];
  const copprFiles = [];
  const otherFiles = [];
  const needsReviewFiles = [];

  for (const file of extracted.files) {
    const lower = file.relativePath.toLowerCase();
    if (lower.endsWith(".kicad_sym")) {
      kicadSymbols.push(file.absolutePath);
    } else if (lower.endsWith(".kicad_mod")) {
      kicadFootprints.push(file.absolutePath);
    } else if (lower.startsWith("coppr/")) {
      copprFiles.push(file.absolutePath);
    } else {
      otherFiles.push(file.absolutePath);
    }

    if (
      lower.endsWith(".kicad_mod") ||
      lower.endsWith(".kicad_sym") ||
      lower === "readme.md"
    ) {
      try {
        const snippet = fs.readFileSync(file.absolutePath, "utf8");
        if (snippet.includes("NEEDS REVIEW") || snippet.includes("needs_review")) {
          needsReviewFiles.push(file.relativePath);
        }
      } catch {
        // ignore read issue on inspection
      }
    }
  }

  const headerLines = [
    `Exported Coppr job ${jobId} to ${extracted.outputDir} (${extracted.files.length} files, ${extracted.totalBytes} bytes).`,
    `KiCad symbols: ${kicadSymbols.length} | KiCad footprints: ${kicadFootprints.length} | Coppr metadata files: ${copprFiles.length}`,
  ];
  if (needsReviewFiles.length > 0) {
    headerLines.push(
      `WARNING: Draft / NEEDS REVIEW markers detected in: ${needsReviewFiles.join(", ")}. Verify against the cited datasheet page before fabrication.`
    );
  }

  return jsonTextResult(headerLines.join("\n"), {
    job_id: jobId,
    output_dir: extracted.outputDir,
    file_count: extracted.files.length,
    total_bytes: extracted.totalBytes,
    kicad_symbols: kicadSymbols,
    kicad_footprints: kicadFootprints,
    coppr_files: copprFiles,
    other_files: otherFiles,
    needs_review_files: needsReviewFiles,
  });
}

async function handleReviewPcb(args, client) {
  const projectDir = typeof args?.project_dir === "string" ? args.project_dir.trim() : "";
  const zipPath = typeof args?.zip_path === "string" ? args.zip_path.trim() : "";
  if (Boolean(projectDir) === Boolean(zipPath)) {
    throw new Error("Provide exactly one of project_dir (local KiCad directory) or zip_path (existing .zip).");
  }

  const mode = args?.mode === "deterministic" ? "deterministic" : "full";
  const shareMode = args?.share_mode === "email_gated" ? "email_gated" : "private_token";
  const includeHostedPage = args?.include_hosted_page !== false;
  const title = typeof args?.title === "string" && args.title.trim() ? args.title.trim() : undefined;

  let zipBuffer;
  let uploadFilename;
  let packMeta;

  if (projectDir) {
    const packed = packKicadProjectDir(projectDir);
    zipBuffer = packed.zipBuffer;
    uploadFilename = `${packed.boardName}.zip`;
    packMeta = {
      source: "project_dir",
      board_name: packed.boardName,
      primary_pcb: packed.primaryPcb,
      file_count: packed.fileCount,
      uncompressed_bytes: packed.totalBytes,
      compressed_bytes: packed.compressedBytes,
      skipped_count: packed.skipped.length,
      skipped: packed.skipped.slice(0, 50),
    };
  } else {
    const resolvedZip = path.resolve(zipPath);
    if (!fs.existsSync(resolvedZip)) {
      throw new Error(`ZIP archive does not exist: ${resolvedZip}`);
    }
    const stat = fs.lstatSync(resolvedZip);
    if (!stat.isFile()) {
      throw new Error(`zip_path is not a regular file: ${resolvedZip}`);
    }
    if (stat.size > MAX_ZIP_UPLOAD_BYTES) {
      throw new Error(
        `ZIP archive exceeds 50 MB upload limit (${(stat.size / (1024 * 1024)).toFixed(1)} MB).`
      );
    }
    zipBuffer = fs.readFileSync(resolvedZip);
    const info = validateKicadZipBuffer(zipBuffer);
    uploadFilename = path.basename(resolvedZip);
    packMeta = {
      source: "zip_path",
      board_name: info.boardName,
      primary_pcb: info.primaryPcb,
      file_count: info.fileCount,
      uncompressed_bytes: info.totalUncompressedBytes,
      compressed_bytes: zipBuffer.length,
    };
  }

  // Never retry POST /v1/reviews
  const accepted = await client.requestJson("POST", "/v1/reviews", {
    timeoutMs: 120_000,
    multipart: {
      fields: {
        mode,
        include_hosted_page: includeHostedPage ? "true" : "false",
        share_mode: shareMode,
        ...(title ? { title } : {}),
      },
      files: [
        {
          field: "file",
          filename: uploadFilename,
          contentType: "application/zip",
          data: zipBuffer,
        },
      ],
    },
  });

  const reviewId = accepted.review_id;
  const shouldWait = args?.wait !== false;
  if (!shouldWait) {
    return jsonTextResult(
      `PCB review queued: ${reviewId} (board: ${packMeta.board_name}, mode: ${mode}). Poll with coppr_get_pcb_review.`,
      {
        ...accepted,
        upload: packMeta,
      }
    );
  }

  const timeoutMs = clampNumber(args?.timeout_seconds, 300, 1, 600) * 1000;
  const pollMs = clampNumber(args?.poll_interval_seconds, 3, 0.05, 30) * 1000;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const status = await client.requestJson("GET", `/v1/reviews/${encodeURIComponent(reviewId)}`);
    if (status.status === "succeeded") {
      const rawResult = await client.requestJson(
        "GET",
        `/v1/reviews/${encodeURIComponent(reviewId)}/result`
      );
      const enriched = enrichReviewResult(rawResult);
      return jsonTextResult(formatReviewSummaryHeader(enriched), {
        ...enriched,
        cost: status.cost ?? null,
        upload: packMeta,
      });
    }
    if (status.status === "failed") {
      return jsonTextResult(
        `PCB review ${reviewId} failed${status.error ? `: ${status.error}` : "."}`,
        {
          ...status,
          upload: packMeta,
        }
      );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return jsonTextResult(
        `PCB review ${reviewId} is still ${status.status} (step: ${status.step || "pending"}) after waiting ${Math.round(timeoutMs / 1000)}s. Poll with coppr_get_pcb_review.`,
        {
          timed_out: true,
          review_id: reviewId,
          status,
          upload: packMeta,
        }
      );
    }
    await sleep(Math.min(pollMs, remaining));
  }
}

async function handleGetPcbReview(args, client) {
  const reviewId = validateSafeId(args?.review_id, "review_id");
  const format = args?.format === "markdown" ? "markdown" : "json";

  const status = await client.requestJson("GET", `/v1/reviews/${encodeURIComponent(reviewId)}`);
  if (status.status !== "succeeded") {
    const pct =
      typeof status.progress?.fraction === "number"
        ? `${Math.round(status.progress.fraction * 100)}%`
        : "n/a";
    const header =
      status.status === "failed"
        ? `PCB Review ${reviewId} failed${status.error ? `: ${status.error}` : "."}`
        : `PCB Review ${reviewId} is ${status.status} (step: ${status.step || "queued"}, progress: ${pct}). Poll again shortly.`;
    return jsonTextResult(header, status);
  }

  if (format === "markdown") {
    const { text } = await client.requestText(
      "GET",
      `/v1/reviews/${encodeURIComponent(reviewId)}/result?format=md`,
      { headers: { Accept: "text/markdown" } }
    );
    const hostedLine = status.hosted_report?.url
      ? `Hosted Coppr Page: ${status.hosted_report.url}\n\n`
      : "";
    return textResult(`${hostedLine}${text}`);
  }

  const rawResult = await client.requestJson(
    "GET",
    `/v1/reviews/${encodeURIComponent(reviewId)}/result`
  );
  const enriched = enrichReviewResult(rawResult);
  return jsonTextResult(formatReviewSummaryHeader(enriched), {
    ...enriched,
    cost: status.cost ?? null,
  });
}

async function handleGetPcbReviewVisual(args, client) {
  const reviewId = validateSafeId(args?.review_id, "review_id");
  const assetName = resolveSafeAssetName(reviewId, args?.asset_name);

  const { buffer, contentType } = await client.requestBinary(
    "GET",
    `/v1/reviews/${encodeURIComponent(reviewId)}/assets/${encodeURIComponent(assetName)}`
  );

  const normalizedMime = contentType.split(";")[0].trim().toLowerCase();
  const dims = readPngDimensions(buffer);
  const dimText = dims ? `${dims.width}x${dims.height} px` : "dimensions unknown";

  if (normalizedMime === "image/svg+xml" || assetName.toLowerCase().endsWith(".svg")) {
    const svgText = buffer.toString("utf8");
    const caption = [
      `Annotated PCB Visual (SVG): ${assetName}`,
      `Review ID: ${reviewId} | MIME: image/svg+xml | Size: ${buffer.length} bytes`,
    ].join("\n");
    return {
      content: [
        { type: "text", text: `${caption}\n\n${svgText}` },
      ],
    };
  }

  let mimeType = normalizedMime;
  if (!mimeType || mimeType === "application/octet-stream") {
    if (dims) mimeType = "image/png";
    else if (assetName.toLowerCase().endsWith(".webp")) mimeType = "image/webp";
    else if (/\.jpe?g$/i.test(assetName)) mimeType = "image/jpeg";
    else mimeType = "image/png";
  }

  const caption = [
    `Annotated PCB Visual: ${assetName}`,
    `Review ID: ${reviewId} | MIME: ${mimeType} | Resolution: ${dimText} | Size: ${buffer.length} bytes`,
    "Inspect the attached annotated PCB image directly to verify callouts, component placement, traces, and pads before editing the board.",
  ].join("\n");

  return {
    content: [
      { type: "text", text: caption },
      {
        type: "image",
        mimeType,
        data: buffer.toString("base64"),
      },
    ],
  };
}

async function handleDownloadPcbReport(args, client) {
  const reviewId = validateSafeId(args?.review_id, "review_id");
  const artifact = args?.artifact;
  if (!["report.md", "report.pdf", "bundle.zip"].includes(artifact)) {
    throw new Error("artifact must be one of 'report.md', 'report.pdf', or 'bundle.zip'.");
  }
  const rawOutputPath = typeof args?.output_path === "string" ? args.output_path.trim() : "";
  if (!rawOutputPath) {
    throw new Error("output_path is required.");
  }
  const overwrite = args?.overwrite === true;

  let targetPath = path.resolve(rawOutputPath);
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isDirectory()) {
    targetPath = path.join(targetPath, `${reviewId}-${artifact}`);
  }

  if (fs.existsSync(targetPath)) {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${targetPath}`);
    }
    if (!overwrite) {
      throw new Error(`Destination already exists: ${targetPath}. Pass overwrite: true to replace it.`);
    }
  }

  const { buffer, contentType } = await client.requestBinary(
    "GET",
    `/v1/reviews/${encodeURIComponent(reviewId)}/${artifact}`
  );

  if (buffer.length > MAX_REPORT_DOWNLOAD_BYTES) {
    throw new Error(`Downloaded artifact exceeds 100 MB safety cap (${buffer.length} bytes).`);
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  return jsonTextResult(
    `Downloaded ${artifact} for review ${reviewId} to ${targetPath} (${buffer.length} bytes).`,
    {
      review_id: reviewId,
      artifact,
      output_path: targetPath,
      bytes: buffer.length,
      sha256,
      content_type: contentType,
    }
  );
}

async function handleListOrgOverrides(args, client) {
  const mpn = typeof args?.mpn === "string" ? args.mpn.trim() : "";
  const apiPath = mpn
    ? `/v1/parts/${encodeURIComponent(mpn)}/overrides`
    : "/v1/overrides";
  const data = await client.requestJson("GET", apiPath);
  const overrides = Array.isArray(data?.overrides) ? data.overrides : [];
  const headerLines = [
    `Private Org Overrides${mpn ? ` for ${mpn}` : ""}: ${data?.count ?? overrides.length} override(s) (private to your organization; global Coppr Cloud untouched).`,
  ];
  for (const ov of overrides) {
    headerLines.push(formatOrgOverrideLine(ov));
  }
  return jsonTextResult(headerLines.join("\n"), data);
}

async function handleSetOrgOverride(args, client) {
  const mpn = typeof args?.mpn === "string" ? args.mpn.trim() : "";
  if (!mpn) {
    throw new Error("mpn is required.");
  }
  const targetKind = typeof args?.target_kind === "string" ? args.target_kind.trim().toLowerCase() : "";
  if (!OVERRIDE_TARGET_KINDS.has(targetKind)) {
    throw new Error("target_kind must be one of 'spec', 'pin', 'package', or 'orderable'.");
  }
  const targetKey = typeof args?.target_key === "string" ? args.target_key.trim() : "";
  if (!targetKey) {
    throw new Error("target_key is required.");
  }
  if (args?.override_value === undefined || args?.override_value === null) {
    throw new Error("override_value is required.");
  }
  const citedPage = args?.cited_page;
  if (!Number.isInteger(citedPage) || citedPage < 1) {
    throw new Error("cited_page must be an integer >= 1.");
  }
  const datasheetQuote = typeof args?.datasheet_quote === "string" ? args.datasheet_quote.trim() : "";
  if (!datasheetQuote) {
    throw new Error("datasheet_quote is required (verbatim text from the cited datasheet page).");
  }
  const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
  if (!reason) {
    throw new Error("reason is required.");
  }
  const rawType = typeof args?.resolved_by_type === "string" && args.resolved_by_type.trim()
    ? args.resolved_by_type.trim().toLowerCase()
    : "agent";
  if (!OVERRIDE_RESOLVED_BY_TYPES.has(rawType)) {
    throw new Error("resolved_by_type must be 'agent' or 'user'.");
  }

  const payload = {
    target_kind: targetKind,
    target_key: targetKey,
    override_value: args.override_value,
    cited_page: citedPage,
    datasheet_quote: datasheetQuote,
    reason,
    resolved_by_type: rawType,
    ...(typeof args?.resolved_by_label === "string" && args.resolved_by_label.trim()
      ? { resolved_by_label: args.resolved_by_label.trim() }
      : {}),
    ...(typeof args?.manufacturer === "string" && args.manufacturer.trim()
      ? { manufacturer: args.manufacturer.trim() }
      : {}),
    ...(args?.base_part_revision_id !== undefined && args?.base_part_revision_id !== null
      ? { base_part_revision_id: args.base_part_revision_id }
      : {}),
  };

  if (
    payload.base_part_revision_id !== undefined &&
    (!Number.isInteger(payload.base_part_revision_id) || payload.base_part_revision_id < 1)
  ) {
    throw new Error("base_part_revision_id must be an integer >= 1 when provided.");
  }

  const saved = await client.requestJson(
    "PUT",
    `/v1/parts/${encodeURIComponent(mpn)}/overrides`,
    { json: payload }
  );
  const header = [
    `Saved Private ORG OVERRIDE for ${saved.mpn || mpn} (id=${saved.id}) — synced across your organization only; global Coppr Cloud unchanged.`,
    formatOrgOverrideLine(saved),
  ].join("\n");
  return jsonTextResult(header, saved);
}

async function handleDeleteOrgOverride(args, client) {
  const mpn = typeof args?.mpn === "string" ? args.mpn.trim() : "";
  if (!mpn) {
    throw new Error("mpn is required.");
  }
  const overrideId = typeof args?.override_id === "string" ? args.override_id.trim() : "";
  if (!UUID_RE.test(overrideId)) {
    throw new Error("override_id must be a valid UUID.");
  }
  const data = await client.requestJson(
    "DELETE",
    `/v1/parts/${encodeURIComponent(mpn)}/overrides/${encodeURIComponent(overrideId)}`
  );
  const header = `Deleted private ORG OVERRIDE ${overrideId} for ${mpn}. Coppr Cloud base status restored.`;
  return jsonTextResult(header, data);
}

const HANDLERS = {
  coppr_get_part: handleGetPart,
  coppr_search_parts: handleSearchParts,
  coppr_validate_requirements: handleValidateRequirements,
  coppr_parse_datasheet: handleParseDatasheet,
  coppr_get_parse_job: handleGetParseJob,
  coppr_export_kicad_part: handleExportKicadPart,
  coppr_review_pcb: handleReviewPcb,
  coppr_get_pcb_review: handleGetPcbReview,
  coppr_get_pcb_review_visual: handleGetPcbReviewVisual,
  coppr_download_pcb_report: handleDownloadPcbReport,
  coppr_list_org_overrides: handleListOrgOverrides,
  coppr_set_org_override: handleSetOrgOverride,
  coppr_delete_org_override: handleDeleteOrgOverride,
};

export function hasTool(name) {
  return Object.prototype.hasOwnProperty.call(HANDLERS, name);
}

export async function executeTool(name, args, client) {
  const handler = HANDLERS[name];
  if (!handler) {
    throw new Error(`Unknown tool: ${name}`);
  }
  try {
    return await handler(args || {}, client);
  } catch (err) {
    const knownSecrets = [];
    try {
      const cfg = client.getConfig();
      if (cfg.apiKey) knownSecrets.push(cfg.apiKey);
    } catch {
      // ignore config error during error redaction
    }
    const rawMessage = err instanceof CopprApiError || err instanceof Error ? err.message : String(err);
    const safeMessage = redactSecrets(rawMessage, knownSecrets);
    return {
      isError: true,
      content: [{ type: "text", text: safeMessage }],
    };
  }
}
