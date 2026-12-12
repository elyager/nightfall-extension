import {
  CONTENT_PROTOCOL_VERSION,
  type BackgroundMessage,
  type BackgroundResponse,
  type ContentResponse,
} from '@/utils/messages';
import { isSupportedPageUrl, REQUIRED_WEB_ORIGINS } from '@/utils/permissions';
import { loadSettings, saveSettings, toggleSiteSettings } from '@/utils/settings';
import { BOOTSTRAP_ID_PREFIX, getBootstrapRegistrations } from '@/utils/bootstrap';
import { PROPERTY_OVERRIDES_CSS } from '@/utils/property-overrides';
import {
  createAiThemeRequest,
  AI_LOGS_KEY,
  OPENROUTER_ENDPOINT,
  parseAiThemeResponse,
  type AiLogEntry,
} from '@/utils/ai-theme';

const scriptId = 'nightfall-engine';
const MAX_STYLESHEET_CACHE = 60;
const MAX_STYLESHEET_BYTES = 4_000_000;
const stylesheetCache = new Map<string, string>();
let registrationQueue: Promise<void> = Promise.resolve();

const fetchStylesheetText = async (url: string): Promise<string> => {
  const cached = stylesheetCache.get(url);
  if (cached !== undefined) {
    stylesheetCache.delete(url);
    stylesheetCache.set(url, cached);
    return cached;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(url, { signal: controller.signal, credentials: 'omit' });
    if (!response.ok) throw new Error(`Stylesheet fetch failed (${response.status})`);
    const text = await response.text();
    const css = text.length <= MAX_STYLESHEET_BYTES ? text : '';
    if (stylesheetCache.size >= MAX_STYLESHEET_CACHE) {
      const oldest = stylesheetCache.keys().next().value;
      if (oldest !== undefined) stylesheetCache.delete(oldest);
    }
    stylesheetCache.set(url, css);
    return css;
  } finally {
    clearTimeout(timeout);
  }
};

const appendAiLog = async (entry: AiLogEntry): Promise<void> => {
  console.info('[Nightfall AI]', entry);
  try {
    const stored = await chrome.storage.local.get(AI_LOGS_KEY);
    const current = Array.isArray(stored[AI_LOGS_KEY])
      ? stored[AI_LOGS_KEY] as AiLogEntry[]
      : [];
    await chrome.storage.local.set({
      [AI_LOGS_KEY]: [entry, ...current].slice(0, 20),
    });
  } catch (error) {
    console.warn('[Nightfall AI] Unable to persist response log', error);
  }
};

const syncRegisteredOrigins = async () => {
  const settings = await loadSettings();
  const origins = [...REQUIRED_WEB_ORIGINS];
  const existing = (await chrome.scripting.getRegisteredContentScripts())
    .filter(({ id }) => id === scriptId || id.startsWith(BOOTSTRAP_ID_PREFIX));
  const existingIds = new Set(existing.map(({ id }) => id));

  const registration = {
    id: scriptId,
    js: ['/content-scripts/content.js'],
    matches: origins,
    runAt: 'document_start' as const,
    allFrames: true,
    matchOriginAsFallback: true,
    persistAcrossSessions: true,
  };

  if (!existingIds.has(scriptId)) {
    await chrome.scripting.registerContentScripts([registration]);
  } else {
    await chrome.scripting.updateContentScripts([registration]);
  }

  const bootstraps = getBootstrapRegistrations(origins, settings);
  const desiredIds = new Set(bootstraps.map(({ id }) => id));
  const obsolete = existing
    .filter(({ id }) => id !== scriptId && !desiredIds.has(id))
    .map(({ id }) => id);
  if (obsolete.length) {
    await chrome.scripting.unregisterContentScripts({ ids: obsolete });
  }
  for (const registration of bootstraps) {
    if (existingIds.has(registration.id)) {
      await chrome.scripting.updateContentScripts([registration]);
    } else {
      await chrome.scripting.registerContentScripts([registration]);
    }
  }
};

const scheduleRegistrationSync = () => {
  const pending = registrationQueue.then(syncRegisteredOrigins);
  registrationQueue = pending.catch(() => undefined);
  return pending;
};

const pingContentScript = async (tabId: number) => {
  try {
    const response = (await chrome.tabs.sendMessage(tabId, {
      type: 'GET_STATUS',
    }, { frameId: 0 })) as ContentResponse | undefined;
    return response?.ok === true && response.protocolVersion === CONTENT_PROTOCOL_VERSION;
  } catch {
    return false;
  }
};

const ensureContentScript = async (tabId: number) => {
  await registrationQueue;
  const tab = await chrome.tabs.get(tabId);
  if (!isSupportedPageUrl(tab.url ?? '')) throw new Error('Nightfall cannot run on this page');

  if (await pingContentScript(tabId)) return;
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ['/content-scripts/content.js'],
  });
};

void scheduleRegistrationSync().catch(() => undefined);
chrome.runtime.onInstalled.addListener(() => {
  void scheduleRegistrationSync().catch(() => undefined);
});
chrome.runtime.onStartup.addListener(() => {
  void scheduleRegistrationSync().catch(() => undefined);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.nightfallSettings) {
    void scheduleRegistrationSync().catch(() => undefined);
  }
});

chrome.runtime.onMessage.addListener(
  (message: BackgroundMessage, sender, sendResponse) => {
    if (message?.type === 'FETCH_STYLESHEET') {
      void (async () => {
        try {
          if (sender.id !== chrome.runtime.id || !isSupportedPageUrl(message.url)) {
            throw new Error('Unsupported stylesheet URL');
          }
          const css = await fetchStylesheetText(message.url);
          sendResponse({ ok: true, css } satisfies BackgroundResponse);
        } catch (error: unknown) {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : 'Unable to fetch stylesheet',
          } satisfies BackgroundResponse);
        }
      })();
      return true;
    }

    if (message?.type === 'INSTALL_THEME_OVERRIDES') {
      void (async () => {
        try {
          const tabId = sender.tab?.id;
          const frameId = sender.frameId;
          if (sender.id !== chrome.runtime.id || tabId == null || frameId == null) {
            throw new Error('Nightfall can only install theme overrides in its requesting page');
          }
          if (!isSupportedPageUrl(sender.url ?? sender.tab?.url ?? '')) {
            throw new Error('Nightfall does not have access to this frame');
          }
          const injection = {
            target: { tabId, frameIds: [frameId] },
            css: PROPERTY_OVERRIDES_CSS,
            origin: 'USER' as const,
          };
          // Repeated content-script initialization replaces the same fixed CSS.
          await chrome.scripting.removeCSS(injection);
          await chrome.scripting.insertCSS(injection);
          sendResponse({ ok: true } satisfies BackgroundResponse);
        } catch (error: unknown) {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : 'Unable to install theme overrides',
          } satisfies BackgroundResponse);
        }
      })();
      return true;
    }

      if (message?.type === 'GENERATE_AI_THEME') {
        const apiKey = message.apiKey.trim();
        if (!apiKey || apiKey.length > 512) {
          sendResponse({ ok: false, error: 'Enter a valid OpenRouter API key' } satisfies BackgroundResponse);
          return;
        }
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 75_000);
        void (async () => {
          let httpStatus = 0;
          let responseText = '';
          let failure = '';
          let attempt = 1;
          try {
            for (attempt = 1; attempt <= 2; attempt += 1) {
              const response = await fetch(OPENROUTER_ENDPOINT, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${apiKey}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(createAiThemeRequest(
                  message.snapshot,
                  message.requireZdr,
                  attempt === 1 ? 1_800 : 3_200,
                )),
                signal: controller.signal,
              });
              httpStatus = response.status;
              responseText = (await response.text()).slice(0, 40_000);
              let result: unknown;
              try { result = JSON.parse(responseText); } catch { result = undefined; }
              if (!response.ok) {
                const apiError = result && typeof result === 'object' && 'error' in result
                  ? (result as { error?: { message?: unknown } }).error?.message
                  : undefined;
                throw new Error(typeof apiError === 'string' ? apiError : `OpenRouter request failed (${response.status})`);
              }
              const choice = result && typeof result === 'object' && 'choices' in result
                ? (result as { choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }> }).choices?.[0]
                : undefined;
              const truncated = choice?.finish_reason === 'length' || typeof choice?.message?.content !== 'string';
              if (truncated && attempt === 1) {
                await appendAiLog({
                  id: crypto.randomUUID(),
                  timestamp: new Date().toISOString(),
                  httpStatus,
                  requireZdr: message.requireZdr,
                  ok: false,
                  attempt,
                  responseText,
                  error: 'The model exhausted its output budget before returning JSON. Retrying automatically with a larger budget.',
                });
                continue;
              }
              if (truncated) {
                throw new Error('OpenRouter exhausted the output budget twice without returning the theme JSON');
              }
              const theme = parseAiThemeResponse(result);
              await appendAiLog({
                id: crypto.randomUUID(),
                timestamp: new Date().toISOString(),
                httpStatus,
                requireZdr: message.requireZdr,
                ok: true,
                attempt,
                responseText,
              });
              sendResponse({ ok: true, theme } satisfies BackgroundResponse);
              return;
            }
          } catch (error: unknown) {
            failure = error instanceof Error && error.name === 'AbortError'
              ? 'OpenRouter timed out. Try again.'
              : error instanceof Error ? error.message : 'Unable to generate the AI theme';
            await appendAiLog({
              id: crypto.randomUUID(),
              timestamp: new Date().toISOString(),
              httpStatus,
              requireZdr: message.requireZdr,
              ok: false,
              attempt,
              responseText,
              error: failure,
            });
            sendResponse({ ok: false, error: failure } satisfies BackgroundResponse);
          } finally {
            clearTimeout(timeout);
          }
        })();
        return true;
      }

      if (message?.type !== 'ENSURE_CONTENT_SCRIPT') return;

      void scheduleRegistrationSync()
        .then(async () => {
          await ensureContentScript(message.tabId);
          sendResponse({ ok: true } satisfies BackgroundResponse);
        })
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : 'Unable to start Nightfall',
          } satisfies BackgroundResponse),
        );
      return true;
  },
);

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-nightfall' || !tab?.id || !tab.url) return;
  const url = new URL(tab.url);
  if (!['http:', 'https:'].includes(url.protocol)) return;

  const settings = await loadSettings();
  const next = {
    ...toggleSiteSettings(settings, url.hostname),
    revision: settings.revision + 1,
  };
  await saveSettings(next);
  await ensureContentScript(tab.id);
  await chrome.tabs.sendMessage(tab.id, {
    type: 'APPLY_SETTINGS',
    settings: next,
  }, { frameId: 0 });
});
