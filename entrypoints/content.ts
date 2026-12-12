import {
  CONTENT_PROTOCOL_VERSION,
  type ContentMessage,
  type ContentResponse,
} from '@/utils/messages';
import { NightfallEngine } from '@/utils/engine';
import {
  getSiteSettings,
  STORAGE_KEY,
  loadSettings,
  normalizeSettings,
  saveSettings,
  type NightfallSettings,
  updateSiteSettings,
} from '@/utils/settings';
import { createStableSelector, pagePath } from '@/utils/repairs';

const CONTENT_INSTANCE_KEY = '__nightfallContentInstanceV1';

interface ContentInstance {
  dispose: () => void;
  protocolVersion: number;
}

(() => {
  const contentScope = globalThis as typeof globalThis & {
    [CONTENT_INSTANCE_KEY]?: boolean | ContentInstance;
  };
  const existingInstance = contentScope[CONTENT_INSTANCE_KEY];
  if (
    typeof existingInstance === 'object' &&
    existingInstance.protocolVersion === CONTENT_PROTOCOL_VERSION
  ) {
    return;
  }
  if (typeof existingInstance === 'object') existingInstance.dispose();

  const engine = new NightfallEngine();
  let lastSettingsSignature = '';
  let latestRevision = 0;
  let disposed = false;
  // The user-origin layer overrides inline !important colors while leaving
  // authored declarations intact. It is inactive whenever Nightfall is off.
  const overridesReady = Promise.resolve()
    .then(() => chrome.runtime.sendMessage({ type: 'INSTALL_THEME_OVERRIDES' }))
    .then((response) => {
      if (response?.ok === false) console.warn('[Nightfall] Priority styles unavailable:', response.error);
    })
    .catch((error: unknown) => console.warn('[Nightfall] Unable to install priority styles', error));
    let activeApply = overridesReady.then(() => { if (!disposed) return engine.start(); });
    let stopPicker: (() => void) | undefined;

    const showToast = (message: string) => {
      document.getElementById('nightfall-picker-toast')?.remove();
      const host = document.createElement('div');
      host.id = 'nightfall-picker-toast';
      const shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `
        .toast {
          position: fixed;
          right: 18px;
          bottom: 18px;
          z-index: 2147483647;
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 10px 14px;
          border: 1px solid rgba(98, 190, 236, 0.5);
          border-radius: 10px;
          background: rgba(15, 20, 28, 0.94);
          backdrop-filter: blur(10px);
          color: #ebf8ff;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
          font: 600 12.5px/1.3 Inter, system-ui, -apple-system, sans-serif;
          opacity: 1;
          transform: translateY(0);
          transition: opacity 180ms ease, transform 180ms ease;
        }
        .toast.is-hiding {
          opacity: 0;
          transform: translateY(6px);
        }
        .dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #55c2ff;
          box-shadow: 0 0 8px rgba(85, 194, 255, 0.8);
          flex-shrink: 0;
        }
      `;
      const toast = document.createElement('div');
      toast.className = 'toast';
      const dot = document.createElement('span');
      dot.className = 'dot';
      toast.append(dot, document.createTextNode(message));
      shadow.append(style, toast);
      document.documentElement.append(host);
      window.setTimeout(() => toast.classList.add('is-hiding'), 2000);
      window.setTimeout(() => host.remove(), 2200);
    };

    const describeElement = (element: Element, rect: DOMRect): string => {
      const classes = [...element.classList]
        .filter((name) => !name.startsWith('nightfall-'))
        .slice(0, 2)
        .map((name) => `.${name}`)
        .join('');
      const id = element.id ? `#${element.id}` : '';
      const size = `${Math.round(rect.width)}×${Math.round(rect.height)}`;
      return `${element.localName}${id}${classes} · ${size}`;
    };

    const startElementPicker = () => {
      stopPicker?.();
      const host = document.createElement('div');
      host.id = 'nightfall-element-picker';
      const shadow = host.attachShadow({ mode: 'closed' });
      const pickerStyle = document.createElement('style');
      pickerStyle.textContent = `
        .overlay {
          position: fixed;
          z-index: 2147483646;
          pointer-events: none;
          border: 2px solid #55c2ff;
          border-radius: 4px;
          background: rgba(60, 174, 235, 0.14);
          box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.55), 0 0 18px rgba(85, 194, 255, 0.22);
          box-sizing: border-box;
          display: none;
          transition: left 55ms ease-out, top 55ms ease-out, width 55ms ease-out, height 55ms ease-out;
        }
        .label {
          position: fixed;
          z-index: 2147483647;
          pointer-events: none;
          padding: 4px 8px;
          border-radius: 6px;
          background: #146a99;
          color: #ffffff;
          box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
          font: 600 11px/1.25 ui-monospace, SFMono-Regular, Menlo, monospace;
          max-width: 340px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          display: none;
        }
        .hint {
          position: fixed;
          z-index: 2147483647;
          pointer-events: none;
          top: 14px;
          left: 50%;
          transform: translateX(-50%);
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 8px 14px;
          border: 1px solid rgba(98, 190, 236, 0.45);
          border-radius: 999px;
          background: rgba(15, 20, 28, 0.92);
          backdrop-filter: blur(10px);
          color: #e8f7ff;
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.42);
          font: 500 12px/1.2 Inter, system-ui, -apple-system, sans-serif;
          white-space: nowrap;
        }
        .hint kbd {
          display: inline-block;
          padding: 2px 5px;
          border: 1px solid rgba(255, 255, 255, 0.18);
          border-radius: 5px;
          background: rgba(255, 255, 255, 0.08);
          color: #ffffff;
          font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        @media (prefers-reduced-motion: reduce) {
          .overlay { transition: none; }
        }
      `;
      const overlay = document.createElement('div');
      overlay.className = 'overlay';
      const label = document.createElement('div');
      label.className = 'label';
      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.innerHTML = '<kbd>Click</kbd> select · <kbd>↑</kbd> parent · <kbd>↓</kbd> child · <kbd>Esc</kbd> cancel';
      shadow.append(pickerStyle, overlay, label, hint);
      document.documentElement.append(host);
      const cursorStyle = document.createElement('style');
      cursorStyle.id = 'nightfall-picker-cursor';
      cursorStyle.textContent = 'html, html * { cursor: crosshair !important; }';
      document.documentElement.append(cursorStyle);
      let hoveredTarget: Element | null = null;
      let target: Element | null = null;

      const showTarget = (next: Element) => {
        target = next;
        const rect = next.getBoundingClientRect();
        overlay.style.display = 'block';
        overlay.style.left = `${rect.left}px`;
        overlay.style.top = `${rect.top}px`;
        overlay.style.width = `${rect.width}px`;
        overlay.style.height = `${rect.height}px`;
        label.textContent = describeElement(next, rect);
        label.style.display = 'block';
        const labelTop = rect.top >= 32
          ? rect.top - 26
          : Math.min(window.innerHeight - 28, rect.bottom + 6);
        label.style.left = `${Math.max(6, Math.min(rect.left, window.innerWidth - 220))}px`;
        label.style.top = `${Math.max(6, labelTop)}px`;
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onPointerMove, true);
        window.removeEventListener('click', onClick, true);
        window.removeEventListener('keydown', onKeyDown, true);
        host.remove();
        cursorStyle.remove();
        if (stopPicker === cleanup) stopPicker = undefined;
      };
      const onPointerMove = (event: PointerEvent) => {
        const next = event.composedPath().find(
          (item): item is Element =>
            item instanceof Element &&
            item.getRootNode() === document &&
            !item.id.startsWith('nightfall-'),
        );
        if (!next) return;
        if (next === hoveredTarget) return;
        hoveredTarget = next;
        showTarget(next);
      };
      const onClick = (event: MouseEvent) => {
        if (!target) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const selected = target;
        cleanup();
        void (async () => {
          const selector = createStableSelector(selected);
          if (!selector) throw new Error('No stable selector could be created');
          const latest = await loadSettings();
          const site = getSiteSettings(latest, location.hostname);
          const repair = { selector, path: pagePath(location.href) };
          const repairs = site.repairs.some(
            (item) => item.selector === repair.selector && item.path === repair.path,
          ) ? site.repairs : [...site.repairs, repair];
          const next = {
            ...updateSiteSettings(latest, location.hostname, { repairs }),
            revision: latest.revision + 1,
          };
          await saveSettings(next);
          await applySettings(next);
          showToast('Element fix saved for this page');
        })().catch(() => showToast('Nightfall could not save this element'));
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          cleanup();
          showToast('Element picker cancelled');
          return;
        }
        if (!target || !hoveredTarget) return;
        if (event.key === 'ArrowUp') {
          const parent = target.parentElement;
          if (!parent || parent === document.documentElement) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          showTarget(parent);
          return;
        }
        if (event.key === 'ArrowDown' && target !== hoveredTarget) {
          let child = hoveredTarget;
          while (child.parentElement && child.parentElement !== target) {
            child = child.parentElement;
          }
          event.preventDefault();
          event.stopImmediatePropagation();
          showTarget(child);
        }
      };
      window.addEventListener('pointermove', onPointerMove, true);
      window.addEventListener('click', onClick, true);
      window.addEventListener('keydown', onKeyDown, true);
      stopPicker = cleanup;
    };

    const applySettings = (settings: Awaited<ReturnType<typeof loadSettings>>) => {
      if (settings.revision < latestRevision) return activeApply;
      latestRevision = settings.revision;
      // Settings are stored globally, but a frame only depends on its own
      // inherited site settings. Avoid restarting every permitted tab when
      // another site's preference changes.
      const signature = JSON.stringify({
        site: getSiteSettings(settings, location.hostname),
      });
      if (signature === lastSettingsSignature) return activeApply;
      lastSettingsSignature = signature;
      activeApply = overridesReady.then(() => { if (!disposed) return engine.start(settings); });
      return activeApply;
    };

    const messageListener = (
      message: ContentMessage,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response: ContentResponse) => void,
    ) => {
        if (message.type === 'GET_STATUS') {
          sendResponse({
            ok: true,
            protocolVersion: CONTENT_PROTOCOL_VERSION,
            status: engine.getStatus(),
          } satisfies ContentResponse);
          return;
        }
        if (message.type === 'START_ELEMENT_PICKER') {
          startElementPicker();
          sendResponse({
            ok: true,
            protocolVersion: CONTENT_PROTOCOL_VERSION,
            picking: true,
          } satisfies ContentResponse);
          return;
        }
        if (message.type === 'GET_PAGE_STYLE_SNAPSHOT') {
          void engine.collectOriginalPageStyleSnapshot()
            .then((snapshot) => sendResponse({
              ok: true,
              protocolVersion: CONTENT_PROTOCOL_VERSION,
              snapshot,
            } satisfies ContentResponse))
            .catch((error: unknown) => sendResponse({
              ok: false,
              error: error instanceof Error ? error.message : 'Unable to inspect page styles',
            } satisfies ContentResponse));
          return true;
        }
        if (message.type !== 'APPLY_SETTINGS') return;
        void applySettings(message.settings)
          .then(() =>
            sendResponse({
              ok: true,
              protocolVersion: CONTENT_PROTOCOL_VERSION,
              status: engine.getStatus(),
            } satisfies ContentResponse),
          )
          .catch((error: unknown) =>
            sendResponse({
              ok: false,
              error: error instanceof Error ? error.message : 'Unable to apply settings',
            } satisfies ContentResponse),
          );
        return true;
      };
    chrome.runtime.onMessage.addListener(messageListener);

    const storageListener = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => {
      if (area !== 'local' || !changes[STORAGE_KEY]) return;
      void applySettings(
        normalizeSettings(changes[STORAGE_KEY].newValue as Partial<NightfallSettings>),
      );
    };
    chrome.storage.onChanged.addListener(storageListener);

    const syncNavigation = () => engine.syncNavigation();
    const refreshRestoredPage = (event: PageTransitionEvent) => {
      if (event.persisted) engine.syncNavigation();
    };
    window.addEventListener('popstate', syncNavigation);
    window.addEventListener('pageshow', refreshRestoredPage);

    contentScope[CONTENT_INSTANCE_KEY] = {
      protocolVersion: CONTENT_PROTOCOL_VERSION,
      dispose() {
        disposed = true;
        chrome.runtime.onMessage.removeListener(messageListener);
        chrome.storage.onChanged.removeListener(storageListener);
        window.removeEventListener('popstate', syncNavigation);
        window.removeEventListener('pageshow', refreshRestoredPage);
        engine.stop();
        stopPicker?.();
      },
    };
})();
