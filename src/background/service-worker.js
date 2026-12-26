importScripts(
  '../shared/languages.js',
  '../shared/settings.js',
  '../shared/selection.js',
  'providers.js'
);

'use strict';

const {
  makeDefaultSettings,
  normalizeSettings,
  publicSettings,
  enabledPool,
  normalizeSite,
  canonicalHost,
  hostnameFromUrl,
  isSupportedPageUrl,
  isSiteExcluded,
  getNavigationKey,
  buildPopupView,
  PROVIDERS: PROVIDER_IDS
} = WL_SETTINGS;

const { selectLanguage, normalizeRecent } = WL_SELECTION;
const { PROVIDERS, TranslationError, toPublicError } = WL_PROVIDERS;

const TAB_PREFIX = 'tab:';
const RECENT_KEY = 'recentLanguages';
const RECENT_STORE_LIMIT = 8;
const PROVISIONAL_ADOPT_MS = 2500;
// Auto-mode cooldowns after a provider-level failure. Google recovers quickly
// (a single slow batch should not push a whole large page onto MyMemory, whose
// anonymous quota is tiny); MyMemory stays down longer and its rate-limit errors
// are treated as daily-quota exhaustion.
const GOOGLE_AUTO_DOWN_MS = 12 * 1000;
const MYMEMORY_AUTO_DOWN_MS = 45 * 1000;
const MYMEMORY_QUOTA_DOWN_MS = 5 * 60 * 1000;
const STATUS_VALUES = new Set(['translating', 'translated', 'partial', 'error', 'empty']);
const WORKING_STATUSES = new Set(['loading', 'translating', 'translated', 'partial', 'error', 'empty']);

// Persistent translation memory keyed by target language + original text. It is
// bounded and shared across tabs, sites and reloads; failures are never cached.
const CACHE_STORAGE_KEY = 'translationCache';
const CACHE_VERSION = 1;
const CACHE_MAX_ENTRIES = 4000;
const CACHE_MAX_CHARS = 600000;
const CACHE_PERSIST_DELAY_MS = 250;
// Keep concurrent provider traffic modest across all tabs. MyMemory's free
// anonymous quota is small, so fewer simultaneous batch requests are allowed.
const PROVIDER_MAX_CONCURRENCY = { google: 6, mymemory: 2 };

let translationCache = new Map();
let translationCacheChars = 0;
let translationCacheLoaded = false;
let translationCacheLoading = null;
let translationCacheDirty = false;
let translationCachePersistTimer = null;
let translationCacheWriteChain = Promise.resolve();

function cacheKeyFor(langCode, text) {
  return langCode + '\u0000' + text;
}

function pruneTranslationCache() {
  while (translationCache.size > CACHE_MAX_ENTRIES || translationCacheChars > CACHE_MAX_CHARS) {
    const oldestKey = translationCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestValue = translationCache.get(oldestKey);
    translationCache.delete(oldestKey);
    translationCacheChars -= oldestKey.length + (typeof oldestValue === 'string' ? oldestValue.length : 0);
  }
  if (translationCacheChars < 0) translationCacheChars = 0;
}

async function loadTranslationCache() {
  if (translationCacheLoaded) return translationCache;
  if (translationCacheLoading) return translationCacheLoading;
  translationCacheLoading = (async function () {
    try {
      const data = await chrome.storage.local.get(CACHE_STORAGE_KEY);
      const raw = data && data[CACHE_STORAGE_KEY];
      if (raw && typeof raw === 'object' && raw.version === CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
        translationCache = new Map();
        translationCacheChars = 0;
        for (const [key, value] of Object.entries(raw.entries)) {
          if (typeof key !== 'string' || typeof value !== 'string' || !value) continue;
          translationCache.set(key, value);
          translationCacheChars += key.length + value.length;
        }
        pruneTranslationCache();
      }
    } catch (error) {
      // Translation still works without the cache if storage is unavailable.
    }
    translationCacheLoaded = true;
    return translationCache;
  })();
  try {
    return await translationCacheLoading;
  } finally {
    translationCacheLoading = null;
  }
}

function getCachedTranslation(langCode, text) {
  if (!translationCacheLoaded) return null;
  const value = translationCache.get(cacheKeyFor(langCode, text));
  return typeof value === 'string' && value.trim() ? value : null;
}

function scheduleTranslationCachePersist() {
  if (translationCachePersistTimer !== null) return;
  translationCachePersistTimer = setTimeout(function () {
    translationCachePersistTimer = null;
    persistTranslationCache();
  }, CACHE_PERSIST_DELAY_MS);
}

async function persistTranslationCache() {
  if (translationCachePersistTimer !== null) {
    clearTimeout(translationCachePersistTimer);
    translationCachePersistTimer = null;
  }
  if (!translationCacheDirty) return;
  translationCacheDirty = false;
  const entries = {};
  for (const [key, value] of translationCache) entries[key] = value;
  const payload = { version: CACHE_VERSION, updatedAt: Date.now(), entries: entries };
  translationCacheWriteChain = translationCacheWriteChain.then(async function () {
    try {
      await chrome.storage.local.set({ [CACHE_STORAGE_KEY]: payload });
    } catch (error) {
      translationCacheDirty = true;
    }
  });
  await translationCacheWriteChain;
}

function flushTranslationCache() {
  return persistTranslationCache();
}

function setCachedTranslation(langCode, text, translation) {
  if (typeof translation !== 'string' || !translation.trim()) return;
  const key = cacheKeyFor(langCode, text);
  if (translationCache.has(key)) return;
  const value = translation.trim();
  translationCache.set(key, value);
  translationCacheChars += key.length + value.length;
  pruneTranslationCache();
  translationCacheDirty = true;
  scheduleTranslationCachePersist();
}

function createConcurrencyLimiter(max) {
  let active = 0;
  const waiters = [];
  return {
    acquire: function () {
      return new Promise(function (resolve) {
        function grant() {
          active += 1;
          let released = false;
          resolve(function () {
            if (released) return;
            released = true;
            active = Math.max(0, active - 1);
            if (waiters.length) {
              const next = waiters.shift();
              next();
            }
          });
        }
        if (active < max) grant();
        else waiters.push(grant);
      });
    }
  };
}

const providerLimiters = {
  google: createConcurrencyLimiter(PROVIDER_MAX_CONCURRENCY.google),
  mymemory: createConcurrencyLimiter(PROVIDER_MAX_CONCURRENCY.mymemory)
};

function createKeyedLock() {
  const chains = new Map();
  return function withLock(key, task) {
    const previous = chains.get(key) || Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.then(function () {}, function () {});
    chains.set(key, settled);
    settled.then(function () {
      if (chains.get(key) === settled) chains.delete(key);
    });
    return run;
  };
}

const withLock = createKeyedLock();
function withTabLock(tabId, task) { return withLock('tab:' + tabId, task); }
function withSettingsLock(task) { return withLock('settings', task); }
function withSelectLock(task) { return withLock('language-selection', task); }

function newNonce() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

/* Settings */

let settingsCache = null;
// Incremented whenever the cached settings become stale so an in-flight
// storage read cannot overwrite a newer cached settings object.
let settingsCacheEpoch = 0;

function updateSettingsCache(settings) {
  settingsCacheEpoch++;
  settingsCache = settings;
  return settings;
}

async function readRawSettings() {
  const data = await chrome.storage.local.get('settings');
  return data.settings;
}

async function getSettings() {
  if (settingsCache) return settingsCache;
  const epoch = settingsCacheEpoch;
  const normalized = normalizeSettings(await readRawSettings());
  if (settingsCacheEpoch === epoch) settingsCache = normalized;
  return normalized;
}

async function ensureSettings() {
  const raw = await readRawSettings();
  if (!raw || typeof raw !== 'object') {
    const defaults = makeDefaultSettings();
    await chrome.storage.local.set({ settings: defaults });
    return updateSettingsCache(defaults);
  }
  const normalized = normalizeSettings(raw);
  if (JSON.stringify(raw) !== JSON.stringify(normalized)) {
    await chrome.storage.local.set({ settings: normalized });
  }
  return updateSettingsCache(normalized);
}

function settingsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sanitizePatch(patch) {
  const clean = {};
  if (!patch || typeof patch !== 'object') return clean;
  if (typeof patch.enabled === 'boolean') clean.enabled = patch.enabled;
  if (typeof patch.translateDynamic === 'boolean') clean.translateDynamic = patch.translateDynamic;
  if (typeof patch.avoidRepeat === 'boolean') clean.avoidRepeat = patch.avoidRepeat;
  if (typeof patch.provider === 'string' && PROVIDER_IDS.includes(patch.provider)) clean.provider = patch.provider;
  if (Array.isArray(patch.enabledLanguages)) clean.enabledLanguages = patch.enabledLanguages.slice();
  if (Array.isArray(patch.excludedSites)) clean.excludedSites = patch.excludedSites.slice();
  return clean;
}

/* Language selection */

async function readRecentLanguages() {
  const data = await chrome.storage.session.get(RECENT_KEY);
  return normalizeRecent(data[RECENT_KEY]);
}

async function pickLanguage(current, settings) {
  return withSelectLock(async function () {
    const pool = enabledPool(settings);
    if (!pool.length) return null;
    const recent = await readRecentLanguages();
    const chosen = selectLanguage({
      pool: pool,
      current: current,
      recent: recent,
      avoidRepeat: settings.avoidRepeat
    });
    if (!chosen) return null;
    const next = normalizeRecent(recent.concat(chosen)).slice(-RECENT_STORE_LIMIT);
    await chrome.storage.session.set({ [RECENT_KEY]: next });
    return chosen;
  });
}

/* Per-tab session state */

function tabStorageKey(tabId) { return TAB_PREFIX + tabId; }

async function readTabState(tabId) {
  const key = tabStorageKey(tabId);
  const data = await chrome.storage.session.get(key);
  return data[key] && data[key].initialised ? data[key] : null;
}

async function writeTabState(tabId, state) {
  state.updatedAt = Date.now();
  await chrome.storage.session.set({ [tabStorageKey(tabId)]: state });
}

async function removeTabState(tabId) {
  await chrome.storage.session.remove(tabStorageKey(tabId));
}

function makeTabState(tabId, fields) {
  return Object.assign({
    initialised: true,
    tabId: tabId,
    nonce: newNonce(),
    lang: null,
    view: 'translated',
    excluded: false,
    host: '',
    urlKey: '',
    status: 'loading',
    stats: null,
    error: null,
    provisional: false,
    provisionalAt: 0,
    updatedAt: 0
  }, fields || {});
}

function makeConfig(state, settings) {
  const pool = enabledPool(settings);
  return {
    nonce: state.nonce,
    lang: state.lang,
    view: state.view,
    active: Boolean(settings.enabled && !state.excluded && state.view === 'translated' && state.lang && pool.includes(state.lang)),
    enabled: settings.enabled,
    excluded: Boolean(state.excluded),
    translateDynamic: settings.translateDynamic,
    // Lets a content script skip the cache-lookup round trip on an empty
    // cache. A false hint is safe: translate:batch still checks the cache.
    hasCachedTranslations: translationCacheLoaded && translationCache.size > 0
  };
}

function broadcastConfig(tabId, config) {
  try {
    chrome.tabs.sendMessage(tabId, { type: 'tab:config', config: config }).catch(function () {});
  } catch (error) {
    // The tab may have been closed between the state update and this message.
  }
}

function hasExcludedHost(host, settings) {
  return Boolean(host) && isSiteExcluded(host, settings.excludedSites);
}

/* Page lifecycle */

async function handlePageInit(message, sender) {
  const tab = sender && sender.tab;
  if (!tab || typeof tab.id !== 'number') {
    throw new TranslationError('BAD_REQUEST', 'Page initialization requires a tab.');
  }
  const tabId = tab.id;
  const isTop = (sender.frameId || 0) === 0;
  const url = typeof message.url === 'string' && message.url ? message.url : (sender.url || '');
  const host = hostnameFromUrl(url);
  const urlKey = getNavigationKey(url);

  return withTabLock(tabId, async function () {
    // The cache preload starts when the worker wakes; await it here so the
    // cache hint in the initial config is accurate even on a cold worker.
    const results = await Promise.all([getSettings(), readTabState(tabId), loadTranslationCache()]);
    const settings = results[0];
    const pool = enabledPool(settings);
    let state = results[1];

    if (isTop) {
      const now = Date.now();
      const adoptProvisional = Boolean(
        state &&
        state.provisional &&
        now - (Number(state.provisionalAt) || 0) < PROVISIONAL_ADOPT_MS
      );

      if (adoptProvisional) {
        const excludedNow = hasExcludedHost(host, settings);
        state.provisional = false;
        state.provisionalAt = 0;
        state.host = host;
        state.urlKey = urlKey;
        state.excluded = excludedNow;
        state.stats = null;
        state.error = null;
        if (excludedNow) {
          state.lang = null;
          state.view = 'translated';
          state.status = 'excluded';
        } else {
          if (!pool.length) state.lang = null;
          else if (!state.lang || !pool.includes(state.lang)) state.lang = await pickLanguage(state.lang, settings);
          state.view = 'translated';
          state.status = !settings.enabled ? 'disabled' : (state.lang ? 'loading' : 'no-languages');
        }
      } else {
        const excludedNow = hasExcludedHost(host, settings);
        let lang = null;
        if (!excludedNow && pool.length) lang = await pickLanguage(null, settings);
        state = makeTabState(tabId, {
          host: host,
          urlKey: urlKey,
          excluded: excludedNow,
          lang: lang,
          view: 'translated',
          status: excludedNow ? 'excluded' : (!settings.enabled ? 'disabled' : (lang ? 'loading' : 'no-languages'))
        });
      }

      await writeTabState(tabId, state);
      const config = makeConfig(state, settings);
      broadcastConfig(tabId, config);
      return { ok: true, config: config };
    }

    if (!state) {
      let lang = null;
      if (pool.length) lang = await pickLanguage(null, settings);
      state = makeTabState(tabId, {
        lang: lang,
        view: 'translated',
        excluded: false,
        host: '',
        urlKey: '',
        status: !settings.enabled ? 'disabled' : (lang ? 'loading' : 'no-languages'),
        provisional: true,
        provisionalAt: Date.now()
      });
      await writeTabState(tabId, state);
    }
    return { ok: true, config: makeConfig(state, settings) };
  });
}

async function handlePageSpa(message, sender) {
  if (!sender || !sender.tab || typeof sender.tab.id !== 'number' || (sender.frameId || 0) !== 0) {
    throw new TranslationError('BAD_REQUEST', 'Navigation updates are accepted from the top frame only.');
  }
  const tabId = sender.tab.id;
  const url = typeof message.url === 'string' && message.url ? message.url : (sender.url || '');
  const host = hostnameFromUrl(url);
  const urlKey = getNavigationKey(url);

  return withTabLock(tabId, async function () {
    const settings = await getSettings();
    const pool = enabledPool(settings);
    const previous = await readTabState(tabId);
    const excludedNow = hasExcludedHost(host, settings);
    const current = previous && !previous.excluded ? previous.lang : null;
    let lang = null;
    if (!excludedNow && pool.length) lang = await pickLanguage(current, settings);

    const state = makeTabState(tabId, {
      host: host,
      urlKey: urlKey,
      excluded: excludedNow,
      lang: excludedNow ? null : lang,
      view: 'translated',
      status: excludedNow ? 'excluded' : (!settings.enabled ? 'disabled' : (lang ? 'loading' : 'no-languages'))
    });
    await writeTabState(tabId, state);
    const config = makeConfig(state, settings);
    broadcastConfig(tabId, config);
    return { ok: true, config: config };
  });
}

function sanitizeStats(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const translated = Math.max(0, Math.floor(Number(stats.translated) || 0));
  const failed = Math.max(0, Math.floor(Number(stats.failed) || 0));
  return { translated: translated, failed: failed, total: translated + failed };
}

async function handlePageStatus(message, sender) {
  if (!sender || !sender.tab || typeof sender.tab.id !== 'number' || (sender.frameId || 0) !== 0) {
    return { ok: true, ignored: true };
  }
  if (!STATUS_VALUES.has(message.status)) {
    return { ok: false, error: { code: 'BAD_REQUEST', message: 'Unknown translation status.' } };
  }
  const tabId = sender.tab.id;
  return withTabLock(tabId, async function () {
    const state = await readTabState(tabId);
    if (!state || state.nonce !== message.nonce) return { ok: true, ignored: true };
    state.status = message.status;
    state.stats = sanitizeStats(message.stats);
    state.error = typeof message.error === 'string' && message.error.trim()
      ? message.error.trim().slice(0, 240)
      : null;
    await writeTabState(tabId, state);
    return { ok: true };
  });
}

/* Popup actions */

async function buildPopupState(tabId, pageUrl) {
  const settings = await getSettings();
  const state = await readTabState(tabId);
  const hasUrl = typeof pageUrl === 'string' && pageUrl.length > 0;
  const supported = hasUrl ? isSupportedPageUrl(pageUrl) : Boolean(state);
  const host = hasUrl ? hostnameFromUrl(pageUrl) : '';
  return {
    ok: true,
    settings: publicSettings(settings),
    view: buildPopupView(settings, state, { supported: supported, host: host })
  };
}

async function handleReroll(tabId) {
  return withTabLock(tabId, async function () {
    const settings = await getSettings();
    const state = await readTabState(tabId);
    if (!state) throw new TranslationError('NOT_READY', 'This page is still loading.');
    if (state.excluded) throw new TranslationError('EXCLUDED', 'Translation is turned off for this site.');
    const pool = enabledPool(settings);
    if (!pool.length) throw new TranslationError('NO_LANGUAGES', 'Enable at least one language in settings.');

    const nextLang = await pickLanguage(state.lang, settings);
    state.nonce = newNonce();
    state.lang = nextLang;
    state.view = 'translated';
    state.status = settings.enabled ? 'loading' : 'disabled';
    state.stats = null;
    state.error = null;
    state.provisional = false;
    await writeTabState(tabId, state);
    broadcastConfig(tabId, makeConfig(state, settings));
    return { ok: true };
  });
}

async function handleRestore(tabId) {
  return withTabLock(tabId, async function () {
    const settings = await getSettings();
    const state = await readTabState(tabId);
    if (!state) throw new TranslationError('NOT_READY', 'This page is still loading.');
    if (state.excluded) throw new TranslationError('EXCLUDED', 'Translation is turned off for this site.');
    state.view = 'original';
    state.status = settings.enabled ? 'original' : 'disabled';
    state.stats = null;
    state.error = null;
    await writeTabState(tabId, state);
    broadcastConfig(tabId, makeConfig(state, settings));
    return { ok: true };
  });
}

async function handleResume(tabId) {
  return withTabLock(tabId, async function () {
    const settings = await getSettings();
    const state = await readTabState(tabId);
    if (!state) throw new TranslationError('NOT_READY', 'This page is still loading.');
    if (state.excluded) throw new TranslationError('EXCLUDED', 'Translation is turned off for this site.');
    const pool = enabledPool(settings);
    if (!pool.length) throw new TranslationError('NO_LANGUAGES', 'Enable at least one language in settings.');

    if (!state.lang || !pool.includes(state.lang)) state.lang = await pickLanguage(state.lang, settings);
    state.nonce = newNonce();
    state.view = 'translated';
    state.status = settings.enabled ? 'loading' : 'disabled';
    state.stats = null;
    state.error = null;
    state.provisional = false;
    await writeTabState(tabId, state);
    broadcastConfig(tabId, makeConfig(state, settings));
    return { ok: true };
  });
}

/* Settings changes */

function isStateExcluded(state, settings) {
  return state.host ? isSiteExcluded(state.host, settings.excludedSites) : Boolean(state.excluded);
}

async function reconcileAllTabs(oldSettings, newSettings) {
  const pool = enabledPool(newSettings);
  let tabs;
  try {
    tabs = await chrome.tabs.query({});
  } catch (error) {
    return;
  }

  for (const tab of tabs) {
    if (!tab || typeof tab.id !== 'number') continue;
    try {
      await withTabLock(tab.id, async function () {
        const state = await readTabState(tab.id);
        if (!state) return;

        let changed = false;
        let send = false;

        const wasExcluded = Boolean(state.excluded);
        const excludedNow = isStateExcluded(state, newSettings);
        if (excludedNow !== wasExcluded) {
          state.excluded = excludedNow;
          state.view = 'translated';
          state.error = null;
          state.stats = null;
          changed = true;
          send = true;
          if (excludedNow) {
            state.lang = null;
            state.status = 'excluded';
          } else if (pool.length) {
            state.lang = await pickLanguage(state.lang, newSettings);
            state.status = newSettings.enabled ? 'loading' : 'disabled';
          } else {
            state.lang = null;
            state.status = newSettings.enabled ? 'no-languages' : 'disabled';
          }
        }

        if (oldSettings.enabled !== newSettings.enabled) {
          changed = true;
          send = true;
          if (newSettings.enabled) {
            if (state.excluded) {
              state.status = 'excluded';
            } else if (!pool.length) {
              state.lang = null;
              state.view = 'translated';
              state.status = 'no-languages';
              state.error = null;
              state.stats = null;
            } else {
              state.view = 'translated';
              state.error = null;
              state.stats = null;
              if (!state.lang || !pool.includes(state.lang)) state.lang = await pickLanguage(state.lang, newSettings);
              state.status = 'loading';
            }
          } else {
            state.status = state.excluded ? 'excluded' : 'disabled';
          }
        }

        if (!state.excluded) {
          if (!pool.length) {
            if (state.lang !== null || WORKING_STATUSES.has(state.status)) {
              state.lang = null;
              state.error = null;
              state.stats = null;
              state.status = newSettings.enabled ? 'no-languages' : 'disabled';
              changed = true;
              send = true;
            }
          } else if (!state.lang || !pool.includes(state.lang)) {
            state.lang = await pickLanguage(state.lang, newSettings);
            state.error = null;
            state.stats = null;
            changed = true;
            send = true;
            if (newSettings.enabled) {
              state.status = state.view === 'translated' ? 'loading' : 'original';
            } else {
              state.status = 'disabled';
            }
          }
        }

        if (oldSettings.translateDynamic !== newSettings.translateDynamic) send = true;
        if (changed) await writeTabState(tab.id, state);
        if (send) broadcastConfig(tab.id, makeConfig(state, newSettings));
      });
    } catch (error) {
      console.warn('[WhatLanguage] Could not update tab state', tab.id, error);
    }
  }
}

async function handleSettingsUpdate(patch) {
  return withSettingsLock(async function () {
    const oldSettings = await getSettings();
    const cleanPatch = sanitizePatch(patch);
    const newSettings = normalizeSettings(Object.assign({}, oldSettings, cleanPatch));
    await chrome.storage.local.set({ settings: newSettings });
    updateSettingsCache(newSettings);
    if (!settingsEqual(oldSettings, newSettings)) {
      await reconcileAllTabs(oldSettings, newSettings);
    }
    return { ok: true, settings: publicSettings(newSettings) };
  });
}

/* Translation provider routing */

const providerHealth = {
  google: 0,
  mymemory: 0
};
let lastAutoError = null;

function canFallback(error) {
  return Boolean(error) && ['NETWORK', 'TIMEOUT', 'RATE_LIMITED', 'UNAVAILABLE', 'BAD_RESPONSE', 'UNSUPPORTED_LANGUAGE'].includes(error.code);
}

function markProviderFailure(providerId, error) {
  if (!canFallback(error)) return;
  const now = Date.now();
  if (providerId === 'mymemory') {
    const quotaLike = error.code === 'RATE_LIMITED';
    providerHealth.mymemory = now + (quotaLike ? MYMEMORY_QUOTA_DOWN_MS : MYMEMORY_AUTO_DOWN_MS);
  } else {
    providerHealth[providerId] = now + GOOGLE_AUTO_DOWN_MS;
  }
}

async function attemptProvider(providerId, texts, language) {
  const provider = PROVIDERS[providerId];
  if (!provider) throw new TranslationError('BAD_REQUEST', 'Unknown translation provider.');
  const targetCode = providerId === 'google' ? language.google : language.mymemory;
  const limiter = providerLimiters[providerId];
  const release = limiter ? await limiter.acquire() : null;
  let result;
  try {
    result = await provider.translate(texts, targetCode);
  } catch (error) {
    const normalized = error instanceof TranslationError
      ? error
      : new TranslationError('UNAVAILABLE', null, { provider: providerId, cause: error });
    if (!normalized.provider) normalized.provider = providerId;
    markProviderFailure(providerId, normalized);
    throw normalized;
  } finally {
    if (release) release();
  }

  const failures = Array.isArray(result.failures) ? result.failures : [];
  if (failures.length >= texts.length) {
    const firstError = failures[0] && failures[0].error
      ? failures[0].error
      : new TranslationError('UNAVAILABLE', null, { provider: providerId });
    markProviderFailure(providerId, firstError);
    throw firstError;
  }

  if (result.quotaExhausted) {
    providerHealth.mymemory = Date.now() + MYMEMORY_QUOTA_DOWN_MS;
  } else if (failures.length === 0) {
    providerHealth[providerId] = 0;
  }
  return { translations: result.translations, failures: failures };
}

async function translateWithRouting(texts, language, settings) {
  const mode = settings.provider;

  if (mode === 'google' || mode === 'mymemory') {
    return attemptProvider(mode, texts, language);
  }

  const now = Date.now();
  const googleDown = providerHealth.google > now;
  const myMemoryDown = providerHealth.mymemory > now;
  if (googleDown && myMemoryDown) {
    throw lastAutoError || new TranslationError('UNAVAILABLE', 'Translation services are temporarily unavailable. Try again shortly.');
  }

  let order;
  if (googleDown) order = ['mymemory', 'google'];
  else if (myMemoryDown) order = ['google'];
  else order = ['google', 'mymemory'];

  let lastError = null;
  for (let i = 0; i < order.length; i++) {
    const providerId = order[i];
    if (i > 0 && providerHealth[providerId] > Date.now()) continue;
    try {
      return await attemptProvider(providerId, texts, language);
    } catch (error) {
      const normalized = error instanceof TranslationError
        ? error
        : new TranslationError('UNAVAILABLE', null, { provider: providerId, cause: error });
      lastError = normalized;
      lastAutoError = normalized;
      if (!canFallback(normalized)) throw normalized;
    }
  }
  throw lastError || new TranslationError('UNAVAILABLE', null);
}

async function handleTranslateBatch(message) {
  const texts = message.texts;
  if (!Array.isArray(texts) || !texts.length || texts.length > 64 || texts.some(function (text) {
    return typeof text !== 'string' || !text.length || text.length > 1200;
  })) {
    throw new TranslationError('BAD_REQUEST', null);
  }
  const language = WL_LANGUAGES.getLanguage(message.targetLang);
  if (!language) throw new TranslationError('UNSUPPORTED_LANGUAGE', null);

  await loadTranslationCache();

  const translations = new Array(texts.length).fill(null);
  const missingUnique = [];
  const positionsByText = new Map();

  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    const cached = getCachedTranslation(language.code, text);
    if (cached !== null) {
      translations[i] = cached;
      continue;
    }
    let positions = positionsByText.get(text);
    if (!positions) {
      positions = [];
      positionsByText.set(text, positions);
      missingUnique.push(text);
    }
    positions.push(i);
  }

  if (!missingUnique.length) {
    return { ok: true, translations: translations, failures: [] };
  }

  // Settings are only needed when a provider request is actually required, so
  // fully cached batches never touch settings storage.
  const settings = await getSettings();

  function hasAnyTranslation() {
    return translations.some(function (value) { return typeof value === 'string' && value.trim().length > 0; });
  }

  try {
    const result = await translateWithRouting(missingUnique, language, settings);
    const failures = [];
    const handledFailureIndexes = new Set();

    for (let i = 0; i < missingUnique.length; i++) {
      const translated = result.translations ? result.translations[i] : null;
      if (typeof translated === 'string' && translated.trim().length > 0) {
        const indices = positionsByText.get(missingUnique[i]) || [];
        for (const index of indices) translations[index] = translated;
        setCachedTranslation(language.code, missingUnique[i], translated);
      }
    }

    for (const failure of (Array.isArray(result.failures) ? result.failures : [])) {
      if (!failure || typeof failure.index !== 'number') continue;
      handledFailureIndexes.add(failure.index);
      const text = missingUnique[failure.index];
      if (text === undefined) continue;
      const indices = positionsByText.get(text) || [];
      const error = toPublicError(failure.error || new TranslationError('UNAVAILABLE', null));
      for (const index of indices) failures.push({ index: index, error: error });
    }

    // Defensive: if a provider omitted a slot without marking it failed, report
    // it as a retryable failure rather than silently dropping the segment.
    for (let i = 0; i < missingUnique.length; i++) {
      if (handledFailureIndexes.has(i)) continue;
      const translated = result.translations ? result.translations[i] : null;
      if (typeof translated === 'string' && translated.trim().length > 0) continue;
      const indices = positionsByText.get(missingUnique[i]) || [];
      const error = toPublicError(new TranslationError('BAD_RESPONSE', 'The translation service returned an empty result for some text.'));
      for (const index of indices) failures.push({ index: index, error: error });
    }
    failures.sort(function (a, b) { return a.index - b.index; });

    if (!hasAnyTranslation()) {
      const firstFailure = result.failures && result.failures[0] && result.failures[0].error;
      return {
        ok: false,
        error: toPublicError(firstFailure || new TranslationError('UNAVAILABLE', null))
      };
    }

    return { ok: true, translations: translations, failures: failures };
  } catch (error) {
    const publicError = toPublicError(error);
    if (!hasAnyTranslation()) return { ok: false, error: publicError };
    const failures = [];
    for (const text of missingUnique) {
      const indices = positionsByText.get(text) || [];
      for (const index of indices) failures.push({ index: index, error: publicError });
    }
    failures.sort(function (a, b) { return a.index - b.index; });
    return { ok: true, translations: translations, failures: failures };
  }
}

// Cache-only lookup used by the content engine before requesting a provider.
// It never calls a provider and never blocks on settings or network state.
async function handleTranslateCacheLookup(message) {
  const texts = message.texts;
  if (!Array.isArray(texts) || !texts.length || texts.length > 64 || texts.some(function (text) {
    return typeof text !== 'string' || !text.length || text.length > 1200;
  })) {
    throw new TranslationError('BAD_REQUEST', null);
  }
  const language = WL_LANGUAGES.getLanguage(message.targetLang);
  if (!language) throw new TranslationError('UNSUPPORTED_LANGUAGE', null);

  await loadTranslationCache();
  const translations = new Array(texts.length).fill(null);
  for (let i = 0; i < texts.length; i++) {
    const cached = getCachedTranslation(language.code, texts[i]);
    if (cached !== null) translations[i] = cached;
  }
  return { ok: true, translations: translations };
}

// Begin loading persisted translation memory as soon as the worker wakes, in
// parallel with page initialization, so early lookups do not wait for storage.
loadTranslationCache().catch(function () {});

/* Runtime messages */

function requireTabId(message) {
  const tabId = Number(message.tabId);
  if (!Number.isInteger(tabId) || tabId < 0) throw new TranslationError('BAD_REQUEST', 'A valid tab is required.');
  return tabId;
}

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'page:init':
      return handlePageInit(message, sender);
    case 'page:spa':
      return handlePageSpa(message, sender);
    case 'page:status':
      return handlePageStatus(message, sender);
    case 'popup:getState': {
      const tabId = requireTabId(message);
      return buildPopupState(tabId, typeof message.url === 'string' ? message.url : '');
    }
    case 'popup:reroll': {
      const tabId = requireTabId(message);
      const result = await handleReroll(tabId);
      return Object.assign(result, await buildPopupState(tabId, typeof message.url === 'string' ? message.url : ''));
    }
    case 'popup:restore': {
      const tabId = requireTabId(message);
      const result = await handleRestore(tabId);
      return Object.assign(result, await buildPopupState(tabId, typeof message.url === 'string' ? message.url : ''));
    }
    case 'popup:resume': {
      const tabId = requireTabId(message);
      const result = await handleResume(tabId);
      return Object.assign(result, await buildPopupState(tabId, typeof message.url === 'string' ? message.url : ''));
    }
    case 'settings:get': {
      const settings = await getSettings();
      return { ok: true, settings: publicSettings(settings) };
    }
    case 'settings:update':
      return handleSettingsUpdate(message.patch);
    case 'translate:batch':
      return handleTranslateBatch(message);
    case 'translate:cache-lookup':
      return handleTranslateCacheLookup(message);
    default:
      return { ok: false, error: { code: 'BAD_REQUEST', message: 'Unknown request.' } };
  }
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || typeof message.type !== 'string') return false;
  handleMessage(message, sender).then(function (response) {
    sendResponse(response);
  }).catch(function (error) {
    console.warn('[WhatLanguage] Request failed:', message.type, error);
    sendResponse({ ok: false, error: toPublicError(error) });
  });
  return true;
});

/* Tab lifecycle */

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  if (!changeInfo || changeInfo.status !== 'complete') return;
  // A document finished loading. If it is a new document, its top-frame content
  // script reports page:init (which replaces the state) or, for pages where
  // content scripts cannot run (PDFs, error pages, ...), there is no script at
  // all and the old document's state must go. Same-document hash navigations
  // also fire loading/complete without a page:init, so ask the live top-frame
  // content script whether its navigation key still matches the stored state.
  withTabLock(tabId, async function () {
    const state = await readTabState(tabId);
    if (!state) return;
    const now = Date.now();
    if (state.provisional && now - (Number(state.provisionalAt) || 0) < PROVISIONAL_ADOPT_MS) return;
    let probe = null;
    try {
      probe = await chrome.tabs.sendMessage(tabId, { type: 'page:probe' }, { frameId: 0 });
    } catch (error) {
      probe = null;
    }
    if (probe && probe.ok && typeof probe.navKey === 'string' && probe.navKey && probe.navKey === state.urlKey) return;
    await removeTabState(tabId);
  }).catch(function () {});
});

chrome.tabs.onRemoved.addListener(function (tabId) {
  withTabLock(tabId, async function () {
    await removeTabState(tabId);
  }).catch(function () {});
});

if (chrome.storage && chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
  chrome.storage.onChanged.addListener(function (changes, areaName) {
    if (areaName === 'local' && changes && changes.settings) {
      settingsCacheEpoch++;
      settingsCache = null;
    }
  });
}

chrome.runtime.onInstalled.addListener(function () {
  ensureSettings().catch(function (error) { console.warn('[WhatLanguage] Install setup failed', error); });
});

chrome.runtime.onStartup.addListener(function () {
  ensureSettings().catch(function (error) { console.warn('[WhatLanguage] Startup setup failed', error); });
});
