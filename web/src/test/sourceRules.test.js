// Rules about the source itself that are cheap to check and easy to break by accident.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir = SRC, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.(jsx?|html)$/.test(name) && !/\.test\.jsx?$/.test(name)) out.push(full);
  }
  return out;
}

const files = sources().map((file) => ({ file: relative(SRC, file), text: readFileSync(file, 'utf8') }));

describe('source rules', () => {
  it('every link that opens a new tab has rel="noopener noreferrer"', () => {
    const bad = [];
    for (const { file, text } of files) {
      // Each JSX or HTML tag that carries target="_blank" (or the expression form).
      for (const tag of text.match(/<[A-Za-z][^<>]*target=(?:"_blank"|\{'_blank'\}|\{"_blank"\})[^<>]*>/g) || []) {
        const rel = /rel=(?:"([^"]*)"|\{'([^']*)'\})/.exec(tag);
        const value = rel ? rel[1] || rel[2] || '' : '';
        if (!/\bnoopener\b/.test(value) || !/\bnoreferrer\b/.test(value)) bad.push(`${file}: ${tag.slice(0, 120)}`);
      }
      // window.open without noopener hands the new page a reference to this one.
      for (const call of text.match(/window\.open\([^)]*\)/g) || []) {
        if (!/noopener/.test(call)) bad.push(`${file}: ${call}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('never keeps the session token in localStorage and never injects HTML', () => {
    const bad = [];
    for (const { file, text } of files) {
      if (/localStorage\.setItem\(\s*TOKEN_KEY|localStorage\.setItem\(\s*['"]wc_token/.test(text)) bad.push(`${file}: token written to localStorage`);
      if (/dangerouslySetInnerHTML|\.innerHTML\s*=/.test(text)) bad.push(`${file}: raw HTML`);
    }
    expect(bad).toEqual([]);
  });

  it('index.html has no inline script, and the build policy allows scripts from this origin only', () => {
    const html = readFileSync(join(SRC, '..', 'index.html'), 'utf8');
    const inline = (html.match(/<script\b[^>]*>[\s\S]*?<\/script>/g) || []).filter((tag) => !/^<script\b[^>]*\bsrc=/.test(tag));
    expect(inline).toEqual([]);
    expect(html).toContain('<script src="/theme.js"></script>');
    expect(readFileSync(join(SRC, '..', 'public', 'theme.js'), 'utf8')).toContain("localStorage.getItem('wc_theme')");

    const config = readFileSync(join(SRC, '..', 'vite.config.js'), 'utf8');
    const policy = /CONTENT_SECURITY_POLICY = \[([\s\S]*?)\]/.exec(config)[1];
    expect(policy).toContain(`"script-src 'self'"`);
    expect(policy).toContain(`"default-src 'self'"`);
    expect(policy).toContain(`"object-src 'none'"`);
    expect(policy).toContain(`"connect-src 'self'"`);
    expect(/script-src[^"]*unsafe-(inline|eval)/.test(policy)).toBe(false);
  });
});
