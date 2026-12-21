import { describe, expect, it } from 'vitest';
import {
  detectFileEncoding,
  FILE_ENCODING_LABELS,
  FileEncodingSchema,
  MAX_ENCODING_SNIFF_BYTES,
} from './files.js';

/** Maps a string to bytes of one encoding, leaving ASCII untouched. */
function encodeWith(value: string, map: (code: number) => number): Uint8Array {
  const out: number[] = [];
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    out.push(code < 0x80 ? code : map(code));
  }
  return new Uint8Array(out);
}

function unsupported(encoding: string, code: number): never {
  throw new Error(`${encoding}: unsupported U+${code.toString(16)}`);
}

function cp1251Byte(code: number): number {
  if (code === 0x0401) return 0xa8;
  if (code === 0x0451) return 0xb8;
  if (code >= 0x0410 && code <= 0x044f) return 0xc0 + (code - 0x0410);
  return unsupported('cp1251', code);
}

const KOI8_R_LOWER = 'юабцдефгхийклмнопярстужвьызшэщчъ';
const KOI8_R_UPPER = 'ЮАБЦДЕФГХИЙКЛМНОПЯРСТУЖВЬЫЗШЭЩЧЪ';

function koi8rByte(code: number): number {
  if (code === 0x0451) return 0xa3;
  if (code === 0x0401) return 0xb3;
  const char = String.fromCodePoint(code);
  const lower = KOI8_R_LOWER.indexOf(char);
  if (lower >= 0) return 0xc0 + lower;
  const upper = KOI8_R_UPPER.indexOf(char);
  if (upper >= 0) return 0xe0 + upper;
  return unsupported('koi8-r', code);
}

function ibm866Byte(code: number): number {
  if (code >= 0x0410 && code <= 0x041f) return 0x80 + (code - 0x0410);
  if (code >= 0x0420 && code <= 0x042f) return 0xe0 + (code - 0x0420);
  if (code >= 0x0430 && code <= 0x043f) return 0xa0 + (code - 0x0430);
  if (code >= 0x0440 && code <= 0x044f) return 0xe0 + (code - 0x0440);
  if (code === 0x0401) return 0xf0;
  if (code === 0x0451) return 0xf1;
  return unsupported('ibm866', code);
}

function latin1Byte(code: number): number {
  if (code < 0x100) return code;
  return unsupported('latin1', code);
}

const encodeCp1251 = (value: string): Uint8Array => encodeWith(value, cp1251Byte);
const encodeKoi8r = (value: string): Uint8Array => encodeWith(value, koi8rByte);
const encodeIbm866 = (value: string): Uint8Array => encodeWith(value, ibm866Byte);
const encodeLatin1 = (value: string): Uint8Array => encodeWith(value, latin1Byte);

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

const RUSSIAN_SENTENCE =
  'Привет, мир! Это тестовая строка для проверки кодировки. Съешь ещё этих мягких французских булок, да выпей чаю.';
const FRENCH_SENTENCE = "Voilà une phrase française très détaillée pour l'été; ça suffit.";

describe('detectFileEncoding', () => {
  it('names empty input and plain ASCII as UTF-8', () => {
    expect(detectFileEncoding(new Uint8Array())).toBe('utf-8');
    expect(detectFileEncoding(utf8('plain ascii text\n'))).toBe('utf-8');
  });

  it('names Russian UTF-8 text as UTF-8', () => {
    expect(detectFileEncoding(utf8('Привет, мир!'))).toBe('utf-8');
  });

  it('detects a UTF-8 BOM', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('Привет, мир!')]);
    expect(detectFileEncoding(bytes)).toBe('utf-8-bom');
  });

  it('detects the UTF-16 and UTF-32 byte order marks', () => {
    expect(detectFileEncoding(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toBe('utf-16le');
    expect(detectFileEncoding(new Uint8Array([0xfe, 0xff, 0x00, 0x41]))).toBe('utf-16be');
    expect(detectFileEncoding(new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00]))).toBe(
      'utf-32le',
    );
    expect(detectFileEncoding(new Uint8Array([0x00, 0x00, 0xfe, 0xff, 0x00, 0x41]))).toBe(
      'utf-32be',
    );
  });

  it('names a sample with a NUL byte and no BOM as binary', () => {
    expect(detectFileEncoding(new Uint8Array([0x61, 0x00, 0x62]))).toBe('binary');
  });

  it('keeps a truncated UTF-8 sequence valid and rejects malformed ones', () => {
    expect(detectFileEncoding(utf8('Привет').slice(0, 1))).toBe('utf-8');
    expect(detectFileEncoding(new Uint8Array([0xff]))).toBe('unknown');
    expect(detectFileEncoding(new Uint8Array([0xc0, 0x80]))).toBe('unknown');
    expect(detectFileEncoding(new Uint8Array([0xed, 0xa0, 0x80]))).toBe('unknown');
  });

  it('guesses the Russian legacy encodings', () => {
    expect(detectFileEncoding(encodeCp1251(RUSSIAN_SENTENCE))).toBe('windows-1251');
    expect(detectFileEncoding(encodeKoi8r(RUSSIAN_SENTENCE))).toBe('koi8-r');
    expect(detectFileEncoding(encodeIbm866(RUSSIAN_SENTENCE))).toBe('ibm866');
  });

  it('guesses Windows-1252 for accented Latin text', () => {
    expect(detectFileEncoding(encodeLatin1(FRENCH_SENTENCE))).toBe('windows-1252');
  });

  it('returns unknown for Shift-JIS-like bytes', () => {
    const bytes = new Uint8Array([
      0x82, 0xa0, 0x82, 0xa2, 0x82, 0xa4, 0x82, 0xa6, 0x82, 0xa8, 0x93, 0xfa, 0x96, 0x7b, 0x8c,
      0xea,
    ]);
    expect(detectFileEncoding(bytes)).toBe('unknown');
  });

  it('returns unknown when there are too few high bytes to guess', () => {
    // `café ` in Latin-1: the `0xE9` is followed by a space, so it is not UTF-8.
    expect(detectFileEncoding(new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x20]))).toBe('unknown');
  });

  it('returns unknown when two candidates tie', () => {
    const bytes = new Uint8Array([
      0xe0, 0xe0, 0xe0, 0xe8, 0xe8, 0xe8, 0xed, 0xed, 0xed, 0xf2, 0xf2, 0xf2, 0xf1, 0xf1,
    ]);
    expect(detectFileEncoding(bytes)).toBe('unknown');
  });

  it('labels every encoding and sniffs at most the documented prefix', () => {
    for (const encoding of FileEncodingSchema.options) {
      expect(FILE_ENCODING_LABELS[encoding].length).toBeGreaterThan(0);
    }
    expect(MAX_ENCODING_SNIFF_BYTES).toBe(512 * 1024);
  });
});
