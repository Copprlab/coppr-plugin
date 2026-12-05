/**
 * Local mock Coppr Parser & PCB Review HTTP server for end-to-end MCP tests.
 * Mirrors service/app.py routes, Content-Length enforcement, auth errors,
 * multipart uploads, polling state transitions, export zips (valid + malicious),
 * and annotated PNG visual crops.
 */

import crypto from "node:crypto";
import http from "node:http";
import zlib from "node:zlib";
import { createZipBuffer, parseZipEntries } from "../server/zip.mjs";

export const TEST_API_KEY = "cpr_test_valid_key_0123456789abcdefghijklmnop";
export const REVOKED_API_KEY = "cpr_test_revoked_0123456789abcdefghijklmnop";
export const NO_CREDITS_KEY = "cpr_test_nocred_0123456789abcdefghijklmnop";
export const NO_SCOPE_KEY = "cpr_test_noscope_0123456789abcdefghijklmno";
export const RATE_LIMIT_KEY = "cpr_test_ratelim_0123456789abcdefghijklmno";

// Build a real, valid 4x3 RGBA PNG image using pure Node zlib (zero external deps)
function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  // Simple IEEE CRC32
  let crc = 0xffffffff;
  for (let i = 0; i < crcInput.length; i++) {
    crc ^= crcInput[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? (0xedb88320 ^ (crc >>> 1)) >>> 0 : crc >>> 1;
    }
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function createSamplePng(width = 4, height = 3) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0; // filter None
    for (let x = 0; x < width; x++) {
      row[1 + x * 3] = 206; // Coppr copper R
      row[1 + x * 3 + 1] = 114; // G
      row[1 + x * 3 + 2] = 62; // B
    }
    rawRows.push(row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rawRows));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Construct a raw ZIP with an arbitrary entry name and optional Unix external attributes
 * (used to test security rejections of zip-slip, symlinks, drive prefixes, and zip bombs).
 */
export function createRawZipEntry(rawName, data, { externalAttr = ((0o100644) << 16) >>> 0, forceDeflate = false } = {}) {
  const nameBuf = Buffer.from(rawName, "utf8");
  const rawData = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let crc = 0xffffffff;
  for (let i = 0; i < rawData.length; i++) {
    crc ^= rawData[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? (0xedb88320 ^ (crc >>> 1)) >>> 0 : crc >>> 1;
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const method = forceDeflate ? 8 : 0;
  const payload = forceDeflate ? zlib.deflateRawSync(rawData, { level: 9 }) : rawData;

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0x0800, 6);
  localHeader.writeUInt16LE(method, 8);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(payload.length, 18);
  localHeader.writeUInt32LE(rawData.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE((3 << 8) | 20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0x0800, 8);
  centralHeader.writeUInt16LE(method, 10);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(payload.length, 20);
  centralHeader.writeUInt32LE(rawData.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt32LE(externalAttr >>> 0, 38);
  centralHeader.writeUInt32LE(0, 42);

  const cdOffset = localHeader.length + nameBuf.length + payload.length;
  const cdSize = centralHeader.length + nameBuf.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, nameBuf, payload, centralHeader, nameBuf, eocd]);
}

function parseMultipart(contentType, bodyBuffer) {
  const m = /boundary=([^\s;]+)/i.exec(contentType || "");
  if (!m) return { fields: {}, files: {} };
  const boundary = `--${m[1].replace(/^"|"$/g, "")}`;
  const boundaryBuf = Buffer.from(boundary, "utf8");
  const fields = {};
  const files = {};

  let pos = bodyBuffer.indexOf(boundaryBuf);
  while (pos !== -1) {
    const start = pos + boundaryBuf.length;
    if (bodyBuffer.subarray(start, start + 2).equals(Buffer.from("--"))) break;
    const partStart = start + 2; // skip \r\n
    const nextPos = bodyBuffer.indexOf(boundaryBuf, partStart);
    if (nextPos === -1) break;
    const partEnd = nextPos - 2; // strip trailing \r\n
    const part = bodyBuffer.subarray(partStart, partEnd);
    const sepIdx = part.indexOf(Buffer.from("\r\n\r\n"));
    if (sepIdx !== -1) {
      const headerText = part.subarray(0, sepIdx).toString("utf8");
      const content = part.subarray(sepIdx + 4);
      const nameMatch = /name="([^"]+)"/i.exec(headerText);
      const fileMatch = /filename="([^"]+)"/i.exec(headerText);
      if (nameMatch) {
        const fieldName = nameMatch[1];
        if (fileMatch) {
          files[fieldName] = { filename: fileMatch[1], data: Buffer.from(content) };
        } else {
          fields[fieldName] = content.toString("utf8");
        }
      }
    }
    pos = nextPos;
  }
  return { fields, files };
}

export async function startMockCopprApi() {
  const requests = [];
  const jobs = new Map();
  const reviews = new Map();
  const orgOverrides = new Map();
  const MOCK_ORG_ID = "11111111-1111-4111-8111-111111111111";
  let jobCounter = 0;
  let reviewCounter = 0;
  const samplePng = createSamplePng(4, 3);

  function sendJson(res, status, obj, extraHeaders = {}) {
    const buf = Buffer.from(JSON.stringify(obj), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(buf.length),
      ...extraHeaders,
    });
    res.end(buf);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    const bodyBuf = await readBody(req);
    const urlObj = new URL(req.url, "http://127.0.0.1");
    const pathname = urlObj.pathname;

    requests.push({
      method: req.method,
      pathname,
      search: urlObj.search,
      headers: { ...req.headers },
      bodyLength: bodyBuf.length,
    });

    // Enforce Content-Length on POST and PUT just like service/app.py!
    if ((req.method === "POST" || req.method === "PUT") && !/^\d+$/.test(String(req.headers["content-length"] || ""))) {
      return sendJson(res, 411, {
        detail: "a request body needs its Content-Length",
        reason: "length_required",
      });
    }

    // Auth check
    const authHeader = String(req.headers.authorization || "");
    const token = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";

    if (token === REVOKED_API_KEY) {
      return sendJson(res, 401, {
        detail: `this key ${token} is revoked`,
        reason: "revoked",
      });
    }
    if (token === NO_CREDITS_KEY) {
      return sendJson(res, 402, {
        detail: "this parse needs a hold of $1.40; the balance is $0.25",
        reason: "insufficient_credits",
      });
    }
    if (token === NO_SCOPE_KEY) {
      return sendJson(res, 403, {
        detail: "this key does not have the jobs:write scope",
        reason: "insufficient_scope",
      });
    }
    if (token === RATE_LIMIT_KEY) {
      return sendJson(
        res,
        429,
        {
          detail: "rate limit: 60 requests per minute",
          reason: "rate_limited",
        },
        { "Retry-After": "42" }
      );
    }
    if (token !== TEST_API_KEY) {
      return sendJson(res, 401, {
        detail: `invalid API key ${token || "(missing)"}`,
        reason: "invalid",
      });
    }

    // GET /v1/overrides
    if (req.method === "GET" && pathname === "/v1/overrides") {
      const mpnFilter = (urlObj.searchParams.get("mpn") || "").trim().toUpperCase();
      const rows = Array.from(orgOverrides.values()).filter(
        (o) => !mpnFilter || o.mpn.toUpperCase() === mpnFilter
      );
      return sendJson(res, 200, {
        organization_id: MOCK_ORG_ID,
        mpn: mpnFilter || null,
        overrides: rows,
        count: rows.length,
      });
    }

    // GET /v1/parts/:mpn/overrides
    const partOverridesListMatch = /^\/v1\/parts\/([^/]+)\/overrides$/.exec(pathname);
    if (req.method === "GET" && partOverridesListMatch) {
      const mpn = decodeURIComponent(partOverridesListMatch[1]).trim();
      const rows = Array.from(orgOverrides.values()).filter(
        (o) => o.mpn.toUpperCase() === mpn.toUpperCase()
      );
      return sendJson(res, 200, {
        organization_id: MOCK_ORG_ID,
        mpn,
        overrides: rows,
        count: rows.length,
      });
    }

    // PUT /v1/parts/:mpn/overrides
    if (req.method === "PUT" && partOverridesListMatch) {
      const mpn = decodeURIComponent(partOverridesListMatch[1]).trim();
      const payload = JSON.parse(bodyBuf.toString("utf8"));
      if (
        !["spec", "pin", "package", "orderable"].includes(String(payload.target_kind || "").toLowerCase()) ||
        !String(payload.target_key || "").trim() ||
        payload.override_value === undefined ||
        payload.override_value === null ||
        !Number.isInteger(payload.cited_page) ||
        payload.cited_page < 1 ||
        !String(payload.datasheet_quote || "").trim() ||
        !String(payload.reason || "").trim()
      ) {
        return sendJson(res, 422, { detail: "invalid override payload", reason: "invalid_parameters" });
      }
      const key = `${mpn.toUpperCase()}|${payload.target_kind.toLowerCase()}|${payload.target_key.trim()}`;
      const existing = orgOverrides.get(key);
      const nowIso = "2026-12-05T06:00:00+00:00";
      const record = {
        id: existing ? existing.id : crypto.randomUUID(),
        organization_id: MOCK_ORG_ID,
        mpn,
        manufacturer: payload.manufacturer ?? existing?.manufacturer ?? null,
        base_part_revision_id: payload.base_part_revision_id ?? existing?.base_part_revision_id ?? null,
        target_kind: payload.target_kind.toLowerCase(),
        target_key: payload.target_key.trim(),
        override_value: payload.override_value,
        cited_page: payload.cited_page,
        datasheet_quote: payload.datasheet_quote.trim(),
        reason: payload.reason.trim(),
        resolved_by_type: payload.resolved_by_type || "agent",
        resolved_by_label: payload.resolved_by_label || "",
        created_by_user_id: null,
        created_at: existing ? existing.created_at : nowIso,
        updated_at: nowIso,
      };
      orgOverrides.set(key, record);
      return sendJson(res, 200, record);
    }

    // DELETE /v1/parts/:mpn/overrides/:id
    const partOverrideDelMatch = /^\/v1\/parts\/([^/]+)\/overrides\/([^/]+)$/.exec(pathname);
    if (req.method === "DELETE" && partOverrideDelMatch) {
      const mpn = decodeURIComponent(partOverrideDelMatch[1]).trim();
      const overrideId = decodeURIComponent(partOverrideDelMatch[2]).trim();
      for (const [k, row] of orgOverrides.entries()) {
        if (row.mpn.toUpperCase() === mpn.toUpperCase() && row.id === overrideId) {
          orgOverrides.delete(k);
          return sendJson(res, 200, { deleted: true, id: overrideId });
        }
      }
      return sendJson(res, 404, { detail: "override not found", reason: "not_found" });
    }

    // GET /v1/parts
    if (req.method === "GET" && pathname === "/v1/parts") {
      const mpn = urlObj.searchParams.get("mpn") || "";
      if (mpn === "LMR16030") {
        const revId = 311;
        const matchedOverrides = Array.from(orgOverrides.values())
          .filter((o) => o.mpn.toUpperCase() === "LMR16030")
          .map((o) => ({
            ...o,
            stale_against_cloud_revision:
              o.base_part_revision_id !== null &&
              o.base_part_revision_id !== undefined &&
              Number(o.base_part_revision_id) !== revId,
          }));
        const byTarget = new Map(
          matchedOverrides.map((o) => [`${o.target_kind}|${o.target_key.toLowerCase()}`, o])
        );
        const facts = [
          {
            key: "electrical.input_voltage.operating",
            kind: "quantity",
            min: 4.3,
            typ: null,
            max: 60,
            unit: "V",
            value: null,
            status: "verified",
            printed: "Input voltage range: 4.3 V to 60 V",
            conditions: { spec_type: "recommended_operating_condition" },
          },
          {
            key: "electrical.switching_frequency",
            kind: "quantity",
            min: 200000,
            typ: null,
            max: 2200000,
            unit: "Hz",
            value: null,
            status: "needs_review",
            printed: "fSW adjustable 200 kHz to 2.2 MHz",
            conditions: { spec_type: "electrical_characteristics" },
          },
        ].map((f) => {
          const ov = byTarget.get(`spec|${f.key.toLowerCase()}`);
          return ov ? { ...f, org_override: ov, effective_status: "org_override" } : f;
        });
        const pins = [
          { pin_number: "2", pin_name: "VIN", electrical_type: "power_in", signal_roles: ["power"] },
          { pin_number: "7", pin_name: "GND", electrical_type: "power_in", signal_roles: ["ground"] },
        ].map((p) => {
          const ov = byTarget.get(`pin|${p.pin_number.toLowerCase()}`);
          return ov ? { ...p, org_override: ov, effective_status: "org_override" } : p;
        });

        return sendJson(res, 200, {
          mpn: "LMR16030",
          manufacturer: "Texas Instruments",
          family: "LMR16030",
          description: "LMR16030 SIMPLE SWITCHER 60-V, 3-A Step-Down Converter",
          lifecycle_status: "active",
          revision: {
            id: revId,
            label: "rev-2026-11",
            published_at: "2026-11-02T07:07:04+00:00",
            verification_status: "verified",
          },
          categories: [
            {
              category_code: "integrated_circuit.power_management.converter.buck_regulator",
              assignment_role: "primary",
              verification_status: "verified",
            },
          ],
          facts,
          pins,
          orderables: [
            { code: "LMR16030PDDA", package_code: "DDA", lifecycle: "active", temperature_grade: "-40 to 125" },
          ],
          org_overrides: matchedOverrides,
        });
      }
      return sendJson(res, 404, { detail: `no published part '${mpn}'`, reason: "not_found" });
    }

    // POST /v1/search
    if (req.method === "POST" && pathname === "/v1/search") {
      const payload = JSON.parse(bodyBuf.toString("utf8"));
      return sendJson(res, 200, {
        count: 1,
        results: [
          {
            mpn: "SRP4020TA-100M",
            manufacturer: "Bourns",
            description: "SRP4020TA Series - Shielded Power Inductors",
            lifecycle_status: "active",
            revision_id: 355,
            categories: [{ code: payload.category || "passive.inductor.power", role: "primary" }],
            evaluation: [
              {
                requirement_index: 0,
                fact_key: "passive.inductance.nominal",
                operator: "gte",
                matched: true,
                reason: "matched verified canonical fact",
                observed: { min: null, typ: null, max: 1e-5, unit: "H" },
              },
            ],
          },
        ],
      });
    }

    // POST /v1/requirements/validate
    if (req.method === "POST" && pathname === "/v1/requirements/validate") {
      const payload = JSON.parse(bodyBuf.toString("utf8"));
      const reqs = payload.requirements || [];
      const evaluated = reqs.map((r, idx) => {
        const badOp = r.operator === ">=";
        return {
          requirement_index: idx,
          ok: !badOp,
          status: badOp ? "unsupported_operator" : "ok",
          message: badOp ? "Operator '>=' does not apply; use 'gte'." : "ok",
          fact_key: r.fact_key,
          value_kind: "quantity",
          unit: "H",
          allowed_operators: ["eq", "gt", "gte", "lt", "lte", "range_contains"],
        };
      });
      const invalidCount = evaluated.filter((e) => !e.ok).length;
      return sendJson(res, 200, {
        valid: invalidCount === 0,
        requirement_count: evaluated.length,
        invalid_count: invalidCount,
        requirements: evaluated,
        schema_version: "copper-requirement-validation/v1",
      });
    }

    // POST /v1/jobs
    if (req.method === "POST" && pathname === "/v1/jobs") {
      const ct = String(req.headers["content-type"] || "");
      let mpn = "";
      let manufacturer = "";
      let sourceKind = "";
      let uploadedFilename = null;
      let datasheetUrl = null;

      if (ct.startsWith("application/json")) {
        const payload = JSON.parse(bodyBuf.toString("utf8"));
        mpn = payload.mpn || "";
        manufacturer = payload.manufacturer || "";
        datasheetUrl = payload.datasheet_url || null;
        sourceKind = "url";
      } else {
        const { fields, files } = parseMultipart(ct, bodyBuf);
        mpn = fields.mpn || "";
        manufacturer = fields.manufacturer || "";
        if (!files.file || !files.file.data.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
          return sendJson(res, 400, { detail: "upload is not a PDF", reason: "bad_pdf" });
        }
        uploadedFilename = files.file.filename;
        sourceKind = "file";
      }

      if (!mpn || !manufacturer) {
        return sendJson(res, 400, { detail: "manufacturer and mpn are required", reason: "bad_request" });
      }
      if (mpn === "FAIL_402") {
        return sendJson(res, 402, {
          detail: "this parse needs a hold of $1.80; the balance is $0.50",
          reason: "insufficient_credits",
        });
      }

      jobCounter += 1;
      const jobId = `job_${String(jobCounter).padStart(6, "0")}`;
      jobs.set(jobId, {
        id: jobId,
        mpn,
        manufacturer,
        sourceKind,
        uploadedFilename,
        datasheetUrl,
        polls: 0,
      });

      return sendJson(res, 202, {
        job_id: jobId,
        status: "queued",
        status_url: `/v1/jobs/${jobId}`,
      });
    }

    // GET /v1/jobs/:id/cost
    const jobCostMatch = /^\/v1\/jobs\/([^/]+)\/cost$/.exec(pathname);
    if (req.method === "GET" && jobCostMatch) {
      const jobId = jobCostMatch[1];
      const job = jobs.get(jobId);
      if (!job) return sendJson(res, 404, { detail: "no such job", reason: "not_found" });
      const done = job.polls >= 2;
      return sendJson(res, 200, {
        job_id: jobId,
        status: done ? "succeeded" : "running",
        cost: {
          currency: "USD",
          total_usd: done ? 0.3421 : 0.12,
          cost_usd_raw: done ? 0.3421 : 0.12,
          complete: true,
          estimated: !done,
          chargeable: done,
          breakdown: { analysis_usd: done ? 0.30 : 0.08, document_ocr_usd: 0.0421 },
          metrics: { analysis_calls: 12, ocr_calls: 4, ocr_seconds: 14.2, tokens_in: 120000, tokens_cached: 60000, tokens_out: 8500 },
        },
      });
    }

    // GET /v1/jobs/:id/result
    const jobResultMatch = /^\/v1\/jobs\/([^/]+)\/result$/.exec(pathname);
    if (req.method === "GET" && jobResultMatch) {
      const jobId = jobResultMatch[1];
      const job = jobs.get(jobId);
      if (!job) return sendJson(res, 404, { detail: "no such job", reason: "not_found" });
      if (job.polls < 2) {
        return sendJson(res, 409, { detail: "the job is running", reason: "job_not_finished" });
      }
      return sendJson(res, 200, {
        schema: "copper-parser-api-result/v1",
        mpn: job.mpn,
        manufacturer: job.manufacturer,
        labels: { verified: 14, needs_review: 1 },
        spec_values: [
          {
            section: "electrical_characteristics",
            parameter: "Inductance",
            symbol: "L",
            typ: "2.2",
            unit: "uH",
            page: 2,
            status: "verified",
          },
        ],
        pins: [
          { package: "4018", number: "1", name: "1", page: 3, status: "verified" },
          { package: "4018", number: "2", name: "2", page: 3, status: "verified" },
        ],
        orderables: [],
        packages: [
          {
            kind: "two_terminal_package",
            status: "verified",
            package: "4018",
            page: 3,
            pads: [
              { number: "1", x_mm: -1.4, y_mm: 0, width_mm: 1.2, height_mm: 3.7, shape: "rect", status: "verified" },
              { number: "2", x_mm: 1.4, y_mm: 0, width_mm: 1.2, height_mm: 3.7, shape: "rect", status: "verified" },
            ],
            open_checks: [],
          },
        ],
        export: {
          files: ["part.json", "facts.csv", "README.md", "coppr/part.component.json", "kicad/part.kicad_sym", "kicad/part.kicad_mod"],
          coppr: { included: true, footprint: "verified", reason: null },
          kicad: { included: true, footprint: "draft", reason: null },
        },
        other_items: {},
        refused_spec_values: {},
        not_verified_spec_values: {},
        note: "Parsed and verified against the datasheet's pages.",
      });
    }

    // GET /v1/jobs/:id/export
    const jobExportMatch = /^\/v1\/jobs\/([^/]+)\/export$/.exec(pathname);
    if (req.method === "GET" && jobExportMatch) {
      const jobId = jobExportMatch[1];
      let zipBuf;
      if (jobId === "job_evil_zipslip") {
        zipBuf = createRawZipEntry("../escaped.txt", "pwned");
      } else if (jobId === "job_evil_symlink") {
        zipBuf = createRawZipEntry("kicad/link.kicad_mod", "/etc/passwd", {
          externalAttr: ((0o120777) << 16) >>> 0,
        });
      } else if (jobId === "job_evil_drive") {
        zipBuf = createRawZipEntry("C:/Windows/evil.txt", "pwned");
      } else if (jobId === "job_evil_bomb") {
        // 30 MB of zeroes compresses to ~30 KB — triggers per-file 25 MB limit
        zipBuf = createRawZipEntry("bomb.txt", Buffer.alloc(28 * 1024 * 1024, 0x41), { forceDeflate: true });
      } else {
        const job = jobs.get(jobId);
        if (!job) return sendJson(res, 404, { detail: "no such job", reason: "not_found" });
        zipBuf = createZipBuffer([
          { name: "part.json", data: Buffer.from(JSON.stringify({ mpn: job.mpn, verified: true })) },
          { name: "facts.csv", data: Buffer.from("parameter,value,unit\nInductance,2.2,uH\n") },
          { name: "README.md", data: Buffer.from(`# ${job.mpn}\nDraft footprint stamped NEEDS REVIEW.\n`) },
          { name: `coppr/${job.mpn}.component.json`, data: Buffer.from(JSON.stringify({ mpn: job.mpn })) },
          { name: `kicad/${job.mpn}.kicad_sym`, data: Buffer.from(`(kicad_symbol_lib (symbol "${job.mpn}"))\n`) },
          {
            name: `kicad/${job.mpn}.kicad_mod`,
            data: Buffer.from(`(footprint "${job.mpn}" (descr "NEEDS REVIEW: check pad spacing p.3"))\n`),
          },
        ]);
      }
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": String(zipBuf.length),
      });
      return res.end(zipBuf);
    }

    // GET /v1/jobs/:id
    const jobStatusMatch = /^\/v1\/jobs\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && jobStatusMatch) {
      const jobId = jobStatusMatch[1];
      const job = jobs.get(jobId);
      if (!job) return sendJson(res, 404, { detail: "no such job", reason: "not_found" });
      job.polls += 1;
      const done = job.polls >= 2;
      return sendJson(res, 200, {
        id: job.id,
        status: done ? "succeeded" : "running",
        step: done ? "done" : "verify",
        steps: ["ingest", "extract", "figures", "verify", "package_geometry"],
        manufacturer: job.manufacturer,
        mpn: job.mpn,
        source_filename: job.uploadedFilename,
        source_url: job.datasheetUrl,
        pages: 4,
        progress: { fraction: done ? 1.0 : 0.72, estimated_seconds_remaining: done ? 0 : 12 },
        created_at: "2026-12-04T04:00:00+00:00",
        result_url: done ? `/v1/jobs/${job.id}/result` : null,
        export_url: done ? `/v1/jobs/${job.id}/export` : null,
        cost_url: `/v1/jobs/${job.id}/cost`,
      });
    }

    // POST /v1/reviews
    if (req.method === "POST" && pathname === "/v1/reviews") {
      const ct = String(req.headers["content-type"] || "");
      const { fields, files } = parseMultipart(ct, bodyBuf);
      if (!files.file) {
        return sendJson(res, 400, { detail: "missing file field", reason: "bad_request" });
      }
      let zipEntries;
      try {
        zipEntries = parseZipEntries(files.file.data);
      } catch (err) {
        return sendJson(res, 400, { detail: err.message, reason: "bad_zip" });
      }
      const entryNames = zipEntries.map((e) => e.name);
      if (!entryNames.some((n) => n.toLowerCase().endsWith(".kicad_pcb"))) {
        return sendJson(res, 400, { detail: "archive must contain a .kicad_pcb file", reason: "bad_zip" });
      }

      reviewCounter += 1;
      const reviewId = `rev_${String(reviewCounter).padStart(8, "0")}`;
      const boardName = fields.title || "sensor_node_rev_a";
      reviews.set(reviewId, {
        id: reviewId,
        mode: fields.mode || "full",
        boardName,
        includeHostedPage: fields.include_hosted_page !== "false",
        shareMode: fields.share_mode || "private_token",
        uploadedEntries: entryNames,
        polls: 0,
      });

      return sendJson(res, 202, {
        review_id: reviewId,
        status: "queued",
        poll_url: `/v1/reviews/${reviewId}`,
        result_url: `/v1/reviews/${reviewId}/result`,
        created_at: "2026-12-04T04:00:00+00:00",
      });
    }

    // GET /v1/reviews/:id/assets/:asset
    const reviewAssetMatch = /^\/v1\/reviews\/([^/]+)\/assets\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && reviewAssetMatch) {
      const [, reviewId, assetName] = reviewAssetMatch;
      if (!reviews.has(reviewId)) {
        return sendJson(res, 404, { detail: "no such review", reason: "not_found" });
      }
      if (assetName.endsWith(".svg")) {
        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100"/></svg>', "utf8");
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Content-Length": String(svg.length) });
        return res.end(svg);
      }
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(samplePng.length) });
      return res.end(samplePng);
    }

    // GET /v1/reviews/:id/result
    const reviewResultMatch = /^\/v1\/reviews\/([^/]+)\/result$/.exec(pathname);
    if (req.method === "GET" && reviewResultMatch) {
      const reviewId = reviewResultMatch[1];
      const rev = reviews.get(reviewId);
      if (!rev) return sendJson(res, 404, { detail: "no such review", reason: "not_found" });

      const hostedUrl = rev.includeHostedPage
        ? `https://copprlab.com/r/${rev.boardName}-${reviewId}/?t=signed_demo_tok`
        : null;

      const wantsMd =
        urlObj.searchParams.get("format") === "md" ||
        urlObj.searchParams.get("format") === "markdown" ||
        String(req.headers.accept || "").includes("text/markdown");
      if (wantsMd) {
        const md = Buffer.from(
          `# PCB Design Review: ${rev.boardName}\n\n**Verdict:** \`fix_before_fab\`\n\n1. **[board_killer] Buck converter input loop area is too large** (\`review.power.buck.hot_loop\`)\n`,
          "utf8"
        );
        res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Length": String(md.length) });
        return res.end(md);
      }

      return sendJson(res, 200, {
        schema: "coppr.pcb_review_api_result/1",
        review_id: reviewId,
        board_name: rev.boardName,
        verdict: "fix_before_fab",
        summary: "One board-killer layout issue must be fixed before fabrication.",
        counts: { board_killers: 1, high_risk: 0, medium: 1, info: 0, rule_errors: 0, total: 2 },
        hosted_report: {
          url: hostedUrl,
          share_mode: rev.shareMode,
          expires_at: "2026-12-11T04:00:00Z",
          markdown_url: `/v1/reviews/${reviewId}/report.md`,
          pdf_url: `/v1/reviews/${reviewId}/report.pdf`,
          bundle_url: `/v1/reviews/${reviewId}/bundle.zip`,
        },
        overview_visuals: [
          {
            id: "overview_top",
            kind: "board_overview_annotated",
            side: "top",
            url: `/v1/reviews/${reviewId}/assets/top_annotated.png`,
            mime_type: "image/png",
            width: 4,
            height: 3,
            alt: `${rev.boardName} — annotated top board overview`,
          },
        ],
        findings: [
          {
            id: "review.power.buck.hot_loop",
            tier: 1,
            tier_label: "board_killer",
            category: "power_wcca",
            title: "Buck converter input loop area is too large",
            summary: "Input cap C4 sits 6.1 mm from U3 VIN.",
            recommended_fix: "Move C4 within 1 mm of U3 pin 3 on F.Cu with dual GND vias.",
            components: ["U3", "C4", "L1"],
            nets: ["VIN", "SW", "GND"],
            location_mm: { x: 8.5, y: 9.0, layer: "F.Cu" },
            evidence: {
              source_type: "coppr_cloud",
              citation: "Coppr Cloud · LMR16030 · part revision 311 · p. 21",
              measured: { loop_area_mm2: 18.4 },
              limit: { max_loop_area_mm2: 6.0 },
            },
            visuals: [
              {
                id: "fig_review_power_buck_hot_loop_crop",
                kind: "pcb_crop_annotated",
                url: `/v1/reviews/${reviewId}/assets/fig_review_power_buck_hot_loop_crop.png`,
                mime_type: "image/png",
                width: 4,
                height: 3,
                alt: "Annotated PCB crop for hot loop finding",
                annotations: [],
              },
            ],
          },
        ],
        not_checked: [
          {
            area: "footprint.pad_overlay",
            subject: "L2",
            reason: "No verified land pattern yet.",
            remedy: "Parse datasheet in Coppr Cloud.",
          },
        ],
      });
    }

    // GET /v1/reviews/:id/report.md | report.pdf | bundle.zip
    const reportMatch = /^\/v1\/reviews\/([^/]+)\/(report\.md|report\.pdf|bundle\.zip)$/.exec(pathname);
    if (req.method === "GET" && reportMatch) {
      const [, reviewId, artifact] = reportMatch;
      const rev = reviews.get(reviewId);
      if (!rev) return sendJson(res, 404, { detail: "no such review", reason: "not_found" });
      if (artifact === "report.md") {
        const md = Buffer.from(`# Review Report for ${rev.boardName}\nVerdict: fix_before_fab\n`, "utf8");
        res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Length": String(md.length) });
        return res.end(md);
      }
      if (artifact === "report.pdf") {
        const pdf = Buffer.from("%PDF-1.4\n% Coppr mock PCB review PDF\n%%EOF\n", "utf8");
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": String(pdf.length) });
        return res.end(pdf);
      }
      const bundle = createZipBuffer([
        { name: "review_report.md", data: Buffer.from("# Report\n") },
        { name: "visuals/top_annotated.png", data: samplePng },
      ]);
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": String(bundle.length) });
      return res.end(bundle);
    }

    // GET /v1/reviews/:id
    const reviewStatusMatch = /^\/v1\/reviews\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && reviewStatusMatch) {
      const reviewId = reviewStatusMatch[1];
      const rev = reviews.get(reviewId);
      if (!rev) return sendJson(res, 404, { detail: "no such review", reason: "not_found" });
      rev.polls += 1;
      const done = rev.polls >= 2;
      const hostedUrl = rev.includeHostedPage
        ? `https://copprlab.com/r/${rev.boardName}-${reviewId}/?t=signed_demo_tok`
        : null;
      return sendJson(res, 200, {
        review_id: reviewId,
        id: reviewId,
        status: done ? "succeeded" : "running",
        step: done ? "done" : "analyzing",
        progress: { step: done ? "done" : "analyzing", fraction: done ? 1.0 : 0.45 },
        mode: rev.mode,
        board_name: rev.boardName,
        verdict: done ? "fix_before_fab" : null,
        counts: done ? { board_killers: 1, high_risk: 0, medium: 1, info: 0, rule_errors: 0, total: 2 } : null,
        hosted_report: done
          ? {
              url: hostedUrl,
              share_mode: rev.shareMode,
              markdown_url: `/v1/reviews/${reviewId}/report.md`,
              pdf_url: `/v1/reviews/${reviewId}/report.pdf`,
              bundle_url: `/v1/reviews/${reviewId}/bundle.zip`,
            }
          : null,
        error: null,
        created_at: "2026-12-04T04:00:00+00:00",
        cost: { currency: "USD", total_usd: 0.0, cost_usd_raw: 0.0, complete: true, estimated: !done, chargeable: false },
        poll_url: `/v1/reviews/${reviewId}`,
        result_url: done ? `/v1/reviews/${reviewId}/result` : null,
      });
    }

    return sendJson(res, 404, { detail: `unhandled mock route ${req.method} ${pathname}`, reason: "not_found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    jobs,
    reviews,
    samplePng,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
