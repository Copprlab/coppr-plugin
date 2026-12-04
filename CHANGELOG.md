# Changelog

All notable changes to `coppr-plugin` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-04

### Added
- **Zero-dependency MCP stdio server (`server/index.mjs`)** implemented in pure Node.js ESM (Node >= 20) supporting MCP JSON-RPC 2.0 protocol versions `2024-11-05` and `2025-03-26`.
- **10 Coppr MCP tools:**
  - `coppr_get_part`, `coppr_search_parts`, `coppr_validate_requirements` for verified Coppr Cloud component lookups and parametric search.
  - `coppr_parse_datasheet`, `coppr_get_parse_job`, `coppr_export_kicad_part` for fail-closed PDF/URL datasheet parsing and safe KiCad symbol/footprint unpacking.
  - `coppr_review_pcb`, `coppr_get_pcb_review`, `coppr_get_pcb_review_visual`, `coppr_download_pcb_report` for automated pre-fabrication KiCad PCB reviews, native MCP `image` visual crop inspection, hosted Coppr Page links, and PDF/Markdown/ZIP downloads.
- **Claude Code plugin components:**
  - `.claude-plugin/plugin.json` manifest with sensitive `userConfig.api_key` and 512x512 plugin icon (`.claude-plugin/icon.png`).
  - `.mcp.json` stdio server configuration using `${CLAUDE_PLUGIN_ROOT}` and `${user_config.api_key}`.
  - 3 auto-triggered skills (`coppr-parts`, `coppr-datasheet-parse`, `coppr-pcb-review`) and 3 slash commands (`/coppr-part`, `/coppr-parse`, `/coppr-review`).
- **Hardened pure-JS ZIP engine (`server/zip.mjs`):** Automatic KiCad project packing (excluding `.git`, `node_modules`, `*.bak`, `*-backups`, `fp-info-cache`, `.env`, symlinks, and oversized files) and atomic zip-slip/symlink/zip-bomb-safe export extraction.
- **Auth & security (`server/config.mjs`, `server/client.mjs`):** Automatic resolution from Claude Code `userConfig`, `COPPR_API_KEY`, `~/.config/coppr/config.json`, or Coppr for KiCad config; strict HTTPS enforcement; secret redaction; explicit `Content-Length` headers; zero auto-retries on billable POST routes.
- **Automated test suite (`tests/zip.test.mjs`, `tests/mcp-e2e.test.mjs`)** covering the real MCP stdio subprocess against a local mock Coppr API server.
