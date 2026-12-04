/**
 * Configuration, API key resolution, URL validation, and secret redaction
 * for the Coppr MCP server.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SERVER_NAME = "coppr";
export const SERVER_VERSION = "1.0.0";
export const DEFAULT_API_BASE_URL = "https://api.copprlab.com";
export const CONSOLE_KEYS_URL = "https://copprlab.com/console/keys";
export const CONSOLE_BILLING_URL = "https://copprlab.com/console/billing";
export const PRIVACY_URL = "https://copprlab.com/privacy/";
export const TERMS_URL = "https://copprlab.com/terms/";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const TEMPLATE_RE = /^\$\{[^}]+\}$/;
const CPR_KEY_RE = /\bcpr_[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Return trimmed non-empty string, ignoring unexpanded template variables
 * such as `${user_config.api_key}` or `${COPPR_API_KEY}`.
 */
export function cleanEnvValue(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || TEMPLATE_RE.test(trimmed)) return "";
  return trimmed;
}

/**
 * Validate and normalize the Coppr API base URL.
 * Requires HTTPS for all remote hosts; permits HTTP only on loopback
 * addresses (localhost, 127.0.0.1, ::1) for local testing.
 */
export function validateBaseUrl(rawUrl) {
  const cleaned = cleanEnvValue(rawUrl);
  if (!cleaned) return DEFAULT_API_BASE_URL;

  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new ConfigError(
      `Invalid COPPR_API_BASE_URL: expected a valid https:// URL (e.g. ${DEFAULT_API_BASE_URL}).`
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();

  if (protocol !== "https:" && protocol !== "http:") {
    throw new ConfigError(
      `Unsupported URL scheme "${protocol}". Use https:// (or http://localhost for local testing).`
    );
  }
  if (!host) {
    throw new ConfigError("COPPR_API_BASE_URL is missing a hostname.");
  }
  if (protocol === "http:" && !LOOPBACK_HOSTS.has(host)) {
    throw new ConfigError(
      `Refusing insecure HTTP for remote host "${host}". Use https:// to protect your API key.`
    );
  }
  if (parsed.username || parsed.password) {
    throw new ConfigError("COPPR_API_BASE_URL must not embed credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigError("COPPR_API_BASE_URL must be a base origin/path without query or fragment.");
  }

  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Mask an API key for diagnostics without exposing raw credentials.
 */
export function maskApiKey(apiKey) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) return "";
  if (key.length <= 10) return "*".repeat(key.length);
  return `${key.slice(0, 8)}...${key.slice(-4)}`;
}

/**
 * Scrub any Coppr API keys or Bearer tokens from a message before returning or logging.
 */
export function redactSecrets(text, knownSecrets = []) {
  let out = String(text ?? "");
  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(CPR_KEY_RE, "cpr_[REDACTED]");
  out = out.replace(BEARER_RE, "Bearer [REDACTED]");
  return out;
}

/**
 * Candidate local config files shared with Coppr CLI / Coppr for KiCad.
 */
export function getFallbackConfigPaths(env = process.env) {
  const home = os.homedir();
  const candidates = [];

  const explicitCoppr = cleanEnvValue(env.COPPR_CONFIG_PATH);
  if (explicitCoppr) candidates.push(explicitCoppr);

  const xdg = cleanEnvValue(env.XDG_CONFIG_HOME);
  const appData = cleanEnvValue(env.APPDATA);

  if (xdg) {
    candidates.push(path.join(xdg, "coppr", "config.json"));
  }
  candidates.push(path.join(home, ".config", "coppr", "config.json"));
  if (process.platform === "win32") {
    const winRoot = appData || path.join(home, "AppData", "Roaming");
    candidates.push(path.join(winRoot, "coppr", "config.json"));
  }

  const explicitKicad = cleanEnvValue(env.COPPR_KICAD_CONFIG_PATH);
  if (explicitKicad) candidates.push(explicitKicad);

  if (process.platform === "win32") {
    const winRoot = appData || path.join(home, "AppData", "Roaming");
    candidates.push(path.join(winRoot, "coppr-kicad", "config.json"));
  }
  if (xdg) {
    candidates.push(path.join(xdg, "coppr-kicad", "config.json"));
  }
  candidates.push(path.join(home, ".config", "coppr-kicad", "config.json"));

  const seen = new Set();
  return candidates.filter((p) => {
    const resolved = path.resolve(p);
    if (seen.has(resolved)) return false;
    seen.add(resolved);
    return true;
  });
}

function readConfigFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Resolve runtime configuration (API key and API base URL).
 */
export function resolveConfig(env = process.env, options = {}) {
  const disableFallback =
    options.disableFileFallback === true ||
    cleanEnvValue(env.COPPR_DISABLE_CONFIG_FALLBACK) === "1";

  let apiKey = "";
  let apiKeySource = "none";

  const pluginOptionKey = cleanEnvValue(env.CLAUDE_PLUGIN_OPTION_API_KEY);
  const envKey = cleanEnvValue(env.COPPR_API_KEY);
  const altPluginKey = cleanEnvValue(env.COPPR_PLUGIN_API_KEY);

  if (pluginOptionKey) {
    apiKey = pluginOptionKey;
    apiKeySource = "claude_plugin_config";
  } else if (envKey) {
    apiKey = envKey;
    apiKeySource = "env";
  } else if (altPluginKey) {
    apiKey = altPluginKey;
    apiKeySource = "claude_plugin_config";
  }

  let fileApiUrl = "";
  if (!disableFallback) {
    const paths = options.configPaths || getFallbackConfigPaths(env);
    for (const cfgPath of paths) {
      const data = readConfigFile(cfgPath);
      if (!data) continue;
      if (!apiKey) {
        const candidateKey = cleanEnvValue(data.api_key || data.apiKey || "");
        if (candidateKey) {
          apiKey = candidateKey;
          apiKeySource = `file:${path.basename(path.dirname(cfgPath))}`;
        }
      }
      if (!fileApiUrl) {
        const candidateUrl = cleanEnvValue(data.api_url || data.api_base_url || data.apiUrl || "");
        if (candidateUrl) {
          fileApiUrl = candidateUrl;
        }
      }
      if (apiKey && fileApiUrl) break;
    }
  }

  const rawBaseUrl =
    cleanEnvValue(env.CLAUDE_PLUGIN_OPTION_API_BASE_URL) ||
    cleanEnvValue(env.COPPR_API_BASE_URL) ||
    fileApiUrl ||
    DEFAULT_API_BASE_URL;

  const baseUrl = validateBaseUrl(rawBaseUrl);

  return {
    apiKey,
    apiKeySource,
    baseUrl,
  };
}

/**
 * Friendly actionable instructions when no Coppr API key is configured.
 */
export function missingApiKeyMessage() {
  return [
    "Coppr API key is not configured.",
    "",
    `1. Create a free API key at ${CONSOLE_KEYS_URL} (Sign in with Google includes $2 free starter credit).`,
    "2. Configure it in one of three ways:",
    "   - Claude Code plugin config: run `claude plugin configure coppr` and enter your `cpr_...` key.",
    "   - Environment variable: export `COPPR_API_KEY=\"cpr_...\"` before starting your client.",
    "   - Shared local config: save `{\"api_key\": \"cpr_...\"}` in `~/.config/coppr/config.json` (or install Coppr for KiCad, whose config is detected automatically).",
  ].join("\n");
}
