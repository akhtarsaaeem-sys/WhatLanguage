(function (root, factory) {
  const languages = root.WL_LANGUAGES || (typeof require === 'function' ? require('./languages.js') : null);
  const api = factory(languages);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WL_SETTINGS = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (languages) {
  'use strict';

  if (!languages) throw new Error('WL_LANGUAGES must be loaded before WL_SETTINGS');

  const VERSION = 1;
  const PROVIDERS = ['auto', 'google', 'mymemory'];
  const CODES = languages.CODES;
  const LANGUAGE_MAP = languages.LANGUAGE_MAP;

  function makeDefaultSettings() {
    return {
      version: VERSION,
      enabled: true,
      enabledLanguages: CODES.slice(),
      excludedSites: [],
      translateDynamic: true,
      avoidRepeat: true,
      provider: 'auto'
    };
  }

  function uniqueValidLanguages(list) {
    if (!Array.isArray(list)) return CODES.slice();
    const present = new Set(list);
    return CODES.filter(function (code) { return present.has(code); });
  }

  function normalizeSite(raw) {
    if (typeof raw !== 'string') return '';
    let value = raw.trim().toLowerCase();
    if (!value) return '';
    if (/^[\/?#]/.test(value)) return '';
    value = value.replace(/^(?:\*\.|\.)+/, '');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
    let url;
    try {
      url = new URL(value);
    } catch (error) {
      return '';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    let host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (host.startsWith('www.')) host = host.slice(4);
    if (!host || host.startsWith('.') || host.includes('..') || /[\s*]/.test(host)) return '';
    if (!/^[a-z0-9.-]+$/.test(host) && !/^\[[0-9a-f:]+\]$/.test(host)) return '';
    return host;
  }

  function normalizeExcludedSites(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const result = [];
    for (const item of list) {
      const host = normalizeSite(item);
      if (host && !seen.has(host)) {
        seen.add(host);
        result.push(host);
      }
    }
    return result;
  }

  function normalizeSettings(raw) {
    const defaults = makeDefaultSettings();
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
      version: VERSION,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : defaults.enabled,
      enabledLanguages: uniqueValidLanguages(input.enabledLanguages),
      excludedSites: normalizeExcludedSites(input.excludedSites),
      translateDynamic: typeof input.translateDynamic === 'boolean' ? input.translateDynamic : defaults.translateDynamic,
      avoidRepeat: typeof input.avoidRepeat === 'boolean' ? input.avoidRepeat : defaults.avoidRepeat,
      provider: PROVIDERS.includes(input.provider) ? input.provider : defaults.provider
    };
  }

  function enabledPool(settings) {
    const enabled = new Set(normalizeSettings(settings).enabledLanguages);
    return CODES.filter(function (code) { return enabled.has(code); });
  }

  function canonicalHost(host) {
    if (typeof host !== 'string') return '';
    let value = host.trim().toLowerCase().replace(/\.$/, '');
    if (value.startsWith('www.')) value = value.slice(4);
    return value;
  }

  function hostnameFromUrl(href) {
    if (typeof href !== 'string' || !href) return '';
    try {
      const url = new URL(href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      return canonicalHost(url.hostname);
    } catch (error) {
      return '';
    }
  }

  function isSupportedPageUrl(href) {
    if (typeof href !== 'string' || !href) return false;
    try {
      const url = new URL(href);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch (error) {
      return false;
    }
  }

  function isSiteExcluded(host, excludedSites) {
    const target = canonicalHost(host);
    if (!target || !Array.isArray(excludedSites)) return false;
    for (const rawSite of excludedSites) {
      const site = normalizeSite(rawSite);
      if (site && (target === site || target.endsWith('.' + site))) return true;
    }
    return false;
  }

  const IGNORED_QUERY_PARAMS = new Set([
    'fbclid', 'gclid', 'dclid', 'msclkid', 'igshid', 'mc_cid', 'mc_eid',
    'rdt', 'share_id', 'ref_src', 'ref_url', 'si'
  ]);
  const YOUTUBE_IGNORED_PARAMS = new Set(['t', 'feature', 'pp', 'ab_channel']);

  function isIgnoredQueryParam(key, host) {
    const name = key.toLowerCase();
    if (name.startsWith('utm_') || IGNORED_QUERY_PARAMS.has(name)) return true;
    if ((host === 'youtube.com' || host.endsWith('.youtube.com')) && YOUTUBE_IGNORED_PARAMS.has(name)) return true;
    return false;
  }

  function getNavigationKey(href) {
    let url;
    try {
      url = new URL(href);
    } catch (error) {
      return typeof href === 'string' ? href : '';
    }
    const host = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const params = [];
    for (const entry of url.searchParams) {
      if (!isIgnoredQueryParam(entry[0], host)) params.push([entry[0], entry[1]]);
    }
    params.sort(function (a, b) {
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    });
    const query = params.length
      ? '?' + params.map(function (entry) {
          return encodeURIComponent(entry[0]) + '=' + encodeURIComponent(entry[1]);
        }).join('&')
      : '';
    const hash = /^#!?\//.test(url.hash) ? url.hash : '';
    return url.origin + path + query + hash;
  }

  function publicSettings(settings) {
    return normalizeSettings(settings);
  }

  function buildPopupView(settings, tabState, tabInfo) {
    const safeSettings = normalizeSettings(settings || {});
    const info = tabInfo && typeof tabInfo === 'object' ? tabInfo : {};
    const pool = enabledPool(safeSettings);
    const state = tabState && tabState.initialised ? tabState : null;
    const supported = info.supported !== false;
    const host = canonicalHost(typeof info.host === 'string' ? info.host : '');
    const excluded = info.excluded === true
      || (host ? isSiteExcluded(host, safeSettings.excludedSites) : false)
      || Boolean(state && state.excluded);
    const lang = state && state.lang && pool.includes(state.lang) ? state.lang : null;

    let status;
    if (!supported) status = 'unsupported';
    else if (!safeSettings.enabled) status = 'disabled';
    else if (excluded) status = 'excluded';
    else if (!pool.length) status = 'no-languages';
    else if (!state) status = 'loading';
    else if (state.view !== 'translated') status = 'original';
    else if (['translated', 'partial', 'error', 'empty'].includes(state.status)) status = state.status;
    else status = 'translating';

    const hasPageSession = supported && safeSettings.enabled && !excluded && pool.length > 0;
    const canReroll = hasPageSession && Boolean(state);
    const canToggleOriginal = hasPageSession && Boolean(state) && Boolean(state.lang)
      && ['translated', 'translating', 'partial', 'error', 'empty', 'original'].includes(status);
    const stats = state && state.stats && typeof state.stats === 'object'
      ? {
          translated: Number(state.stats.translated) || 0,
          failed: Number(state.stats.failed) || 0,
          total: Number(state.stats.total) || 0
        }
      : null;
    const error = ['partial', 'error'].includes(status)
      ? (state && typeof state.error === 'string' && state.error ? state.error : 'Some content could not be translated.')
      : '';

    return {
      status: status,
      lang: lang,
      view: state ? state.view : 'translated',
      stats: stats,
      error: error,
      supported: supported,
      excluded: excluded,
      enabled: safeSettings.enabled,
      poolCount: pool.length,
      totalLanguages: CODES.length,
      canReroll: canReroll,
      canToggleOriginal: canToggleOriginal,
      originalLabel: status === 'original' ? 'translation' : 'original',
      buttonsBusy: Boolean(state && state.status === 'loading' && status === 'translating'),
      hasState: Boolean(state)
    };
  }

  return {
    VERSION: VERSION,
    PROVIDERS: PROVIDERS,
    CODES: CODES,
    makeDefaultSettings: makeDefaultSettings,
    normalizeSettings: normalizeSettings,
    enabledPool: enabledPool,
    normalizeSite: normalizeSite,
    canonicalHost: canonicalHost,
    hostnameFromUrl: hostnameFromUrl,
    isSupportedPageUrl: isSupportedPageUrl,
    isSiteExcluded: isSiteExcluded,
    getNavigationKey: getNavigationKey,
    publicSettings: publicSettings,
    buildPopupView: buildPopupView
  };
});
