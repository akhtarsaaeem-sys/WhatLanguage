(function () {
  'use strict';

  const translatorApi = window.WL_DOM;
  const settingsApi = window.WL_SETTINGS;
  if (!translatorApi || !settingsApi) return;

  const getNavigationKey = settingsApi.getNavigationKey;
  const isTopFrame = window === window.top;
  const NAV_POLL_MS = 450;
  const MAX_INIT_RETRIES = 5;
  const BATCH_RETRIES = 2;
  const CACHE_LOOKUP_TIMEOUT_MS = 200;

  let engine = null;
  let config = null;
  let configKey = '';
  let initialized = false;
  let initializing = false;
  let initRetries = 0;
  let invalidated = false;
  let lastNavKey = getNavigationKey(location.href);
  let navTimer = null;
  let hasCachedTranslations = false;

  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function teardown() {
    if (invalidated) return;
    invalidated = true;
    if (navTimer !== null) {
      clearInterval(navTimer);
      navTimer = null;
    }
    if (engine) {
      try { engine.stop(); } catch (error) { /* page is going away */ }
    }
  }

  function runtimeAvailable() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (error) {
      return false;
    }
  }

  function sendToBackground(message) {
    return new Promise(function (resolve) {
      if (invalidated) return resolve(null);
      if (!runtimeAvailable()) {
        teardown();
        return resolve(null);
      }
      try {
        chrome.runtime.sendMessage(message).then(function (response) {
          resolve(response);
        }, function (error) {
          if (error && /Extension context invalidated/i.test(String(error.message || error))) teardown();
          resolve(null);
        });
      } catch (error) {
        if (error && /Extension context invalidated/i.test(String(error.message || error))) teardown();
        resolve(null);
      }
    });
  }

  async function translateBatchWithRetry(texts, lang) {
    for (let attempt = 0; attempt <= BATCH_RETRIES; attempt++) {
      const response = await sendToBackground({
        type: 'translate:batch',
        texts: texts,
        targetLang: lang
      });
      if (response && response.ok && Array.isArray(response.translations)
        && response.translations.some(function (value) { return typeof value === 'string' && value.trim(); })) {
        // Successful provider results are stored in the worker's cache, so
        // later dynamic batches can try the immediate cache-hit path.
        hasCachedTranslations = true;
      }
      if (response && typeof response === 'object') return response;
      if (invalidated) break;
      if (attempt < BATCH_RETRIES) await delay(300 * (attempt + 1));
    }
    return {
      ok: false,
      error: { code: 'NETWORK', message: "Couldn't reach the translation service." }
    };
  }

  function reportStatus(phase, stats, error, nonce) {
    if (!isTopFrame || invalidated || !nonce) return;
    sendToBackground({
      type: 'page:status',
      nonce: nonce,
      status: phase,
      stats: stats,
      error: error || null
    });
  }

  // Reads already-cached translations from the service worker without waiting
  // for any provider request. The timeout only protects against a stalled
  // worker: a timeout is treated as a cache miss and translation proceeds.
  function lookupCached(texts, lang) {
    // With an empty cache there is nothing to look up; go straight to the
    // provider instead of paying for an extra worker round trip on cold visits.
    if (!hasCachedTranslations) return Promise.resolve(null);
    return new Promise(function (resolve) {
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }
      const timer = setTimeout(function () { finish(null); }, CACHE_LOOKUP_TIMEOUT_MS);
      sendToBackground({
        type: 'translate:cache-lookup',
        texts: texts,
        targetLang: lang
      }).then(function (response) {
        if (response && response.ok && Array.isArray(response.translations)
          && response.translations.some(function (value) { return typeof value === 'string' && value.trim(); })) {
          hasCachedTranslations = true;
        }
        finish(response);
      });
    });
  }

  function getEngine() {
    if (!engine) {
      engine = translatorApi.createEngine({
        translateBatch: translateBatchWithRetry,
        lookupCached: lookupCached,
        onStatus: reportStatus
      });
    }
    return engine;
  }

  function computeConfigKey(next) {
    return [
      next.nonce || '',
      next.lang || '',
      next.view || '',
      next.active ? '1' : '0',
      next.translateDynamic === false ? '0' : '1'
    ].join('|');
  }

  function applyConfig(next) {
    if (!next || typeof next !== 'object') return;
    if (typeof next.hasCachedTranslations === 'boolean') hasCachedTranslations = next.hasCachedTranslations;
    const key = computeConfigKey(next);
    if (key === configKey) return;

    const previous = config;
    config = next;
    configKey = key;

    if (!next.active || !next.lang) {
      if (engine && engine.isActive()) engine.stop();
      return;
    }

    const engineInstance = getEngine();
    const opts = {
      nonce: next.nonce || null,
      translateDynamic: next.translateDynamic !== false
    };

    if (
      previous && previous.active && previous.lang === next.lang && previous.nonce === next.nonce
      && engineInstance.isActive()
    ) {
      engineInstance.setDynamic(opts.translateDynamic);
      return;
    }

    engineInstance.start(next.lang, opts);
  }

  function checkNavigation(force) {
    if (!isTopFrame || invalidated) return;
    if (!initialized) return;
    const currentKey = getNavigationKey(location.href);
    if (!force && currentKey === lastNavKey) return;
    lastNavKey = currentKey;
    sendToBackground({ type: 'page:spa', url: location.href }).then(function (response) {
      if (response && response.ok && response.config) applyConfig(response.config);
    });
  }

  async function initialize() {
    if (invalidated || initializing || initialized) return;
    initializing = true;
    const requestUrl = location.href;
    const requestKey = getNavigationKey(requestUrl);
    const response = await sendToBackground({ type: 'page:init', url: requestUrl });
    initializing = false;

    if (invalidated) return;

    if (response && response.ok && response.config) {
      initialized = true;
      initRetries = 0;
      lastNavKey = requestKey;
      if (isTopFrame && getNavigationKey(location.href) !== requestKey) {
        // A client-side navigation happened before the first reply arrived.
        checkNavigation();
        return;
      }
      applyConfig(response.config);
      return;
    }

    if (initRetries < MAX_INIT_RETRIES) {
      initRetries += 1;
      setTimeout(initialize, 350 * initRetries);
    }
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (invalidated || !message) return;
    if (message.type === 'page:probe') {
      // Used by the service worker to tell same-document navigations apart from
      // real navigations when a tab reports that loading completed.
      if (!isTopFrame) return;
      sendResponse({ ok: true, navKey: getNavigationKey(location.href), url: location.href });
      return;
    }
    if (message.type !== 'tab:config') return;
    applyConfig(message.config);
  });

  if (isTopFrame) {
    navTimer = setInterval(checkNavigation, NAV_POLL_MS);
    window.addEventListener('popstate', function () { checkNavigation(); });
    window.addEventListener('hashchange', function () { checkNavigation(); });
    window.addEventListener('pageshow', function (event) {
      // A back/forward-cache restore revives this document without a page:init.
      // Treat it like a fresh page load so the tab state and language match again.
      if (event && event.persisted) checkNavigation(true);
      else checkNavigation();
    });
  }

  initialize();
})();
