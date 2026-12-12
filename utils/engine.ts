import {
  composite,
  contrastRatio,
  luminance,
  parseHex,
  parseRgb,
  toCss,
  transformBackground,
  transformForeground,
  type Rgb,
} from './color';
import {
  getSiteSettings,
  loadSettings,
  type NightfallSettings,
  type PerformanceStatus,
} from './settings';
import {
  getThemePreset,
  type SurfaceLevel,
  type TextRole,
  type ThemePalette,
} from './theme';
import { detectNativeDark } from './native-dark';
import { createBaseCss } from './engine-styles';
import { pagePath, repairsForPath } from './repairs';
import { collectPageStyleSnapshot, type PageStyleSnapshot } from './ai-theme';
import { clearComputedColorCache, parseComputedColor } from './css-color';
import { extractImportUrls, readSameOriginSheetCss, rewriteCssText } from './css-rewriter';
import type { BackgroundMessage, BackgroundResponse } from './messages';

const BOOTSTRAP_ID = 'nightfall-bootstrap';
const STYLE_ID = 'nightfall-styles';
const DYNAMIC_STYLE_ID = 'nightfall-dynamic-styles';
const SHADOW_STYLE_ID = 'nightfall-shadow-styles';
const MAX_BATCH_SIZE = 180;
const RESIZE_DEBOUNCE_MS = 150;
const MEDIA_SELECTOR = 'img, video, canvas, picture, iframe, object, embed, svg';
const SKIP_TAG_NAMES = new Set([
  'img', 'video', 'canvas', 'picture', 'iframe', 'object', 'embed', 'svg',
  'script', 'style', 'link', 'meta', 'title', 'noscript', 'br', 'hr', 'wbr', 'source', 'track', 'area', 'base', 'col', 'param',
]);
const IMAGE_BACKED_TEXT_CLASS = 'nightfall-image-backed-text';
const IMAGE_OVERLAY_CLASS = 'nightfall-image-overlay';
const ADAPTED_BACKGROUND_CLASS = 'nightfall-adapted-background';
const ADAPTED_FOREGROUND_CLASS = 'nightfall-adapted-foreground';
const ADAPTED_BORDER_CLASS = 'nightfall-adapted-border';
const ACCENT_BACKGROUND_CLASS = 'nightfall-accent-background';
const NIGHTFALL_CLASSES = [
  'nightfall-adapted',
  ADAPTED_BACKGROUND_CLASS,
  ADAPTED_FOREGROUND_CLASS,
  ADAPTED_BORDER_CLASS,
  ACCENT_BACKGROUND_CLASS,
  IMAGE_BACKED_TEXT_CLASS,
  IMAGE_OVERLAY_CLASS,
] as const;
const IMAGE_OVERLAY_CONTAINER_SELECTOR = '[data-dram-node-role="PainterContentContainer"]';
const HEAD_OBSERVER_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['rel', 'href', 'media', 'disabled'],
};

export const NIGHTFALL_OBSERVER_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['class', 'style', 'hidden', 'open', 'disabled', 'aria-expanded', 'aria-selected'],
};

interface BackgroundLayer {
  image: string;
  color: Rgb | null;
}

interface StyleSnapshot {
  display: string;
  visibility: string;
  backgroundColor: string;
  bgRgb: Rgb | null;
  color: string;
  fgRgb: Rgb | null;
  borderTopColor: string;
  borderRgb: Rgb | null;
  backgroundImage: string;
  boxShadow: string;
  position: string;
  fontSize: string;
  fontWeight: string;
  borderRadius: string;
  filter: string;
  opacity: string;
}

type StyleCache = WeakMap<HTMLElement, StyleSnapshot>;
type ImageCache = WeakMap<Element, HTMLImageElement[]>;
type ImageStyleCache = WeakMap<HTMLImageElement, CSSStyleDeclaration>;
type ImageRectCache = WeakMap<HTMLImageElement, DOMRect>;
type EffectiveBgCache = WeakMap<HTMLElement, Rgb>;
type OverBgImageCache = WeakMap<HTMLElement, boolean>;

interface PlannedWrite {
  element: HTMLElement;
  nextBg: string | null;
  nextFg: string | null;
  nextBorder: string | null;
  originalFg: string | null;
  imageOverlay: boolean;
  preserveForeground: boolean;
  preserveAccentBackground: boolean;
}

function hasUrlBackgroundImage(backgroundImage: string): boolean {
  return backgroundImage !== 'none' && /\burl\(/i.test(backgroundImage);
}

function isSkippableElement(element: Element): boolean {
  return SKIP_TAG_NAMES.has(element.localName) || isExtensionElement(element);
}

function hasNightfallAdaptation(element: Element): boolean {
  return (
    element.classList.contains('nightfall-adapted') ||
    element.classList.contains(IMAGE_OVERLAY_CLASS) ||
    element.classList.contains(IMAGE_BACKED_TEXT_CLASS) ||
    element.classList.contains(ACCENT_BACKGROUND_CLASS)
  );
}

function hasAccentChroma(color: Rgb | null): boolean {
  if (!color || color.a <= 0.65) return false;
  const strongestChannel = Math.max(color.r, color.g, color.b);
  const weakestChannel = Math.min(color.r, color.g, color.b);
  const chroma = strongestChannel - weakestChannel;
  const saturation = chroma / Math.max(strongestChannel, 1);
  return chroma >= 36 && saturation >= 0.28;
}

function setOrRemoveVar(element: HTMLElement, name: string, value: string | null): void {
  const current = element.style.getPropertyValue(name);
  if (value) {
    if (current !== value) element.style.setProperty(name, value);
  } else if (current) {
    element.style.removeProperty(name);
  }
}

interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface AccentBackgroundContext {
  interactive: boolean;
  badgeLike: boolean;
}

export function shouldPreserveForeground(layers: BackgroundLayer[]): boolean {
  for (const layer of layers) {
    if (layer.image !== 'none') return true;
    if (layer.color && layer.color.a > 0.65) return false;
  }
  return false;
}

export function shouldPreserveAccentBackground(
  color: Rgb | null,
  context: AccentBackgroundContext,
): boolean {
  if (!context.interactive && !context.badgeLike) {
    return false;
  }
  return hasAccentChroma(color);
}

export function hasSignificantImageOverlayOverlap(
  overlayRect: RectLike,
  imageRect: RectLike,
): boolean {
  const left = Math.max(overlayRect.left, imageRect.left);
  const top = Math.max(overlayRect.top, imageRect.top);
  const right = Math.min(overlayRect.right, imageRect.right);
  const bottom = Math.min(overlayRect.bottom, imageRect.bottom);
  const intersectionArea = Math.max(0, right - left) * Math.max(0, bottom - top);
  const overlayArea = Math.max(0, overlayRect.width * overlayRect.height);
  const imageArea = Math.max(0, imageRect.width * imageRect.height);

  if (intersectionArea === 0 || overlayArea === 0 || imageArea === 0) {
    return false;
  }

  // Require most of the candidate overlay to sit over the image, while still
  // allowing the image to be slightly smaller than its containing layer.
  return intersectionArea / overlayArea >= 0.5 && intersectionArea / imageArea >= 0.25;
}


function removeBootstrap(): void {
  document.getElementById(BOOTSTRAP_ID)?.remove();
  document.documentElement.dataset.nightfallBootstrap = 'off';
}

function isLargeText(style: StyleSnapshot): boolean {
  const size = Number.parseFloat(style.fontSize);
  const weight = Number.parseInt(style.fontWeight, 10) || 400;
  return size >= 24 || (size >= 18.66 && weight >= 700);
}

function isExtensionElement(element: Element): boolean {
  return element.id.startsWith('nightfall-');
}

function waitForBody(): Promise<void> {
  if (document.body) return Promise.resolve();
  return new Promise((resolve) => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
  });
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    requestAnimationFrame(finish);
    window.setTimeout(finish, 50);
  });
}

export class NightfallEngine {
  private settings!: NightfallSettings;
  private mode: NightfallSettings['mode'] = 'original';
  private readonly hostname = location.hostname;
  private startedAt = performance.now();
  private queueIndex = 0;
  private readonly refreshStyles = () => {
    if (this.adaptive) {
      this.syncStylesheets();
      this.enqueue(document.documentElement);
    }
  };
  private resizeTimer?: number;
  private readonly onResize = () => {
    if (!this.adaptive) return;
    if (this.resizeTimer !== undefined) window.clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = undefined;
      this.syncStylesheets();
    }, RESIZE_DEBOUNCE_MS);
  };
  private observer?: MutationObserver;
  private headObserver?: MutationObserver;
  private urgentQueue: Element[] = [];
  private urgentIndex = 0;
  private queue: Element[] = [];
  private queued = new WeakSet<Element>();
  private queuedDeep = new WeakMap<Element, boolean>();
  private scheduled = false;
  private adaptive = false;
  private palette!: ThemePalette;
  private pageBackgroundRgb!: Rgb;
  private generation = 0;
  private colorCache = new Map<string, string>();
  private dynamicStyleMap = new Map<string, string>();
  private sheetSourceCache = new Map<string, string>();
  private sheetNodeIds = new WeakMap<Node, string>();
  private nextSheetNodeId = 0;
  private pendingSheetUrls = new Set<string>();
  private shadowRoots = new Set<ShadowRoot>();
  private readonly onDocumentReady = () => {
    if (document.documentElement.dataset.nightfall === 'active') {
      this.syncStylesheets();
    }
  };
  private currentPath = pagePath(location.href);
  private status: PerformanceStatus = {
    mode: 'original',
    active: false,
    nativeDark: false,
    path: 'off',
    startupMs: 0,
    processedNodes: 0,
  };

  async start(settings?: NightfallSettings): Promise<void> {
    const generation = ++this.generation;
    this.startedAt = performance.now();
    const nextSettings = settings ?? (await loadSettings());
    if (generation !== this.generation) return;
    this.settings = nextSettings;
    await waitForBody();
    if (generation !== this.generation) return;
    const site = getSiteSettings(this.settings, this.hostname);
    this.mode = site.mode;
    const shouldRun = site.enabled;
    const switchingPalette =
      shouldRun && site.mode !== 'original' && document.documentElement.dataset.nightfall === 'active';
    // Keep adapted surfaces painted during dark-to-dark switches. The next
    // batch reads through our stylesheet, so it never reuses transformed colors.
    this.teardown(false, switchingPalette);
    this.currentPath = pagePath(location.href);
    const nativeDark = switchingPalette
      ? this.status.nativeDark
      : detectNativeDark();

    if (!site.enabled) {
      removeBootstrap();
      this.status = {
        ...this.emptyStatus('off'),
        nativeDark,
      };
      return;
    }

    if (this.mode === 'original') {
      removeBootstrap();
      this.status = {
        ...this.emptyStatus(nativeDark ? 'native' : 'off'),
        nativeDark,
        startupMs: performance.now() - this.startedAt,
      };
      return;
    }

    removeBootstrap();
    this.palette = getThemePreset(this.mode, site.aiTheme);
    this.pageBackgroundRgb = parseHex(this.palette.pageBackground);
    this.installStyles();
    document.documentElement.dataset.nightfall = 'active';
    document.documentElement.dataset.nightfallTheme = this.palette.id;
    // Rewrite same-origin stylesheets immediately and fetch cross-origin CDN
    // stylesheets in parallel so the entire page turns dark in one paint.
    this.syncStylesheets();
    this.markStoredRepairs(document.documentElement);
    this.status = {
      ...this.emptyStatus('fast'),
      active: true,
      nativeDark,
      startupMs: performance.now() - this.startedAt,
    };
    this.observe();

    await nextFrame();
    if (generation !== this.generation) return;
    this.enableAdaptive(document.documentElement);
  }

  stop(removeBootstrapLayer = true): void {
    ++this.generation;
    this.teardown(removeBootstrapLayer);
    this.status = this.emptyStatus('off');
  }

  private teardown(removeBootstrapLayer = true, keepAdaptations = false): void {
    document.removeEventListener('load', this.onStylesheetLoad, true);
    document.removeEventListener('DOMContentLoaded', this.onDocumentReady);
    window.removeEventListener('load', this.onDocumentReady);
    window.removeEventListener('resize', this.onResize);
    if (this.resizeTimer !== undefined) {
      window.clearTimeout(this.resizeTimer);
      this.resizeTimer = undefined;
    }
    this.observer?.disconnect();
    this.observer = undefined;
    this.headObserver?.disconnect();
    this.headObserver = undefined;
    this.urgentQueue = [];
    this.urgentIndex = 0;
    this.queue = [];
    this.queueIndex = 0;
    this.queued = new WeakSet<Element>();
    this.queuedDeep = new WeakMap<Element, boolean>();
    this.scheduled = false;
    this.adaptive = false;
    this.colorCache.clear();
    this.dynamicStyleMap.clear();
    this.sheetSourceCache.clear();
    this.pendingSheetUrls.clear();
    clearComputedColorCache();
    document.documentElement.removeAttribute('data-nightfall');
    document.documentElement.removeAttribute('data-nightfall-theme');
    document.documentElement.removeAttribute('data-nightfall-transition');
    document.getElementById(DYNAMIC_STYLE_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();
    document.querySelectorAll<HTMLElement>(`.nightfall-adapted, .${IMAGE_BACKED_TEXT_CLASS}, .${IMAGE_OVERLAY_CLASS}, .${ACCENT_BACKGROUND_CLASS}`).forEach((element) => {
      if (!keepAdaptations) this.clearAdaptation(element);
    });
    document.querySelectorAll<HTMLElement>('[data-nightfall-repair]').forEach((element) => {
      element.removeAttribute('data-nightfall-repair');
    });
    for (const shadowRoot of this.shadowRoots) {
      shadowRoot.getElementById(SHADOW_STYLE_ID)?.remove();
      if (!keepAdaptations) {
        shadowRoot.querySelectorAll<HTMLElement>(`.nightfall-adapted, .${IMAGE_BACKED_TEXT_CLASS}, .${IMAGE_OVERLAY_CLASS}, .${ACCENT_BACKGROUND_CLASS}`).forEach((element) => {
          this.clearAdaptation(element);
        });
      }
    }
    this.shadowRoots.clear();
    if (removeBootstrapLayer) removeBootstrap();
  }

  getStatus(): PerformanceStatus {
    return { ...this.status };
  }

  async collectOriginalPageStyleSnapshot(): Promise<PageStyleSnapshot> {
    // Sample synchronously: restoring styles before yielding prevents an AI
    // snapshot from flashing the original page or restarting a disposed engine.
    this.observer?.disconnect();
    try {
      return this.withOriginalStyles(collectPageStyleSnapshot);
    } finally {
      this.observeDocument();
    }
  }

  private withOriginalStyles<T>(read: () => T): T {
    const root = document.documentElement;
    const active = root.getAttribute('data-nightfall');
    const sheet = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
    const dynamicSheet = document.getElementById(DYNAMIC_STYLE_ID) as HTMLStyleElement | null;
    const disabled = sheet?.disabled ?? false;
    const dynamicDisabled = dynamicSheet?.disabled ?? false;
    if (sheet) sheet.disabled = true;
    if (dynamicSheet) dynamicSheet.disabled = true;
    root.removeAttribute('data-nightfall');
    try {
      return read();
    } finally {
      if (sheet) sheet.disabled = disabled;
      if (dynamicSheet) dynamicSheet.disabled = dynamicDisabled;
      if (active !== null) root.setAttribute('data-nightfall', active);
    }
  }

  syncNavigation(): void {
    const nextPath = pagePath(location.href);
    if (nextPath === this.currentPath) return;
    this.currentPath = nextPath;
    if (document.documentElement.dataset.nightfall !== 'active') return;

    const affectedElements = new Set(
      document.querySelectorAll<HTMLElement>('[data-nightfall-repair="true"]'),
    );
    affectedElements.forEach((element) => {
      element.removeAttribute('data-nightfall-repair');
    });
    this.markStoredRepairs(document.documentElement);
    document.querySelectorAll<HTMLElement>('[data-nightfall-repair="true"]').forEach((element) => {
      affectedElements.add(element);
    });
    affectedElements.forEach((element) => this.enqueue(element));
  }

  private installStyles(): void {
    const dynamicStyle = document.getElementById(DYNAMIC_STYLE_ID) ?? document.createElement('style');
    dynamicStyle.id = DYNAMIC_STYLE_ID;
    if (!dynamicStyle.isConnected) document.documentElement.append(dynamicStyle);

    const style = document.getElementById(STYLE_ID) ?? document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = createBaseCss(this.palette);
    if (!style.isConnected) document.documentElement.append(style);
  }

  private getSheetKey(sheet: CSSStyleSheet): string {
    if (sheet.href) return `href:${sheet.href}`;
    const owner = sheet.ownerNode;
    if (owner) {
      let id = this.sheetNodeIds.get(owner);
      if (!id) {
        id = `node:${++this.nextSheetNodeId}`;
        this.sheetNodeIds.set(owner, id);
      }
      return id;
    }
    return `inline:${++this.nextSheetNodeId}`;
  }

  private flushDynamicStyles(): void {
    const dynamicStyle = document.getElementById(DYNAMIC_STYLE_ID);
    const baseStyle = document.getElementById(STYLE_ID);
    if (!dynamicStyle) return;
    const combined = [...this.dynamicStyleMap.values()].filter(Boolean).join('\n');
    if (dynamicStyle.textContent !== combined) {
      dynamicStyle.textContent = combined;
    }
    // Keep Nightfall's sheets at the end of <html> so late-injected site styles
    // don't win by source order.
    if (baseStyle && document.documentElement.lastElementChild !== baseStyle) {
      document.documentElement.append(dynamicStyle, baseStyle);
    }
  }

  private fetchCrossOriginSheet(key: string, href: string, generation: number, palette: ThemePalette): void {
    if (!href || !/^https?:\/\//i.test(href)) return;
    if (this.dynamicStyleMap.has(key) || this.pendingSheetUrls.has(href)) return;
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;

    this.pendingSheetUrls.add(href);
    try {
      void chrome.runtime
        .sendMessage({ type: 'FETCH_STYLESHEET', url: href } satisfies BackgroundMessage)
        .then((response: BackgroundResponse | undefined) => {
          this.pendingSheetUrls.delete(href);
          if (generation !== this.generation || !response?.ok || !response.css) return;
          const rewritten = rewriteCssText(response.css, palette);
          if (this.dynamicStyleMap.get(key) !== rewritten) {
            this.dynamicStyleMap.set(key, rewritten);
            this.flushDynamicStyles();
          }
          for (const importUrl of extractImportUrls(response.css, href)) {
            this.fetchCrossOriginSheet(`href:${importUrl}`, importUrl, generation, palette);
          }
        })
        .catch(() => {
          this.pendingSheetUrls.delete(href);
        });
    } catch {
      this.pendingSheetUrls.delete(href);
    }
  }

  private syncSameOriginSheet(
    key: string,
    sheet: CSSStyleSheet,
    generation: number,
    palette: ThemePalette,
  ): boolean {
    const sameOriginCss = readSameOriginSheetCss(sheet);
    if (sameOriginCss === null) return false;

    let updated = false;
    if (this.sheetSourceCache.get(key) !== sameOriginCss) {
      this.sheetSourceCache.set(key, sameOriginCss);
      const rewritten = rewriteCssText(sameOriginCss, palette);
      if (this.dynamicStyleMap.get(key) !== rewritten) {
        this.dynamicStyleMap.set(key, rewritten);
        updated = true;
      }
      // Follow @import rules inside same-origin stylesheets.
      for (const importUrl of extractImportUrls(sameOriginCss, sheet.href ?? location.href)) {
        this.fetchCrossOriginSheet(`href:${importUrl}`, importUrl, generation, palette);
      }
    }
    return updated;
  }

  private syncStylesheets(): void {
    if (!this.palette || typeof document.styleSheets === 'undefined') return;
    const generation = this.generation;
    const palette = this.palette;
    let updated = false;

    for (const sheet of Array.from(document.styleSheets)) {
      const owner = sheet.ownerNode;
      if (owner instanceof Element && isExtensionElement(owner)) continue;
      if (sheet.disabled) continue;

      const key = this.getSheetKey(sheet);
      const sameOriginCss = readSameOriginSheetCss(sheet);
      if (sameOriginCss !== null) {
        if (this.sheetSourceCache.get(key) !== sameOriginCss) {
          this.sheetSourceCache.set(key, sameOriginCss);
          const rewritten = rewriteCssText(sameOriginCss, palette);
          if (this.dynamicStyleMap.get(key) !== rewritten) {
            this.dynamicStyleMap.set(key, rewritten);
            updated = true;
          }
          for (const importUrl of extractImportUrls(sameOriginCss, sheet.href ?? location.href)) {
            this.fetchCrossOriginSheet(`href:${importUrl}`, importUrl, generation, palette);
          }
        }
        continue;
      }

      if (sheet.href) {
        this.fetchCrossOriginSheet(key, sheet.href, generation, palette);
      }
    }

    // Also kick off background fetches for <link rel="stylesheet"> elements that
    // are still downloading and not yet exposed in document.styleSheets.
    document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]').forEach((link) => {
      if (link.disabled || isExtensionElement(link)) return;
      const href = link.href;
      if (!href || href.startsWith(location.origin)) return;
      this.fetchCrossOriginSheet(`href:${href}`, href, generation, palette);
    });

    // Also rewrite any constructable document.adoptedStyleSheets (e.g. CSS-in-JS / web components).
    if (Array.isArray(document.adoptedStyleSheets)) {
      document.adoptedStyleSheets.forEach((sheet, index) => {
        if (sheet.disabled) return;
        if (this.syncSameOriginSheet(`adopted:${index}`, sheet, generation, palette)) {
          updated = true;
        }
      });
    }

    if (updated) {
      this.flushDynamicStyles();
    } else {
      // Ensure Nightfall's sheets remain last in <html> even if a site injected a <style> directly into <html>.
      const dynamicStyle = document.getElementById(DYNAMIC_STYLE_ID);
      const baseStyle = document.getElementById(STYLE_ID);
      if (dynamicStyle && baseStyle && document.documentElement.lastElementChild !== baseStyle) {
        document.documentElement.append(dynamicStyle, baseStyle);
      }
    }
  }

  private attachShadowRoot(shadowRoot: ShadowRoot): void {
    if (this.shadowRoots.has(shadowRoot) || !this.palette) return;
    this.shadowRoots.add(shadowRoot);

    const style = shadowRoot.getElementById(SHADOW_STYLE_ID) ?? document.createElement('style');
    style.id = SHADOW_STYLE_ID;
    const parts: string[] = [
      `:host { color-scheme: dark !important; }`,
      `.nightfall-adapted-background { background-color: var(--nightfall-element-bg) !important; }`,
      `.nightfall-adapted-border { border-color: var(--nightfall-element-border) !important; }`,
      `.nightfall-adapted-foreground:not(.nightfall-image-backed-text) { color: var(--nightfall-element-fg) !important; -webkit-text-fill-color: var(--nightfall-element-fg) !important; }`,
      `.nightfall-image-backed-text { color: var(--nightfall-original-fg) !important; -webkit-text-fill-color: var(--nightfall-original-fg) !important; }`,
      `.nightfall-image-overlay { background-color: transparent !important; }`,
    ];
    for (const sheet of Array.from(shadowRoot.styleSheets ?? [])) {
      const owner = sheet.ownerNode;
      if (owner instanceof Element && isExtensionElement(owner)) continue;
      const css = readSameOriginSheetCss(sheet);
      if (css) {
        const rewritten = rewriteCssText(css, this.palette).replace(/html\[data-nightfall="active"\]\s*/g, '');
        if (rewritten) parts.push(rewritten);
      }
    }
    if (Array.isArray(shadowRoot.adoptedStyleSheets)) {
      for (const sheet of shadowRoot.adoptedStyleSheets) {
        const css = readSameOriginSheetCss(sheet);
        if (css) {
          const rewritten = rewriteCssText(css, this.palette).replace(/html\[data-nightfall="active"\]\s*/g, '');
          if (rewritten) parts.push(rewritten);
        }
      }
    }
    style.textContent = parts.join('\n');
    if (!style.isConnected) shadowRoot.append(style);
    this.observer?.observe(shadowRoot, NIGHTFALL_OBSERVER_OPTIONS);
    for (const child of shadowRoot.children) {
      if (!isSkippableElement(child)) this.enqueue(child, true, true, true);
    }
  }

  private emptyStatus(path: PerformanceStatus['path']): PerformanceStatus {
    return {
      mode: this.mode,
      active: false,
      nativeDark: false,
      path,
      startupMs: 0,
      processedNodes: 0,
    };
  }

  private readonly onStylesheetLoad = (event: Event) => {
    if (event.target instanceof HTMLLinkElement && event.target.rel === 'stylesheet') {
      this.syncStylesheets();
    }
  };

  private observe(): void {
    this.observer = new MutationObserver((mutations) => {
      this.syncNavigation();
      let sheetsChanged = false;
      for (const mutation of mutations) {
        const target = mutation.target;
        if (target instanceof Element && isExtensionElement(target)) continue;
        if (target instanceof HTMLStyleElement || target instanceof HTMLLinkElement) {
          sheetsChanged = true;
          continue;
        }
        if (mutation.type === 'attributes' && target instanceof Element) {
          if (!this.adaptive || isSkippableElement(target)) continue;
          const isRoot = target === document.documentElement || target === document.body;
          if (mutation.attributeName === 'style') {
            // Inline style mutations only affect the element itself (plus inherited color).
            const colorSet = target instanceof HTMLElement && Boolean(target.style.color);
            this.enqueue(target, true, !isRoot, colorSet);
          } else {
            // Keep root-level class toggles in the background queue so they never
            // starve newly inserted interactive widgets or dropdowns.
            this.enqueue(target, !isRoot, !isRoot, true);
          }
          continue;
        }
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element) || isExtensionElement(node)) continue;
          this.markStoredRepairs(node);
          if (node instanceof HTMLStyleElement || (node instanceof HTMLLinkElement && (node.rel === 'stylesheet' || node.as === 'style'))) {
            sheetsChanged = true;
          } else {
            if (node.childElementCount > 0 && node.querySelector('style, link[rel="stylesheet"]')) {
              sheetsChanged = true;
            }
            if (this.adaptive && !isSkippableElement(node)) {
              this.enqueue(node, true, true, true);
            }
          }
        }
      }
      if (sheetsChanged) this.syncStylesheets();
    });
    this.headObserver = new MutationObserver(() => {
      this.syncStylesheets();
    });
    this.observeDocument();
    if (document.head) {
      this.headObserver.observe(document.head, HEAD_OBSERVER_OPTIONS);
    }
    document.addEventListener('load', this.onStylesheetLoad, true);
    document.addEventListener('DOMContentLoaded', this.onDocumentReady);
    window.addEventListener('load', this.onDocumentReady);
    window.addEventListener('resize', this.onResize, { passive: true });
  }

  private observeDocument(): void {
    this.observer?.observe(document.documentElement, NIGHTFALL_OBSERVER_OPTIONS);
    for (const shadowRoot of this.shadowRoots) {
      this.observer?.observe(shadowRoot, NIGHTFALL_OBSERVER_OPTIONS);
    }
  }

  private enableAdaptive(root: Element): void {
    this.adaptive = true;
    this.status.path = 'adaptive';
    this.enqueue(root, true, false, true);
  }

  private enqueue(element: Element, immediate = false, urgent = false, deep = true): void {
    if (isSkippableElement(element)) return;
    if (this.queued.has(element)) {
      if (deep) this.queuedDeep.set(element, true);
      return;
    }
    this.queued.add(element);
    this.queuedDeep.set(element, deep);
    if (urgent) this.urgentQueue.push(element);
    else this.queue.push(element);
    if (this.adaptive) this.scheduleBatch(immediate);
  }

  private scheduleBatch(immediate = false): void {
    if (this.scheduled) return;
    this.scheduled = true;
    const generation = this.generation;
    let ran = false;
    const run = () => {
      if (ran) return;
      ran = true;
      if (generation !== this.generation) return;
      this.scheduled = false;
      if (!this.adaptive) return;
      this.processBatch();
    };
    if (immediate) {
      queueMicrotask(run);
    } else {
      requestAnimationFrame(run);
      window.setTimeout(run, 32);
    }
  }

  private processBatch(): void {
    const observer = this.observer;
    const styleCache: StyleCache = new WeakMap();
    const imageCache: ImageCache = new WeakMap();
    const imageStyleCache: ImageStyleCache = new WeakMap();
    const imageRectCache: ImageRectCache = new WeakMap();
    const effectiveBgCache: EffectiveBgCache = new WeakMap();
    const overBgImageCache: OverBgImageCache = new WeakMap();
    const batch: HTMLElement[] = [];

    observer?.disconnect();
    try {
      // Phase 1: Dequeue a bounded batch (urgent dynamic content first) and expand children.
      while (batch.length < MAX_BATCH_SIZE) {
        let element: Element | undefined;
        let fromUrgent = false;
        if (this.urgentIndex < this.urgentQueue.length) {
          element = this.urgentQueue[this.urgentIndex++]!;
          fromUrgent = true;
        } else if (this.queueIndex < this.queue.length) {
          element = this.queue[this.queueIndex++]!;
        } else {
          break;
        }
        const deep = this.queuedDeep.get(element) ?? true;
        this.queued.delete(element);
        this.queuedDeep.delete(element);
        if (!element.isConnected || isSkippableElement(element)) continue;

        if (element.shadowRoot) {
          this.attachShadowRoot(element.shadowRoot);
        }

        if (deep) {
          for (const child of element.children) {
            if (!isSkippableElement(child)) {
              if (!this.queued.has(child)) {
                this.queued.add(child);
                this.queuedDeep.set(child, true);
                if (fromUrgent) this.urgentQueue.push(child);
                else this.queue.push(child);
              } else {
                this.queuedDeep.set(child, true);
              }
            }
          }
        }

        if (element instanceof HTMLElement) {
          batch.push(element);
        }
      }

      if (batch.length > 0) {
        // Phase 2: Temporarily strip Nightfall's per-element adaptation classes
        // ONLY on already-adapted elements in this batch. This lets getComputedStyle()
        // read the true underlying style (including #nightfall-dynamic-styles) without
        // toggling data-nightfall on <html> or self-undoing previous adaptations.
        for (const element of batch) {
          if (hasNightfallAdaptation(element)) {
            element.classList.remove(...NIGHTFALL_CLASSES);
          }
        }

        // Phase 3: Pure read & compute phase (zero DOM writes -> zero layout thrashing).
        const writes: PlannedWrite[] = [];
        for (const element of batch) {
          let current: HTMLElement | null = element;
          while (current && !styleCache.has(current)) {
            this.readStyle(current, styleCache);
            current = current.parentElement;
          }
          writes.push(
            this.computeElementPlan(
              element,
              styleCache,
              imageCache,
              imageStyleCache,
              imageRectCache,
              effectiveBgCache,
              overBgImageCache,
            ),
          );
        }

        // Phase 4: Pure write phase (zero DOM reads).
        for (const plan of writes) {
          this.applyPlan(plan);
        }
      }
    } finally {
      if (observer && this.observer === observer) this.observeDocument();
    }

    this.status.processedNodes += batch.length;
    if (this.urgentIndex >= this.urgentQueue.length) {
      this.urgentQueue = [];
      this.urgentIndex = 0;
    }
    if (this.queueIndex >= this.queue.length) {
      this.queue = [];
      this.queueIndex = 0;
    }
    if (this.urgentIndex < this.urgentQueue.length || this.queueIndex < this.queue.length) {
      this.scheduleBatch();
    }
  }

  private computeElementPlan(
    element: HTMLElement,
    styleCache: StyleCache,
    imageCache: ImageCache,
    imageStyleCache: ImageStyleCache,
    imageRectCache: ImageRectCache,
    effectiveBgCache: EffectiveBgCache,
    overBgImageCache: OverBgImageCache,
  ): PlannedWrite {
    const style = this.readStyle(element, styleCache);
    // Hidden menus and tooltips also need colors before CSS-only hover reveals.

    const background = style.bgRgb;
    const forced = element.getAttribute('data-nightfall-repair') === 'true';
    const interactive = this.isInteractive(element);
    const imageOverlay = !forced && !interactive && this.isImageOverlay(
      element,
      style,
      background,
      styleCache,
      imageCache,
      imageStyleCache,
      imageRectCache,
    );
    const preserveForeground = imageOverlay || this.isOverBackgroundImage(
      element,
      style,
      background,
      styleCache,
      overBgImageCache,
    );
    overBgImageCache.set(element, preserveForeground);

    const foreground = style.fgRgb;
    const border = style.borderRgb;
    const hasUrlImage = hasUrlBackgroundImage(style.backgroundImage);
    let transformedBackground: Rgb | null = null;
    const level = this.classifySurface(element, style, background, interactive);
    // Only run isBadgeLike (which may call getBoundingClientRect) when the color
    // actually has accent chroma and the element is not already interactive.
    const preserveAccentBackground = hasAccentChroma(background) && (
      interactive || this.isBadgeLike(element, style)
    );

    let nextBg: string | null = null;
    if (forced) {
      const forcedBackground = this.surfaceColor(level);
      nextBg = forcedBackground;
      transformedBackground = parseHex(forcedBackground);
    } else if (preserveAccentBackground) {
      // Keep authored accent fills (including their hover/active states) under
      // site control. Retain the color locally so foreground contrast is still
      // checked against the actual accent rather than an ancestor surface.
      transformedBackground = background;
    } else if (!imageOverlay && background && background.a > 0 && !hasUrlImage) {
      if (luminance(background) <= 0.06) {
        // Already dark (authored or rewritten by #nightfall-dynamic-styles):
        // leave CSS in control so :hover/:focus/:active transitions stay native.
        transformedBackground = background;
      } else {
        const key = `bg:${this.palette.id}:${level}:${style.backgroundColor}`;
        const value = this.cachedColor(key, () => {
          transformedBackground = transformBackground(
            background,
            this.palette,
            level,
          );
          return toCss(transformedBackground);
        });
        transformedBackground ??= parseRgb(value);
        nextBg = value;
      }
    }

    const parentBackground = this.findEffectiveBackground(
      element.parentElement,
      styleCache,
      effectiveBgCache,
    );
    const effectiveBackground = transformedBackground
      ? composite(transformedBackground, parentBackground)
      : parentBackground;
    effectiveBgCache.set(element, effectiveBackground);

    let nextFg: string | null = null;
    if (forced) {
      nextFg = this.palette.textPrimary;
    } else if (!preserveForeground && foreground) {
      const minimum = isLargeText(style) ? 3 : 4.5;
      if (contrastRatio(foreground, effectiveBackground) < minimum) {
        const role = this.classifyText(element, style, foreground);
        const key = `fg:${this.palette.id}:${role}:${style.color}:${toCss(effectiveBackground)}:${minimum}`;
        nextFg = this.cachedColor(key, () =>
          toCss(
            transformForeground(
              foreground,
              effectiveBackground,
              minimum,
              this.palette,
              role,
            ),
          ),
        );
      }
    }

    let nextBorder: string | null = null;
    if (forced) {
      nextBorder = this.palette.border;
    } else if (!preserveAccentBackground && border && border.a > 0.2 && luminance(border) > 0.18) {
      const visibleBoundary = interactive || level === 'elevated' || level === 'overlay';
      nextBorder = visibleBoundary ? this.palette.border : this.palette.borderSubtle;
    }

    return {
      element,
      nextBg,
      nextFg,
      nextBorder,
      originalFg: preserveForeground ? style.color : null,
      imageOverlay,
      preserveForeground,
      preserveAccentBackground,
    };
  }

  private applyPlan(plan: PlannedWrite): void {
    const { element, nextBg, nextFg, nextBorder, originalFg, imageOverlay, preserveForeground, preserveAccentBackground } = plan;
    // Apply only the CSS custom properties and classes that actually changed.
    setOrRemoveVar(element, '--nightfall-element-bg', nextBg);
    setOrRemoveVar(element, '--nightfall-element-fg', nextFg);
    setOrRemoveVar(element, '--nightfall-original-fg', originalFg);
    setOrRemoveVar(element, '--nightfall-element-border', nextBorder);

    const hasAdaptedBackground = nextBg !== null;
    const hasAdaptedForeground = nextFg !== null;
    const hasAdaptedBorder = nextBorder !== null;
    const hasAdaptation = hasAdaptedBackground || hasAdaptedForeground || hasAdaptedBorder;

    element.classList.toggle(IMAGE_OVERLAY_CLASS, imageOverlay);
    element.classList.toggle(IMAGE_BACKED_TEXT_CLASS, preserveForeground);
    element.classList.toggle(ACCENT_BACKGROUND_CLASS, preserveAccentBackground);
    element.classList.toggle(ADAPTED_BACKGROUND_CLASS, hasAdaptedBackground);
    element.classList.toggle(ADAPTED_FOREGROUND_CLASS, hasAdaptedForeground);
    element.classList.toggle(ADAPTED_BORDER_CLASS, hasAdaptedBorder);
    element.classList.toggle('nightfall-adapted', hasAdaptation);
  }

  private cachedColor(key: string, create: () => string): string {
    const cached = this.colorCache.get(key);
    if (cached) return cached;
    const value = create();
    if (this.colorCache.size >= 4096) this.colorCache.clear();
    this.colorCache.set(key, value);
    return value;
  }

  private surfaceColor(level: SurfaceLevel): string {
    if (level === 'page') return this.palette.pageBackground;
    if (level === 'elevated' || level === 'overlay') return this.palette.elevatedSurface;
    if (level === 'interactive') return this.palette.controlBackground;
    return this.palette.surface;
  }

  private markStoredRepairs(root: Element): void {
    if (!this.settings) return;
    const repairs = repairsForPath(
      getSiteSettings(this.settings, this.hostname).repairs,
      this.currentPath,
    );
    for (const repair of repairs) {
      try {
        if (root.matches(repair.selector)) root.setAttribute('data-nightfall-repair', 'true');
        root.querySelectorAll(repair.selector).forEach((element) => {
          element.setAttribute('data-nightfall-repair', 'true');
        });
      } catch {
        // Ignore selectors that became invalid after a browser update or migration.
      }
    }
  }

  private readStyle(element: HTMLElement, styleCache: StyleCache): StyleSnapshot {
    const cached = styleCache.get(element);
    if (cached) return cached;

    const style = getComputedStyle(element);
    // Prefer authored inline style colors when present so inline mutations are
    // read accurately without toggling data-nightfall off.
    const inlineBg = element.style.backgroundColor ? parseComputedColor(element.style.backgroundColor) : null;
    const inlineFg = element.style.color ? parseComputedColor(element.style.color) : null;
    const inlineBorder = element.style.borderTopColor ? parseComputedColor(element.style.borderTopColor) : null;
    const bgRgb = inlineBg ?? parseComputedColor(style.backgroundColor);
    const fgRgb = inlineFg ?? parseComputedColor(style.color);
    const borderRgb = inlineBorder ?? parseComputedColor(style.borderTopColor);
    const snapshot: StyleSnapshot = {
      display: style.display,
      visibility: style.visibility,
      backgroundColor: bgRgb ? toCss(bgRgb) : style.backgroundColor,
      bgRgb,
      color: fgRgb ? toCss(fgRgb) : style.color,
      fgRgb,
      borderTopColor: borderRgb ? toCss(borderRgb) : style.borderTopColor,
      borderRgb,
      backgroundImage: style.backgroundImage,
      boxShadow: style.boxShadow,
      position: style.position,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      borderRadius: style.borderRadius,
      filter: style.filter,
      opacity: style.opacity,
    };
    styleCache.set(element, snapshot);
    return snapshot;
  }

  private findEffectiveBackground(
    element: HTMLElement | null,
    styleCache: StyleCache,
    effectiveBgCache: EffectiveBgCache,
  ): Rgb {
    if (!element) return this.pageBackgroundRgb;
    const cached = effectiveBgCache.get(element);
    if (cached) return cached;

    const layers: Rgb[] = [];
    let base = this.pageBackgroundRgb;
    let current: HTMLElement | null = element;
    while (current) {
      const ancestorCached = effectiveBgCache.get(current);
      if (ancestorCached) {
        base = ancestorCached;
        break;
      }
      if (!current.classList.contains(IMAGE_OVERLAY_CLASS)) {
        const style = this.readStyle(current, styleCache);
        const original = style.bgRgb;
        const adapted = current.classList.contains(ADAPTED_BACKGROUND_CLASS)
          ? parseRgb(current.style.getPropertyValue('--nightfall-element-bg'))
          : null;
        if (adapted || (original && original.a > 0)) {
          const preserved = current.classList.contains(ACCENT_BACKGROUND_CLASS) || hasUrlBackgroundImage(style.backgroundImage);
          const color = adapted ?? (preserved ? original! : transformBackground(
            original!, this.palette, this.classifySurface(current, style, original),
          ));
          layers.push(color);
          if (color.a >= 1) break;
        }
      }
      current = current.parentElement;
    }
    const result = layers.reverse().reduce((background, layer) => composite(layer, background), base);
    effectiveBgCache.set(element, result);
    return result;
  }

  private isOverBackgroundImage(
    element: HTMLElement,
    style: StyleSnapshot,
    background: Rgb | null,
    styleCache: StyleCache,
    overBgImageCache: OverBgImageCache,
  ): boolean {
    const cached = overBgImageCache.get(element);
    if (cached !== undefined) return cached;

    let result = false;
    if (
      element.classList.contains(IMAGE_OVERLAY_CLASS) ||
      element.closest(`.${IMAGE_OVERLAY_CLASS}`) !== null ||
      hasUrlBackgroundImage(style.backgroundImage)
    ) {
      result = true;
    } else if (background && background.a > 0.65) {
      result = false;
    } else if (element.parentElement) {
      const parentStyle = this.readStyle(element.parentElement, styleCache);
      result = this.isOverBackgroundImage(
        element.parentElement,
        parentStyle,
        parentStyle.bgRgb,
        styleCache,
        overBgImageCache,
      );
    }
    overBgImageCache.set(element, result);
    return result;
  }

  private isImageOverlay(
    element: HTMLElement,
    style: StyleSnapshot,
    background: Rgb | null,
    styleCache: StyleCache,
    imageCache: ImageCache,
    imageStyleCache: ImageStyleCache,
    imageRectCache: ImageRectCache,
  ): boolean {
    if (
      element.localName !== 'div' ||
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      !background ||
      background.a <= 0.65 ||
      style.backgroundImage !== 'none' ||
      style.opacity !== '1' ||
      this.isInteractive(element) ||
      element.matches('dialog, [role="dialog"], [role="menu"], [role="listbox"], [popover]') ||
      style.boxShadow !== 'none'
    ) {
      return false;
    }

    const isPositionedOverlay = style.position === 'absolute' || style.position === 'fixed';
    const painterContainer = isPositionedOverlay
      ? null
      : element.closest(IMAGE_OVERLAY_CONTAINER_SELECTOR);
    if (!isPositionedOverlay && !painterContainer) {
      return false;
    }

    const container = painterContainer ?? this.findImageOverlayContainer(element, styleCache);
    if (!container) return false;
    let images = imageCache.get(container);
    if (!images) {
      images = Array.from(container.querySelectorAll<HTMLImageElement>('img'));
      imageCache.set(container, images);
    }
    if (images.length === 0) return false;

    const overlayRect = element.getBoundingClientRect();
    if (overlayRect.width === 0 || overlayRect.height === 0) return false;

    for (const image of images) {
      if (element.contains(image)) continue;

      let imageStyle = imageStyleCache.get(image);
      if (!imageStyle) {
        imageStyle = getComputedStyle(image);
        imageStyleCache.set(image, imageStyle);
      }
      if (
        imageStyle.display === 'none' ||
        imageStyle.visibility === 'hidden' ||
        Number.parseFloat(imageStyle.opacity) === 0
      ) {
        continue;
      }

      let imageRect = imageRectCache.get(image);
      if (!imageRect) {
        imageRect = image.getBoundingClientRect();
        imageRectCache.set(image, imageRect);
      }
      if (!hasSignificantImageOverlayOverlap(overlayRect, imageRect)) continue;
      if (this.isPaintedAboveImage(element, image, overlayRect, imageRect)) {
        return true;
      }
    }
    return false;
  }

  private findImageOverlayContainer(
    element: HTMLElement,
    styleCache: StyleCache,
  ): Element | null {
    const painterContainer = element.closest(IMAGE_OVERLAY_CONTAINER_SELECTOR);
    if (painterContainer) return painterContainer;

    let current = element.parentElement;
    while (current && current !== document.body) {
      const style = this.readStyle(current, styleCache);
      if (style.position !== 'static') return current;
      current = current.parentElement;
    }
    return element.parentElement;
  }

  private isPaintedAboveImage(
    element: HTMLElement,
    image: HTMLImageElement,
    overlayRect: RectLike,
    imageRect: RectLike,
  ): boolean {
    if (typeof document.elementsFromPoint !== 'function') return false;

    const left = Math.max(overlayRect.left, imageRect.left);
    const top = Math.max(overlayRect.top, imageRect.top);
    const right = Math.min(overlayRect.right, imageRect.right);
    const bottom = Math.min(overlayRect.bottom, imageRect.bottom);
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) return false;

    const points: Array<[number, number]> = [
      [left + width * 0.5, top + height * 0.5],
      [left + width * 0.25, top + height * 0.25],
      [left + width * 0.75, top + height * 0.25],
      [left + width * 0.25, top + height * 0.75],
      [left + width * 0.75, top + height * 0.75],
    ];
    for (const [x, y] of points) {
      const stack = document.elementsFromPoint(x, y);
      const overlayIndex = stack.findIndex((candidate) =>
        candidate === element || element.contains(candidate),
      );
      const imageIndex = stack.indexOf(image);
      if (overlayIndex >= 0 && imageIndex > overlayIndex) return true;
    }

    return false;
  }

  private clearAdaptation(element: HTMLElement): void {
    element.classList.remove(...NIGHTFALL_CLASSES);
    setOrRemoveVar(element, '--nightfall-element-bg', null);
    setOrRemoveVar(element, '--nightfall-element-fg', null);
    setOrRemoveVar(element, '--nightfall-original-fg', null);
    setOrRemoveVar(element, '--nightfall-element-border', null);
  }

  private isInteractive(element: HTMLElement): boolean {
    return element.matches(
      'button, input, textarea, select, option, summary, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="treeitem"], [contenteditable="true"]',
    );
  }

  private isBadgeLike(
    element: HTMLElement,
    style: StyleSnapshot,
  ): boolean {
    if (
      element.matches('mark, output, [role="status"]') ||
      /(?:^|[\s_-])(badge|tag|pill|chip|capsule|label|status|token)(?=$|[\s_-])/i.test(
        element.getAttribute('class') ?? '',
      )
    ) {
      return true;
    }

    const radius = Number.parseFloat(style.borderRadius);
    if (!Number.isFinite(radius) || radius < 6 || !style.display.startsWith('inline')) {
      return false;
    }
    const bounds = element.getBoundingClientRect();
    return bounds.height > 0 && bounds.height <= 80 && bounds.width <= 480;
  }

  private classifySurface(
    element: HTMLElement,
    style: StyleSnapshot,
    background: Rgb | null,
    interactive = this.isInteractive(element),
  ): SurfaceLevel {
    if (interactive) return 'interactive';
    if (
      element.matches('dialog, [role="dialog"], [role="menu"], [role="listbox"], [popover]') ||
      style.position === 'fixed'
    ) {
      return 'overlay';
    }
    if (
      style.boxShadow !== 'none' ||
      element.matches('aside, nav, article, section') ||
      /(?:^|[-_])(card|panel|modal|popover|menu)(?:$|[-_])/i.test(element.className)
    ) {
      return style.boxShadow !== 'none' ? 'elevated' : 'surface';
    }
    if (element.matches('html, body, main') || !background) return 'page';
    const value = luminance(background);
    if (value < 0.75) return 'elevated';
    if (value < 0.9) return 'surface';
    return element.parentElement?.matches('html, body') ? 'page' : 'surface';
  }

  private classifyText(
    element: HTMLElement,
    style: StyleSnapshot,
    foreground: Rgb,
  ): TextRole {
    if (element.matches(':disabled, [aria-disabled="true"]')) return 'disabled';
    if (element.matches('small, time') || foreground.a < 0.68) return 'muted';
    if (Number.parseFloat(style.fontSize) <= 13 || foreground.a < 0.86) return 'secondary';
    return 'primary';
  }

}
