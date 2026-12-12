import { describe, expect, it } from 'vitest';
import { extractImportUrls, rewriteCssText } from '../utils/css-rewriter';
import { DARK_THEME } from '../utils/theme';

describe('css-rewriter', () => {
  it('rewrites light backgrounds, dark text, and light borders scoped to active Nightfall', () => {
    const input = `
      .card { background-color: #ffffff; color: #222222; border-color: #dddddd; }
      .card:hover { background-color: #f5f5f5; }
    `;
    const output = rewriteCssText(input, DARK_THEME);

    expect(output).toContain('html[data-nightfall="active"] .card {');
    expect(output).toContain('html[data-nightfall="active"] .card:hover {');
    expect(output).not.toContain('#ffffff');
    expect(output).not.toContain('#222222');
    expect(output).toContain(`border-color: ${DARK_THEME.borderSubtle}`);
  });

  it('rewrites light surface, text, and border CSS custom properties while keeping vivid accents', () => {
    const input = `
      :root {
        --andes-white: #ffffff;
        --text-primary: rgba(0, 0, 0, 0.9);
        --border-subtle: #e5e5e5;
        --brand-yellow: #ffe600;
      }
    `;
    const output = rewriteCssText(input, DARK_THEME);

    expect(output).toContain('html[data-nightfall="active"] {');
    expect(output).toContain('--andes-white:');
    expect(output).toContain('--text-primary:');
    expect(output).toContain(`--border-subtle: ${DARK_THEME.borderSubtle}`);
    expect(output).not.toContain('--brand-yellow');
  });

  it('darkens light gradient stops (like hero fade-to-white) while preserving url() backgrounds', () => {
    const input = `
      .hero-fade { background: linear-gradient(to bottom, transparent, #ffffff); }
      .hero-img { background: url("https://example.com/banner.jpg") no-repeat; }
      .amazon-card { background: #fff none repeat scroll 0 0; }
      .amazon-sprite { background: #ffffff url("https://m.media-amazon.com/sprite.png") no-repeat; }
    `;
    const output = rewriteCssText(input, DARK_THEME);

    expect(output).toContain('html[data-nightfall="active"] .hero-fade');
    expect(output).toContain('linear-gradient(to bottom, transparent, rgb(');
    expect(output).not.toContain('.hero-img');
    expect(output).toContain('html[data-nightfall="active"] .amazon-card { background: rgb(');
    expect(output).toContain('none repeat scroll 0 0');
    expect(output).toContain('url("https://m.media-amazon.com/sprite.png")');
    expect(output).not.toContain('#ffffff');
  });

  it('preserves vivid accent fills on buttons and badges', () => {
    const input = `
      .btn-primary { background-color: #3483fa; color: #ffffff; }
      .andes-badge { background-color: #00a650; }
    `;
    const output = rewriteCssText(input, DARK_THEME);

    expect(output).not.toContain('.btn-primary');
    expect(output).not.toContain('.andes-badge');
  });

  it('preserves @media wrappers and !important flags while skipping @keyframes', () => {
    const input = `
      @keyframes pulse { from { background: #fff; } to { background: #eee; } }
      @media (min-width: 768px) {
        .shelf { background: white !important; }
      }
    `;
    const output = rewriteCssText(input, DARK_THEME);

    expect(output).not.toContain('@keyframes');
    expect(output).toContain('@media (min-width: 768px)');
    expect(output).toContain('html[data-nightfall="active"] .shelf');
    expect(output).toContain('!important');
  });

  it('rewrites light and dark color fallbacks inside CSS var()', () => {
    const input = `
      .poly-card {
        background-color: var(--andes-color-white, #ffffff);
        color: var(--andes-color-text, rgba(0, 0, 0, 0.9));
        border-color: var(--andes-border, #e5e5e5);
      }
    `;
    const output = rewriteCssText(input, DARK_THEME);

    expect(output).toContain('html[data-nightfall="active"] .poly-card');
    expect(output).toContain('background-color: var(--andes-color-white, rgb(');
    expect(output).toContain('color: var(--andes-color-text, rgb(');
    expect(output).toContain(`border-color: var(--andes-border, ${DARK_THEME.borderSubtle})`);
    expect(output).not.toContain('#ffffff');
  });

  it('rewrites light background-image gradients (like Amazon AUI buttons and hero fades) while keeping dark gradients and urls', () => {
    const input = `
      .a-button-inner { background-image: linear-gradient(to bottom, #f7f8fa, #e7e9ec); outline: 1px solid #d5d9d9; }
      .dark-grad { background-image: linear-gradient(90deg, rgb(20, 30, 40), rgb(40, 50, 60)); }
      .combo { background-image: linear-gradient(to bottom, transparent, #ffffff), url("https://m.media-amazon.com/white-bg.png"); }
    `;
    const output = rewriteCssText(input, DARK_THEME);

    expect(output).toContain('html[data-nightfall="active"] .a-button-inner');
    expect(output).toContain('background-image: linear-gradient(to bottom, rgb(');
    expect(output).toContain(`outline: 1px solid ${DARK_THEME.borderSubtle}`);
    expect(output).not.toContain('#f7f8fa');
    expect(output).not.toContain('.dark-grad');
    expect(output).toContain('url("https://m.media-amazon.com/white-bg.png")');
  });

  it('extracts resolved external @import URLs', () => {
    const css = `
      @import url("https://m.media-amazon.com/images/I/aui.css");
      @import "./local.css" screen;
      @import url("data:text/css,body{}");
    `;
    expect(extractImportUrls(css, 'https://www.amazon.com/dp/B000')).toEqual([
      'https://m.media-amazon.com/images/I/aui.css',
      'https://www.amazon.com/dp/local.css',
    ]);
  });
});
