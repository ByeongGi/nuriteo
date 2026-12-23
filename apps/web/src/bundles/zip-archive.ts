/**
 * A small, bounded ZIP reader and writer for Project import and download.
 *
 * Reading walks the central directory only, so callers can reject unsafe
 * names, symbolic links and oversized entries before anything is inflated.
 * Deflate runs on the platform's `DecompressionStream("deflate-raw")`, and an
 * entry never inflates past the size its header declared.
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const HOST_UNIX = 3;
const UNIX_TYPE_MASK = 0o170000;
const UNIX_SYMLINK = 0o120000;
const UNIX_DIRECTORY = 0o040000;
const UNIX_REGULAR_FILE = 0o100644;
const ZIP64_MARKER_16 = 0xffff;
const ZIP64_MARKER_32 = 0xffffffff;
const VERSION_MADE_BY_UNIX = (HOST_UNIX << 8) | 20;
const VERSION_NEEDED = 20;

export type ZipArchiveErrorCode =
  | "ZIP_INVALID"
  | "ZIP_ENCRYPTED"
  | "ZIP_UNSUPPORTED"
  | "ZIP_TOO_MANY_ENTRIES"
  | "ZIP_ENTRY_CORRUPT";

export class ZipArchiveError extends Error {
  readonly code: ZipArchiveErrorCode;
  readonly entryName: string | undefined;

  constructor(code: ZipArchiveErrorCode, message: string, entryName?: string) {
    super(message);
    this.name = "ZipArchiveError";
    this.code = code;
    this.entryName = entryName;
  }
}

export interface ZipEntry {
  /** The raw entry name, decoded but not yet sanitized. */
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly crc32: number;
  readonly method: number;
  readonly localHeaderOffset: number;
}

export interface ZipWriteFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** Lists the archive's entries from its central directory without inflating anything. */
export function listZipEntries(archive: Uint8Array, options: { readonly maxEntries: number }): readonly ZipEntry[] {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const eocd = findEndOfCentralDirectory(view);
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0) {
    throw new ZipArchiveError("ZIP_UNSUPPORTED", "Multi-disk archives are not supported.");
  }
  const entryCount = view.getUint16(eocd + 10, true);
  const directoryBytes = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (entryCount === ZIP64_MARKER_16 || directoryOffset === ZIP64_MARKER_32 || directoryBytes === ZIP64_MARKER_32) {
    throw new ZipArchiveError("ZIP_UNSUPPORTED", "ZIP64 archives are not supported.");
  }
  if (entryCount > options.maxEntries) {
    throw new ZipArchiveError("ZIP_TOO_MANY_ENTRIES", "The archive has too many entries.");
  }
  if (directoryOffset + directoryBytes > eocd) {
    throw new ZipArchiveError("ZIP_INVALID", "The central directory lies outside the archive.");
  }
  const entries: ZipEntry[] = [];
  let offset = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + CENTRAL_BYTES > eocd || view.getUint32(offset, true) !== CENTRAL_SIGNATURE) {
      throw new ZipArchiveError("ZIP_INVALID", "A central directory entry is malformed.");
    }
    const versionMadeBy = view.getUint16(offset + 4, true);
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const crc32 = view.getUint32(offset + 16, true);
    const compressedBytes = view.getUint32(offset + 20, true);
    const uncompressedBytes = view.getUint32(offset + 24, true);
    const nameBytes = view.getUint16(offset + 28, true);
    const extraBytes = view.getUint16(offset + 30, true);
    const commentBytes = view.getUint16(offset + 32, true);
    const externalAttributes = view.getUint32(offset + 38, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameStart = offset + CENTRAL_BYTES;
    if (nameStart + nameBytes + extraBytes + commentBytes > eocd) {
      throw new ZipArchiveError("ZIP_INVALID", "A central directory entry is truncated.");
    }
    const name = decodeEntryName(archive.subarray(nameStart, nameStart + nameBytes), (flags & FLAG_UTF8) !== 0);
    if ((flags & FLAG_ENCRYPTED) !== 0)
      throw new ZipArchiveError("ZIP_ENCRYPTED", "Encrypted entries are not supported.", name);
    if (
      compressedBytes === ZIP64_MARKER_32 ||
      uncompressedBytes === ZIP64_MARKER_32 ||
      localHeaderOffset === ZIP64_MARKER_32
    ) {
      throw new ZipArchiveError("ZIP_UNSUPPORTED", "ZIP64 entries are not supported.", name);
    }
    const unixMode = versionMadeBy >>> 8 === HOST_UNIX ? (externalAttributes >>> 16) & UNIX_TYPE_MASK : 0;
    entries.push({
      name,
      isDirectory: name.endsWith("/") || name.endsWith("\\") || unixMode === UNIX_DIRECTORY,
      isSymlink: unixMode === UNIX_SYMLINK,
      compressedBytes,
      uncompressedBytes,
      crc32,
      method,
      localHeaderOffset
    });
    offset = nameStart + nameBytes + extraBytes + commentBytes;
  }
  return entries;
}

/** Inflates one entry, never past its declared size, and verifies its CRC-32. */
export async function readZipEntry(archive: Uint8Array, entry: ZipEntry): Promise<Uint8Array> {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const header = entry.localHeaderOffset;
  if (header + LOCAL_BYTES > archive.byteLength || view.getUint32(header, true) !== LOCAL_SIGNATURE) {
    throw new ZipArchiveError("ZIP_INVALID", "A local file header is malformed.", entry.name);
  }
  const dataStart = header + LOCAL_BYTES + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
  const dataEnd = dataStart + entry.compressedBytes;
  if (dataEnd > archive.byteLength)
    throw new ZipArchiveError("ZIP_INVALID", "An entry's data is truncated.", entry.name);
  const compressed = archive.subarray(dataStart, dataEnd);
  let bytes: Uint8Array;
  if (entry.method === METHOD_STORED) {
    if (entry.compressedBytes !== entry.uncompressedBytes)
      throw new ZipArchiveError("ZIP_ENTRY_CORRUPT", "A stored entry's sizes disagree.", entry.name);
    bytes = Uint8Array.from(compressed);
  } else if (entry.method === METHOD_DEFLATE) {
    bytes = await inflateBounded(compressed, entry);
  } else {
    throw new ZipArchiveError("ZIP_UNSUPPORTED", "The entry's compression method is not supported.", entry.name);
  }
  if (bytes.byteLength !== entry.uncompressedBytes || crc32(bytes) !== entry.crc32) {
    throw new ZipArchiveError("ZIP_ENTRY_CORRUPT", "An entry failed its size or CRC-32 check.", entry.name);
  }
  return bytes;
}

/** Writes a ZIP archive with UTF-8 names, deflating each file unless storing it is smaller. */
export async function writeZipArchive(
  files: readonly ZipWriteFile[],
  modifiedAt: Date = new Date()
): Promise<Uint8Array<ArrayBuffer>> {
  if (files.length >= ZIP64_MARKER_16)
    throw new ZipArchiveError("ZIP_UNSUPPORTED", "Too many files for a ZIP archive without ZIP64.");
  const encoder = new TextEncoder();
  const { date, time } = dosDateTime(modifiedAt);
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.path);
    const deflated =
      file.bytes.byteLength === 0 ? file.bytes : await transform(file.bytes, new CompressionStream("deflate-raw"));
    const useDeflate = deflated.byteLength < file.bytes.byteLength;
    const data = useDeflate ? deflated : file.bytes;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORED;
    const checksum = crc32(file.bytes);
    if (offset > ZIP64_MARKER_32 - 1 || data.byteLength >= ZIP64_MARKER_32) {
      throw new ZipArchiveError("ZIP_UNSUPPORTED", "The archive would need ZIP64.");
    }
    const local = new Uint8Array(LOCAL_BYTES + name.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, LOCAL_SIGNATURE, true);
    localView.setUint16(4, VERSION_NEEDED, true);
    localView.setUint16(6, FLAG_UTF8, true);
    localView.setUint16(8, method, true);
    localView.setUint16(10, time, true);
    localView.setUint16(12, date, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, data.byteLength, true);
    localView.setUint32(22, file.bytes.byteLength, true);
    localView.setUint16(26, name.byteLength, true);
    local.set(name, LOCAL_BYTES);

    const entry = new Uint8Array(CENTRAL_BYTES + name.byteLength);
    const entryView = new DataView(entry.buffer);
    entryView.setUint32(0, CENTRAL_SIGNATURE, true);
    entryView.setUint16(4, VERSION_MADE_BY_UNIX, true);
    entryView.setUint16(6, VERSION_NEEDED, true);
    entryView.setUint16(8, FLAG_UTF8, true);
    entryView.setUint16(10, method, true);
    entryView.setUint16(12, time, true);
    entryView.setUint16(14, date, true);
    entryView.setUint32(16, checksum, true);
    entryView.setUint32(20, data.byteLength, true);
    entryView.setUint32(24, file.bytes.byteLength, true);
    entryView.setUint16(28, name.byteLength, true);
    entryView.setUint32(38, (UNIX_REGULAR_FILE << 16) >>> 0, true);
    entryView.setUint32(42, offset, true);
    entry.set(name, CENTRAL_BYTES);

    chunks.push(local, data);
    central.push(entry);
    offset += local.byteLength + data.byteLength;
  }
  const directoryBytes = central.reduce((total, entry) => total + entry.byteLength, 0);
  const end = new Uint8Array(EOCD_BYTES);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, EOCD_SIGNATURE, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, directoryBytes, true);
  endView.setUint32(16, offset, true);
  return concat([...chunks, ...central, end]);
}

let crcTable: Uint32Array | undefined;

export function crc32(bytes: Uint8Array): number {
  crcTable ??= buildCrcTable();
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
}

function findEndOfCentralDirectory(view: DataView): number {
  const lowest = Math.max(0, view.byteLength - EOCD_BYTES - MAX_COMMENT_BYTES);
  for (let offset = view.byteLength - EOCD_BYTES; offset >= lowest; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) return offset;
  }
  throw new ZipArchiveError("ZIP_INVALID", "The archive has no end of central directory record.");
}

function decodeEntryName(bytes: Uint8Array, flaggedUtf8: boolean): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Archives made on Korean Windows without the UTF-8 flag usually carry CP949 names.
    if (!flaggedUtf8) {
      try {
        return new TextDecoder("euc-kr", { fatal: true }).decode(bytes);
      } catch {
        /* fall through */
      }
    }
    throw new ZipArchiveError("ZIP_INVALID", "An entry name is not valid text.");
  }
}

async function inflateBounded(compressed: Uint8Array, entry: ZipEntry): Promise<Uint8Array> {
  const output = new Uint8Array(entry.uncompressedBytes);
  let written = 0;
  const stream = new Blob([compressed as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (written + value.byteLength > output.byteLength) {
        throw new ZipArchiveError("ZIP_ENTRY_CORRUPT", "An entry inflates past its declared size.", entry.name);
      }
      output.set(value, written);
      written += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof ZipArchiveError) throw error;
    throw new ZipArchiveError("ZIP_ENTRY_CORRUPT", "An entry could not be inflated.", entry.name);
  }
  return written === output.byteLength ? output : output.subarray(0, written);
}

async function transform(bytes: Uint8Array, stream: CompressionStream): Promise<Uint8Array> {
  const response = new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream));
  return new Uint8Array(await response.arrayBuffer());
}

function concat(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function dosDateTime(value: Date): { readonly date: number; readonly time: number } {
  const year = Math.min(Math.max(value.getFullYear(), 1980), 2107);
  return {
    date: ((year - 1980) << 9) | ((value.getMonth() + 1) << 5) | value.getDate(),
    time: (value.getHours() << 11) | (value.getMinutes() << 5) | Math.floor(value.getSeconds() / 2)
  };
}
