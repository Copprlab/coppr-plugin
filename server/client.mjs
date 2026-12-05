/**
 * Zero-dependency HTTP client for the Coppr Parser & PCB Review API.
 * Uses Node.js built-in fetch with explicit Content-Length on all POST bodies,
 * never retries billable/quota POST routes, and strictly redacts API keys.
 */

import crypto from "node:crypto";
import {
  CONSOLE_KEYS_URL,
  CONSOLE_USAGE_URL,
  SERVER_VERSION,
  missingApiKeyMessage,
  redactSecrets,
  resolveConfig,
} from "./config.mjs";

const USER_AGENT = `coppr-mcp/${SERVER_VERSION} (node/${process.versions.node})`;
const DEFAULT_JSON_TIMEOUT_MS = 30_000;
const DEFAULT_BINARY_TIMEOUT_MS = 120_000;

export class CopprApiError extends Error {
  constructor(message, { status = 0, reason = "error", retryAfter = null, detail = null } = {}) {
    super(message);
    this.name = "CopprApiError";
    this.status = status;
    this.reason = reason;
    this.retryAfter = retryAfter;
    this.detail = detail;
  }
}

function sanitizeHeaderParam(value) {
  return String(value ?? "")
    .replace(/[\r\n"\\]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .slice(0, 200);
}

/**
 * Build a deterministic multipart/form-data Buffer so every POST request
 * carries an exact Content-Length header (required by Coppr API's 411 guard).
 */
export function buildMultipartPayload(fields = {}, files = []) {
  const boundary = `----CopprMCP${crypto.randomBytes(12).toString("hex")}`;
  const chunks = [];

  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const safeKey = sanitizeHeaderParam(key);
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${safeKey}"\r\n\r\n${String(value)}\r\n`,
        "utf8"
      )
    );
  }

  for (const file of files) {
    const safeField = sanitizeHeaderParam(file.field || "file");
    const safeName = sanitizeHeaderParam(file.filename || "upload.bin") || "upload.bin";
    const contentType = sanitizeHeaderParam(file.contentType || "application/octet-stream");
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${safeField}"; filename="${safeName}"\r\nContent-Type: ${contentType}\r\n\r\n`,
        "utf8"
      )
    );
    chunks.push(data);
    chunks.push(Buffer.from("\r\n", "utf8"));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
}

function formatDetail(detail) {
  if (detail === null || detail === undefined) return "";
  if (typeof detail === "string") return detail.trim();
  if (Array.isArray(detail)) {
    return detail
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const loc = Array.isArray(item.loc) ? item.loc.join(".") : "";
          const msg = item.msg || item.message || JSON.stringify(item);
          return loc ? `${loc}: ${msg}` : String(msg);
        }
        return String(item);
      })
      .join("; ");
  }
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

function formatApiError(status, reason, rawDetail, retryAfter, apiKey) {
  const detail = formatDetail(rawDetail);
  const suffix = detail ? ` Details: ${detail}` : "";
  const retryHint = retryAfter ? ` Retry after ${retryAfter}s.` : "";
  let message;

  switch (status) {
    case 401:
      message =
        reason === "revoked"
          ? `Authentication failed (401 revoked): this Coppr API key was revoked. Create a new key at ${CONSOLE_KEYS_URL}.`
          : `Authentication failed (401 ${reason || "invalid"}): check your Coppr API key or create one at ${CONSOLE_KEYS_URL} (first 100 accounts include $2 free starter credit).`;
      break;
    case 402:
      message = `Insufficient Coppr credits (402 ${reason || "insufficient_credits"}).${suffix} Check your credit balance at ${CONSOLE_USAGE_URL} or email support@copprlab.com to add credits.`;
      break;
    case 403:
      message =
        reason === "organization_required"
          ? `Organization required (403 organization_required).${suffix} Use an organization-scoped Coppr API key from ${CONSOLE_KEYS_URL}.`
          : `Permission denied (403 ${reason || "insufficient_scope"}).${suffix} Ensure your key has the required scope (parts:read / jobs:write) at ${CONSOLE_KEYS_URL}.`;
      break;
    case 404:
      message = `Not found (404 ${reason || "not_found"}).${suffix}`;
      break;
    case 409:
      message = `Resource state conflict (409 ${reason || "conflict"}).${suffix}`;
      break;
    case 413:
      message = `Payload too large (413 body_too_large).${suffix} Limits: 40 MB for datasheet PDFs, 50 MB for KiCad project ZIPs, 256 KB for JSON.`;
      break;
    case 422:
      message = `Invalid parameters (422 invalid_parameters).${suffix}`;
      break;
    case 429:
      if (reason === "quota_jobs" || reason === "quota_requests" || reason === "service_cap") {
        message = `Daily quota reached (429 ${reason}).${suffix}${retryHint}`;
      } else if (reason === "too_many_bad_keys") {
        message = `Too many invalid API key attempts (429 too_many_bad_keys). Verify your key at ${CONSOLE_KEYS_URL}.${retryHint}`;
      } else {
        message = `Rate limited (429 ${reason || "rate_limited"}).${suffix}${retryHint}`;
      }
      break;
    case 502:
    case 503:
      message = `Coppr service temporarily unavailable (${status} ${reason || "unavailable"}).${suffix}${retryHint}`;
      break;
    default:
      message = `Coppr API error (${status}${reason ? ` ${reason}` : ""}).${suffix}`;
      break;
  }

  return redactSecrets(message, [apiKey]);
}

export class CopprClient {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.configOptions = options.configOptions || {};
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  getConfig() {
    return resolveConfig(this.env, this.configOptions);
  }

  requireConfig() {
    const cfg = this.getConfig();
    if (!cfg.apiKey) {
      throw new CopprApiError(missingApiKeyMessage(), {
        status: 0,
        reason: "missing_api_key",
      });
    }
    return cfg;
  }

  async _fetchRaw(method, apiPath, options = {}) {
    const cfg = this.requireConfig();
    const url = `${cfg.baseUrl}${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;
    const headers = {
      Authorization: `Bearer ${cfg.apiKey}`,
      "User-Agent": USER_AGENT,
      ...(options.headers || {}),
    };

    let body;
    if (options.json !== undefined) {
      body = Buffer.from(JSON.stringify(options.json), "utf8");
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = String(body.length);
    } else if (options.multipart) {
      const mp = buildMultipartPayload(options.multipart.fields, options.multipart.files);
      body = mp.body;
      headers["Content-Type"] = mp.contentType;
      headers["Content-Length"] = String(body.length);
    } else if (options.body !== undefined) {
      body = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body);
      headers["Content-Length"] = String(body.length);
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_JSON_TIMEOUT_MS;
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const rawMsg = err && err.name === "TimeoutError"
        ? `Request to Coppr API timed out after ${Math.round(timeoutMs / 1000)}s.`
        : `Network error calling Coppr API: ${err?.message || String(err)}`;
      throw new CopprApiError(redactSecrets(rawMsg, [cfg.apiKey]), {
        status: 0,
        reason: "network_error",
      });
    }

    // Never follow redirects blindly with Authorization headers attached
    if (response.status >= 300 && response.status < 400) {
      throw new CopprApiError(
        `Unexpected HTTP redirect (${response.status}) from Coppr API. Check COPPR_API_BASE_URL.`,
        { status: response.status, reason: "unexpected_redirect" }
      );
    }

    if (!response.ok) {
      const retryAfterHeader = response.headers.get("retry-after");
      const retryAfter = retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())
        ? Number.parseInt(retryAfterHeader.trim(), 10)
        : null;
      let parsedBody = null;
      let fallbackText = "";
      try {
        const text = await response.text();
        fallbackText = text.slice(0, 600);
        parsedBody = JSON.parse(text);
      } catch {
        // non-JSON error body
      }
      const reason = (parsedBody && typeof parsedBody.reason === "string" && parsedBody.reason) || "";
      const detail = parsedBody && parsedBody.detail !== undefined ? parsedBody.detail : fallbackText;
      const message = formatApiError(response.status, reason, detail, retryAfter, cfg.apiKey);
      throw new CopprApiError(message, {
        status: response.status,
        reason: reason || `http_${response.status}`,
        retryAfter,
        detail: redactSecrets(formatDetail(detail), [cfg.apiKey]),
      });
    }

    return response;
  }

  async requestJson(method, apiPath, options = {}) {
    const response = await this._fetchRaw(method, apiPath, {
      timeoutMs: DEFAULT_JSON_TIMEOUT_MS,
      ...options,
      headers: {
        Accept: "application/json",
        ...(options.headers || {}),
      },
    });
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      const cfg = this.getConfig();
      throw new CopprApiError(
        redactSecrets(`Coppr API returned non-JSON response on ${method} ${apiPath}.`, [cfg.apiKey]),
        { status: response.status, reason: "invalid_json" }
      );
    }
  }

  async requestText(method, apiPath, options = {}) {
    const response = await this._fetchRaw(method, apiPath, {
      timeoutMs: DEFAULT_JSON_TIMEOUT_MS,
      ...options,
    });
    const text = await response.text();
    return {
      text,
      contentType: response.headers.get("content-type") || "text/plain; charset=utf-8",
      contentDisposition: response.headers.get("content-disposition") || "",
    };
  }

  async requestBinary(method, apiPath, options = {}) {
    const response = await this._fetchRaw(method, apiPath, {
      timeoutMs: DEFAULT_BINARY_TIMEOUT_MS,
      ...options,
    });
    const arrayBuf = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuf),
      contentType: response.headers.get("content-type") || "application/octet-stream",
      contentDisposition: response.headers.get("content-disposition") || "",
      etag: response.headers.get("etag") || "",
    };
  }
}
