(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WL_PROVIDERS = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MESSAGES = {
    NETWORK: "Couldn't reach the translation service.",
    TIMEOUT: 'The translation service took too long to respond.',
    RATE_LIMITED: 'The translation service is busy or its free limit has been reached. Try again shortly.',
    UNAVAILABLE: 'The translation service is temporarily unavailable.',
    BAD_RESPONSE: 'The translation service returned an unexpected response.',
    UNSUPPORTED_LANGUAGE: "This language isn't supported by the translation service.",
    TEXT_TOO_LONG: 'A text segment was too long for the translation service.',
    BAD_REQUEST: 'The translation request was not valid.'
  };

  class TranslationError extends Error {
    constructor(code, message, details) {
      super(message || MESSAGES[code] || MESSAGES.UNAVAILABLE);
      this.name = 'TranslationError';
      this.code = typeof code === 'string' && code ? code : 'UNAVAILABLE';
      this.userMessage = message || MESSAGES[this.code] || MESSAGES.UNAVAILABLE;
      this.provider = details && details.provider ? details.provider : null;
      this.status = details && details.status ? details.status : null;
      if (details && details.cause) this.cause = details.cause;
    }
  }

  function normalizeError(error, provider) {
    if (error instanceof TranslationError) {
      if (!error.provider && provider) error.provider = provider;
      return error;
    }
    const message = error && typeof error.message === 'string' ? error.message : 'Unknown error';
    return new TranslationError('UNAVAILABLE', MESSAGES.UNAVAILABLE, { provider: provider, cause: error, internalMessage: message });
  }

  function toPublicError(error) {
    const normalized = normalizeError(error, null);
    return { code: normalized.code, message: normalized.userMessage };
  }

  async function fetchWithTimeout(url, options, timeoutMs, provider) {
    const controller = new AbortController();
    const timer = setTimeout(function () { controller.abort(); }, timeoutMs);
    try {
      return await fetch(url, Object.assign({}, options, {
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit'
      }));
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new TranslationError('TIMEOUT', MESSAGES.TIMEOUT, { provider: provider, cause: error });
      }
      throw new TranslationError('NETWORK', MESSAGES.NETWORK, { provider: provider, cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  async function readGoogleResponse(response) {
    const raw = await response.text();
    let data;
    try {
      data = JSON.parse(raw.replace(/^\)\]\}'[^\n]*\n?/, ''));
    } catch (error) {
      throw new TranslationError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE, { provider: 'google', status: response.status, cause: error });
    }
    return data;
  }

  function parseGoogleTranslations(data, expectedCount) {
    let rows = data;
    if (Array.isArray(rows) && rows.length === 2 && typeof rows[0] === 'string' && typeof rows[1] === 'string') {
      rows = [rows];
    }
    if (!Array.isArray(rows) || rows.length !== expectedCount) {
      throw new TranslationError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE, { provider: 'google' });
    }
    const translations = [];
    for (const row of rows) {
      if (typeof row === 'string' && row) {
        translations.push(row);
      } else if (Array.isArray(row) && typeof row[0] === 'string' && row[0]) {
        translations.push(row[0]);
      } else {
        throw new TranslationError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE, { provider: 'google' });
      }
    }
    return translations;
  }

  const GOOGLE_MISSING_RETRY_ROUNDS = 2;
  const GOOGLE_RETRY_DELAY_MS = 160;

  function waitMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // The free web endpoint occasionally answers HTTP 200 with empty
  // translations for part of a multi-text batch (for example ["", "en"] or [""]).
  // Those slots are recoverable, so parse them as missing instead of discarding
  // the whole batch.
  function parseGoogleRowsLenient(data, expectedCount) {
    let rows = data;
    if (Array.isArray(rows) && rows.length === 2 && typeof rows[0] === 'string' && typeof rows[1] === 'string') {
      rows = [rows];
    }
    if (!Array.isArray(rows) || rows.length !== expectedCount) {
      throw new TranslationError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE, { provider: 'google' });
    }
    const out = new Array(expectedCount).fill(null);
    for (let i = 0; i < expectedCount; i++) {
      const row = rows[i];
      if (typeof row === 'string') {
        if (row.trim()) out[i] = row;
        continue;
      }
      if (Array.isArray(row)) {
        const value = row[0];
        if (typeof value === 'string') {
          if (value.trim()) out[i] = value;
          continue;
        }
        if (value === null || value === undefined) continue;
      }
      if (row === null || row === undefined) continue;
      throw new TranslationError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE, { provider: 'google' });
    }
    return out;
  }

  async function requestGoogleRows(texts, targetCode) {
    const body = new URLSearchParams();
    for (const text of texts) body.append('q', text);

    const endpoint = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=' + encodeURIComponent(targetCode);
    let response;
    try {
      response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body.toString()
      }, 15000, 'google');
    } catch (error) {
      throw normalizeError(error, 'google');
    }

    if (!response.ok) {
      let code = 'UNAVAILABLE';
      if (response.status === 429) code = 'RATE_LIMITED';
      else if (response.status === 413) code = 'TEXT_TOO_LONG';
      else if (response.status === 400) code = 'BAD_RESPONSE';
      throw new TranslationError(code, null, { provider: 'google', status: response.status });
    }

    const data = await readGoogleResponse(response);
    return parseGoogleRowsLenient(data, texts.length);
  }

  // Free, keyless Google Translate web endpoint. It takes multiple q values and
  // returns one [translation, detectedSource] pair per input in the same order.
  // Empty slots are retried: first for the missing items together, then one by
  // one, before being reported as honest per-item failures.
  async function translateGoogle(texts, targetCode) {
    if (!Array.isArray(texts) || !texts.length) return { translations: [], failures: [] };
    const results = new Array(texts.length).fill(null);
    let pending = texts.map(function (_, index) { return index; });
    let transportError = null;

    for (let round = 0; round <= GOOGLE_MISSING_RETRY_ROUNDS && pending.length; round++) {
      if (round > 0) await waitMs(GOOGLE_RETRY_DELAY_MS * round);
      const nothingYet = results.every(function (value) { return value === null; });
      try {
        const stillMissing = [];
        if (round < GOOGLE_MISSING_RETRY_ROUNDS || pending.length === 1) {
          const rows = await requestGoogleRows(pending.map(function (index) { return texts[index]; }), targetCode);
          pending.forEach(function (index, position) {
            if (rows[position] !== null) results[index] = rows[position];
            else stillMissing.push(index);
          });
        } else {
          // Last round: ask for each remaining text on its own. A single empty
          // answer is much rarer than an empty slot inside a large batch.
          for (const index of pending) {
            const rows = await requestGoogleRows([texts[index]], targetCode);
            if (rows[0] !== null) results[index] = rows[0];
            else stillMissing.push(index);
          }
        }
        pending = stillMissing;
      } catch (error) {
        const normalized = normalizeError(error, 'google');
        // If the very first attempt failed, let routing handle a provider-level
        // failure (Auto can fall back or cool down). Once some texts succeeded,
        // keep them and report only the still-missing ones as failed.
        if (round === 0 && nothingYet && pending.length === texts.length) throw normalized;
        transportError = normalized;
        break;
      }
    }

    const failures = pending.map(function (index) {
      return {
        index: index,
        error: transportError
          || new TranslationError('BAD_RESPONSE', 'The translation service returned an empty result for some text.', { provider: 'google' })
      };
    });
    return { translations: results, failures: failures };
  }

  function assertMyMemoryText(value) {
    return typeof value === 'string' && value.trim().length > 0;
  }

  async function translateMyMemoryText(text, targetCode) {
    const endpoint = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text)
      + '&langpair=' + encodeURIComponent('Autodetect|' + targetCode);
    const response = await fetchWithTimeout(endpoint, { method: 'GET' }, 12000, 'mymemory');

    if (!response.ok) {
      if (response.status === 429) {
        throw new TranslationError('RATE_LIMITED', "MyMemory's free daily limit has been reached. Try again later or choose another translation service.", { provider: 'mymemory', status: 429 });
      }
      if (response.status === 400) {
        throw new TranslationError('BAD_REQUEST', null, { provider: 'mymemory', status: 400 });
      }
      throw new TranslationError('UNAVAILABLE', null, { provider: 'mymemory', status: response.status });
    }

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw new TranslationError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE, { provider: 'mymemory', cause: error });
    }
    if (!payload || typeof payload !== 'object') {
      throw new TranslationError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE, { provider: 'mymemory' });
    }

    const status = Number(payload.responseStatus);
    const translated = payload.responseData && payload.responseData.translatedText;
    const details = typeof payload.responseDetails === 'string' ? payload.responseDetails : '';
    const probe = (details + ' ' + (typeof translated === 'string' ? translated : '')).trim();

    if (/PLEASE SELECT TWO DISTINCT LANGUAGES/i.test(probe)) {
      // The text already is in the target language; count it as unchanged.
      return { text: text, quotaExhausted: payload.quotaFinished === true };
    }
    if (status === 200 && assertMyMemoryText(translated)) {
      return { text: translated, quotaExhausted: payload.quotaFinished === true };
    }

    if (/USED ALL AVAILABLE FREE TRANSLATIONS|QUOTA/i.test(probe) || status === 429) {
      throw new TranslationError('RATE_LIMITED', "MyMemory's free daily limit has been reached. Try again later or choose another translation service.", { provider: 'mymemory' });
    }
    if (/INVALID LANGUAGE PAIR|NOT SUPPORTED|INVALID TARGET|INVALID SOURCE/i.test(probe)) {
      throw new TranslationError('UNSUPPORTED_LANGUAGE', "This language isn't supported by MyMemory.", { provider: 'mymemory' });
    }
    if (/QUERY LENGTH LIMIT/i.test(probe)) {
      throw new TranslationError('TEXT_TOO_LONG', 'A text segment was too long for MyMemory.', { provider: 'mymemory' });
    }
    throw new TranslationError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE, { provider: 'mymemory' });
  }

  // MyMemory's free API has no batch parameter and a 500-character request limit.
  // Input segments arrive pre-split, so each one becomes a small GET request.
  async function translateMyMemory(texts, targetCode) {
    if (!Array.isArray(texts) || !texts.length) return { translations: [], failures: [] };

    const translations = new Array(texts.length).fill(null);
    const failures = [];
    const concurrency = Math.min(4, texts.length);
    let nextIndex = 0;
    let stopError = null;
    let quotaExhausted = false;

    async function worker() {
      while (!stopError) {
        const index = nextIndex++;
        if (index >= texts.length) return;
        try {
          const result = await translateMyMemoryText(texts[index], targetCode);
          translations[index] = result.text;
          if (result.quotaExhausted) quotaExhausted = true;
        } catch (error) {
          const normalized = normalizeError(error, 'mymemory');
          failures.push({ index: index, error: normalized });
          if (normalized.code === 'RATE_LIMITED' || normalized.code === 'UNSUPPORTED_LANGUAGE' || normalized.code === 'TEXT_TOO_LONG') {
            if (!stopError) stopError = normalized;
          }
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, worker));

    const failedIndexes = new Set(failures.map(function (failure) { return failure.index; }));
    for (let index = 0; index < texts.length; index++) {
      if (translations[index] !== null || failedIndexes.has(index)) continue;
      if (!stopError) stopError = new TranslationError('UNAVAILABLE', null, { provider: 'mymemory' });
      failures.push({ index: index, error: stopError });
    }
    failures.sort(function (a, b) { return a.index - b.index; });
    return { translations: translations, failures: failures, quotaExhausted: quotaExhausted };
  }

  const PROVIDERS = Object.freeze({
    google: Object.freeze({
      id: 'google',
      label: 'Google Translate (free web endpoint)',
      translate: translateGoogle
    }),
    mymemory: Object.freeze({
      id: 'mymemory',
      label: 'MyMemory (free API)',
      translate: translateMyMemory
    })
  });

  return {
    MESSAGES: MESSAGES,
    TranslationError: TranslationError,
    PROVIDERS: PROVIDERS,
    normalizeError: normalizeError,
    toPublicError: toPublicError,
    parseGoogleTranslations: parseGoogleTranslations,
    parseGoogleRowsLenient: parseGoogleRowsLenient
  };
});
