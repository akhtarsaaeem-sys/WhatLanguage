(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WL_SELECTION = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const RECENT_WINDOW = 5;
  const UINT32_RANGE = 4294967296;
  const MAX_REJECTION_DRAWS = 24;

  function normalizeRecent(recent) {
    if (!Array.isArray(recent)) return [];
    const result = [];
    const seen = new Set();
    for (let i = recent.length - 1; i >= 0; i--) {
      const code = recent[i];
      if (typeof code !== 'string' || seen.has(code)) continue;
      seen.add(code);
      result.unshift(code);
    }
    return result;
  }

  // Default randomness uses the platform CSPRNG when available; 32 random bits
  // are mapped onto [0, 1) without bias. Tests can inject a deterministic RNG.
  function defaultRandom() {
    try {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
        const buffer = new Uint32Array(1);
        crypto.getRandomValues(buffer);
        return buffer[0] / UINT32_RANGE;
      }
    } catch (error) {
      // Fall through to the JS PRNG if the platform crypto source is blocked.
    }
    return Math.random();
  }

  // Unbiased integer in [0, count): map 32 random bits onto the range with
  // rejection sampling, so no value is favored by modulo bias. Every candidate
  // has probability exactly 1/count.
  function uniformIndex(count, random) {
    const size = Math.floor(Number(count) || 0);
    if (size <= 1) return 0;
    const source = typeof random === 'function' ? random : defaultRandom;
    const limit = Math.floor(UINT32_RANGE / size) * size;
    let last = 0;
    for (let draw = 0; draw < MAX_REJECTION_DRAWS; draw++) {
      const raw = Number(source());
      if (!Number.isFinite(raw)) continue;
      const scaled = Math.min(UINT32_RANGE - 1, Math.max(0, Math.floor(raw * UINT32_RANGE)));
      last = scaled;
      if (scaled < limit) return scaled % size;
    }
    // Pathological/custom RNG that never lands inside the acceptance range:
    // still return a valid, in-range index without looping forever.
    const fallback = Number(source());
    const safe = Number.isFinite(fallback) ? Math.min(1, Math.max(0, fallback)) : 0;
    return Math.min(size - 1, Math.floor(safe * size));
  }

  function selectLanguage(options) {
    const pool = Array.isArray(options.pool) ? options.pool.filter(Boolean) : [];
    if (!pool.length) return null;

    const current = options.current && pool.includes(options.current) ? options.current : null;
    const avoidRepeat = options.avoidRepeat !== false;
    const recent = normalizeRecent(options.recent);
    const recentLimit = Math.max(0, Math.min(RECENT_WINDOW, pool.length - 1));

    const excluded = new Set();
    if (current && pool.length > 1) excluded.add(current);

    if (avoidRepeat && recentLimit > 0) {
      let added = 0;
      for (let i = recent.length - 1; i >= 0 && added < recentLimit; i--) {
        const code = recent[i];
        if (!pool.includes(code) || excluded.has(code)) continue;
        excluded.add(code);
        added++;
      }
    }

    let candidates = pool.filter(function (code) { return !excluded.has(code); });

    // If the recent history covers the whole pool, at least avoid the current language.
    if (!candidates.length && current && pool.length > 1) {
      candidates = pool.filter(function (code) { return code !== current; });
    }
    if (!candidates.length) candidates = pool.slice();

    // Uniform over the candidates; candidate order comes from the enabled pool
    // and has no effect on probability.
    return candidates[uniformIndex(candidates.length, options.random)];
  }

  return {
    RECENT_WINDOW: RECENT_WINDOW,
    normalizeRecent: normalizeRecent,
    uniformIndex: uniformIndex,
    selectLanguage: selectLanguage
  };
});
