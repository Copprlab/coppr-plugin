import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateBaseUrl } from "../server/config.mjs";
import { createZipBuffer } from "../server/zip.mjs";
import {
  NO_CREDITS_KEY,
  NO_SCOPE_KEY,
  RATE_LIMIT_KEY,
  REVOKED_API_KEY,
  TEST_API_KEY,
  startMockCopprApi,
} from "./mock-api.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "server", "index.mjs");

class McpStdioClient {
  constructor(envOverrides = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderrChunks = [];
    this.stdoutLines = [];

    const env = {
      ...process.env,
      COPPR_DISABLE_CONFIG_FALLBACK: "1",
      COPPR_API_KEY: "",
      CLAUDE_PLUGIN_OPTION_API_KEY: "",
      COPPR_API_BASE_URL: "",
      ...envOverrides,
    };

    this.proc = spawn(process.execPath, [SERVER_PATH], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stderr.on("data", (chunk) => {
      this.stderrChunks.push(chunk.toString("utf8"));
    });

    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      this.stdoutLines.push(line);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response to ${method} (id=${id})`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async callTool(name, args = {}) {
    const resp = await this.request("tools/call", { name, arguments: args });
    assert.equal(resp.error, undefined, `Unexpected JSON-RPC error for ${name}: ${JSON.stringify(resp.error)}`);
    return resp.result;
  }

  allOutputText() {
    return `${this.stdoutLines.join("\n")}\n${this.stderrChunks.join("")}`;
  }

  async close() {
    this.proc.stdin.end();
    await new Promise((resolve) => {
      this.proc.once("exit", resolve);
      setTimeout(() => {
        this.proc.kill();
        resolve();
      }, 3000);
    });
    this.rl.close();
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("MCP handshake, protocol negotiation, ping, and tools/list expose all 13 tools", async () => {
  const client = new McpStdioClient();
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-harness", version: "1.0.0" },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "coppr");
    assert.equal(init.result.serverInfo.version, "1.0.1");

    client.notify("notifications/initialized");

    const pong = await client.request("ping");
    assert.deepEqual(pong.result, {});

    const listed = await client.request("tools/list");
    const tools = listed.result.tools;
    assert.equal(tools.length, 13);

    const names = tools.map((t) => t.name);
    assert.deepEqual(names, [
      "coppr_get_part",
      "coppr_search_parts",
      "coppr_validate_requirements",
      "coppr_parse_datasheet",
      "coppr_get_parse_job",
      "coppr_export_kicad_part",
      "coppr_review_pcb",
      "coppr_get_pcb_review",
      "coppr_get_pcb_review_visual",
      "coppr_download_pcb_report",
      "coppr_list_org_overrides",
      "coppr_set_org_override",
      "coppr_delete_org_override",
    ]);

    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} inputSchema must be object`);
      assert.ok(tool.description.length > 20, `${tool.name} must have clear description`);
      assert.ok(tool.annotations && typeof tool.annotations.readOnlyHint === "boolean");
    }

    // Also verify 2024-11-05 protocol negotiation works cleanly
    const initOld = await client.request("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(initOld.result.protocolVersion, "2024-11-05");

    // Unknown tool returns JSON-RPC -32602
    const unknown = await client.request("tools/call", { name: "coppr_nonexistent", arguments: {} });
    assert.equal(unknown.error.code, -32602);
  } finally {
    await client.close();
  }
});

test("End-to-end all 13 tools over stdio against local mock Coppr API", async () => {
  const mock = await startMockCopprApi();
  const tmpDir = makeTempDir("coppr-mcp-e2e-");
  const client = new McpStdioClient({
    COPPR_API_KEY: TEST_API_KEY,
    COPPR_API_BASE_URL: mock.baseUrl,
  });

  try {
    await client.request("initialize", { protocolVersion: "2025-03-26" });
    client.notify("notifications/initialized");

    // 1. coppr_get_part
    const partRes = await client.callTool("coppr_get_part", { mpn: "LMR16030" });
    assert.notEqual(partRes.isError, true);
    assert.match(partRes.content[0].text, /LMR16030/);
    assert.match(partRes.content[0].text, /Texas Instruments/);
    assert.match(partRes.content[0].text, /electrical\.input_voltage\.operating/);

    // 2. coppr_validate_requirements
    const valRes = await client.callTool("coppr_validate_requirements", {
      category: "passive.inductor.power",
      requirements: [{ fact_key: "passive.inductance.nominal", operator: ">=", value: 4.7, unit: "uH" }],
    });
    assert.notEqual(valRes.isError, true);
    assert.match(valRes.content[0].text, /unsupported_operator/);

    // 3. coppr_search_parts
    const searchRes = await client.callTool("coppr_search_parts", {
      category: "passive.inductor.power",
      requirements: [{ fact_key: "passive.inductance.nominal", operator: "gte", value: 4.7, unit: "uH" }],
      include_review: true,
      limit: 10,
    });
    assert.notEqual(searchRes.isError, true);
    assert.match(searchRes.content[0].text, /SRP4020TA-100M/);

    // 4. coppr_parse_datasheet (multipart PDF upload + wait: true polling)
    const pdfPath = path.join(tmpDir, "NRS4018.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const parseFileRes = await client.callTool("coppr_parse_datasheet", {
      mpn: "NRS4018T2R2MDGJ",
      manufacturer: "Taiyo Yuden",
      file_path: pdfPath,
      wait: true,
      poll_interval_seconds: 0.05,
      timeout_seconds: 10,
    });
    assert.notEqual(parseFileRes.isError, true);
    assert.match(parseFileRes.content[0].text, /succeeded/i);
    assert.match(parseFileRes.content[0].text, /job_000001/);

    // Also test URL submission without waiting (wait: false) and omitted manufacturer default
    const parseUrlRes = await client.callTool("coppr_parse_datasheet", {
      mpn: "RK73H",
      url: "https://example.com/datasheets/RK73H.pdf",
      wait: false,
    });
    assert.notEqual(parseUrlRes.isError, true);
    assert.match(parseUrlRes.content[0].text, /job_000002/);

    // Confirm POST /v1/jobs was called exactly twice (once per submission, NEVER retried)
    const postJobCalls = mock.requests.filter((r) => r.method === "POST" && r.pathname === "/v1/jobs");
    assert.equal(postJobCalls.length, 2);

    // 5. coppr_get_parse_job (returns live status, model-free /cost, and /result once succeeded)
    const jobRes = await client.callTool("coppr_get_parse_job", {
      job_id: "job_000001",
      include_cost: true,
      include_result: true,
    });
    assert.notEqual(jobRes.isError, true);
    assert.match(jobRes.content[0].text, /0\.3421/);
    assert.match(jobRes.content[0].text, /copper-parser-api-result\/v1/);

    // 6. coppr_export_kicad_part (clean unpack + NEEDS REVIEW alert)
    const exportDir = path.join(tmpDir, "exported-part");
    const exportRes = await client.callTool("coppr_export_kicad_part", {
      job_id: "job_000001",
      output_dir: exportDir,
    });
    assert.notEqual(exportRes.isError, true);
    assert.match(exportRes.content[0].text, /NEEDS REVIEW/);
    assert.ok(fs.existsSync(path.join(exportDir, "kicad", "NRS4018T2R2MDGJ.kicad_sym")));
    assert.ok(fs.existsSync(path.join(exportDir, "kicad", "NRS4018T2R2MDGJ.kicad_mod")));
    assert.ok(fs.existsSync(path.join(exportDir, "coppr", "NRS4018T2R2MDGJ.component.json")));

    // 6b. Zip-slip, symlink, drive-prefix, and zip-bomb export rejections end-to-end
    for (const evilJob of ["job_evil_zipslip", "job_evil_symlink", "job_evil_drive", "job_evil_bomb"]) {
      const evilOut = path.join(tmpDir, `out-${evilJob}`);
      const evilRes = await client.callTool("coppr_export_kicad_part", {
        job_id: evilJob,
        output_dir: evilOut,
      });
      assert.equal(evilRes.isError, true, `${evilJob} must be rejected`);
      assert.equal(fs.existsSync(evilOut), false, `${evilJob} must not create/write any files`);
    }

    // 7. coppr_review_pcb (auto-zipping local KiCad project directory while excluding sensitive/junk files)
    const kicadDir = path.join(tmpDir, "sensor-board");
    fs.mkdirSync(path.join(kicadDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(kicadDir, "node_modules"), { recursive: true });
    fs.mkdirSync(path.join(kicadDir, "sensor-backups"), { recursive: true });
    fs.writeFileSync(path.join(kicadDir, "sensor_node.kicad_pcb"), "(kicad_pcb (version 20240108))\n");
    fs.writeFileSync(path.join(kicadDir, "sensor_node.kicad_sch"), "(kicad_sch)\n");
    fs.writeFileSync(path.join(kicadDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(kicadDir, "node_modules", "junk.js"), "console.log(1);");
    fs.writeFileSync(path.join(kicadDir, "sensor-backups", "old.zip"), "PK");
    fs.writeFileSync(path.join(kicadDir, "sensor_node.kicad_pcb.bak"), "backup");
    fs.writeFileSync(path.join(kicadDir, "fp-info-cache"), "cache");
    fs.writeFileSync(path.join(kicadDir, ".env"), "SECRET_KEY=do_not_leak");

    const reviewRes = await client.callTool("coppr_review_pcb", {
      project_dir: kicadDir,
      mode: "full",
      title: "Sensor Node Rev A",
      include_hosted_page: true,
      share_mode: "private_token",
      wait: true,
      poll_interval_seconds: 0.05,
      timeout_seconds: 10,
    });
    assert.notEqual(reviewRes.isError, true);
    assert.match(reviewRes.content[0].text, /fix_before_fab/);
    assert.match(reviewRes.content[0].text, /https:\/\/copprlab\.com\/r\//);
    assert.match(reviewRes.content[0].text, /fig_review_power_buck_hot_loop_crop\.png/);

    // Verify uploaded ZIP on mock server excluded .git, node_modules, *-backups, *.bak, fp-info-cache, .env
    const revRecord = mock.reviews.get("rev_00000001");
    assert.deepEqual(
      revRecord.uploadedEntries.sort(),
      ["sensor_node.kicad_pcb", "sensor_node.kicad_sch"]
    );

    // 7b. Also test zip_path upload with wait: false + deterministic mode
    const existingZip = path.join(tmpDir, "existing-board.zip");
    fs.writeFileSync(
      existingZip,
      createZipBuffer([{ name: "board.kicad_pcb", data: Buffer.from("(kicad_pcb)\n") }])
    );
    const reviewZipRes = await client.callTool("coppr_review_pcb", {
      zip_path: existingZip,
      mode: "deterministic",
      wait: false,
    });
    assert.notEqual(reviewZipRes.isError, true);
    assert.match(reviewZipRes.content[0].text, /rev_00000002/);

    // 8. coppr_get_pcb_review (both json and markdown formats)
    const revJsonRes = await client.callTool("coppr_get_pcb_review", {
      review_id: "rev_00000001",
      format: "json",
    });
    assert.notEqual(revJsonRes.isError, true);
    assert.match(revJsonRes.content[0].text, /coppr\.pcb_review_api_result\/1/);
    assert.match(revJsonRes.content[0].text, /top_annotated\.png/);

    const revMdRes = await client.callTool("coppr_get_pcb_review", {
      review_id: "rev_00000001",
      format: "markdown",
    });
    assert.notEqual(revMdRes.isError, true);
    assert.match(revMdRes.content[0].text, /# PCB Design Review:/);

    // 9. coppr_get_pcb_review_visual — returns text caption + REAL decoded PNG MCP image block!
    const visRes = await client.callTool("coppr_get_pcb_review_visual", {
      review_id: "rev_00000001",
      asset_name: "fig_review_power_buck_hot_loop_crop.png",
    });
    assert.notEqual(visRes.isError, true);
    assert.equal(visRes.content.length, 2);
    assert.equal(visRes.content[0].type, "text");
    assert.match(visRes.content[0].text, /4x3 px/);
    assert.equal(visRes.content[1].type, "image");
    assert.equal(visRes.content[1].mimeType, "image/png");
    const decodedPng = Buffer.from(visRes.content[1].data, "base64");
    assert.deepEqual(decodedPng, mock.samplePng);
    assert.equal(decodedPng.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

    // 9b. Also accepts full API asset path matching same review_id, supports SVG, and rejects path traversal
    const visFullPathRes = await client.callTool("coppr_get_pcb_review_visual", {
      review_id: "rev_00000001",
      asset_name: "/v1/reviews/rev_00000001/assets/top_annotated.svg",
    });
    assert.notEqual(visFullPathRes.isError, true);
    assert.match(visFullPathRes.content[0].text, /<svg /);

    const visTraversalRes = await client.callTool("coppr_get_pcb_review_visual", {
      review_id: "rev_00000001",
      asset_name: "../secret.png",
    });
    assert.equal(visTraversalRes.isError, true);
    assert.match(visTraversalRes.content[0].text, /Invalid asset_name/i);

    // 10. coppr_download_pcb_report (report.md, report.pdf, bundle.zip + overwrite protection)
    for (const artifact of ["report.md", "report.pdf", "bundle.zip"]) {
      const dest = path.join(tmpDir, "reports", artifact);
      const dlRes = await client.callTool("coppr_download_pcb_report", {
        review_id: "rev_00000001",
        artifact,
        output_path: dest,
      });
      assert.notEqual(dlRes.isError, true);
      assert.ok(fs.existsSync(dest));
      const actualSha = crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex");
      assert.ok(dlRes.content[0].text.includes(actualSha));
    }
    // Overwrite protection check
    const dupRes = await client.callTool("coppr_download_pcb_report", {
      review_id: "rev_000001".replace("000001", "00000001"),
      artifact: "report.pdf",
      output_path: path.join(tmpDir, "reports", "report.pdf"),
      overwrite: false,
    });
    assert.equal(dupRes.isError, true);
    assert.match(dupRes.content[0].text, /already exists/i);

    // 11. Org-scoped private part overrides: set -> list -> get_part overlay (with stale warning) -> delete
    const setOvRes = await client.callTool("coppr_set_org_override", {
      mpn: "LMR16030",
      target_kind: "spec",
      target_key: "electrical.switching_frequency",
      override_value: { min: 200, max: 2200, unit: "kHz" },
      cited_page: 7,
      datasheet_quote: "Switching frequency adjustable from 200 kHz to 2.2 MHz via RT resistor",
      reason: "Verified switching frequency range directly on datasheet p.7 Table 6.5",
      resolved_by_label: "claude-code",
      manufacturer: "Texas Instruments",
      base_part_revision_id: 299, // older than rev 311 -> triggers STALE warning in coppr_get_part
    });
    assert.notEqual(setOvRes.isError, true);
    assert.match(setOvRes.content[0].text, /ORG OVERRIDE/);
    assert.match(setOvRes.content[0].text, /resolved by agent \(claude-code\)/);
    const savedOverrideJson = JSON.parse(
      setOvRes.content[0].text.slice(setOvRes.content[0].text.indexOf("{"))
    );
    assert.ok(savedOverrideJson.id);
    assert.equal(savedOverrideJson.resolved_by_type, "agent");

    // List all and filtered by MPN
    const listAllOvRes = await client.callTool("coppr_list_org_overrides", {});
    assert.notEqual(listAllOvRes.isError, true);
    assert.match(listAllOvRes.content[0].text, /1 override\(s\)/);

    const listMpnOvRes = await client.callTool("coppr_list_org_overrides", { mpn: "lmr16030" });
    assert.notEqual(listMpnOvRes.isError, true);
    assert.match(listMpnOvRes.content[0].text, /electrical\.switching_frequency/);

    // coppr_get_part now prominently surfaces ORG OVERRIDE provenance + stale warning while preserving original status!
    const partWithOvRes = await client.callTool("coppr_get_part", { mpn: "LMR16030" });
    assert.notEqual(partWithOvRes.isError, true);
    assert.match(partWithOvRes.content[0].text, /ORG OVERRIDE/);
    assert.match(partWithOvRes.content[0].text, /p\. 7/);
    assert.match(partWithOvRes.content[0].text, /STALE: saved against Cloud rev #299; current Cloud rev is #311/);
    const overlaidPart = JSON.parse(
      partWithOvRes.content[0].text.slice(partWithOvRes.content[0].text.indexOf("{"))
    );
    const fswFact = overlaidPart.facts.find((f) => f.key === "electrical.switching_frequency");
    assert.equal(fswFact.status, "needs_review", "Coppr Cloud base status must remain untouched");
    assert.equal(fswFact.effective_status, "org_override");

    // Validation error checks on coppr_set_org_override (missing citation/quote/reason)
    const badOvPage = await client.callTool("coppr_set_org_override", {
      mpn: "LMR16030",
      target_kind: "spec",
      target_key: "electrical.switching_frequency",
      override_value: { max: 2200 },
      cited_page: 0,
      datasheet_quote: "quote",
      reason: "reason",
    });
    assert.equal(badOvPage.isError, true);
    assert.match(badOvPage.content[0].text, /cited_page/i);

    const badOvQuote = await client.callTool("coppr_set_org_override", {
      mpn: "LMR16030",
      target_kind: "spec",
      target_key: "electrical.switching_frequency",
      override_value: { max: 2200 },
      cited_page: 7,
      datasheet_quote: "   ",
      reason: "reason",
    });
    assert.equal(badOvQuote.isError, true);
    assert.match(badOvQuote.content[0].text, /datasheet_quote/i);

    // Delete override and verify coppr_get_part returns clean base state
    const delOvRes = await client.callTool("coppr_delete_org_override", {
      mpn: "LMR16030",
      override_id: savedOverrideJson.id,
    });
    assert.notEqual(delOvRes.isError, true);
    assert.match(delOvRes.content[0].text, /Deleted private ORG OVERRIDE/);

    const listAfterDel = await client.callTool("coppr_list_org_overrides", { mpn: "LMR16030" });
    assert.match(listAfterDel.content[0].text, /0 override\(s\)/);

    // Zero API key leakage in stdout or stderr!
    assert.equal(client.allOutputText().includes(TEST_API_KEY), false, "API key leaked to stdout/stderr!");
  } finally {
    await client.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Error handling: missing API key, fallback config file, 401/402/403/429, HTTPS enforcement, and zero key leakage", async () => {
  const mock = await startMockCopprApi();
  const tmpDir = makeTempDir("coppr-mcp-auth-");

  try {
    // 1. Missing API key returns friendly Console link + $2 starter credit note
    const noKeyClient = new McpStdioClient({ COPPR_API_BASE_URL: mock.baseUrl });
    try {
      await noKeyClient.request("initialize", { protocolVersion: "2025-03-26" });
      const res = await noKeyClient.callTool("coppr_get_part", { mpn: "LMR16030" });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /https:\/\/copprlab\.com\/console\/keys/);
      assert.match(res.content[0].text, /\$2/);
    } finally {
      await noKeyClient.close();
    }

    // 2. Fallback Coppr-for-KiCad config file works automatically when env var is absent
    const kicadConfigPath = path.join(tmpDir, "kicad-config.json");
    fs.writeFileSync(
      kicadConfigPath,
      JSON.stringify({ api_key: TEST_API_KEY, api_url: mock.baseUrl })
    );
    const fallbackClient = new McpStdioClient({
      COPPR_DISABLE_CONFIG_FALLBACK: "0",
      COPPR_KICAD_CONFIG_PATH: kicadConfigPath,
    });
    try {
      await fallbackClient.request("initialize", { protocolVersion: "2025-03-26" });
      const res = await fallbackClient.callTool("coppr_get_part", { mpn: "LMR16030" });
      assert.notEqual(res.isError, true);
      assert.match(res.content[0].text, /LMR16030/);
      assert.equal(fallbackClient.allOutputText().includes(TEST_API_KEY), false);
    } finally {
      await fallbackClient.close();
    }

    // 3. HTTP error mappings (401 revoked, 402 insufficient_credits, 403 insufficient_scope, 429 rate_limited)
    //    AND verify even when the mock server echoes the key in its 401 detail, the MCP server redacts it!
    const cases = [
      { key: REVOKED_API_KEY, expectPattern: /401 revoked.*console\/keys/i },
      { key: NO_CREDITS_KEY, expectPattern: /402 insufficient_credits.*\$1\.40.*copprlab\.com\/console\/usage/i },
      { key: NO_SCOPE_KEY, expectPattern: /403 insufficient_scope.*jobs:write/i },
      { key: RATE_LIMIT_KEY, expectPattern: /429 rate_limited.*42s/i },
    ];

    for (const c of cases) {
      const errClient = new McpStdioClient({
        COPPR_API_KEY: c.key,
        COPPR_API_BASE_URL: mock.baseUrl,
      });
      try {
        await errClient.request("initialize", { protocolVersion: "2025-03-26" });
        const res = await errClient.callTool("coppr_get_part", { mpn: "LMR16030" });
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, c.expectPattern);
        assert.equal(
          errClient.allOutputText().includes(c.key),
          false,
          `API key leaked in error output for ${c.key.slice(0, 14)}!`
        );
      } finally {
        await errClient.close();
      }
    }

    // 4. Remote insecure HTTP URL rejected; loopback HTTP allowed
    assert.throws(() => validateBaseUrl("http://api.copprlab.com"), /insecure HTTP/i);
    assert.equal(validateBaseUrl("https://api.copprlab.com/"), "https://api.copprlab.com");
    assert.equal(validateBaseUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
    assert.equal(validateBaseUrl("http://localhost:8080"), "http://localhost:8080");
    assert.equal(
      validateBaseUrl("${COPPR_API_BASE_URL:-https://api.copprlab.com}"),
      "https://api.copprlab.com"
    );

    // 5. CLAUDE_PLUGIN_OPTION_API_KEY works even when COPPR_API_KEY is an unexpanded template literal
    const pluginOptClient = new McpStdioClient({
      COPPR_API_KEY: "${user_config.api_key}",
      CLAUDE_PLUGIN_OPTION_API_KEY: TEST_API_KEY,
      COPPR_API_BASE_URL: mock.baseUrl,
    });
    try {
      await pluginOptClient.request("initialize", { protocolVersion: "2025-03-26" });
      const res = await pluginOptClient.callTool("coppr_get_part", { mpn: "LMR16030" });
      assert.notEqual(res.isError, true);
      assert.match(res.content[0].text, /LMR16030/);
      assert.equal(pluginOptClient.allOutputText().includes(TEST_API_KEY), false);

      // Verify POST /v1/jobs is NEVER retried even when server returns 402
      const beforePosts = mock.requests.filter((r) => r.method === "POST" && r.pathname === "/v1/jobs").length;
      const failJob = await pluginOptClient.callTool("coppr_parse_datasheet", {
        mpn: "FAIL_402",
        manufacturer: "TestCorp",
        url: "https://example.com/datasheet.pdf",
      });
      assert.equal(failJob.isError, true);
      assert.match(failJob.content[0].text, /402 insufficient_credits/i);
      const afterPosts = mock.requests.filter((r) => r.method === "POST" && r.pathname === "/v1/jobs").length;
      assert.equal(afterPosts - beforePosts, 1, "POST /v1/jobs must never be retried!");
    } finally {
      await pluginOptClient.close();
    }
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
