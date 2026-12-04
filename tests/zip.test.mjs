import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ZipSecurityError,
  createZipBuffer,
  packKicadProjectDir,
  parseZipEntries,
  safeExtractZipBuffer,
  validateKicadZipBuffer,
} from "../server/zip.mjs";
import { createRawZipEntry } from "./mock-api.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("createZipBuffer and parseZipEntries round-trip stored and deflated entries", () => {
  const repeated = Buffer.from("coppr verified specs ".repeat(500), "utf8");
  const tiny = Buffer.from("ok", "utf8");
  const zip = createZipBuffer([
    { name: "kicad/board.kicad_pcb", data: repeated },
    { name: "notes/tiny.txt", data: tiny },
    { name: "empty.txt", data: Buffer.alloc(0) },
  ]);

  const entries = parseZipEntries(zip);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].name, "kicad/board.kicad_pcb");
  assert.deepEqual(entries[0].data, repeated);
  assert.equal(entries[1].name, "notes/tiny.txt");
  assert.deepEqual(entries[1].data, tiny);
  assert.equal(entries[2].name, "empty.txt");
  assert.equal(entries[2].data.length, 0);
});

test("packKicadProjectDir skips .git, node_modules, *-backups, *.bak, fp-info-cache, .env, and oversized files", () => {
  const dir = makeTempDir("coppr-kicad-pack-");
  try {
    fs.writeFileSync(path.join(dir, "sensor_node.kicad_pcb"), "(kicad_pcb (version 20240108))\n");
    fs.writeFileSync(path.join(dir, "sensor_node.kicad_sch"), "(kicad_sch)\n");
    fs.writeFileSync(path.join(dir, "sensor_node.kicad_pro"), "{}\n");
    fs.writeFileSync(path.join(dir, "fp-info-cache"), "cache data");
    fs.writeFileSync(path.join(dir, "old.kicad_pcb.bak"), "backup");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=super_secret_token");
    fs.writeFileSync(path.join(dir, ".env.local"), "API_KEY=do_not_upload");
    fs.writeFileSync(path.join(dir, "~sensor_node.kicad_pcb.lck"), "lock");

    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n");

    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1;");

    fs.mkdirSync(path.join(dir, "sensor_node-backups"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sensor_node-backups", "backup.zip"), "zip");

    // Oversized file relative to custom test limit
    fs.writeFileSync(path.join(dir, "huge.step"), Buffer.alloc(2048, 0x42));

    const packed = packKicadProjectDir(dir, { maxFileBytes: 1024 });
    assert.equal(packed.boardName, "sensor_node");
    assert.deepEqual(
      packed.includedFiles.sort(),
      ["sensor_node.kicad_pcb", "sensor_node.kicad_pro", "sensor_node.kicad_sch"]
    );
    assert.ok(packed.skipped.some((s) => s.path === ".git/"));
    assert.ok(packed.skipped.some((s) => s.path === "node_modules/"));
    assert.ok(packed.skipped.some((s) => s.path === "sensor_node-backups/"));
    assert.ok(packed.skipped.some((s) => s.path === "fp-info-cache"));
    assert.ok(packed.skipped.some((s) => s.path === "old.kicad_pcb.bak"));
    assert.ok(packed.skipped.some((s) => s.path === ".env"));
    assert.ok(packed.skipped.some((s) => s.path === ".env.local"));
    assert.ok(packed.skipped.some((s) => s.path === "huge.step"));

    const validated = validateKicadZipBuffer(packed.zipBuffer);
    assert.equal(validated.boardName, "sensor_node");
    assert.equal(validated.fileCount, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("packKicadProjectDir fails fast if no .kicad_pcb file exists", () => {
  const dir = makeTempDir("coppr-nopcb-");
  try {
    fs.writeFileSync(path.join(dir, "README.md"), "not a kicad project");
    assert.throws(() => packKicadProjectDir(dir), ZipSecurityError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("safeExtractZipBuffer rejects zip-slip, symlinks, drive letters, and zip bombs without writing partial files", () => {
  const outDir = makeTempDir("coppr-extract-sec-");
  try {
    // 1. Zip-slip
    const evilSlip = createRawZipEntry("../escape.txt", "bad");
    assert.throws(() => safeExtractZipBuffer(evilSlip, outDir), /zip-slip|traversal/i);

    // 2. Drive letter
    const evilDrive = createRawZipEntry("C:\\evil.txt", "bad");
    assert.throws(() => safeExtractZipBuffer(evilDrive, outDir), /drive-letter/i);

    // 3. Absolute path
    const evilAbs = createRawZipEntry("/etc/passwd", "bad");
    assert.throws(() => safeExtractZipBuffer(evilAbs, outDir), /absolute path/i);

    // 4. Symlink
    const evilLink = createRawZipEntry("kicad/link.kicad_mod", "/etc/passwd", {
      externalAttr: ((0o120777) << 16) >>> 0,
    });
    assert.throws(() => safeExtractZipBuffer(evilLink, outDir), /symbolic link/i);

    // 5. Decompression bomb (small compressed payload expanding beyond maxFileBytes)
    const bomb = createRawZipEntry("bomb.txt", Buffer.alloc(200_000, 0x41), { forceDeflate: true });
    assert.throws(
      () => safeExtractZipBuffer(bomb, outDir, { maxFileBytes: 1024, maxTotalBytes: 2048 }),
      /limit|bomb/i
    );

    // Directory should remain completely empty after all rejections
    assert.deepEqual(fs.readdirSync(outDir), []);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("safeExtractZipBuffer extracts valid files cleanly and enforces overwrite protection", () => {
  const outDir = makeTempDir("coppr-extract-ok-");
  try {
    const zip = createZipBuffer([
      { name: "kicad/part.kicad_sym", data: Buffer.from("(kicad_symbol_lib)") },
      { name: "coppr/part.component.json", data: Buffer.from('{"mpn":"TEST"}') },
    ]);

    const first = safeExtractZipBuffer(zip, outDir, { overwrite: false });
    assert.equal(first.files.length, 2);
    assert.ok(fs.existsSync(path.join(outDir, "kicad", "part.kicad_sym")));
    assert.ok(fs.existsSync(path.join(outDir, "coppr", "part.component.json")));

    // Second extract without overwrite must refuse
    assert.throws(() => safeExtractZipBuffer(zip, outDir, { overwrite: false }), /overwrite/i);

    // With overwrite: true it succeeds
    const second = safeExtractZipBuffer(zip, outDir, { overwrite: true });
    assert.equal(second.files.length, 2);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
