import './style.css';
import { createSerialTaskQueue } from '@/utils/async-queue';
import {
  AI_CREDENTIALS_KEY,
  AI_LOGS_KEY,
  type AiLogEntry,
  type PageStyleSnapshot,
} from '@/utils/ai-theme';
import type {
  BackgroundMessage,
  BackgroundResponse,
  ContentResponse,
} from '@/utils/messages';
import { isSupportedPageUrl } from '@/utils/permissions';
import { pagePath, repairsForPath } from '@/utils/repairs';
import {
  getSiteSettings,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  toggleSiteSettings,
  type Mode,
  type NightfallSettings,
  type PerformanceStatus,
  updateSiteSettings,
} from '@/utils/settings';

const app = document.querySelector<HTMLElement>('#app')!;
let settings: NightfallSettings = DEFAULT_SETTINGS;
let tabId: number | undefined;
let hostname = '';
let currentUrl = '';
let pageSupported = false;
let openRouterApiKey = '';
let aiGenerating = false;
let aiError = '';
let aiSetupOpen = false;
let requireZeroDataRetention = true;
let aiLogs: AiLogEntry[] = [];
let aiLogsOpen = false;
let persistRevision = 0;
const enqueuePersist = createSerialTaskQueue();
const isMac = /mac/i.test(navigator.platform || navigator.userAgent);
const shortcutHint = isMac ? '⌘⇧D' : 'Ctrl+Shift+D';

app.innerHTML = '<p class="popup-loading" role="status">Loading Nightfall…</p>';

const modeOptions: Array<{ mode: Mode; label: string; title: string; icon: string }> = [
  {
    mode: 'original',
    label: 'Original',
    title: 'Use the website’s default appearance',
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35L3.6 12.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  },
  {
    mode: 'dark',
    label: 'Dark',
    title: 'Readable dark surfaces that preserve the website’s colors',
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.6 10.4A5.4 5.4 0 0 1 5.6 3.4a5.5 5.5 0 1 0 7 7Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  },
  {
    mode: 'ai',
    label: 'AI',
    title: 'Generate a dark palette with OpenRouter using aggregate page styles',
    icon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l1.35 3.65L13 7l-3.65 1.35L8 12l-1.35-3.65L3 7l3.65-1.35L8 2Zm4.2 8.2.55 1.5 1.5.55-1.5.55-.55 1.5-.55-1.5-1.5-.55 1.5-.55.55-1.5Z" fill="currentColor"/></svg>',
  },
];

async function loadAiCredentials(): Promise<void> {
  const stored = await chrome.storage.local.get(AI_CREDENTIALS_KEY);
  const value = stored[AI_CREDENTIALS_KEY] as { openRouterApiKey?: unknown } | undefined;
  openRouterApiKey = typeof value?.openRouterApiKey === 'string' ? value.openRouterApiKey : '';
}

async function saveAiCredentials(apiKey: string): Promise<void> {
  openRouterApiKey = apiKey.trim();
  await chrome.storage.local.set({
    [AI_CREDENTIALS_KEY]: { openRouterApiKey },
  });
}

async function forgetAiCredentials(): Promise<void> {
  openRouterApiKey = '';
  await chrome.storage.local.remove(AI_CREDENTIALS_KEY);
}

async function loadAiLogs(): Promise<void> {
  const stored = await chrome.storage.local.get(AI_LOGS_KEY);
  aiLogs = Array.isArray(stored[AI_LOGS_KEY])
    ? (stored[AI_LOGS_KEY] as AiLogEntry[]).slice(0, 20)
    : [];
}

async function clearAiLogs(): Promise<void> {
  aiLogs = [];
  await chrome.storage.local.remove(AI_LOGS_KEY);
}

async function getActiveTab() {
  const requestedTab = Number(new URLSearchParams(location.search).get('tab'));
  const tab = Number.isInteger(requestedTab) && requestedTab > 0
    ? await chrome.tabs.get(requestedTab)
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  tabId = tab?.id;
  currentUrl = tab?.url ?? '';
  try {
    pageSupported = isSupportedPageUrl(currentUrl);
    hostname = pageSupported ? new URL(currentUrl).hostname : '';
  } catch {
    hostname = '';
    pageSupported = false;
  }
}

async function getStatus(): Promise<PerformanceStatus | null> {
  if (!tabId || !pageSupported) return null;
  try {
    const response = (await chrome.tabs.sendMessage(tabId, {
      type: 'GET_STATUS',
    }, { frameId: 0 })) as ContentResponse | undefined;
    return response?.ok && 'status' in response ? response.status : null;
  } catch {
    return null;
  }
}

async function ensureContentScript(): Promise<boolean> {
  if (!tabId || !pageSupported) return false;
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'ENSURE_CONTENT_SCRIPT',
      tabId,
    })) as BackgroundResponse | undefined;
    return response?.ok === true;
  } catch {
    return false;
  }
}

async function applyToPage(next: NightfallSettings): Promise<PerformanceStatus | null> {
  if (!tabId || !pageSupported) return null;
  if (!(await ensureContentScript())) return null;
  try {
    const response = (await chrome.tabs.sendMessage(tabId, {
      type: 'APPLY_SETTINGS',
      settings: next,
    }, { frameId: 0 })) as ContentResponse | undefined;
    return response?.ok && 'status' in response ? response.status : null;
  } catch {
    return null;
  }
}

async function persist(next: NightfallSettings, options?: { skipRender?: boolean }) {
  const revision = ++persistRevision;
  settings = { ...next, revision: settings.revision + 1 };
  const snapshot = settings;
  if (!options?.skipRender) render(null);
  try {
    const [status] = await Promise.all([
      applyToPage(snapshot),
      enqueuePersist(() => saveSettings(snapshot)),
    ]);
    if (revision !== persistRevision) return;
    if (!options?.skipRender) render(status ?? (await getStatus()));
  } catch {
    if (revision === persistRevision && !options?.skipRender) await refreshStatus();
  }
}

function render(status: PerformanceStatus | null) {
  const existingLogs = app.querySelector<HTMLDetailsElement>('.ai-logs');
  if (existingLogs) aiLogsOpen = existingLogs.open;

  const siteSettings = hostname
    ? getSiteSettings(settings, hostname)
    : getSiteSettings(settings, '');
  const selectedMode = siteSettings.enabled ? siteSettings.mode : 'original';
  const extensionActive = pageSupported && siteSettings.enabled && siteSettings.mode !== 'original';
  const toggleDescription = !pageSupported
    ? 'Nightfall cannot run on this page'
    : extensionActive
      ? 'Deactivate Nightfall for this site'
      : 'Activate Nightfall for this site';
  const pageRepairs = repairsForPath(siteSettings.repairs, pagePath(currentUrl));
  const hasAiTheme = Boolean(siteSettings.aiTheme);
  const showAiSetup = selectedMode === 'ai' || aiSetupOpen;
  const aiSwatches = siteSettings.aiTheme
    ? [
        siteSettings.aiTheme.pageBackground,
        siteSettings.aiTheme.surface,
        siteSettings.aiTheme.textPrimary,
        siteSettings.aiTheme.link,
      ]
        .map((color) => `<span class="ai-swatch" style="background:${escapeHtml(color)}" title="${escapeHtml(color)}"></span>`)
        .join('')
    : '';
  const modeButtons = modeOptions
    .map(
      ({ mode, label, title, icon }) => {
        const originalAppearance = status
          ? (status.nativeDark ? 'Dark' : 'Light')
          : 'Detecting…';
        return `
        <button class="mode-button" data-mode="${mode}" aria-pressed="${selectedMode === mode}" aria-label="${mode === 'original' ? `Original - ${originalAppearance}` : label}" title="${title}">
          <span class="mode-label">${icon}<span>${label}</span></span>
          ${mode === 'original' ? `<small>${originalAppearance}</small>` : ''}
        </button>`;
      },
    )
    .join('');

  app.innerHTML = `
    <header>
      <img class="mark" src="/icon/48.png" width="34" height="34" alt="" />
      <div class="brand-copy">
        <h1>Nightfall</h1>
        <p class="site" title="${escapeHtml(hostname || 'This page is protected')}">${escapeHtml(hostname || 'This page is protected')}</p>
      </div>
      <button
        class="extension-toggle ${extensionActive ? 'is-on' : 'is-off'}"
        id="extension-toggle"
        type="button"
        aria-pressed="${extensionActive}"
        aria-label="${toggleDescription}"
        title="${toggleDescription} (${shortcutHint})"
        ${!pageSupported || !hostname ? 'disabled' : ''}
      >
        <span class="toggle-state" aria-hidden="true">${extensionActive ? 'On' : 'Off'}</span>
        <span class="toggle-track" aria-hidden="true"><span class="toggle-thumb"></span></span>
      </button>
    </header>

    ${pageSupported ? `<section class="mode" aria-label="Page appearance">${modeButtons}</section>` : ''}

    ${pageSupported && showAiSetup ? `
      <section class="ai-theme" aria-label="AI-generated appearance">
        <div class="ai-heading">
          <div>
            <strong>AI theme</strong>
            <small>${hasAiTheme ? 'Custom palette saved for this site' : 'Uses aggregate styling only'}</small>
          </div>
          <div class="ai-heading-actions">
            ${aiSwatches ? `<div class="ai-swatches" aria-label="Saved palette colors">${aiSwatches}</div>` : ''}
            ${openRouterApiKey ? '<button type="button" class="regenerate-ai" id="forget-ai-key">Forget key</button>' : ''}
          </div>
        </div>
        ${openRouterApiKey ? `
          <div class="saved-key"><span aria-hidden="true">✓</span><div><strong>API key saved</strong><small>Stored in Nightfall's extension-only browser storage</small></div></div>
        ` : `
          <label class="api-key-label" for="openrouter-key">OpenRouter API key</label>
          <input id="openrouter-key" type="password" autocomplete="off" spellcheck="false" placeholder="sk-or-v1-…" aria-describedby="ai-privacy" />
        `}
        <p id="ai-privacy">Generate sends aggregate colors, font categories, spacing, and element counts to OpenRouter and its selected AI provider. Your API key is sent only to OpenRouter to authenticate the request. Page text, URLs, selectors, IDs, classes, form values, cookies, and browser storage are excluded. <a href="https://nightfall.elyager.com/privacy-policy.html" target="_blank" rel="noreferrer">Privacy policy</a></p>
        <label class="zdr-option">
          <input id="require-zdr" type="checkbox" ${requireZeroDataRetention ? 'checked' : ''} />
          <span><strong>Require zero-data retention</strong><small>Turn this off only if no free ZDR provider is available.</small></span>
        </label>
        <button type="button" class="generate-ai ${aiGenerating ? 'is-loading' : ''}" id="generate-ai" ${aiGenerating ? 'disabled' : ''}>
          ${aiGenerating ? '<span class="spinner" aria-hidden="true"></span>Generating…' : hasAiTheme ? 'Generate again' : 'Generate and apply'}
        </button>
        ${aiError ? `<p class="ai-error" role="alert">${escapeHtml(aiError)}</p>` : ''}
        ${aiLogs.length ? `
          <details class="ai-logs" ${aiLogsOpen ? 'open' : ''}>
            <summary>OpenRouter logs (${aiLogs.length})</summary>
            <div class="ai-log-toolbar"><small>Stored locally · API key and request payload excluded</small><button type="button" id="clear-ai-logs">Clear</button></div>
            ${aiLogs.map((entry) => `
              <article class="ai-log-entry ${entry.ok ? 'is-success' : 'is-error'}">
                <header><strong>${entry.ok ? 'Success' : 'Error'} · HTTP ${entry.httpStatus || 'network'}</strong><time>${escapeHtml(new Date(entry.timestamp).toLocaleString())}</time></header>
                <small>Attempt ${entry.attempt ?? 1} · ZDR ${entry.requireZdr ? 'required' : 'not required'}</small>
                ${entry.error ? `<p>${escapeHtml(entry.error)}</p>` : ''}
                <pre>${escapeHtml(entry.responseText || '(empty response body)')}</pre>
              </article>
            `).join('')}
          </details>
        ` : ''}
      </section>
    ` : ''}

    ${pageSupported ? `
      <section class="element-fixes" aria-label="Element fixes">
        <div class="fix-copy">
          <strong>Fix an element</strong>
          <small>${pageRepairs.length ? `${pageRepairs.length} saved on this page` : 'Pick anything the theme missed'}</small>
        </div>
        <button type="button" class="inspect-button" id="inspect-element" title="Select an element on the page" ${selectedMode === 'original' ? 'disabled' : ''}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 2.5h7v2h-5v5h-2v-7Zm6.9 6.25 6.1 2.42-2.6 1.18 1.57 3.15-1.8.9-1.55-3.13-2.22 2.13.5-6.65Z"/></svg>
          Inspect
        </button>
        ${pageRepairs.length ? `<button type="button" class="clear-fixes" id="clear-fixes" title="Remove saved fixes from this page">Clear</button>` : ''}
      </section>
      ${selectedMode === 'original' ? '<p class="fix-hint">Choose Dark or AI before fixing elements.</p>' : ''}
    ` : ''}

    ${pageSupported ? '' : `
      <section class="permission">
        <strong>Nightfall can’t run on this page</strong>
        <p>Chrome protects internal pages, the Web Store, and other restricted pages.</p>
      </section>
    `}

    <footer>
      <div class="footer-shortcut">Toggle anytime with <kbd>${shortcutHint}</kbd></div>
      <div class="footer-links">No tracking · Runs on device · <a href="https://nightfall.elyager.com/privacy-policy.html" target="_blank" rel="noreferrer">Privacy</a> · <a href="https://nightfall.elyager.com/#contact" target="_blank" rel="noreferrer">Support</a></div>
    </footer>
  `;

  bindEvents();
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

async function generateAiTheme(): Promise<void> {
  if (!tabId || !hostname || aiGenerating) return;
  const input = app.querySelector<HTMLInputElement>('#openrouter-key');
  const apiKey = input?.value.trim() || openRouterApiKey;
  if (!apiKey) {
    aiError = 'Enter your OpenRouter API key first.';
    render(await getStatus());
    return;
  }
  aiGenerating = true;
  aiError = '';
  openRouterApiKey = apiKey;
  render(null);
  try {
    await saveAiCredentials(apiKey);
    if (!(await ensureContentScript())) throw new Error('Nightfall could not inspect this page.');
    let snapshotResponse: ContentResponse | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      snapshotResponse = (await chrome.tabs.sendMessage(tabId, {
        type: 'GET_PAGE_STYLE_SNAPSHOT',
      }, { frameId: 0 }).catch(() => undefined)) as ContentResponse | undefined;
      if (snapshotResponse?.ok && 'snapshot' in snapshotResponse) break;
      await ensureContentScript();
    }
    if (!snapshotResponse?.ok || !('snapshot' in snapshotResponse)) {
      throw new Error('Nightfall received no page-style response. Reload the page and try again.');
    }
    const response = (await chrome.runtime.sendMessage({
      type: 'GENERATE_AI_THEME',
      apiKey,
      snapshot: snapshotResponse.snapshot satisfies PageStyleSnapshot,
      requireZdr: requireZeroDataRetention,
    } satisfies BackgroundMessage)) as BackgroundResponse | undefined;
    if (!response) {
      throw new Error('Nightfall received no background response. Reopen the extension and try again.');
    }
    if (!response.ok || !response.theme) throw new Error(response.ok ? 'No theme was returned.' : response.error);
    const next = updateSiteSettings(settings, hostname, {
      enabled: true,
      mode: 'ai',
      aiTheme: response.theme,
    });
    await persist({ ...next, mode: 'ai' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to generate the AI theme.';
    aiError = requireZeroDataRetention && /no endpoints found matching your data policy/i.test(message)
      ? 'No free zero-data-retention provider is currently available. Configure OpenRouter privacy, or turn off the ZDR requirement below and retry.'
      : message;
  } finally {
    aiGenerating = false;
    await loadAiLogs();
    render(await getStatus());
  }
}

function bindEvents() {
  app.querySelector<HTMLButtonElement>('#extension-toggle')?.addEventListener('click', () => {
    if (!hostname || !pageSupported) return;
    void persist(toggleSiteSettings(settings, hostname));
  });

  app.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => {
    button.addEventListener('click', () => {
      const mode = button.dataset.mode as Mode;
      if (mode === 'ai' && !getSiteSettings(settings, hostname).aiTheme) {
        aiSetupOpen = true;
        render(null);
        app.querySelector<HTMLInputElement>('#openrouter-key')?.focus();
        return;
      }
      const site = getSiteSettings(settings, hostname);
      if (!hostname || (site.enabled && mode === site.mode)) return;
      void persist({
        ...updateSiteSettings(settings, hostname, { mode, enabled: true }),
        mode,
      });
    });
  });

  app.querySelector<HTMLButtonElement>('#generate-ai')?.addEventListener('click', () => {
    void generateAiTheme();
  });
  app.querySelector<HTMLInputElement>('#require-zdr')?.addEventListener('change', (event) => {
    requireZeroDataRetention = (event.currentTarget as HTMLInputElement).checked;
    aiError = '';
  });
  app.querySelector<HTMLButtonElement>('#forget-ai-key')?.addEventListener('click', () => {
    void forgetAiCredentials().then(() => render(null));
  });
  app.querySelector<HTMLButtonElement>('#clear-ai-logs')?.addEventListener('click', (event) => {
    event.preventDefault();
    void clearAiLogs().then(() => render(null));
  });

  app.querySelector<HTMLButtonElement>('#inspect-element')?.addEventListener('click', async () => {
    if (!tabId || !(await ensureContentScript())) return;
    try {
      const response = (await chrome.tabs.sendMessage(tabId, {
        type: 'START_ELEMENT_PICKER',
      }, { frameId: 0 })) as ContentResponse | undefined;
      if (response?.ok) window.close();
    } catch {
      await refreshStatus();
    }
  });

  app.querySelector<HTMLButtonElement>('#clear-fixes')?.addEventListener('click', () => {
    if (!hostname) return;
    const site = getSiteSettings(settings, hostname);
    const path = pagePath(currentUrl);
    void persist(updateSiteSettings(settings, hostname, {
      repairs: site.repairs.filter((repair) => repair.path !== path),
    }));
  });

}

async function refreshStatus() {
  render(await getStatus());
}

async function init() {
  try {
    [settings] = await Promise.all([
      loadSettings(),
      getActiveTab(),
      loadAiCredentials(),
      loadAiLogs(),
    ]);

    // Paint the popup before optional page messaging or action cleanup. Those
    // APIs can reject on restricted pages or while a dev build is reloading.
    render(null);

    if (tabId) {
      void Promise.all([
        chrome.action.setBadgeText({ text: '', tabId }),
        chrome.action.setTitle({ title: 'Nightfall', tabId }),
      ]).catch(() => undefined);
    }

    await ensureContentScript();
    await refreshStatus();
  } catch (error) {
    console.error('Unable to initialize the Nightfall popup', error);
    render(null);
  }
}

void init();
