import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { qrMatrix, qrPath } from './qr.js';

const rows = (text, options) => qrMatrix(text, options).map((row) => row.map((dark) => (dark ? 1 : 0)).join(''));
const URI = 'otpauth://totp/WealthCortex:asha.rao?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=WealthCortex&algorithm=SHA1&digits=6&period=30';

// The reference patterns below were produced by this encoder and then read back with an independent QR
// decoder (OpenCV's), together with codes of every version from 1 to 10 and every mask pattern. They pin the
// output so that a change to the encoder cannot quietly produce codes that phones do not read.
const LETTER_A = [
  '111111101101001111111', '100000100110001000001', '101110100111101011101', '101110101110001011101', '101110101110101011101',
  '100000101111001000001', '111111101010101111111', '000000001011100000000', '100010111001011111001', '001010001001100101011',
  '111101100011001111100', '111000010100011010110', '111011111000111000111', '000000001010111000111', '111111101100110000010',
  '100000100111100101010', '101110101111001111111', '101110100101100101011', '101110100001001111100', '100000100100011010100',
  '111111101010111000101',
];

describe('qrMatrix', () => {
  it('reproduces a code that a decoder read back as the same text', () => {
    expect(rows('A')).toEqual(LETTER_A);
    const uri = rows(URI);
    expect(uri).toHaveLength(49); // version 8
    expect(createHash('sha256').update(uri.join('')).digest('hex')).toBe('eab42cbf1a94d1473d52eeb5ac127366e9de59902e0d5b7f9cab99a22eca3054');
  });

  it('grows with the text: 21 modules for a few characters, 57 at the limit of 213 bytes', () => {
    const sizes = [1, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106, 107, 122, 123, 152, 153, 180, 181, 213].map((n) => qrMatrix('x'.repeat(n)).length);
    expect(sizes).toEqual([21, 21, 25, 25, 29, 29, 33, 33, 37, 37, 41, 41, 45, 45, 49, 49, 53, 53, 57, 57]);
    expect(() => qrMatrix('x'.repeat(214))).toThrow(/Too long/);
    // bytes, not characters
    expect(qrMatrix('₹'.repeat(5)).length).toBe(25);
  });

  it('has the three finder patterns, the timing lines and the dark module where a scanner expects them', () => {
    for (const text of ['A', URI]) {
      const m = qrMatrix(text);
      const n = m.length;
      const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
      const at = (x0, y0) => finder.map((_, dy) => m[y0 + dy].slice(x0, x0 + 7).map((d) => (d ? 1 : 0)).join(''));
      expect(at(0, 0)).toEqual(finder);
      expect(at(n - 7, 0)).toEqual(finder);
      expect(at(0, n - 7)).toEqual(finder);
      // separators are light
      for (let i = 0; i < 8; i += 1) expect(m[7][i] || m[i][7] || m[7][n - 1 - i] || m[n - 8][i]).toBe(false);
      for (let i = 8; i < n - 8; i += 1) {
        expect(m[6][i]).toBe(i % 2 === 0);
        expect(m[i][6]).toBe(i % 2 === 0);
      }
      expect(m[n - 8][8]).toBe(true);
    }
  });

  it('writes the same format information in both places, naming level M and the mask used', () => {
    for (let mask = 0; mask < 8; mask += 1) {
      const m = qrMatrix(URI, { mask });
      const n = m.length;
      const first = [];
      for (let i = 0; i <= 5; i += 1) first.push(m[i][8]);
      first.push(m[7][8], m[8][8], m[8][7]);
      for (let i = 9; i < 15; i += 1) first.push(m[8][14 - i]);
      const second = [];
      for (let i = 0; i < 8; i += 1) second.push(m[8][n - 1 - i]);
      for (let i = 8; i < 15; i += 1) second.push(m[n - 15 + i][8]);
      expect(second).toEqual(first);
      const word = first.reduce((value, dark, i) => value | ((dark ? 1 : 0) << i), 0) ^ 0x5412;
      expect(word >>> 13, 'level M').toBe(0);
      expect((word >>> 10) & 7).toBe(mask);
    }
  });

  it('picks a mask by itself that is one of the eight', () => {
    const all = Array.from({ length: 8 }, (_, mask) => rows(URI, { mask }).join(''));
    expect(new Set(all).size).toBe(8);
    expect(all).toContain(rows(URI).join(''));
  });
});

describe('qrPath', () => {
  it('draws one run per stretch of dark modules, inside the quiet zone', () => {
    expect(qrPath([[true, true, false, true], [false, false, false, false]], 4)).toBe('M4 4h2v1h-2zM7 4h1v1h-1z');
    expect(qrPath([[false]], 4)).toBe('');
    const m = qrMatrix('A');
    const dark = m.flat().filter(Boolean).length;
    const drawn = [...qrPath(m).matchAll(/h(\d+)v1/g)].reduce((sum, match) => sum + Number(match[1]), 0);
    expect(drawn).toBe(dark);
  });
});
