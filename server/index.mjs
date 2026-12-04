#!/usr/bin/env node
/**
 * Coppr MCP Server (stdio JSON-RPC 2.0)
 * Pure Node.js ESM (Node >= 20), zero external runtime dependencies.
 *
 * Implements MCP protocol versions 2024-11-05 and 2025-03-26.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { CopprClient } from "./client.mjs";
import { SERVER_NAME, SERVER_VERSION, redactSecrets } from "./config.mjs";
import { TOOL_DEFINITIONS, executeTool, hasTool } from "./tools.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const SERVER_INSTRUCTIONS = [
  "Coppr provides verified electronic component specs, fail-closed datasheet parsing with KiCad exports, and automated KiCad PCB design reviews.",
  "Never fabricate component pinouts, ratings, or pad dimensions—look them up with coppr_get_part / coppr_search_parts or parse the datasheet with coppr_parse_datasheet.",
  "When reviewing a KiCad PCB with coppr_review_pcb, triage Tier 1 board-killers first, inspect annotated PCB visuals directly with coppr_get_pcb_review_visual, and share the hosted Coppr Page URL with the engineer.",
].join(" ");

function writeMessage(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  writeMessage({ jsonrpc: "2.0", id: id ?? null, error: err });
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

export function createMcpHandler(client = new CopprClient()) {
  let initialized = false;

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: expected JSON-RPC object." },
      };
    }

    const isNotification = msg.id === undefined;
    const { id, method, params } = msg;

    if (msg.jsonrpc !== "2.0" || typeof method !== "string" || !method) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code: -32600, message: "Invalid Request: missing jsonrpc '2.0' or method." },
      };
    }

    // Notifications (no id) must never produce a JSON-RPC response
    if (method === "notifications/initialized") {
      initialized = true;
      return null;
    }
    if (method.startsWith("notifications/")) {
      return null;
    }

    if (method === "initialize") {
      const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
      initialized = true;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOL_DEFINITIONS,
        },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments;
      if (typeof toolName !== "string" || !toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: 'name' must be a non-empty string." },
        };
      }
      if (!hasTool(toolName)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }
      if (toolArgs !== undefined && (typeof toolArgs !== "object" || toolArgs === null || Array.isArray(toolArgs))) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: 'arguments' must be an object." },
        };
      }
      const result = await executeTool(toolName, toolArgs || {}, client);
      return {
        jsonrpc: "2.0",
        id,
        result,
      };
    }

    if (isNotification) return null;
    void initialized;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

function startStdioServer() {
  const client = new CopprClient();
  const handleMessage = createMcpHandler(client);

  let inFlight = 0;
  let stdinClosed = false;

  const maybeExit = () => {
    if (stdinClosed && inFlight === 0) {
      process.exit(0);
    }
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
  });

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      sendError(null, -32700, "Parse error: invalid JSON.");
      return;
    }

    inFlight += 1;
    Promise.resolve()
      .then(() => handleMessage(msg))
      .then((response) => {
        if (response !== null && response !== undefined) {
          writeMessage(response);
        }
      })
      .catch((err) => {
        const safe = redactSecrets(err?.message || String(err));
        if (msg && msg.id !== undefined) {
          sendError(msg.id, -32603, `Internal error: ${safe}`);
        } else {
          process.stderr.write(`[coppr-mcp] error: ${safe}\n`);
        }
      })
      .finally(() => {
        inFlight -= 1;
        maybeExit();
      });
  });

  rl.on("close", () => {
    stdinClosed = true;
    maybeExit();
  });

  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(process.argv[1]);
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  }
}

if (isDirectExecution()) {
  startStdioServer();
}
