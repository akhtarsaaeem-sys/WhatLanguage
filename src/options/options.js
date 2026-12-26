(function () {
  'use strict';

  const languages = window.WL_LANGUAGES;
  const settingsApi = window.WL_SETTINGS;
  if (!languages || !settingsApi) return;

  const { LANGUAGES, CODES, GROUPS } = languages;
  const { normalizeSite, normalizeSettings, PROVIDERS } = settingsApi;

  const GROUP_LIST = Array.isArray(GROUPS) && GROUPS.length ? GROUPS : [{ id: 'other', label: 'Other' }];
  const GROUP_IDS = new Set(GROUP_LIST.map(function (group) { return group.id; }));

  const SORTED_LANGUAGES = LANGUAGES.slice().sort(function (a, b) {
    return a.name.localeCompare(b.name, 'en');
  });

  const el = {
    saveState: document.getElementById('saveState'),
    enabledCount: document.getElementById('enabledCount'),
    languageSearch: document.getElementById('languageSearch'),
    selectAll: document.getElementById('selectAll'),
    deselectAll: document.getElementById('deselectAll'),
    languageGrid: document.getElementById('languageGrid'),
    noResults: document.getElementById('noResults'),
    dynamicToggle: document.getElementById('dynamicToggle'),
    repeatToggle: document.getElementById('repeatToggle'),
    providerSelect: document.getElementById('providerSelect'),
    excludeForm: document.getElementById('excludeForm'),
    excludeInput: document.getElementById('excludeInput'),
    excludeError: document.getElementById('excludeError'),
    excludedList: document.getElementById('excludedList'),
    excludedEmpty: document.getElementById('excludedEmpty')
  };

  let settings = normalizeSettings({});
  let pendingSaves = 0;
  let saveFailed = false;
  let saveChain = Promise.resolve();
  let savedTimer = null;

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

  /* Save indicator */

  function setSaveIndicator(state) {
    if (savedTimer !== null) {
      clearTimeout(savedTimer);
      savedTimer = null;
    }
    el.saveState.dataset.state = state || '';
    if (state === 'saving') {
      el.saveState.textContent = 'Saving…';
    } else if (state === 'saved') {
      el.saveState.textContent = 'Saved';
      savedTimer = setTimeout(function () {
        savedTimer = null;
        if (el.saveState.dataset.state === 'saved') {
          el.saveState.dataset.state = '';
          el.saveState.textContent = '';
        }
      }, 1600);
    } else if (state === 'error') {
      el.saveState.textContent = "Couldn't save changes";
    } else {
      el.saveState.textContent = '';
    }
  }

  async function reloadSettings() {
    const response = await send({ type: 'settings:get' });
    if (response && response.ok && response.settings) {
      settings = normalizeSettings(response.settings);
      renderAll();
    }
  }

  function queueSave(patch) {
    pendingSaves += 1;
    saveFailed = false;
    setSaveIndicator('saving');
    saveChain = saveChain.then(async function () {
      const response = await send({ type: 'settings:update', patch: patch });
      pendingSaves = Math.max(0, pendingSaves - 1);
      if (response && response.ok) {
        if (pendingSaves === 0) setSaveIndicator(saveFailed ? 'error' : 'saved');
      } else {
        saveFailed = true;
        setSaveIndicator('error');
      }
      if (pendingSaves === 0 && saveFailed) {
        saveFailed = false;
        await reloadSettings();
      }
    });
    return saveChain;
  }

  /* Languages */

  // Groups are a display convenience only. Each enabled language keeps exactly
  // the same chance of being picked regardless of group or catalog order.
  function buildLanguageGrid() {
    const fragment = document.createDocumentFragment();
    for (const group of GROUP_LIST) {
      const groupLanguages = SORTED_LANGUAGES.filter(function (language) {
        return (GROUP_IDS.has(language.group) ? language.group : 'other') === group.id;
      });
      if (!groupLanguages.length) continue;

      const heading = document.createElement('div');
      heading.className = 'language-group-heading';
      heading.dataset.group = group.id;

      const title = document.createElement('h3');
      title.className = 'language-group-title';
      title.textContent = group.label;

      const count = document.createElement('span');
      count.className = 'language-group-count';
      count.textContent = String(groupLanguages.length);

      heading.appendChild(title);
      heading.appendChild(count);
      fragment.appendChild(heading);

      for (const language of groupLanguages) {
        const item = document.createElement('label');
        item.className = 'language-item';
        item.dataset.code = language.code;
        item.dataset.group = group.id;
        item.dataset.search = [language.name, language.native, language.code].join(' ').toLowerCase();

        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = language.code;

        const names = document.createElement('span');
        names.className = 'lang-names';

        const name = document.createElement('span');
        name.className = 'lang-name';
        name.textContent = language.name;
        names.appendChild(name);

        if (language.native !== language.name) {
          const native = document.createElement('span');
          native.className = 'lang-native';
          native.textContent = language.native;
          names.appendChild(native);
        }

        item.appendChild(input);
        item.appendChild(names);
        fragment.appendChild(item);
      }
    }
    el.languageGrid.appendChild(fragment);
  }

  function renderCount() {
    const count = settings.enabledLanguages.length;
    el.enabledCount.textContent = count + ' of ' + CODES.length + ' enabled';
    el.enabledCount.classList.toggle('warn', count === 0);
  }

  function visibleItems() {
    return Array.from(el.languageGrid.querySelectorAll('.language-item')).filter(function (item) {
      return !item.hidden;
    });
  }

  function updateToolbar() {
    const items = visibleItems();
    const filterActive = el.languageSearch.value.trim().length > 0;
    el.selectAll.textContent = filterActive ? 'Select shown' : 'Select all';
    el.deselectAll.textContent = filterActive ? 'Deselect shown' : 'Deselect all';

    let anyChecked = false;
    let anyUnchecked = false;
    for (const item of items) {
      const box = item.querySelector('input');
      if (box.checked) anyChecked = true;
      else anyUnchecked = true;
    }
    el.selectAll.disabled = items.length === 0 || !anyUnchecked;
    el.deselectAll.disabled = items.length === 0 || !anyChecked;
  }

  function applyLanguageFilter() {
    const terms = el.languageSearch.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let matches = 0;
    const visibleGroups = new Set();
    const items = el.languageGrid.querySelectorAll('.language-item');
    for (const item of items) {
      const haystack = item.dataset.search;
      const match = terms.every(function (term) { return haystack.includes(term); });
      item.hidden = !match;
      if (match) {
        matches += 1;
        visibleGroups.add(item.dataset.group);
      }
    }
    const headings = el.languageGrid.querySelectorAll('.language-group-heading');
    for (const heading of headings) heading.hidden = !visibleGroups.has(heading.dataset.group);
    el.noResults.hidden = matches > 0;
    updateToolbar();
  }

  function commitLanguagesFromGrid() {
    const checked = new Set();
    const boxes = el.languageGrid.querySelectorAll('input[type="checkbox"]');
    for (const box of boxes) {
      if (box.checked) checked.add(box.value);
    }
    settings.enabledLanguages = CODES.filter(function (code) { return checked.has(code); });
    renderCount();
    updateToolbar();
    queueSave({ enabledLanguages: settings.enabledLanguages.slice() });
  }

  function setVisibleLanguages(checked) {
    for (const item of visibleItems()) {
      item.querySelector('input').checked = checked;
    }
    commitLanguagesFromGrid();
  }

  function renderLanguages() {
    const enabled = new Set(settings.enabledLanguages);
    const boxes = el.languageGrid.querySelectorAll('input[type="checkbox"]');
    for (const box of boxes) box.checked = enabled.has(box.value);
    renderCount();
    applyLanguageFilter();
  }

  /* Behaviour */

  function toggleSetting(key, button) {
    settings[key] = !settings[key];
    button.setAttribute('aria-checked', String(settings[key]));
    queueSave({ [key]: settings[key] });
  }

  function renderBehaviour() {
    el.dynamicToggle.setAttribute('aria-checked', String(Boolean(settings.translateDynamic)));
    el.repeatToggle.setAttribute('aria-checked', String(Boolean(settings.avoidRepeat)));
    el.providerSelect.value = PROVIDERS.includes(settings.provider) ? settings.provider : 'auto';
  }

  /* Excluded sites */

  function hideExcludeError() {
    el.excludeError.hidden = true;
    el.excludeError.textContent = '';
  }

  function showExcludeError(message) {
    el.excludeError.textContent = message;
    el.excludeError.hidden = false;
  }

  function renderExcluded() {
    el.excludedList.textContent = '';
    const sites = settings.excludedSites;
    el.excludedEmpty.hidden = sites.length > 0;

    for (const site of sites) {
      const row = document.createElement('li');

      const host = document.createElement('span');
      host.className = 'site-host';
      host.textContent = site;

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'remove-button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', 'Remove ' + site + ' from excluded websites');
      remove.addEventListener('click', function () {
        settings.excludedSites = settings.excludedSites.filter(function (entry) { return entry !== site; });
        renderExcluded();
        queueSave({ excludedSites: settings.excludedSites.slice() });
      });

      row.appendChild(host);
      row.appendChild(remove);
      el.excludedList.appendChild(row);
    }
  }

  function onSubmitExcluded(event) {
    event.preventDefault();
    const raw = el.excludeInput.value.trim();
    if (!raw) {
      showExcludeError('Enter a website address to exclude.');
      return;
    }
    const site = normalizeSite(raw);
    if (!site) {
      showExcludeError("That doesn't look like a website address. Try example.com.");
      return;
    }
    if (settings.excludedSites.includes(site)) {
      showExcludeError(site + ' is already excluded.');
      return;
    }
    settings.excludedSites = settings.excludedSites.concat(site);
    el.excludeInput.value = '';
    hideExcludeError();
    renderExcluded();
    queueSave({ excludedSites: settings.excludedSites.slice() });
  }

  function renderAll() {
    renderLanguages();
    renderBehaviour();
    renderExcluded();
  }

  function bindEvents() {
    el.languageGrid.addEventListener('change', function (event) {
      if (event.target && event.target.matches('input[type="checkbox"]')) commitLanguagesFromGrid();
    });
    el.languageSearch.addEventListener('input', applyLanguageFilter);
    el.selectAll.addEventListener('click', function () { setVisibleLanguages(true); });
    el.deselectAll.addEventListener('click', function () { setVisibleLanguages(false); });

    el.dynamicToggle.addEventListener('click', function () {
      toggleSetting('translateDynamic', el.dynamicToggle);
    });
    el.repeatToggle.addEventListener('click', function () {
      toggleSetting('avoidRepeat', el.repeatToggle);
    });
    el.providerSelect.addEventListener('change', function () {
      if (!PROVIDERS.includes(el.providerSelect.value)) {
        el.providerSelect.value = settings.provider;
        return;
      }
      settings.provider = el.providerSelect.value;
      queueSave({ provider: settings.provider });
    });

    el.excludeForm.addEventListener('submit', onSubmitExcluded);
    el.excludeInput.addEventListener('input', hideExcludeError);

    chrome.storage.onChanged.addListener(function (changes, areaName) {
      if (areaName !== 'local' || pendingSaves > 0) return;
      if (!changes.settings || !changes.settings.newValue) return;
      const next = normalizeSettings(changes.settings.newValue);
      if (JSON.stringify(next) === JSON.stringify(settings)) return;
      settings = next;
      renderAll();
    });
  }

  async function init() {
    buildLanguageGrid();
    bindEvents();
    const response = await send({ type: 'settings:get' });
    if (response && response.ok && response.settings) {
      settings = normalizeSettings(response.settings);
      renderAll();
    } else {
      el.saveState.dataset.state = 'error';
      el.saveState.textContent = "Couldn't load settings. Reload the page.";
    }
  }

  init();
})();
