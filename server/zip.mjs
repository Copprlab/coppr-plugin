/**
 * Zero-dependency pure Node.js ZIP creator (with safe KiCad project filtering)
 * and hardened ZIP validator/extractor (zip-slip, symlink, drive-letter, and
 * zip-bomb protection).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB per file
export const DEFAULT_MAX_PACK_TOTAL_BYTES = 45 * 1024 * 1024; // 45 MB uncompressed pack cap
export const DEFAULT_MAX_EXTRACT_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MB uncompressed extract cap
export const DEFAULT_MAX_FILES = 500;

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_REGULAR_FILE_ATTR = ((0o100644) << 16) >>> 0;
const FORBIDDEN_SPECIAL_MODES = new Set([0o010000, 0o020000, 0o060000, 0o140000]);

const SKIPPED_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".svn",
  ".hg",
  "__macosx",
]);

const SKIPPED_FILE_NAMES = new Set([
  "fp-info-cache",
  ".env",
  ".ds_store",
  "thumbs.db",
]);

const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

// Standard IEEE 802.3 CRC-32 table (works on all Node >= 20 versions)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export class ZipSecurityError extends Error {
  constructor(message) {
    super(message);
    this.name = "ZipSecurityError";
  }
}

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * Validate a ZIP member path against absolute paths, drive letters, NUL bytes,
 * and zip-slip traversal (`..`). Returns clean path segments (empty for pure `.`).
 */
export function validateZipMemberPath(rawName) {
  if (typeof rawName !== "string" || !rawName || rawName.includes("\0")) {
    throw new ZipSecurityError("Archive contains an empty or NUL-byte entry name.");
  }
  if (
    rawName.startsWith("/") ||
    rawName.startsWith("\\") ||
    rawName.startsWith("//") ||
    rawName.startsWith("\\\\")
  ) {
    throw new ZipSecurityError(`Archive contains an absolute path: ${JSON.stringify(rawName)}`);
  }
  if (DRIVE_PREFIX_RE.test(rawName)) {
    throw new ZipSecurityError(`Archive contains a drive-letter path: ${JSON.stringify(rawName)}`);
  }

  const normalized = rawName.replace(/\\/g, "/");
  const rawParts = normalized.split("/");
  const parts = [];
  for (const part of rawParts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      throw new ZipSecurityError(`Archive contains path traversal (zip-slip): ${JSON.stringify(rawName)}`);
    }
    if (part.includes("\0")) {
      throw new ZipSecurityError("Archive contains a NUL byte in filename.");
    }
    parts.push(part);
  }

  if (parts.length > 0 && parts[0].includes(":")) {
    throw new ZipSecurityError(`Archive contains a drive or device prefix: ${JSON.stringify(rawName)}`);
  }
  return parts;
}

/**
 * Create a standard PKZIP 2.0 archive Buffer from `{ name, data, mtime? }[]`.
 */
export function createZipBuffer(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError("entries must be an array");
  }
  if (entries.length > 65535) {
    throw new ZipSecurityError("Archive exceeds ZIP 32-bit entry count limit.");
  }

  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const parts = validateZipMemberPath(entry.name);
    if (parts.length === 0) {
      throw new ZipSecurityError(`Invalid empty archive entry name: ${JSON.stringify(entry.name)}`);
    }
    const cleanName = parts.join("/");
    const nameBuf = Buffer.from(cleanName, "utf8");
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const checksum = crc32(rawData);

    let method = 0;
    let payload = rawData;
    if (rawData.length > 0 && entry.compress !== false) {
      const deflated = zlib.deflateRawSync(rawData, { level: 6 });
      if (deflated.length < rawData.length) {
        method = 8;
        payload = deflated;
      }
    }

    const { dosTime, dosDate } = toDosDateTime(entry.mtime instanceof Date ? entry.mtime : new Date());

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(SIG_LOCAL_FILE_HEADER, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(FLAG_UTF8, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localChunks.push(localHeader, nameBuf, payload);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(SIG_CENTRAL_DIR_HEADER, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix + ZIP 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(FLAG_UTF8, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(UNIX_REGULAR_FILE_ATTR, 38); // regular file rw-r--r--
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function shouldSkipDir(name) {
  const lower = name.toLowerCase();
  if (SKIPPED_DIR_NAMES.has(lower)) return true;
  if (lower.endsWith("-backups") || lower.endsWith(".kicad_backups")) return true;
  return false;
}

function shouldSkipFile(name) {
  const lower = name.toLowerCase();
  if (SKIPPED_FILE_NAMES.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  if (lower.endsWith(".bak")) return true;
  if (lower.endsWith(".lck")) return true;
  if (lower.endsWith("-backups")) return true;
  return false;
}

/**
 * Walk a local KiCad project directory, apply strict exclusion/size rules,
 * verify at least one `.kicad_pcb` file is present, and pack it into a ZIP Buffer.
 */
export function packKicadProjectDir(projectDir, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_PACK_TOTAL_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;

  const rootDir = path.resolve(projectDir);
  if (!fs.existsSync(rootDir)) {
    throw new ZipSecurityError(`Project directory does not exist: ${rootDir}`);
  }
  const rootStat = fs.lstatSync(rootDir);
  if (!rootStat.isDirectory()) {
    throw new ZipSecurityError(`Project path is not a directory: ${rootDir}`);
  }

  const entries = [];
  const skipped = [];
  const pcbCandidates = [];
  let totalBytes = 0;

  function walk(currentDir, relParts) {
    const dirEntries = fs.readdirSync(currentDir, { withFileTypes: false }).sort();
    for (const name of dirEntries) {
      const fullPath = path.join(currentDir, name);
      const relPath = [...relParts, name].join("/");

      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        skipped.push({ path: relPath, reason: "unreadable" });
        continue;
      }

      if (st.isSymbolicLink()) {
        skipped.push({ path: relPath, reason: "symlink" });
        continue;
      }

      if (st.isDirectory()) {
        if (shouldSkipDir(name)) {
          skipped.push({ path: `${relPath}/`, reason: "excluded_directory" });
          continue;
        }
        walk(fullPath, [...relParts, name]);
        continue;
      }

      if (!st.isFile()) {
        skipped.push({ path: relPath, reason: "non_regular_file" });
        continue;
      }

      if (shouldSkipFile(name)) {
        skipped.push({ path: relPath, reason: "excluded_file" });
        continue;
      }

      if (st.size > maxFileBytes) {
        skipped.push({
          path: relPath,
          reason: `exceeds_${Math.round(maxFileBytes / (1024 * 1024))}mb_file_limit`,
        });
        continue;
      }

      if (entries.length + 1 > maxFiles) {
        throw new ZipSecurityError(
          `KiCad project exceeds maximum file count (${maxFiles} files). Remove generated/cache files or pass a trimmed .zip archive.`
        );
      }

      if (totalBytes + st.size > maxTotalBytes) {
        throw new ZipSecurityError(
          `KiCad project uncompressed size exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB limit. Exclude large STEP/3D or build outputs and retry.`
        );
      }

      const data = fs.readFileSync(fullPath);
      totalBytes += data.length;
      entries.push({ name: relPath, data, mtime: st.mtime });

      if (name.toLowerCase().endsWith(".kicad_pcb") && !name.startsWith("._")) {
        pcbCandidates.push({ depth: relParts.length + 1, relPath, stem: path.basename(name, path.extname(name)) });
      }
    }
  }

  walk(rootDir, []);

  if (pcbCandidates.length === 0) {
    throw new ZipSecurityError(
      `No .kicad_pcb file found in ${rootDir}. Point project_dir to a folder containing a KiCad board (.kicad_pcb).`
    );
  }

  pcbCandidates.sort((a, b) => a.depth - b.depth || a.relPath.localeCompare(b.relPath));
  const zipBuffer = createZipBuffer(entries);

  return {
    zipBuffer,
    boardName: pcbCandidates[0].stem,
    primaryPcb: pcbCandidates[0].relPath,
    fileCount: entries.length,
    totalBytes,
    compressedBytes: zipBuffer.length,
    includedFiles: entries.map((e) => e.name),
    skipped,
  };
}

function findEocdOffset(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new ZipSecurityError("Data is not a valid .zip archive (too small).");
  }
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let pos = buffer.length - 22; pos >= minOffset; pos--) {
    if (buffer.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        return pos;
      }
    }
  }
  throw new ZipSecurityError("Data is not a valid .zip archive (End of Central Directory not found).");
}

/**
 * Parse and strictly validate every entry in a ZIP Buffer, returning decompressed
 * file entries `{ name, parts, data }`. Rejects zip-slip, symlinks, drive letters,
 * encrypted entries, corrupted CRCs, and zip bombs (both declared and actual sizes).
 */
export function parseZipEntries(buffer, options = {}) {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_EXTRACT_TOTAL_BYTES;
  const decompress = options.decompress !== false;

  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new ZipSecurityError("Input is not a valid .zip archive (missing PK signature).");
  }

  const eocdOffset = findEocdOffset(buffer);
  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipSecurityError("Multi-disk or split ZIP archives are not supported.");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipSecurityError("ZIP64 archives exceed supported safety limits.");
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ZipSecurityError("Corrupted ZIP central directory bounds.");
  }

  const parsed = [];
  let cursor = cdOffset;
  let totalDeclaredUncompressed = 0;
  let totalActualUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ZipSecurityError("Truncated ZIP central directory header.");
    }
    const sig = buffer.readUInt32LE(cursor);
    if (sig !== SIG_CENTRAL_DIR_HEADER) {
      throw new ZipSecurityError("Invalid ZIP central directory entry signature.");
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttr = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdOffset + cdSize) {
      throw new ZipSecurityError("Truncated ZIP central directory entry metadata.");
    }

    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor = headerEnd;

    // Security check 1: reject symlinks and special Unix device nodes
    const unixMode = (externalAttr >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE) {
      throw new ZipSecurityError(`Archive contains a symbolic link, which is forbidden: ${JSON.stringify(rawName)}`);
    }
    if (FORBIDDEN_SPECIAL_MODES.has(unixMode)) {
      throw new ZipSecurityError(`Archive contains a special device/FIFO entry, which is forbidden: ${JSON.stringify(rawName)}`);
    }

    // Security check 2: validate member path (even for directory entries!)
    const parts = validateZipMemberPath(rawName);
    const isDir = rawName.endsWith("/") || rawName.endsWith("\\") || unixMode === 0o040000;
    if (isDir || parts.length === 0) {
      continue;
    }

    // Security check 3: reject encrypted entries
    if ((flags & FLAG_ENCRYPTED) !== 0) {
      throw new ZipSecurityError(`Archive entry is encrypted and cannot be extracted: ${JSON.stringify(rawName)}`);
    }

    // Security check 4: file count and declared size limits
    if (parsed.length + 1 > maxFiles) {
      throw new ZipSecurityError(`Archive exceeds maximum file count (${maxFiles} files).`);
    }
    if (uncompressedSize > maxFileBytes) {
      throw new ZipSecurityError(
        `Archive entry ${JSON.stringify(rawName)} exceeds ${Math.round(maxFileBytes / (1024 * 1024))} MB per-file limit.`
      );
    }
    totalDeclaredUncompressed += uncompressedSize;
    if (totalDeclaredUncompressed > maxTotalBytes) {
      throw new ZipSecurityError(
        `Archive uncompressed size exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB safety limit.`
      );
    }

    // Security check 5: local header bounds
    if (localHeaderOffset + 30 > cdOffset) {
      throw new ZipSecurityError(`Invalid local header offset for entry ${JSON.stringify(rawName)}.`);
    }
    if (buffer.readUInt32LE(localHeaderOffset) !== SIG_LOCAL_FILE_HEADER) {
      throw new ZipSecurityError(`Invalid local file header signature for ${JSON.stringify(rawName)}.`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new ZipSecurityError(`Archive entry data extends past central directory: ${JSON.stringify(rawName)}.`);
    }

    let data = null;
    if (decompress) {
      const compressedSlice = buffer.subarray(dataStart, dataEnd);
      const remainingBudget = Math.min(maxFileBytes, maxTotalBytes - totalActualUncompressed);

      if (method === 0) {
        if (compressedSize !== uncompressedSize) {
          throw new ZipSecurityError(`Stored entry size mismatch for ${JSON.stringify(rawName)}.`);
        }
        if (compressedSlice.length > remainingBudget) {
          throw new ZipSecurityError(
            `Archive uncompressed size exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB safety limit.`
          );
        }
        data = Buffer.from(compressedSlice);
      } else if (method === 8) {
        try {
          data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: remainingBudget });
        } catch (err) {
          if (err && (err.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength/i.test(String(err.message)))) {
            throw new ZipSecurityError(
              `Archive entry ${JSON.stringify(rawName)} exceeded decompression safety limit (possible zip bomb).`
            );
          }
          throw new ZipSecurityError(`Failed to decompress entry ${JSON.stringify(rawName)}: ${err.message}`);
        }
      } else {
        throw new ZipSecurityError(`Unsupported ZIP compression method ${method} for ${JSON.stringify(rawName)}.`);
      }

      if (data.length !== uncompressedSize) {
        throw new ZipSecurityError(
          `Archive entry ${JSON.stringify(rawName)} actual uncompressed size (${data.length}) does not match header (${uncompressedSize}).`
        );
      }
      totalActualUncompressed += data.length;
      if (totalActualUncompressed > maxTotalBytes) {
        throw new ZipSecurityError(
          `Archive actual uncompressed size exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB safety limit.`
        );
      }

      const actualCrc = crc32(data);
      if (actualCrc !== expectedCrc) {
        throw new ZipSecurityError(`CRC-32 mismatch for archive entry ${JSON.stringify(rawName)}.`);
      }
    }

    parsed.push({
      name: parts.join("/"),
      parts,
      size: uncompressedSize,
      data,
    });
  }

  return parsed;
}

/**
 * Validate an existing KiCad project ZIP buffer locally before uploading.
 */
export function validateKicadZipBuffer(buffer, options = {}) {
  const entries = parseZipEntries(buffer, {
    maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
    maxFileBytes: options.maxFileBytes ?? 50 * 1024 * 1024,
    maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_EXTRACT_TOTAL_BYTES,
    decompress: false,
  });

  const pcbCandidates = [];
  for (const entry of entries) {
    const first = entry.parts[0];
    const last = entry.parts[entry.parts.length - 1];
    if (first !== "__MACOSX" && !last.startsWith("._") && last.toLowerCase().endsWith(".kicad_pcb")) {
      pcbCandidates.push({
        depth: entry.parts.length,
        name: entry.name,
        stem: path.basename(last, path.extname(last)),
      });
    }
  }

  if (pcbCandidates.length === 0) {
    throw new ZipSecurityError("ZIP archive must contain at least one .kicad_pcb file.");
  }

  pcbCandidates.sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
  return {
    boardName: pcbCandidates[0].stem,
    primaryPcb: pcbCandidates[0].name,
    fileCount: entries.length,
    totalUncompressedBytes: entries.reduce((sum, e) => sum + e.size, 0),
  };
}

function assertNoSymlinkAncestors(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ZipSecurityError(`Extracted path escapes target directory: ${targetPath}`);
  }
  let current = rootDir;
  for (const seg of rel.split(path.sep)) {
    current = path.join(current, seg);
    if (fs.existsSync(current)) {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new ZipSecurityError(`Refusing to write through existing symlink: ${current}`);
      }
    }
  }
}

/**
 * Validate ALL archive entries first (atomic security validation), then safely
 * extract them into `outputDir`. Never writes partial files if any entry fails validation.
 */
export function safeExtractZipBuffer(buffer, outputDir, options = {}) {
  const overwrite = options.overwrite === true;
  const entries = parseZipEntries(buffer, {
    maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
    maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_EXTRACT_TOTAL_BYTES,
    decompress: true,
  });

  const rootDir = path.resolve(outputDir);
  if (fs.existsSync(rootDir)) {
    const st = fs.lstatSync(rootDir);
    if (st.isSymbolicLink()) {
      throw new ZipSecurityError(`Refusing to extract into symlink output directory: ${rootDir}`);
    }
    if (!st.isDirectory()) {
      throw new ZipSecurityError(`Output path exists and is not a directory: ${rootDir}`);
    }
  }

  // Pre-validate every resolved target path and overwrite constraint before writing anything.
  const planned = [];
  const collisions = [];
  for (const entry of entries) {
    const targetPath = path.resolve(rootDir, ...entry.parts);
    const rel = path.relative(rootDir, targetPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new ZipSecurityError(`Archive entry escapes output directory: ${JSON.stringify(entry.name)}`);
    }
    if (fs.existsSync(rootDir)) {
      assertNoSymlinkAncestors(rootDir, targetPath);
    }
    if (!overwrite && fs.existsSync(targetPath)) {
      collisions.push(entry.name);
    }
    planned.push({ entry, targetPath });
  }

  if (collisions.length > 0) {
    throw new ZipSecurityError(
      `Refusing to overwrite existing files in ${rootDir} (${collisions.slice(0, 5).join(", ")}${collisions.length > 5 ? ", ..." : ""}). Pass overwrite: true to replace them.`
    );
  }

  fs.mkdirSync(rootDir, { recursive: true });
  const extracted = [];
  for (const { entry, targetPath } of planned) {
    const parentDir = path.dirname(targetPath);
    fs.mkdirSync(parentDir, { recursive: true });
    assertNoSymlinkAncestors(rootDir, targetPath);
    fs.writeFileSync(targetPath, entry.data);
    extracted.push({
      relativePath: entry.name,
      absolutePath: targetPath,
      bytes: entry.data.length,
    });
  }

  return {
    outputDir: rootDir,
    files: extracted,
    totalBytes: extracted.reduce((sum, f) => sum + f.bytes, 0),
  };
}
