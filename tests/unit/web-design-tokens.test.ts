// U01: design tokens meet WCAG 2.1 AA contrast, and the web app stays CSP-safe (NFR-13, SEC-044).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { navFor } from '../../src/web/components/nav.ts';

const WEB = join(import.meta.dirname, '../../src/web');
const css = readFileSync(join(WEB, 'styles.css'), 'utf8');

function rootTokens(source: string): Map<string, string> {
  const root = /:root\s*\{([^}]*)\}/.exec(source)?.[1] ?? '';
  const tokens = new Map<string, string>();
  for (const match of root.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) tokens.set(match[1]!, match[2]!.toLowerCase());
  return tokens;
}

/** WCAG 2.1 relative luminance of an sRGB hex colour. */
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = channels.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const TEXT = 4.5; // normal text
const NON_TEXT = 3; // controls, focus ring, meaningful graphics

// [foreground token, background token, minimum ratio]
const PAIRS: [string, string, number][] = [
  ['on-brand', 'brand', TEXT],
  ['on-brand-muted', 'brand', TEXT],
  ['on-primary', 'primary', TEXT],
  ['on-primary', 'primary-hover', TEXT],
  ['primary', 'page', TEXT],
  ['primary', 'surface', TEXT],
  ['accent', 'surface', TEXT],
  ['accent', 'page', TEXT],
  ['accent', 'tint', TEXT],
  ['ink', 'surface', TEXT],
  ['ink', 'page', TEXT],
  ['ink', 'tint', TEXT],
  ['ink', 'neutral-bg', TEXT],
  ['muted', 'surface', TEXT],
  ['muted', 'page', TEXT],
  ['muted', 'tint', TEXT],
  ['muted', 'disabled-bg', TEXT],
  ['success', 'surface', TEXT],
  ['success', 'success-bg', TEXT],
  ['warning', 'surface', TEXT],
  ['warning', 'warning-bg', TEXT],
  ['danger', 'surface', TEXT],
  ['danger', 'danger-bg', TEXT],
  ['control-border', 'surface', NON_TEXT],
  ['control-border', 'page', NON_TEXT],
  ['focus', 'surface', NON_TEXT],
  ['focus', 'page', NON_TEXT],
  ['focus', 'tint', NON_TEXT],
  ['focus-on-brand', 'brand', NON_TEXT],
  ['focus-on-brand', 'primary', NON_TEXT],
  ['mark', 'brand', NON_TEXT],
  ['mark-dot', 'brand', NON_TEXT],
];

describe('design tokens (U01)', () => {
  const tokens = rootTokens(css);

  it('computes WCAG contrast correctly', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  it.each(PAIRS)('%s on %s meets %s:1', (fg, bg, min) => {
    const a = tokens.get(fg);
    const b = tokens.get(bg);
    expect(a, `token --${fg}`).toBeDefined();
    expect(b, `token --${bg}`).toBeDefined();
    expect(contrast(a!, b!)).toBeGreaterThanOrEqual(min);
  });

  it('uses no hex colours outside the :root tokens', () => {
    const outside = css.replace(/:root\s*\{[^}]*\}/, '');
    expect(outside.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toEqual([]);
  });

  it('loads no external fonts, images or stylesheets', () => {
    expect(css).not.toMatch(/@import|url\(|@font-face/i);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'public' ? [] : sourceFiles(path);
    return /\.(tsx|ts|html)$/.test(entry.name) ? [path] : [];
  });
}

describe('CSP-safe markup (SEC-044)', () => {
  it('has no inline style attributes, style props or style elements in web sources', () => {
    const offenders = sourceFiles(WEB).filter((file) => /\sstyle=|<style|\.style\./.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});

describe('header navigation (U01)', () => {
  it('shows role-based links only', () => {
    expect(navFor('buyer')).toEqual([
      { to: '/buyer', label: 'My auctions' },
      { to: '/buyer/auctions/new', label: 'New auction' },
    ]);
    expect(navFor('seller')).toEqual([{ to: '/seller', label: 'My auctions' }]);
  });
});
