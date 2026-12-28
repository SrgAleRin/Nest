import { z } from 'zod';

/**
 * The preview is bounded by bytes, not by lines: the read stops at 512 KB, and
 * the panel virtualizes rows, so a 10k-line file is shown whole.
 */
export const MAX_DIFF_EDIT_BYTES = 512 * 1024;

/** How many leading bytes every surface sniffs before it names an encoding. */
export const MAX_ENCODING_SNIFF_BYTES = 512 * 1024;

export const FileEncodingSchema = z.enum([
  'utf-8',
  'utf-8-bom',
  'utf-16le',
  'utf-16be',
  'utf-32le',
  'utf-32be',
  'binary',
  'windows-1251',
  'koi8-r',
  'ibm866',
  'windows-1252',
  'unknown',
]);
export type FileEncoding = z.infer<typeof FileEncodingSchema>;

/** What a panel prints. A guessed single-byte encoding says so. */
export const FILE_ENCODING_LABELS: Record<FileEncoding, string> = {
  'utf-8': 'UTF-8',
  'utf-8-bom': 'UTF-8 with BOM',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE',
  'utf-32le': 'UTF-32 LE',
  'utf-32be': 'UTF-32 BE',
  binary: 'Binary',
  'windows-1251': 'Windows-1251 (likely)',
  'koi8-r': 'KOI8-R (likely)',
  ibm866: 'IBM 866 (likely)',
  'windows-1252': 'Windows-1252 (likely)',
  unknown: 'Unknown (not UTF-8)',
};

export const DiffEditModeSchema = z.enum(['both', 'unstaged', 'base']);
export type DiffEditMode = z.infer<typeof DiffEditModeSchema>;
export const DiffEditSnapshotSchema = z.object({
  /** Working file content, normalized to `\n` with any BOM stripped. */
  text: z.string().max(MAX_DIFF_EDIT_BYTES),
  /** Baseline side of the diff (index or base ref), with the same normalization. */
  originalText: z.string(),
  fileHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type DiffEditSnapshot = z.infer<typeof DiffEditSnapshotSchema>;

/** One file of the task workspace; the path is relative to its root. */
export const WorkspaceFileSchema = z.object({
  path: z.string().min(1),
});
export type WorkspaceFile = z.infer<typeof WorkspaceFileSchema>;

export const WorkspaceFilesSchema = z.object({
  files: z.array(WorkspaceFileSchema),
});
export type WorkspaceFiles = z.infer<typeof WorkspaceFilesSchema>;

export const FileContentSchema = z.object({
  path: z.string().min(1),
  /** Size on disk in bytes, even when the preview is truncated. */
  size: z.number().int().nonnegative(),
  /** UTF-8 text; empty for binary files. */
  text: z.string(),
  binary: z.boolean(),
  /** True when only the first bytes of a large file are included. */
  truncated: z.boolean(),
  /** Encoding of the bytes the preview was decoded from. */
  encoding: FileEncodingSchema,
});
export type FileContent = z.infer<typeof FileContentSchema>;

export const FileBlameRangeSchema = z.object({
  startLine: z.number().int().positive(),
  lineCount: z.number().int().positive(),
  commit: z.object({ hash: z.string(), author: z.string(), summary: z.string() }).nullable(),
});
export type FileBlameRange = z.infer<typeof FileBlameRangeSchema>;

/** Inclusive byte range of a single-byte encoding. */
type ByteRange = readonly [number, number];

interface SingleByteCandidate {
  encoding: FileEncoding;
  /** High bytes that are letters in this encoding. */
  letterRanges: readonly ByteRange[];
  /** High bytes that are lowercase letters in this encoding. */
  lowerRanges: readonly ByteRange[];
  /** Bytes real text in this encoding uses most, most frequent first. */
  top: readonly number[];
}

const SINGLE_BYTE_CANDIDATES: readonly SingleByteCandidate[] = [
  {
    encoding: 'windows-1251',
    letterRanges: [
      [0xc0, 0xff],
      [0xa8, 0xa8],
      [0xb8, 0xb8],
    ],
    lowerRanges: [
      [0xe0, 0xff],
      [0xb8, 0xb8],
    ],
    top: [0xee, 0xe5, 0xe0, 0xe8, 0xed, 0xf2, 0xf1, 0xf0, 0xe2, 0xeb],
  },
  {
    encoding: 'koi8-r',
    letterRanges: [
      [0xc0, 0xff],
      [0xa3, 0xa3],
      [0xb3, 0xb3],
    ],
    lowerRanges: [
      [0xc0, 0xdf],
      [0xa3, 0xa3],
    ],
    top: [0xcf, 0xc5, 0xc1, 0xc9, 0xce, 0xd4, 0xd3, 0xd2, 0xd7, 0xcc],
  },
  {
    encoding: 'ibm866',
    letterRanges: [
      [0x80, 0xaf],
      [0xe0, 0xf1],
    ],
    lowerRanges: [
      [0xa0, 0xaf],
      [0xe0, 0xef],
      [0xf1, 0xf1],
    ],
    top: [0xae, 0xa5, 0xa0, 0xa8, 0xad, 0xee, 0xe5, 0xe0, 0xe8, 0xed],
  },
  {
    encoding: 'windows-1252',
    letterRanges: [
      [0xc0, 0xd6],
      [0xd8, 0xf6],
      [0xf8, 0xff],
    ],
    lowerRanges: [
      [0xe0, 0xf6],
      [0xf8, 0xff],
    ],
    top: [
      0xe9, 0xe8, 0xe0, 0xe4, 0xf6, 0xfc, 0xf1, 0xe1, 0xed, 0xf3, 0xfa, 0xe7, 0xe3, 0xf5, 0xe2,
      0xea, 0xef, 0xf2, 0xec, 0xe5,
    ],
  },
];

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

/**
 * Strict UTF-8 validation of a byte sample. A sample cut inside a sequence is
 * still valid: the continuations that are present have to fit the lead's range,
 * so a truncated preview of a real file is not mistaken for legacy text.
 */
function isValidUtf8(bytes: Uint8Array): boolean {
  let index = 0;
  while (index < bytes.length) {
    const lead = bytes[index]!;
    if (lead < 0x80) {
      index += 1;
      continue;
    }

    let firstRange: ByteRange;
    let extraContinuations: number;
    if (lead >= 0xc2 && lead <= 0xdf) {
      firstRange = [0x80, 0xbf];
      extraContinuations = 0;
    } else if (lead === 0xe0) {
      firstRange = [0xa0, 0xbf];
      extraContinuations = 1;
    } else if (lead === 0xed) {
      firstRange = [0x80, 0x9f];
      extraContinuations = 1;
    } else if ((lead >= 0xe1 && lead <= 0xec) || lead === 0xee || lead === 0xef) {
      firstRange = [0x80, 0xbf];
      extraContinuations = 1;
    } else if (lead === 0xf0) {
      firstRange = [0x90, 0xbf];
      extraContinuations = 2;
    } else if (lead >= 0xf1 && lead <= 0xf3) {
      firstRange = [0x80, 0xbf];
      extraContinuations = 2;
    } else if (lead === 0xf4) {
      firstRange = [0x80, 0x8f];
      extraContinuations = 2;
    } else {
      return false;
    }

    const secondIndex = index + 1;
    if (secondIndex >= bytes.length) return true;
    const first = bytes[secondIndex]!;
    if (first < firstRange[0] || first > firstRange[1]) return false;

    for (let offset = 1; offset <= extraContinuations; offset += 1) {
      const position = secondIndex + offset;
      if (position >= bytes.length) return true;
      const byte = bytes[position]!;
      if (byte < 0x80 || byte > 0xbf) return false;
    }

    index = secondIndex + extraContinuations + 1;
  }
  return true;
}

function inRanges(byte: number, ranges: readonly ByteRange[]): boolean {
  for (const range of ranges) {
    if (byte >= range[0] && byte <= range[1]) return true;
  }
  return false;
}

/**
 * Names the encoding of raw file bytes.
 *
 * A byte order mark and UTF-8 are exact answers; the four legacy single-byte
 * encodings are a conservative guess from the high bytes a sample actually
 * uses, and `'unknown'` is the answer when nothing fits.
 */
export function detectFileEncoding(bytes: Uint8Array): FileEncoding {
  if (startsWithBytes(bytes, [0xff, 0xfe, 0x00, 0x00])) return 'utf-32le';
  if (startsWithBytes(bytes, [0x00, 0x00, 0xfe, 0xff])) return 'utf-32be';
  if (startsWithBytes(bytes, [0xef, 0xbb, 0xbf])) return 'utf-8-bom';
  if (startsWithBytes(bytes, [0xff, 0xfe])) return 'utf-16le';
  if (startsWithBytes(bytes, [0xfe, 0xff])) return 'utf-16be';

  for (const byte of bytes) {
    if (byte === 0x00) return 'binary';
  }

  if (isValidUtf8(bytes)) return 'utf-8';

  const counts = new Map<number, number>();
  let total = 0;
  for (const byte of bytes) {
    if (byte < 0x80) continue;
    counts.set(byte, (counts.get(byte) ?? 0) + 1);
    total += 1;
  }
  if (total < 8) return 'unknown';

  const top = [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0] - right[0])
    .slice(0, 5)
    .map(([byte]) => byte);
  const neededHits = Math.min(4, top.length);

  const passing: Array<{ encoding: FileEncoding; hits: number }> = [];
  for (const candidate of SINGLE_BYTE_CANDIDATES) {
    let letters = 0;
    let lower = 0;
    for (const [byte, count] of counts) {
      if (!inRanges(byte, candidate.letterRanges)) continue;
      letters += count;
      if (inRanges(byte, candidate.lowerRanges)) lower += count;
    }
    if (letters / total < 0.9) continue;
    if (letters === 0 || lower / letters < 0.6) continue;
    const candidateTop = new Set(candidate.top);
    if (!candidateTop.has(top[0]!)) continue;
    const hits = top.filter((byte) => candidateTop.has(byte)).length;
    if (hits < neededHits) continue;
    passing.push({ encoding: candidate.encoding, hits });
  }

  if (passing.length === 0) return 'unknown';
  if (passing.length === 1) return passing[0]!.encoding;
  const bestHits = Math.max(...passing.map((candidate) => candidate.hits));
  const best = passing.filter((candidate) => candidate.hits === bestHits);
  return best.length === 1 ? best[0]!.encoding : 'unknown';
}
