(function () {
  'use strict';

  const languages = window.WL_LANGUAGES;
  const settingsApi = window.WL_SETTINGS;
  if (!languages || !settingsApi) return;

  const getLanguage = languages.getLanguage;
  const canonicalHost = settingsApi.canonicalHost;
  const normalizeSite = settingsApi.normalizeSite;

  const POLL_MS = 450;
  const CONNECTION_FAILURE_THRESHOLD = 3;
  const STALLED_LOAD_MS = 2500;

  const el = {
    app: document.getElementById('app'),
    hero: document.getElementById('hero'),
    heroLabel: document.getElementById('heroLabel'),
    heroTitle: document.getElementById('heroTitle'),
    heroSub: document.getElementById('heroSub'),
    statusText: document.getElementById('statusText'),
    errorText: document.getElementById('errorText'),
    actions: document.getElementById('actions'),
    primaryButton: document.getElementById('primaryButton'),
    primaryIcon: document.getElementById('primaryIcon'),
    primaryLabel: document.getElementById('primaryLabel'),
    toggleViewButton: document.getElementById('toggleViewButton'),
    notice: document.getElementById('notice'),
    enabledToggle: document.getElementById('enabledToggle'),
    poolSummary: document.getElementById('poolSummary'),
    optionsButton: document.getElementById('optionsButton'),
    gearButton: document.getElementById('gearButton')
  };

  let tab = null;
  let tabHost = '';
  let settings = null;
  let view = null;
  let currentPrimaryMode = 'reroll';
  let busy = false;
  let switchBusy = false;
  let pollInFlight = false;
  let pollTimer = null;
  let consecutiveFailures = 0;
  let actionNotice = '';
  let connectionNotice = '';
  let stalledSince = 0;

  function tabUrl() {
    return tab && typeof tab.url === 'string' ? tab.url : '';
  }

  function send(message) {
    return new Promise(function (resolve) {
      try {
        if (!chrome.runtime || !chrome.runtime.id) return resolve(null);
        chrome.runtime.sendMessage(message).then(function (response) {
          resolve(response || null);
        }, function () {
          resolve(null);
        });
      } catch (error) {
        resolve(null);
      }
    });
  }

  function openSettings() {
    try {
      const result = chrome.runtime.openOptionsPage();
      if (result && typeof result.catch === 'function') result.catch(function () {});
    } catch (error) {
      // Nothing else to try from the popup.
    }
  }

  function recordFailure() {
    consecutiveFailures += 1;
    if (consecutiveFailures >= CONNECTION_FAILURE_THRESHOLD) {
      connectionNotice = "Couldn't reach WhatLanguage. Try reopening the popup.";
      renderNotice();
    }
  }

  async function fetchState() {
    if (!tab || typeof tab.id !== 'number') return null;
    const response = await send({
      type: 'popup:getState',
      tabId: tab.id,
      url: tabUrl()
    });
    if (response && response.ok && response.settings && response.view) {
      settings = response.settings;
      view = response.view;
      consecutiveFailures = 0;
      if (connectionNotice) {
        connectionNotice = '';
        renderNotice();
      }
      return response;
    }
    recordFailure();
    return null;
  }

  async function refresh() {
    if (pollInFlight || busy || switchBusy) return;
    pollInFlight = true;
    try {
      const response = await fetchState();
      if (response) render();
    } finally {
      pollInFlight = false;
    }
  }

  function renderNotice() {
    const text = actionNotice || connectionNotice;
    el.notice.textContent = text;
    el.notice.hidden = !text;
  }

  function setActionNotice(text) {
    actionNotice = text || '';
    renderNotice();
  }

  function segmentsText(count) {
    return count === 1 ? '1 segment' : count + ' segments';
  }

  function failedSegmentsText(count) {
    return count === 1 ? '1 segment failed' : count + ' segments failed';
  }

  function describe(currentView) {
    const status = currentView.status;
    const lang = currentView.lang ? getLanguage(currentView.lang) : null;
    const nativeName = lang ? lang.native : '';
    const englishName = lang && lang.native !== lang.name ? lang.name : '';
    const out = { label: '', title: '', sub: '', statusText: '', stateTitle: false };

    switch (status) {
      case 'unsupported':
        out.label = 'Not available';
        out.title = "This page can't be translated";
        out.statusText = "Chrome doesn't allow extensions on this type of page.";
        out.stateTitle = true;
        break;
      case 'disabled':
        out.label = 'Automatic translation';
        out.title = 'Off';
        out.sub = lang ? (englishName ? lang.name + ' · ' + nativeName : nativeName) : '';
        out.statusText = 'Turn it on to translate pages as you browse.';
        out.stateTitle = true;
        break;
      case 'excluded':
        out.label = 'Site excluded';
        out.title = 'Paused on this site';
        out.sub = tabHost;
        out.statusText = 'This website is on your excluded list.';
        out.stateTitle = true;
        break;
      case 'no-languages':
        out.label = 'Languages';
        out.title = 'No languages enabled';
        out.statusText = 'Enable at least one language in settings.';
        out.stateTitle = true;
        break;
      case 'loading':
        if (lang) {
          out.label = 'Translating into';
          out.title = nativeName;
          out.sub = englishName;
          out.statusText = 'Preparing translation…';
        } else {
          out.label = 'WhatLanguage';
          out.title = 'Preparing this page';
          out.statusText = 'Picking a language…';
          out.stateTitle = true;
        }
        break;
      case 'original':
        out.label = 'Showing original';
        out.title = lang ? nativeName : 'Original text';
        out.sub = englishName;
        out.statusText = 'Original text is shown.';
        break;
      case 'translating':
        out.label = 'Translating into';
        out.title = lang ? nativeName : 'Translating';
        out.sub = englishName;
        out.statusText = 'Translating…';
        break;
      case 'translated': {
        out.label = 'Translated into';
        out.title = lang ? nativeName : 'Translated';
        out.sub = englishName;
        const translated = currentView.stats ? currentView.stats.translated : 0;
        out.statusText = translated > 0
          ? 'Fully translated · ' + segmentsText(translated)
          : 'Fully translated';
        break;
      }
      case 'partial': {
        out.label = 'Target language';
        out.title = lang ? nativeName : 'Partly translated';
        out.sub = englishName;
        const failed = currentView.stats ? currentView.stats.failed : 0;
        out.statusText = failed > 0
          ? 'Partially translated · ' + failedSegmentsText(failed)
          : 'Partially translated';
        break;
      }
      case 'error':
        out.label = 'Target language';
        out.title = lang ? nativeName : 'Translation failed';
        out.sub = englishName;
        out.statusText = 'Translation failed';
        break;
      case 'empty':
        out.label = 'Target language';
        out.title = lang ? nativeName : 'Empty page';
        out.sub = englishName;
        out.statusText = 'No translatable text found on this page.';
        break;
      default:
        out.label = 'WhatLanguage';
        out.title = 'Checking this page';
        out.statusText = 'Just a moment…';
        out.stateTitle = true;
    }

    return out;
  }

  function render() {
    if (!view || !settings) return;
    const status = view.status;
    const info = describe(view);

    el.app.dataset.status = status;
    el.hero.classList.toggle('is-state', info.stateTitle);
    el.heroLabel.textContent = info.label;
    el.heroTitle.textContent = info.title;
    el.heroSub.textContent = info.sub || '';
    el.heroSub.hidden = !info.sub;
    el.statusText.textContent = info.statusText;

    const showError = Boolean(view.error) && (status === 'partial' || status === 'error');
    el.errorText.hidden = !showError;
    el.errorText.textContent = showError ? view.error : '';

    let primaryMode = 'reroll';
    let showSecondary = true;
    if (status === 'excluded') {
      primaryMode = tabHost ? 'enable-site' : 'none';
      showSecondary = false;
    } else if (status === 'no-languages') {
      primaryMode = 'open-settings';
      showSecondary = false;
    } else if (status === 'unsupported' || status === 'disabled') {
      primaryMode = 'none';
      showSecondary = false;
    } else if (
      status === 'loading' && !view.hasState && tab && tab.status === 'complete'
      && stalledSince && Date.now() - stalledSince >= STALLED_LOAD_MS
    ) {
      // The page finished loading before the extension could attach (for
      // example, right after installation). Offer the only useful action.
      primaryMode = 'reload-page';
      showSecondary = false;
    }

    currentPrimaryMode = primaryMode;
    const showActions = primaryMode !== 'none' || showSecondary;
    el.actions.hidden = !showActions;

    const labels = {
      reroll: 'Reroll language',
      'enable-site': 'Translate this site',
      'open-settings': 'Open settings',
      'reload-page': 'Reload page'
    };
    el.primaryLabel.textContent = labels[primaryMode] || 'Reroll language';
    // SVG elements are not HTMLElement, so the `.hidden` property does not
    // toggle the attribute/CSS on them.
    el.primaryIcon.toggleAttribute('hidden', primaryMode !== 'reroll' && primaryMode !== 'reload-page');
    el.primaryButton.hidden = primaryMode === 'none';

    let primaryDisabled = busy || switchBusy;
    if (primaryMode === 'reroll') primaryDisabled = primaryDisabled || !view.canReroll || view.buttonsBusy;
    else if (primaryMode === 'open-settings') primaryDisabled = false;
    else if (primaryMode === 'reload-page') primaryDisabled = false;
    el.primaryButton.disabled = primaryDisabled;

    el.toggleViewButton.hidden = !showSecondary;
    el.toggleViewButton.textContent = view.view === 'original' ? 'Show translation' : 'Show original';
    el.toggleViewButton.disabled = busy || switchBusy || !view.canToggleOriginal || view.buttonsBusy;

    el.enabledToggle.setAttribute('aria-checked', String(Boolean(settings.enabled)));
    el.enabledToggle.disabled = switchBusy;

    el.poolSummary.textContent = view.poolCount + ' of ' + view.totalLanguages + ' languages enabled';
    el.poolSummary.classList.toggle('warn', view.poolCount === 0);

    updateStalledTimer();
  }

  function updateStalledTimer() {
    const stalled = Boolean(
      view && view.status === 'loading' && !view.hasState && tab
      && tab.status === 'complete' && !view.excluded
    );
    if (!stalled) {
      stalledSince = 0;
    } else if (!stalledSince) {
      stalledSince = Date.now();
    }
  }

  async function runAction(task) {
    if (busy) return;
    busy = true;
    setActionNotice('');
    render();
    try {
      const result = await task();
      if (result && result.view && result.settings) {
        view = result.view;
        settings = result.settings;
      } else if (result && result.settings) {
        settings = result.settings;
      }
      if (!result) {
        setActionNotice("Couldn't reach WhatLanguage. Try reopening the popup.");
      } else if (result.error) {
        setActionNotice(result.error.message || "That didn't work. Try again.");
      }
    } finally {
      busy = false;
      await fetchState();
      render();
    }
  }

  function onPrimaryClick() {
    if (!view || !tab) return;
    if (currentPrimaryMode === 'open-settings') {
      openSettings();
      return;
    }
    if (currentPrimaryMode === 'reload-page') {
      try {
        const result = chrome.tabs.reload(tab.id);
        if (result && typeof result.catch === 'function') result.catch(function () {});
      } catch (error) {
        setActionNotice("Couldn't reload this tab. Reload it manually.");
      }
      return;
    }
    if (currentPrimaryMode === 'enable-site') {
      if (!tabHost) return;
      runAction(async function () {
        const remaining = (settings.excludedSites || []).filter(function (site) {
          const host = normalizeSite(site);
          return host && !(tabHost === host || tabHost.endsWith('.' + host));
        });
        return send({ type: 'settings:update', patch: { excludedSites: remaining } });
      });
      return;
    }
    if (currentPrimaryMode === 'reroll') {
      runAction(function () {
        return send({ type: 'popup:reroll', tabId: tab.id, url: tabUrl() });
      });
    }
  }

  function onToggleViewClick() {
    if (!view || !tab) return;
    const type = view.view === 'original' ? 'popup:resume' : 'popup:restore';
    runAction(function () {
      return send({ type: type, tabId: tab.id, url: tabUrl() });
    });
  }

  async function onEnabledToggleClick() {
    if (switchBusy || !settings) return;
    switchBusy = true;
    setActionNotice('');
    render();
    try {
      const response = await send({
        type: 'settings:update',
        patch: { enabled: !settings.enabled }
      });
      if (!response) {
        setActionNotice("Couldn't reach WhatLanguage. Try reopening the popup.");
      } else if (!response.ok) {
        setActionNotice(response.error && response.error.message ? response.error.message : "Couldn't save that setting.");
      } else if (response.settings) {
        settings = response.settings;
      }
      await fetchState();
    } finally {
      switchBusy = false;
      render();
    }
  }

  function bindEvents() {
    el.primaryButton.addEventListener('click', onPrimaryClick);
    el.toggleViewButton.addEventListener('click', onToggleViewClick);
    el.enabledToggle.addEventListener('click', onEnabledToggleClick);
    el.optionsButton.addEventListener('click', openSettings);
    el.gearButton.addEventListener('click', openSettings);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refresh();
    });
  }

  async function init() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      tab = tabs && tabs[0] ? tabs[0] : null;
    } catch (error) {
      tab = null;
    }

    if (!tab || typeof tab.id !== 'number') {
      connectionNotice = 'No active tab found.';
      renderNotice();
      return;
    }

    try {
      const url = new URL(tabUrl());
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        tabHost = canonicalHost(url.hostname);
      }
    } catch (error) {
      tabHost = '';
    }

    bindEvents();
    await refresh();
    pollTimer = setInterval(refresh, POLL_MS);
  }

  init();
})();
