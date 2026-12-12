import {
  contrastRatio,
  luminance,
  parseHex,
  parseRgb,
  toCss,
  transformBackground,
  transformForeground,
  type Rgb,
} from './color';
import type { SurfaceLevel, ThemePalette } from './theme';

const NAMED_COLORS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  whitesmoke: '#f5f5f5',
  snow: '#fffafa',
  ghostwhite: '#f8f8ff',
  ivory: '#fffff0',
  linen: '#faf0e6',
  beige: '#f5f5dc',
  aliceblue: '#f0f8ff',
  lavender: '#e6e6fa',
  lavenderblush: '#fff0f5',
  mintcream: '#f5fffa',
  azure: '#f0ffff',
  honeydew: '#f0fff0',
  seashell: '#fff5ee',
  floralwhite: '#fffaf0',
  oldlace: '#fdf5e6',
  cornsilk: '#fff8dc',
  antiquewhite: '#faebd7',
  papayawhip: '#ffefd5',
  blanchedalmond: '#ffebcd',
  mistyrose: '#ffe4e1',
  gainsboro: '#dcdcdc',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
  silver: '#c0c0c0',
  darkgray: '#a9a9a9',
  darkgrey: '#a9a9a9',
  gray: '#808080',
  grey: '#808080',
  dimgray: '#696969',
  dimgrey: '#696969',
  darkslategray: '#2f4f4f',
  darkslategrey: '#2f4f4f',
  navy: '#000080',
  darkblue: '#00008b',
  midnightblue: '#191970',
  maroon: '#800000',
  darkred: '#8b0000',
  darkgreen: '#006400',
  indigo: '#4b0082',
  purple: '#800080',
  teal: '#008080',
  blue: '#0000ff',
  red: '#ff0000',
  green: '#008000',
};

const SKIP_AT_RULES = /^@(?:keyframes|-webkit-keyframes|font-face|import|charset|namespace|property|page|counter-style|font-feature-values)\b/i;
const WRAPPER_AT_RULES = /^@(?:media|supports|layer|container|scope|document)\b/i;
const ACCENT_SELECTOR_RE = /(?:^|[\s>+~,(])(?:button|a\b|mark\b|\[role=["']?(?:button|tab|status)["']?\]|\.[a-z0-9_-]*(?:btn|button|badge|pill|tag|chip|promo|cta|primary|accent|alert|banner)[a-z0-9_-]*)/i;
const ELEVATED_SELECTOR_RE = /(?:card|panel|modal|dialog|popover|dropdown|menu|drawer|tooltip|sheet|carousel|header|nav|footer|toolbar)/i;
const TEXT_VAR_RE = /(?:text|fg|foreground|font|ink|title|label|heading|link|icon|placeholder|color(?!-bg|-background|-surface|-border))/i;
const BORDER_VAR_RE = /(?:border|divider|stroke|outline|separator|hairline)/i;
const BG_VAR_RE = /(?:bg|background|surface|canvas|paper|card|panel|page|sheet|modal|popover|fill|base|white|light|neutral|gray|grey)/i;

const COLOR_TOKEN_RE = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})\b|rgba?\([^)]*\)|hsla?\([^)]*\)|\b(?:white|black|whitesmoke|snow|ghostwhite|ivory|linen|beige|aliceblue|lavender|lavenderblush|mintcream|azure|honeydew|seashell|floralwhite|oldlace|cornsilk|antiquewhite|papayawhip|blanchedalmond|mistyrose|gainsboro|lightgray|lightgrey|silver|darkgray|darkgrey|gray|grey|dimgray|dimgrey|darkslategray|darkslategrey|navy|darkblue|midnightblue|maroon|darkred|darkgreen|indigo|purple|teal)\b/gi;

function parseCssColor(raw: string): Rgb | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'transparent' || trimmed === 'inherit' || trimmed === 'initial' || trimmed === 'unset' || trimmed === 'currentcolor') {
    return null;
  }
  const named = NAMED_COLORS[trimmed];
  if (named) return parseHex(named);
  const direct = parseRgb(trimmed);
  if (direct) return direct;
  return parseHsl(trimmed);
}

function parseHsl(value: string): Rgb | null {
  const match = /^hsla?\(\s*([+-]?\d*\.?\d+)(?:deg)?[\s,]+(\d*\.?\d+)%[\s,]+(\d*\.?\d+)%(?:[\s,/]+(\d*\.?\d+%?))?\s*\)$/i.exec(value);
  if (!match) return null;
  const h = (((Number(match[1]) % 360) + 360) % 360) / 360;
  const s = Math.min(1, Math.max(0, Number(match[2]) / 100));
  const l = Math.min(1, Math.max(0, Number(match[3]) / 100));
  let a = 1;
  if (match[4] !== undefined) {
    a = match[4].endsWith('%') ? Number(match[4].slice(0, -1)) / 100 : Number(match[4]);
    a = Math.min(1, Math.max(0, a));
  }
  if (s === 0) {
    const channel = Math.round(l * 255);
    return { r: channel, g: channel, b: channel, a };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hueToRgb = (t: number) => {
    let n = t;
    if (n < 0) n += 1;
    if (n > 1) n -= 1;
    if (n < 1 / 6) return p + (q - p) * 6 * n;
    if (n < 1 / 2) return q;
    if (n < 2 / 3) return p + (q - p) * (2 / 3 - n) * 6;
    return p;
  };
  return {
    r: Math.round(hueToRgb(h + 1 / 3) * 255),
    g: Math.round(hueToRgb(h) * 255),
    b: Math.round(hueToRgb(h - 1 / 3) * 255),
    a,
  };
}

function isVividAccent(color: Rgb): boolean {
  if (color.a <= 0.65) return false;
  const max = Math.max(color.r, color.g, color.b);
  const min = Math.min(color.r, color.g, color.b);
  const chroma = max - min;
  const saturation = chroma / Math.max(max, 1);
  return chroma >= 36 && saturation >= 0.28;
}

function surfaceLevelForSelector(selector: string): SurfaceLevel {
  if (/^\s*(?:html|body|:root)\b/i.test(selector)) return 'page';
  if (ELEVATED_SELECTOR_RE.test(selector)) return 'elevated';
  return 'surface';
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[') {
      depth += 1;
    } else if (ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function scopeSelectorList(selectorText: string): string {
  const scoped: string[] = [];
  for (const raw of splitTopLevel(selectorText, ',')) {
    const selector = raw.trim();
    if (!selector) continue;
    // Skip selectors already scoped to Nightfall or targeting extension UI.
    if (selector.includes('nightfall')) continue;
    if (/^:root\b/i.test(selector)) {
      scoped.push(selector.replace(/^:root\b/i, 'html[data-nightfall="active"]'));
    } else if (/^html\b/i.test(selector)) {
      scoped.push(selector.replace(/^html\b/i, 'html[data-nightfall="active"]'));
    } else {
      scoped.push(`html[data-nightfall="active"] ${selector}`);
    }
  }
  return scoped.join(', ');
}

function stripComments(css: string): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i]!;
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < css.length) {
        out += css[++i]!;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
    } else {
      out += ch;
    }
  }
  return out;
}

const URL_OR_COLOR_TOKEN_RE = /url\([^)]*\)|#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})\b|rgba?\([^)]*\)|hsla?\([^)]*\)|\b(?:white|black|whitesmoke|snow|ghostwhite|ivory|linen|beige|aliceblue|lavender|lavenderblush|mintcream|azure|honeydew|seashell|floralwhite|oldlace|cornsilk|antiquewhite|papayawhip|blanchedalmond|mistyrose|gainsboro|lightgray|lightgrey|silver|darkgray|darkgrey|gray|grey|dimgray|dimgrey|darkslategray|darkslategrey|navy|darkblue|midnightblue|maroon|darkred|darkgreen|indigo|purple|teal)\b/gi;

function rewriteGradient(
  value: string,
  palette: ThemePalette,
  level: SurfaceLevel,
): string | null {
  let changed = false;
  const rewritten = value.replace(URL_OR_COLOR_TOKEN_RE, (token) => {
    if (/^url\(/i.test(token)) return token;
    const color = parseCssColor(token);
    if (!color || color.a === 0) return token;
    if (luminance(color) <= 0.08) return token;
    changed = true;
    return toCss(transformBackground(color, palette, level));
  });
  return changed ? rewritten : null;
}

function rewriteVarFallback(
  value: string,
  rewriteColor: (rawColor: string) => string | null,
): string | null {
  let changed = false;
  let out = '';
  let i = 0;
  while (i < value.length) {
    const start = value.indexOf('var(', i);
    if (start === -1) {
      out += value.slice(i);
      break;
    }
    out += value.slice(i, start);
    let depth = 1;
    let end = start + 4;
    while (end < value.length && depth > 0) {
      const ch = value[end]!;
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      end += 1;
    }
    const inner = value.slice(start + 4, end - 1);
    const comma = inner.indexOf(',');
    if (comma > 0) {
      const name = inner.slice(0, comma).trim();
      const fallback = inner.slice(comma + 1).trim();
      const next = fallback.includes('var(')
        ? rewriteVarFallback(fallback, rewriteColor)
        : rewriteColor(fallback);
      if (next) {
        changed = true;
        out += `var(${name}, ${next})`;
        i = end;
        continue;
      }
    }
    out += value.slice(start, end);
    i = end;
  }
  return changed ? out : null;
}

function rewriteDeclaration(
  prop: string,
  rawValue: string,
  selector: string,
  palette: ThemePalette,
  pageBgRgb: Rgb,
): string | null {
  const importantMatch = /\s*!important\s*$/i.exec(rawValue);
  const important = importantMatch ? ' !important' : '';
  const value = importantMatch ? rawValue.slice(0, importantMatch.index).trim() : rawValue.trim();
  if (!value) return null;

  const hasVar = value.includes('var(');

  // 1. CSS Custom Properties (--*)
  if (prop.startsWith('--')) {
    if (hasVar) {
      const next = rewriteVarFallback(value, (fallback) => {
        const color = parseCssColor(fallback);
        if (!color || color.a === 0) return null;
        if (BORDER_VAR_RE.test(prop) && (luminance(color) > 0.25 || color.a < 0.35)) {
          return palette.borderSubtle;
        }
        if (TEXT_VAR_RE.test(prop) && contrastRatio(color, pageBgRgb) < 4.5) {
          return toCss(transformForeground(color, pageBgRgb, 4.5, palette));
        }
        if (luminance(color) > 0.28 && !isVividAccent(color) && (BG_VAR_RE.test(prop) || luminance(color) > 0.72)) {
          return toCss(transformBackground(color, palette, 'surface'));
        }
        return null;
      });
      return next ? `${prop}: ${next}${important}` : null;
    }
    const color = parseCssColor(value);
    if (!color || color.a === 0) return null;
    const lum = luminance(color);
    if (BORDER_VAR_RE.test(prop)) {
      if (lum > 0.25 || color.a < 0.35) {
        return `${prop}: ${palette.borderSubtle}${important}`;
      }
      return null;
    }
    if (TEXT_VAR_RE.test(prop)) {
      if (contrastRatio(color, pageBgRgb) < 4.5) {
        return `${prop}: ${toCss(transformForeground(color, pageBgRgb, 4.5, palette))}${important}`;
      }
      return null;
    }
    // Surface/background variables (or generic light neutrals like --white, --gray-100)
    if (lum > 0.28 && !isVividAccent(color) && (BG_VAR_RE.test(prop) || lum > 0.72)) {
      return `${prop}: ${toCss(transformBackground(color, palette, 'surface'))}${important}`;
    }
    return null;
  }

  // 2. Background color, background-image gradients, & background shorthand
  if (prop === 'background-image') {
    if (!/gradient\(/i.test(value)) return null;
    const level = surfaceLevelForSelector(selector);
    const next = rewriteGradient(value, palette, level);
    return next ? `${prop}: ${next}${important}` : null;
  }

  if (prop === 'background-color' || prop === 'background') {
    if (hasVar) {
      const level = surfaceLevelForSelector(selector);
      const next = rewriteVarFallback(value, (fallback) => {
        const color = parseCssColor(fallback);
        if (!color || color.a === 0 || luminance(color) <= 0.06) return null;
        if (isVividAccent(color) && ACCENT_SELECTOR_RE.test(selector)) return null;
        return toCss(transformBackground(color, palette, level));
      });
      return next ? `${prop}: ${next}${important}` : null;
    }
    if (/gradient\(/i.test(value)) {
      const level = surfaceLevelForSelector(selector);
      const next = rewriteGradient(value, palette, level);
      return next ? `${prop}: ${next}${important}` : null;
    }
    const directColor = parseCssColor(value);
    if (directColor) {
      if (directColor.a === 0 || luminance(directColor) <= 0.06) return null;
      if (isVividAccent(directColor) && ACCENT_SELECTOR_RE.test(selector)) return null;
      const level = surfaceLevelForSelector(selector);
      const transformed = transformBackground(directColor, palette, level);
      return `${prop}: ${toCss(transformed)}${important}`;
    }
    if (prop === 'background') {
      // Handle shorthands like `background: #fff none`, `background: white no-repeat`,
      // or `background: #fff url(...)` without touching anything inside `url(...)`.
      const level = surfaceLevelForSelector(selector);
      let changed = false;
      const rewritten = value.replace(
        URL_OR_COLOR_TOKEN_RE,
        (token) => {
          if (/^url\(/i.test(token)) return token;
          const color = parseCssColor(token);
          if (!color || color.a === 0 || luminance(color) <= 0.06) return token;
          if (isVividAccent(color) && ACCENT_SELECTOR_RE.test(selector)) return token;
          changed = true;
          return toCss(transformBackground(color, palette, level));
        },
      );
      return changed ? `${prop}: ${rewritten}${important}` : null;
    }
    return null;
  }

  // 3. Foreground text colors
  if (prop === 'color' || prop === '-webkit-text-fill-color') {
    if (hasVar) {
      const next = rewriteVarFallback(value, (fallback) => {
        const color = parseCssColor(fallback);
        if (!color || color.a === 0 || contrastRatio(color, pageBgRgb) >= 4.5) return null;
        return toCss(transformForeground(color, pageBgRgb, 4.5, palette));
      });
      return next ? `${prop}: ${next}${important}` : null;
    }
    const color = parseCssColor(value);
    if (!color || color.a === 0) return null;
    if (contrastRatio(color, pageBgRgb) >= 4.5) return null;
    const transformed = transformForeground(color, pageBgRgb, 4.5, palette);
    return `${prop}: ${toCss(transformed)}${important}`;
  }

  // 4. Borders & outlines
  if (
    prop === 'border-color' ||
    prop === 'border-top-color' ||
    prop === 'border-right-color' ||
    prop === 'border-bottom-color' ||
    prop === 'border-left-color' ||
    prop === 'outline-color'
  ) {
    if (hasVar) {
      const next = rewriteVarFallback(value, (fallback) => {
        const color = parseCssColor(fallback);
        if (!color || color.a <= 0.15) return null;
        if (isVividAccent(color) && ACCENT_SELECTOR_RE.test(selector)) return null;
        if (luminance(color) <= 0.18 && color.a >= 0.5) return null;
        return palette.borderSubtle;
      });
      return next ? `${prop}: ${next}${important}` : null;
    }
    const color = parseCssColor(value);
    if (!color || color.a <= 0.15) return null;
    if (isVividAccent(color) && ACCENT_SELECTOR_RE.test(selector)) return null;
    const lum = luminance(color);
    if (lum <= 0.18 && color.a >= 0.5) return null;
    return `${prop}: ${palette.borderSubtle}${important}`;
  }

  if (
    prop === 'border' ||
    prop === 'border-top' ||
    prop === 'border-right' ||
    prop === 'border-bottom' ||
    prop === 'border-left' ||
    prop === 'outline'
  ) {
    if (hasVar) return null;
    let changed = false;
    const rewritten = value.replace(COLOR_TOKEN_RE, (token) => {
      const color = parseCssColor(token);
      if (!color || color.a <= 0.15) return token;
      if (isVividAccent(color) && ACCENT_SELECTOR_RE.test(selector)) return token;
      if (luminance(color) <= 0.18 && color.a >= 0.5) return token;
      changed = true;
      return palette.borderSubtle;
    });
    return changed ? `${prop}: ${rewritten}${important}` : null;
  }

  return null;
}

function rewriteBlock(
  css: string,
  palette: ThemePalette,
  pageBgRgb: Rgb,
  depth = 0,
): string {
  if (depth > 8) return '';
  const output: string[] = [];
  let i = 0;
  const len = css.length;

  while (i < len) {
    // Skip whitespace
    while (i < len && css.charCodeAt(i) <= 32) i += 1;
    if (i >= len) break;

    const preludeStart = i;
    let quote = '';
    let parenDepth = 0;
    while (i < len) {
      const ch = css[i]!;
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (parenDepth === 0 && (ch === '{' || ch === ';')) {
        break;
      }
      i += 1;
    }

    const prelude = css.slice(preludeStart, i).trim();
    if (i >= len) break;

    if (css[i] === ';') {
      i += 1;
      continue;
    }

    // Consume balanced { ... }
    const bodyStart = i + 1;
    let braceDepth = 1;
    quote = '';
    i += 1;
    while (i < len && braceDepth > 0) {
      const ch = css[i]!;
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth -= 1;
      }
      i += 1;
    }
    const body = css.slice(bodyStart, i - 1);
    if (!prelude) continue;

    if (prelude.startsWith('@')) {
      if (SKIP_AT_RULES.test(prelude)) continue;
      if (WRAPPER_AT_RULES.test(prelude)) {
        const inner = rewriteBlock(body, palette, pageBgRgb, depth + 1);
        if (inner) output.push(`${prelude} {\n${inner}\n}`);
      }
      continue;
    }

    const scoped = scopeSelectorList(prelude);
    if (!scoped) continue;

    const rewrittenDecls: string[] = [];
    for (const rawDecl of splitTopLevel(body, ';')) {
      const decl = rawDecl.trim();
      if (!decl) continue;
      const colon = decl.indexOf(':');
      if (colon <= 0) continue;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      const val = decl.slice(colon + 1).trim();
      if (!val) continue;
      const rewritten = rewriteDeclaration(prop, val, prelude, palette, pageBgRgb);
      if (rewritten) rewrittenDecls.push(rewritten);
    }

    if (rewrittenDecls.length > 0) {
      output.push(`${scoped} { ${rewrittenDecls.join('; ')}; }`);
    }
  }

  return output.join('\n');
}

/**
 * Rewrite a site's CSS text into a compact, dark-mode override stylesheet
 * scoped under `html[data-nightfall="active"]`.
 */
export function rewriteCssText(cssText: string, palette: ThemePalette): string {
  if (!cssText || cssText.length > 4_000_000) return '';
  const clean = stripComments(cssText);
  const pageBgRgb = parseHex(palette.pageBackground);
  return rewriteBlock(clean, palette, pageBgRgb, 0);
}

/**
 * Extract external `@import` URLs from raw CSS text so cross-origin imports can
 * also be fetched and rewritten.
 */
export function extractImportUrls(cssText: string, baseHref?: string): string[] {
  const urls: string[] = [];
  const re = /@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)['"]?\s*\)?[^;]*;/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cssText)) !== null) {
    const raw = match[1]?.trim();
    if (!raw || raw.startsWith('data:')) continue;
    try {
      const resolved = baseHref ? new URL(raw, baseHref).href : new URL(raw, location.href).href;
      if (/^https?:\/\//i.test(resolved)) urls.push(resolved);
    } catch {
      // Ignore malformed import URLs.
    }
  }
  return urls;
}

/**
 * Serialize a same-origin CSSStyleSheet's rules to CSS text for rewriting.
 * Returns null if the sheet is cross-origin (SecurityError).
 */
export function readSameOriginSheetCss(sheet: CSSStyleSheet): string | null {
  try {
    const rules = sheet.cssRules;
    if (!rules || rules.length === 0) return '';
    let css = '';
    for (let i = 0; i < rules.length; i += 1) {
      css += rules[i]!.cssText + '\n';
    }
    return css;
  } catch {
    return null;
  }
}
