(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WL_DOM = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_CHUNK_CHARS = 420;
  const MAX_CHUNK_BYTES = 480;
  const BATCH_MAX_ITEMS = 64;
  const BATCH_MAX_CHARS = 6000;
  const BATCH_CONCURRENCY = 5;
  const FLUSH_DELAY_MS = 45;
  const PRUNE_EVERY = 25;
  // Each segment gets at most three attempts for transient errors. Permanent
  // errors stop immediately and are not retried on later scans.
  const PART_MAX_ATTEMPTS = 3;
  const RETRY_BASE_DELAY_MS = 300;
  const SHADOW_SWEEP_MS = 800;

  const TRANSIENT_ERROR_CODES = new Set([
    'NETWORK', 'TIMEOUT', 'RATE_LIMITED', 'UNAVAILABLE', 'BAD_RESPONSE'
  ]);

  const ATTRIBUTE_FILTER = ['alt', 'placeholder', 'aria-label', 'title', 'value'];
  const TRANSLATION_ATTRIBUTES = new Set(ATTRIBUTE_FILTER);
  const SKIP_MARKER_ATTRIBUTES = new Set([
    'hidden', 'inert', 'translate', 'data-no-translate', 'class', 'contenteditable', 'role'
  ]);
  // Attribute changes that can reveal previously skipped content or change its
  // translation eligibility. AttributeOldValue lets us tell whether anything
  // became newly eligible.
  const OBSERVER_ATTRIBUTE_FILTER = ATTRIBUTE_FILTER.concat(Array.from(SKIP_MARKER_ATTRIBUTES));
  const OBSERVER_OPTIONS = {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: OBSERVER_ATTRIBUTE_FILTER
  };

  const BUTTON_INPUT_TYPES = new Set(['button', 'submit', 'reset']);
  const NON_PLACEHOLDER_INPUT_TYPES = new Set(['hidden', 'checkbox', 'radio', 'file', 'range', 'color', 'image', 'submit', 'reset', 'button']);

  // SVG is intentionally absent: inline SVG text/tspan/title/desc are page
  // content and should be translated like HTML text.
  const NO_ATTR_TAGS = new Set([
    'HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'MATH', 'CANVAS',
    'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'MAP'
  ]);

  const SKIP_TEXT_TAGS = new Set([
    'HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'CODE', 'PRE',
    'KBD', 'SAMP', 'VAR', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT',
    'EMBED', 'VIDEO', 'AUDIO', 'MAP'
  ]);

  const ICON_CLASSES = [
    'material-icons', 'material-icons-outlined', 'material-icons-round', 'material-icons-sharp',
    'material-symbols-outlined', 'material-symbols-rounded', 'material-symbols-sharp',
    'fa', 'fas', 'far', 'fal', 'fab', 'fad', 'fa-solid', 'fa-regular', 'fa-brands',
    'fa-light', 'fa-thin', 'fa-duotone', 'glyphicon', 'codicon'
  ];

  const CODE_VIEW_CLASSES = [
    'cm-editor', 'CodeMirror', 'monaco-editor', 'ace_editor', 'ace_text-layer',
    'react-code-lines', 'react-code-line', 'react-code-text', 'blob-code',
    'blob-code-inner', 'blob-code-content', 'js-file-line-container', 'js-file-line',
    'hljs', 'prism-code'
  ];

  const ICON_CLASS_SET = new Set(ICON_CLASSES);
  const SKIP_TEXT_CLASSES = new Set(CODE_VIEW_CLASSES.concat(ICON_CLASSES, ['notranslate', 'skiptranslate']));

  const LETTER_RE = /\p{L}/u;
  const URL_ONLY_RE = /^(?:(?:https?|ftp):\/\/|www\.)\S+$/iu;
  const EMAIL_ONLY_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
  const HANDLE_ONLY_RE = /^[@#][\p{L}\p{N}_-]+$/u;
  const EMOJI_CODE_RE = /^:[a-z0-9_+-]+:$/i;
  // Leading-slash paths and 3+ segment paths are skipped, while ordinary
  // pairs like "and/or" still get translated.
  const PATH_LIKE_RE = /^(?:\/|\.{1,2}\/|~\/)\S*$|^[\w.@+-]+(?:\/[\w.@+-]+){2,}\/?$/;
  const FILENAME_RE = /^[\w-]+\.(?:js|jsx|mjs|cjs|ts|tsx|json|md|mdx|css|scss|sass|less|html?|py|rb|go|rs|java|kt|kts|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|ps1|yml|yaml|xml|toml|ini|env|lock|sql|svg|png|jpe?g|gif|webp|avif|ico|pdf|zip|tar|gz|txt|csv|tsv|log)$/i;
  // Dotted lowercase identifiers like console.log or foo.bar(); uppercase
  // abbreviations such as U.S.A. are left for translation.
  const CODE_LIKE_RE = /^[a-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+(?:\(\))?$/;
  const VERSION_RE = /^v?\d+(?:\.\d+)+[A-Za-z0-9.+-]*$/i;
  const CODE_TOKEN_RE = /(?:=>|::|<\/?[a-z][^>]*>|[A-Za-z_$][\w$]*\(\))/;
  const CODE_STATEMENT_RE = /^(?:const|let|var|function|return|import|export|class|def|if|else|for|while|switch|case|break|continue|new|await|async|public|private|protected|static|void|try|catch|throw)\b[\s\S]*[=;{}()]/;
  const CODE_ASSIGN_RE = /^[\w$.[\]'"]+\s*(?:=|\+=|-=|\*=|\/=|==|===|!=|!==|=>)\s*\S[\s\S]*;?$/;

  /* Pure text helpers */

  function utf8ByteLength(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else bytes += 3;
    }
    return bytes;
  }

  function fitsChunk(text) {
    return text.length <= MAX_CHUNK_CHARS && utf8ByteLength(text) <= MAX_CHUNK_BYTES;
  }

  function splitOversizedWord(word) {
    const fragments = [];
    let buffer = '';
    let chars = 0;
    let bytes = 0;
    for (const character of word) {
      const code = character.codePointAt(0);
      const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
      if (buffer && (chars + 1 > MAX_CHUNK_CHARS || bytes + size > MAX_CHUNK_BYTES)) {
        fragments.push(buffer);
        buffer = '';
        chars = 0;
        bytes = 0;
      }
      buffer += character;
      chars += 1;
      bytes += size;
    }
    if (buffer) fragments.push(buffer);
    return fragments;
  }

  // Splits raw text-node content into provider-sized parts while preserving every
  // leading, trailing and inter-part whitespace character.
  function splitForTranslation(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    let start = 0;
    let end = raw.length;
    while (start < end && /\s/.test(raw[start])) start++;
    while (end > start && /\s/.test(raw[end - 1])) end--;
    if (start >= end) return null;

    const leading = raw.slice(0, start);
    const trailing = raw.slice(end);
    const core = raw.slice(start, end);
    if (fitsChunk(core)) {
      return { leading: leading, trailing: trailing, parts: [{ text: core, suffix: '' }] };
    }

    const parts = [];
    let current = '';
    let lastEnd = 0;
    const wordRe = /\S+/gu;
    let match;
    while ((match = wordRe.exec(core)) !== null) {
      const word = match[0];
      const wordStart = match.index;
      const whitespaceBefore = core.slice(lastEnd, wordStart);
      lastEnd = wordRe.lastIndex;

      if (fitsChunk(current + whitespaceBefore + word)) {
        current += whitespaceBefore + word;
        continue;
      }
      if (current) {
        parts.push({ text: current, suffix: whitespaceBefore });
        current = '';
      }
      if (fitsChunk(word)) {
        current = word;
      } else {
        const fragments = splitOversizedWord(word);
        for (let i = 0; i < fragments.length - 1; i++) {
          parts.push({ text: fragments[i], suffix: '' });
        }
        current = fragments[fragments.length - 1];
      }
    }
    if (current) parts.push({ text: current, suffix: '' });
    return { leading: leading, trailing: trailing, parts: parts };
  }

  function reconstructText(unit) {
    let output = unit.leading || '';
    for (const part of unit.parts) {
      if (part.status === 'done' && typeof part.translation === 'string' && part.translation) {
        output += part.translation;
      } else {
        output += part.text;
      }
      output += part.suffix || '';
    }
    return output + (unit.trailing || '');
  }

  function isTranslatableText(raw) {
    if (typeof raw !== 'string') return false;
    const text = raw.trim();
    if (!text) return false;
    if (!LETTER_RE.test(text)) return false;
    if (text.length === 1 && /[A-Za-z]/.test(text)) return false;
    if (URL_ONLY_RE.test(text) || EMAIL_ONLY_RE.test(text)) return false;
    if (HANDLE_ONLY_RE.test(text) || EMOJI_CODE_RE.test(text)) return false;
    if (PATH_LIKE_RE.test(text) || FILENAME_RE.test(text) || VERSION_RE.test(text)) return false;
    if (CODE_LIKE_RE.test(text) || CODE_TOKEN_RE.test(text)) return false;
    if (CODE_STATEMENT_RE.test(text) || CODE_ASSIGN_RE.test(text)) return false;
    return true;
  }

  /* DOM predicates */

  function tagNameOf(element) {
    return String((element && element.tagName) || '').toUpperCase();
  }

  function hasIconClass(element) {
    const list = element.classList;
    if (!list || !list.length) return false;
    for (const className of list) {
      if (ICON_CLASS_SET.has(className)) return true;
    }
    return false;
  }

  function isNoTranslateMarker(element) {
    const marker = element.getAttribute('translate');
    if (marker && marker.toLowerCase() === 'no') return true;
    if (element.hasAttribute('data-no-translate')) return true;
    const list = element.classList;
    return Boolean(list && (list.contains('notranslate') || list.contains('skiptranslate')));
  }

  // aria-hidden is intentionally not a skip marker: sites often put it on
  // visible icons/buttons while hiding them from screen readers, and the text
  // is still read by sighted users. Hidden/inert content is still skipped.
  function isNoAttrElement(element) {
    if (NO_ATTR_TAGS.has(tagNameOf(element))) return true;
    if (element.hasAttribute('hidden') || element.hasAttribute('inert')) return true;
    return isNoTranslateMarker(element) || hasIconClass(element);
  }

  function isTextSkippedElement(element) {
    if (!element || element.nodeType !== 1) return false;
    if (SKIP_TEXT_TAGS.has(tagNameOf(element))) return true;
    if (element.isContentEditable) return true;
    if (element.hasAttribute('hidden') || element.hasAttribute('inert')) return true;
    if (isNoTranslateMarker(element)) return true;
    const role = element.getAttribute('role');
    if (role === 'textbox' || role === 'searchbox') return true;
    const list = element.classList;
    if (list && list.length) {
      for (const className of list) {
        if (SKIP_TEXT_CLASSES.has(className)) return true;
      }
    }
    return false;
  }

  function isAllowedAttribute(element, attribute) {
    const tag = tagNameOf(element);
    if (attribute === 'alt') {
      return tag === 'IMG' || tag === 'AREA' || (tag === 'INPUT' && element.type === 'image');
    }
    if (attribute === 'placeholder') {
      if (tag === 'TEXTAREA') return true;
      return tag === 'INPUT' && !NON_PLACEHOLDER_INPUT_TYPES.has(element.type);
    }
    if (attribute === 'aria-label' || attribute === 'title') return true;
    if (attribute === 'value') return tag === 'INPUT' && BUTTON_INPUT_TYPES.has(element.type);
    return false;
  }

  function createEngine(options) {
    if (!options || typeof options.translateBatch !== 'function') {
      throw new Error('createEngine requires a translateBatch function');
    }
    const translateBatch = options.translateBatch;
    const lookupCached = typeof options.lookupCached === 'function' ? options.lookupCached : null;
    const onStatus = typeof options.onStatus === 'function' ? options.onStatus : function () {};

    const observer = new MutationObserver(handleMutations);

    let active = false;
    let engineLang = null;
    let engineNonce = null;
    let dynamicEnabled = true;
    let observing = false;
    // While the HTML parser is still adding nodes (the content script starts at
    // document_start), those parser mutations are translated even when dynamic
    // translation is off; they are part of the initial document, not later updates.
    let parserActive = typeof document !== 'undefined' && document.readyState === 'loading';
    let observerTargetTimer = null;

    let generation = 0;
    let activeBatches = 0;
    // Three priority buckets (in viewport / nearby / remainder), each FIFO.
    let queues = [[], [], []];
    let queueHeads = [0, 0, 0];
    let pendingRoots = new Set();
    let flushTimer = null;
    let flushCount = 0;
    let retryTimers = new Set();
    let observedRoots = new Set();
    let shadowSweepTimer = null;

    let stats = { translated: 0, failed: 0, total: 0 };
    let lastError = null;
    let lastReportedKey = '';

    let unitSet = new Set();
    let unitByText = new WeakMap();
    let attrUnits = new WeakMap();

    /* State helpers */

    function resetAccumulators() {
      stats = { translated: 0, failed: 0, total: 0 };
      lastError = null;
      lastReportedKey = '';
      activeBatches = 0;
      queues = [[], [], []];
      queueHeads = [0, 0, 0];
      pendingRoots = new Set();
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      for (const timer of retryTimers) clearTimeout(timer);
      retryTimers = new Set();
    }

    function clearTracking() {
      unitSet = new Set();
      unitByText = new WeakMap();
      attrUnits = new WeakMap();
    }

    function makeParts(split) {
      return split.parts.map(function (part) {
        return {
          text: part.text,
          suffix: part.suffix || '',
          translation: null,
          status: 'pending',
          attempts: 0,
          errorMessage: null
        };
      });
    }

    /* Priority queue */

    function computePriority(node) {
      try {
        let element = null;
        if (node && node.nodeType === 1) element = node;
        else if (node && node.nodeType === 3) {
          element = node.parentElement || (node.parentNode && node.parentNode.host) || null;
        } else if (node && node.nodeType === 11) {
          element = node.host || null;
        }
        if (!element || typeof element.getBoundingClientRect !== 'function') return 2;
        const rect = element.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0)) return 2;
        const viewport = (typeof window !== 'undefined' && window.innerHeight)
          || (document.documentElement && document.documentElement.clientHeight)
          || 800;
        if (rect.bottom >= 0 && rect.top <= viewport) return 0;
        if (rect.top > viewport && rect.top <= viewport * 2) return 1;
        if (rect.bottom < 0 && rect.bottom >= -viewport * 0.5) return 1;
        return 2;
      } catch (error) {
        return 2;
      }
    }

    function enqueuePart(unit, part, priority) {
      const tier = priority === 0 || priority === 1 ? priority : 2;
      queues[tier].push({ unit: unit, part: part });
    }

    function enqueueAllParts(unit, priorityOverride) {
      const priority = typeof priorityOverride === 'number' ? priorityOverride : computePriority(unit.node);
      for (const part of unit.parts) {
        part.status = 'pending';
        part.translation = null;
        enqueuePart(unit, part, priority);
      }
    }

    function dropUnit(unit) {
      unitSet.delete(unit);
      if (unit.kind === 'text') {
        if (unitByText.get(unit.node) === unit) unitByText.delete(unit.node);
      } else {
        const map = attrUnits.get(unit.node);
        if (map) {
          if (map.get(unit.attr) === unit) map.delete(unit.attr);
          if (!map.size) attrUnits.delete(unit.node);
        }
      }
    }

    function pruneDisconnected() {
      for (const unit of Array.from(unitSet)) {
        if (!unit.node.isConnected) dropUnit(unit);
      }
    }

    function restoreUnitValue(unit) {
      try {
        if (unit.kind === 'text') {
          if (unit.node.nodeValue === unit.applied && unit.node.nodeValue !== unit.original) {
            unit.node.nodeValue = unit.original;
          }
        } else {
          const current = unit.node.getAttribute(unit.attr);
          if (current === unit.applied && current !== unit.original) {
            unit.node.setAttribute(unit.attr, unit.original);
          }
        }
      } catch (error) {
        // A node can disappear or reject writes mid-loop; leave it alone.
      }
    }

    // Remove a unit's previous contribution before it is refreshed or dropped,
    // so updated text and re-scans are never double-counted in the stats.
    function uncountUnit(unit) {
      if (unit.countedTranslated) {
        stats.translated = Math.max(0, stats.translated - 1);
        stats.total = Math.max(0, stats.total - 1);
        unit.countedTranslated = false;
      }
      if (unit.countedFailed) {
        stats.failed = Math.max(0, stats.failed - 1);
        stats.total = Math.max(0, stats.total - 1);
        unit.countedFailed = false;
      }
    }

    function restoreAndDropUnit(unit) {
      restoreUnitValue(unit);
      uncountUnit(unit);
      dropUnit(unit);
    }

    /* Context checks (cross shadow roots) */

    function parentNodeForContext(node) {
      if (!node) return null;
      if (node.parentElement) return node.parentElement;
      if (node.nodeType === 11 && node.host) return node.host;
      const parent = node.parentNode;
      if (parent && parent.nodeType === 11 && parent.host) return parent.host;
      return null;
    }

    function isContextSkipped(node) {
      let element = parentNodeForContext(node);
      while (element && element !== document.documentElement) {
        if (isNoAttrElement(element) || isTextSkippedElement(element)) return true;
        element = parentNodeForContext(element);
      }
      return false;
    }

    function isAttrContextSkipped(element) {
      let current = element;
      while (current && current !== document.documentElement) {
        if (isNoAttrElement(current)) return true;
        if (isNoTranslateMarker(current) || hasIconClass(current)) return true;
        current = parentNodeForContext(current);
      }
      return false;
    }

    function nodeIsWithin(container, node) {
      let current = node;
      while (current) {
        if (current === container) return true;
        current = parentNodeForContext(current);
      }
      return false;
    }

    function restoreUnitsWithin(container) {
      let restored = false;
      for (const unit of Array.from(unitSet)) {
        if (!nodeIsWithin(container, unit.node)) continue;
        restoreAndDropUnit(unit);
        restored = true;
      }
      return restored;
    }

    /* Unit creation and refresh */

    function refreshOrDropTextUnit(unit, currentValue) {
      uncountUnit(unit);
      unit.original = currentValue;
      unit.applied = currentValue;
      if (!isTranslatableText(currentValue)) {
        dropUnit(unit);
        return;
      }
      const split = splitForTranslation(currentValue);
      if (!split) {
        dropUnit(unit);
        return;
      }
      unit.leading = split.leading;
      unit.trailing = split.trailing;
      unit.parts = makeParts(split);
      unit.status = 'pending';
      enqueueAllParts(unit);
    }

    function addOrRefreshTextUnit(node) {
      if (!node || node.nodeType !== 3 || !node.isConnected) return;
      const currentValue = node.nodeValue;
      const existing = unitByText.get(node);
      if (existing) {
        if (currentValue === existing.applied) return;
        if (!active) return;
        refreshOrDropTextUnit(existing, currentValue);
        return;
      }
      if (!isTranslatableText(currentValue)) return;
      const split = splitForTranslation(currentValue);
      if (!split) return;
      const unit = {
        kind: 'text',
        node: node,
        original: currentValue,
        applied: currentValue,
        leading: split.leading,
        trailing: split.trailing,
        parts: makeParts(split),
        status: 'pending'
      };
      unitByText.set(node, unit);
      unitSet.add(unit);
      enqueueAllParts(unit);
    }

    function refreshExistingAttrUnit(unit, currentValue) {
      uncountUnit(unit);
      unit.original = currentValue;
      unit.applied = currentValue;
      if (!isTranslatableText(currentValue)) {
        dropUnit(unit);
        return;
      }
      const split = splitForTranslation(currentValue);
      if (!split) {
        dropUnit(unit);
        return;
      }
      unit.leading = split.leading;
      unit.trailing = split.trailing;
      unit.parts = makeParts(split);
      unit.status = 'pending';
      enqueueAllParts(unit);
    }

    function addOrRefreshAttrUnit(element, attribute) {
      if (!element || element.nodeType !== 1 || !element.isConnected) return;
      if (!isAllowedAttribute(element, attribute) || isAttrContextSkipped(element)) return;
      const currentValue = element.getAttribute(attribute);
      if (currentValue === null) return;

      let map = attrUnits.get(element);
      const existing = map ? map.get(attribute) : null;
      if (existing) {
        if (currentValue === existing.applied) return;
        if (!active) return;
        refreshExistingAttrUnit(existing, currentValue);
        return;
      }
      if (!isTranslatableText(currentValue)) return;
      const split = splitForTranslation(currentValue);
      if (!split) return;

      const unit = {
        kind: 'attr',
        node: element,
        attr: attribute,
        original: currentValue,
        applied: currentValue,
        leading: split.leading,
        trailing: split.trailing,
        parts: makeParts(split),
        status: 'pending'
      };
      if (!map) {
        map = new Map();
        attrUnits.set(element, map);
      }
      map.set(attribute, unit);
      unitSet.add(unit);
      enqueueAllParts(unit);
    }

    function scanElementAttributes(element) {
      if (element.hasAttribute('alt')) addOrRefreshAttrUnit(element, 'alt');
      if (element.hasAttribute('placeholder')) addOrRefreshAttrUnit(element, 'placeholder');
      if (element.hasAttribute('aria-label')) addOrRefreshAttrUnit(element, 'aria-label');
      if (element.hasAttribute('title')) addOrRefreshAttrUnit(element, 'title');
      if (element.hasAttribute('value')) addOrRefreshAttrUnit(element, 'value');
    }

    /* Shadow roots */

    function observeShadowRoot(root) {
      if (!root || root.nodeType !== 11 || !root.host) return;
      observedRoots.add(root);
      if (observing) {
        try { observer.observe(root, OBSERVER_OPTIONS); } catch (error) { /* detached */ }
      }
    }

    /* Scanning */

    function scanRoot(root) {
      if (!active || !root) return;

      if (root.nodeType === 3) {
        if (!root.isConnected) return;
        if (isContextSkipped(root)) return;
        addOrRefreshTextUnit(root);
        return;
      }

      if (root.nodeType === 11) {
        if (!root.host || !root.host.isConnected) return;
        if (isContextSkipped(root)) return;
      } else if (root.nodeType === 1) {
        if (!root.isConnected) return;
        if (root !== document.body && root !== document.documentElement && isContextSkipped(root)) return;
        if (isNoAttrElement(root)) return;
        if (root !== document.documentElement) scanElementAttributes(root);
        if (root !== document.documentElement && isTextSkippedElement(root)) return;
        if (root.shadowRoot) {
          const shadowRoot = root.shadowRoot;
          observeShadowRoot(shadowRoot);
          scanRoot(shadowRoot);
        }
      } else {
        return;
      }

      const discoveredShadowRoots = [];
      const walker = document.createTreeWalker(
        root,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        {
          acceptNode: function (node) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              if (isNoAttrElement(node)) return NodeFilter.FILTER_REJECT;
              scanElementAttributes(node);
              if (isTextSkippedElement(node)) return NodeFilter.FILTER_REJECT;
              if (node.shadowRoot) discoveredShadowRoots.push(node.shadowRoot);
              return NodeFilter.FILTER_SKIP;
            }
            if (node.nodeType === Node.TEXT_NODE) {
              const parent = node.parentElement;
              if (parent) {
                if (isTextSkippedElement(parent)) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
              }
              const parentNode = node.parentNode;
              if (parentNode && parentNode.nodeType === 11 && parentNode.host) {
                if (isTextSkippedElement(parentNode.host)) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
              }
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_SKIP;
          }
        },
        false
      );

      let node;
      while ((node = walker.nextNode()) !== null) {
        if (node.nodeType === Node.TEXT_NODE) addOrRefreshTextUnit(node);
      }

      for (const shadowRoot of discoveredShadowRoots) {
        if (!shadowRoot || !shadowRoot.host || !shadowRoot.host.isConnected) continue;
        observeShadowRoot(shadowRoot);
        scanRoot(shadowRoot);
      }
    }

    function scanDocument() {
      const root = document.body || document.documentElement;
      if (root) scanRoot(root);
    }

    /* Observer and deferred dynamic content */

    function startShadowSweep() {
      if (shadowSweepTimer !== null) return;
      shadowSweepTimer = setInterval(sweepShadowRoots, SHADOW_SWEEP_MS);
    }

    function stopShadowSweep() {
      if (shadowSweepTimer !== null) {
        clearInterval(shadowSweepTimer);
        shadowSweepTimer = null;
      }
    }

    // Shadow roots attached after their host was already in the DOM produce no
    // light-DOM mutation record, so periodically look for newly attached open
    // shadows (including nested hosts inside known shadow roots).
    function sweepShadowRoots() {
      if (!active || !dynamicEnabled) return;
      for (const root of Array.from(observedRoots)) {
        if (!root || !root.host || !root.host.isConnected) observedRoots.delete(root);
      }
      const roots = [document];
      for (const root of observedRoots) roots.push(root);
      let discovered = false;
      for (const root of roots) {
        let elements;
        try { elements = root.querySelectorAll('*'); } catch (error) { continue; }
        for (const element of elements) {
          const shadowRoot = element.shadowRoot;
          if (!shadowRoot || observedRoots.has(shadowRoot)) continue;
          observeShadowRoot(shadowRoot);
          scanRoot(shadowRoot);
          discovered = true;
        }
      }
      if (discovered) pump();
    }

    function observerNeeded() {
      return active && (dynamicEnabled || parserActive);
    }

    function connectObserver() {
      if (observing || !observerNeeded()) return;
      const target = document.documentElement;
      if (!target) {
        // At document_start the root element can briefly be missing; retry on
        // the next turn instead of leaving the page unobserved.
        if (observerTargetTimer === null) {
          observerTargetTimer = setTimeout(function () {
            observerTargetTimer = null;
            if (!active || observing) return;
            scanDocument();
            connectObserver();
            pump();
          }, 0);
        }
        return;
      }
      try { observer.observe(target, OBSERVER_OPTIONS); } catch (error) { return; }
      observing = true;
      for (const root of observedRoots) {
        try { observer.observe(root, OBSERVER_OPTIONS); } catch (error) { /* detached */ }
      }
      if (dynamicEnabled) startShadowSweep();
    }

    function disconnectObserver() {
      stopShadowSweep();
      if (observerTargetTimer !== null) {
        clearTimeout(observerTargetTimer);
        observerTargetTimer = null;
      }
      if (!observing) {
        observedRoots.clear();
        return;
      }
      try { observer.takeRecords(); } catch (error) { /* no-op */ }
      observer.disconnect();
      observing = false;
      observedRoots.clear();
    }

    function scheduleFlush() {
      if (!active || flushTimer !== null) return;
      // Parser additions are flushed on the next turn so the first screen is
      // sent as soon as it exists, without waiting for a debounce window.
      flushTimer = setTimeout(flushPending, parserActive ? 0 : FLUSH_DELAY_MS);
    }

    // If an ancestor in the same batch will be scanned, that scan already
    // covers this root. This keeps parser-phase batches from re-walking the
    // same subtrees once per nested insertion.
    function hasPendingAncestor(node, rootSet) {
      let current = node;
      while (current) {
        const parent = (current.nodeType === 11 && current.host) ? current.host : current.parentNode;
        if (!parent || parent === document) return false;
        if (rootSet.has(parent)) return true;
        current = parent;
      }
      return false;
    }

    function flushPending() {
      flushTimer = null;
      if (!active) return;
      flushCount++;
      if (flushCount % PRUNE_EVERY === 0) pruneDisconnected();
      const pending = pendingRoots;
      pendingRoots = new Set();
      const roots = [];
      for (const root of pending) {
        if (!root || !(root.isConnected || root.nodeType === 11)) continue;
        if (hasPendingAncestor(root, pending)) continue;
        roots.push(root);
      }
      for (const root of roots) scanRoot(root);
      pump();
    }

    // The HTML parser has finished. Any parser additions still sitting in the
    // observer queue are part of the initial document, so process and flush them
    // now instead of waiting for the debounce timer.
    function handleDomReady() {
      if (!active || !parserActive) return;
      let records = [];
      const wasObserving = observing;
      if (wasObserving) {
        try { records = observer.takeRecords(); } catch (error) { records = []; }
      }
      if (records.length) handleMutations(records);
      if (!active) return;
      // End the parser phase before the final flush/pump so an empty or
      // fully-processed page can finalize now, while parser records above were
      // still treated as initial document content.
      parserActive = false;
      // If the root element did not exist yet when the observer was first
      // attached, catch up with anything parsed before DOMContentLoaded and
      // start observing now that the root is present.
      if (!wasObserving) {
        scanDocument();
        connectObserver();
      }
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingRoots.size) flushPending();
      else pump();
      if (!dynamicEnabled) disconnectObserver();
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', handleDomReady, true);
    }

    function wasSkippedForAttribute(element, attribute, oldValue) {
      if (attribute === 'hidden' || attribute === 'inert' || attribute === 'data-no-translate') {
        return oldValue !== null;
      }
      if (attribute === 'translate') {
        return typeof oldValue === 'string' && oldValue.toLowerCase() === 'no';
      }
      if (attribute === 'contenteditable') {
        return typeof oldValue === 'string' && /^(?:|true|plaintext-only)$/i.test(oldValue.trim());
      }
      if (attribute === 'role') {
        return oldValue === 'textbox' || oldValue === 'searchbox';
      }
      if (attribute === 'class') {
        if (typeof oldValue !== 'string' || !oldValue.trim()) return false;
        for (const token of oldValue.split(/\s+/)) {
          if (token && SKIP_TEXT_CLASSES.has(token)) return true;
        }
        return false;
      }
      return false;
    }

    function handleMutations(records) {
      if (!active || !(dynamicEnabled || parserActive)) return;
      let needsFlush = false;
      let restoredAny = false;

      for (const record of records) {
        if (record.type === 'childList') {
          for (const node of record.addedNodes) {
            if (node.nodeType === 1 || node.nodeType === 3 || node.nodeType === 11) {
              if (node.nodeType === 3 && isContextSkipped(node)) continue;
              pendingRoots.add(node);
              needsFlush = true;
            }
          }
        } else if (record.type === 'characterData') {
          const node = record.target;
          if (!node || node.nodeType !== 3) continue;
          const unit = unitByText.get(node);
          if (unit) {
            if (node.nodeValue === unit.applied) continue;
            if (!node.isConnected) {
              dropUnit(unit);
              continue;
            }
            refreshOrDropTextUnit(unit, node.nodeValue);
            needsFlush = true;
          } else if (node.isConnected && !isContextSkipped(node)) {
            pendingRoots.add(node);
            needsFlush = true;
          }
        } else if (record.type === 'attributes') {
          const element = record.target;
          const attribute = record.attributeName;
          if (!element || element.nodeType !== 1) continue;

          if (TRANSLATION_ATTRIBUTES.has(attribute)) {
            const map = attrUnits.get(element);
            const unit = map ? map.get(attribute) : null;
            const currentValue = element.getAttribute(attribute);

            if (unit) {
              if (currentValue === unit.applied) {
                // fall through to skip-marker handling if this name is also one
              } else if (currentValue === null || !isAllowedAttribute(element, attribute) || isAttrContextSkipped(element)) {
                restoreAndDropUnit(unit);
              } else {
                refreshExistingAttrUnit(unit, currentValue);
                needsFlush = true;
              }
            } else if (currentValue !== null && isAllowedAttribute(element, attribute)
              && !isAttrContextSkipped(element)) {
              addOrRefreshAttrUnit(element, attribute);
              needsFlush = true;
            }
          }

          if (SKIP_MARKER_ATTRIBUTES.has(attribute)) {
            const skippedNow = isNoAttrElement(element) || isTextSkippedElement(element);
            const skippedBefore = wasSkippedForAttribute(element, attribute, record.oldValue);
            if (!skippedNow && !skippedBefore) continue;
            if (!skippedNow) {
              pendingRoots.add(element);
              needsFlush = true;
            } else if (restoreUnitsWithin(element)) {
              restoredAny = true;
            }
          }
        }
      }

      if (needsFlush) scheduleFlush();
      else if (restoredAny && !parserActive) finalizeSession();
    }

    /* Batching */

    function isQueuedPartCurrent(item) {
      const unit = item.unit;
      const part = item.part;
      return active && unitSet.has(unit) && unit.node.isConnected
        && part.status === 'pending' && unit.parts.includes(part);
    }

    function reportPhase(phase, includeError) {
      const error = includeError ? (lastError || "Some content couldn't be translated.") : null;
      const key = phase + '|' + stats.translated + '|' + stats.failed + '|' + (error || '');
      if (key === lastReportedKey) return;
      lastReportedKey = key;
      try {
        onStatus(phase, { translated: stats.translated, failed: stats.failed, total: stats.total }, error, engineNonce);
      } catch (error) {
        // Status reporting must never break page translation.
      }
    }

    function finalizeSession() {
      if (!active) return;
      if (stats.failed > 0) {
        reportPhase(stats.translated > 0 ? 'partial' : 'error', true);
      } else if (stats.translated > 0) {
        reportPhase('translated', false);
      } else {
        reportPhase('empty', false);
      }
    }

    function maybeFinalizeUnit(unit) {
      if (!active || !unitSet.has(unit)) return;
      if (!unit.node.isConnected) {
        dropUnit(unit);
        return;
      }
      for (const part of unit.parts) {
        if (part.status === 'pending' || part.status === 'inflight') return;
      }

      if (unit.kind === 'text') {
        const currentValue = unit.node.nodeValue;
        if (currentValue !== unit.applied) {
          refreshOrDropTextUnit(unit, currentValue);
          scheduleFlush();
          return;
        }
      } else {
        const currentValue = unit.node.getAttribute(unit.attr);
        if (currentValue !== unit.applied) {
          if (currentValue === null || !isAllowedAttribute(unit.node, unit.attr) || isAttrContextSkipped(unit.node)) {
            dropUnit(unit);
          } else {
            refreshExistingAttrUnit(unit, currentValue);
            scheduleFlush();
          }
          return;
        }
      }

      const value = reconstructText(unit);
      const anyDone = unit.parts.some(function (part) { return part.status === 'done'; });
      const anyFailed = unit.parts.some(function (part) { return part.status === 'failed'; });
      unit.status = anyDone ? (anyFailed ? 'partial' : 'done') : 'failed';

      try {
        if (unit.kind === 'text') {
          if (unit.node.nodeValue !== value) unit.node.nodeValue = value;
        } else if (unit.node.getAttribute(unit.attr) !== value) {
          unit.node.setAttribute(unit.attr, value);
        }
      } catch (error) {
        unit.status = 'failed';
        stats.total += 1;
        stats.failed += 1;
        unit.countedFailed = true;
        return;
      }
      unit.applied = value;
      stats.total += 1;
      // A long segment split into chunks can partly succeed. Count the failure as
      // well, so a page with broken chunks is never reported as fully translated.
      if (anyDone) {
        stats.translated += 1;
        unit.countedTranslated = true;
      }
      if (anyFailed) {
        stats.failed += 1;
        unit.countedFailed = true;
        const failedPart = unit.parts.find(function (part) {
          return part.status === 'failed' && part.errorMessage;
        });
        if (failedPart && failedPart.errorMessage) lastError = failedPart.errorMessage;
      } else {
        unit.countedFailed = false;
      }
    }

    function scheduleRetry(unit, part, attempt) {
      const delay = RETRY_BASE_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1));
      const timer = setTimeout(function () {
        retryTimers.delete(timer);
        if (!active || !unitSet.has(unit) || !unit.node.isConnected
          || !unit.parts.includes(part) || part.status !== 'pending') {
          pump();
          return;
        }
        enqueuePart(unit, part, computePriority(unit.node));
        scheduleFlush();
      }, delay);
      retryTimers.add(timer);
    }

    function extractFailureMessage(response, index, fallback) {
      let message = null;
      if (response && Array.isArray(response.failures)) {
        const failure = response.failures.find(function (entry) { return entry && entry.index === index; });
        if (failure && failure.error && failure.error.message) message = failure.error.message;
      }
      if (!message && response && response.error && response.error.message) message = response.error.message;
      return message || fallback;
    }

    function extractFailureCode(response, index) {
      if (response && Array.isArray(response.failures)) {
        const failure = response.failures.find(function (entry) { return entry && entry.index === index; });
        if (failure && failure.error && typeof failure.error.code === 'string') return failure.error.code;
      }
      if (response && response.error && typeof response.error.code === 'string') return response.error.code;
      return '';
    }

    function itemIsCurrent(item) {
      const unit = item && item.unit;
      const part = item && item.part;
      return Boolean(unit && part) && unitSet.has(unit) && unit.node.isConnected
        && unit.parts.includes(part) && part.status === 'inflight';
    }

    function markPartDone(part, translated) {
      part.translation = translated.trim();
      part.status = 'done';
      part.errorMessage = null;
    }

    async function runBatch(items, texts, batchGeneration, batchLang) {
      let pendingItems = items;
      let pendingTexts = texts;

      // Cached segments are applied before any provider request. On a revisit
      // this replaces all cached text immediately; on a mixed page it updates
      // the cached segments while only the uncached ones wait for the network.
      if (lookupCached) {
        let cachedResponse = null;
        try {
          cachedResponse = await lookupCached(texts, batchLang);
        } catch (error) {
          cachedResponse = null;
        }
        if (batchGeneration !== generation || !active) return;

        if (cachedResponse && cachedResponse.ok && Array.isArray(cachedResponse.translations)) {
          const cachedAffected = new Set();
          const remainingItems = [];
          const remainingTexts = [];
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (!itemIsCurrent(item)) continue;
            const hit = cachedResponse.translations[i];
            if (typeof hit === 'string' && hit.trim().length > 0) {
              markPartDone(item.part, hit);
              cachedAffected.add(item.unit);
            } else {
              remainingItems.push(item);
              remainingTexts.push(texts[i]);
            }
          }
          for (const unit of cachedAffected) {
            if (unitSet.has(unit)) maybeFinalizeUnit(unit);
          }
          pendingItems = remainingItems;
          pendingTexts = remainingTexts;
        }

        if (!pendingItems.length) {
          activeBatches = Math.max(0, activeBatches - 1);
          pump();
          return;
        }
      }

      let response = null;
      try {
        response = await translateBatch(pendingTexts, batchLang);
      } catch (error) {
        response = { ok: false, error: { code: 'NETWORK', message: "Couldn't reach the translation service." } };
      }
      if (batchGeneration !== generation || !active) return;

      activeBatches = Math.max(0, activeBatches - 1);
      const affected = new Set();

      for (let i = 0; i < pendingItems.length; i++) {
        const item = pendingItems[i];
        if (!itemIsCurrent(item)) continue;
        const unit = item.unit;
        const part = item.part;

        const translated = response && response.ok && Array.isArray(response.translations)
          ? response.translations[i]
          : null;

        if (typeof translated === 'string' && translated.trim().length > 0) {
          markPartDone(part, translated);
        } else {
          const code = extractFailureCode(response, i);
          const message = extractFailureMessage(response, i, "Some content couldn't be translated.");
          const transient = TRANSIENT_ERROR_CODES.has(code);
          if (transient && part.attempts < PART_MAX_ATTEMPTS) {
            part.status = 'pending';
            part.errorMessage = message;
            // Retry this segment with a short bounded backoff. Coalescing via
            // scheduleFlush lets segments that failed together retry as a batch.
            scheduleRetry(unit, part, part.attempts);
          } else {
            part.status = 'failed';
            part.errorMessage = message;
            lastError = message;
          }
        }
        affected.add(unit);
      }

      for (const unit of affected) {
        if (unitSet.has(unit)) maybeFinalizeUnit(unit);
      }
      pump();
    }

    function pruneQueues() {
      for (let tier = 0; tier < queues.length; tier++) {
        if (queueHeads[tier] > 512 && queueHeads[tier] * 2 > queues[tier].length) {
          queues[tier] = queues[tier].slice(queueHeads[tier]);
          queueHeads[tier] = 0;
        }
      }
    }

    function queuesDrained() {
      for (let tier = 0; tier < queues.length; tier++) {
        if (queueHeads[tier] < queues[tier].length) return false;
      }
      return true;
    }

    function pump() {
      if (!active) return;
      pruneQueues();

      let launched = false;
      while (activeBatches < BATCH_CONCURRENCY) {
        const items = [];
        const texts = [];
        let chars = 0;
        let batchFull = false;

        for (let tier = 0; tier < queues.length && !batchFull && items.length < BATCH_MAX_ITEMS; tier++) {
          const bucket = queues[tier];
          while (queueHeads[tier] < bucket.length && items.length < BATCH_MAX_ITEMS) {
            const entry = bucket[queueHeads[tier]];
            if (!isQueuedPartCurrent(entry)) {
              queueHeads[tier]++;
              continue;
            }
            const part = entry.part;
            if (items.length > 0 && chars + part.text.length > BATCH_MAX_CHARS) {
              batchFull = true;
              break;
            }
            queueHeads[tier]++;
            part.status = 'inflight';
            part.attempts = (part.attempts || 0) + 1;
            items.push(entry);
            texts.push(part.text);
            chars += part.text.length;
          }
        }

        if (!items.length) break;

        activeBatches += 1;
        launched = true;
        const batchGeneration = generation;
        runBatch(items, texts, batchGeneration, engineLang).catch(function () {
          if (batchGeneration !== generation || !active) return;
          activeBatches = Math.max(0, activeBatches - 1);
          lastError = "Some content couldn't be translated.";
          const affected = new Set();
          for (const item of items) {
            if (item.part.status === 'inflight' && item.unit.parts.includes(item.part)) {
              item.part.status = 'failed';
              item.part.errorMessage = lastError;
              affected.add(item.unit);
            }
          }
          for (const unit of affected) {
            if (unitSet.has(unit)) maybeFinalizeUnit(unit);
          }
          pump();
        });
      }

      if (launched) reportPhase('translating', false);
      if (!parserActive && activeBatches === 0 && pendingRoots.size === 0 && flushTimer === null
        && retryTimers.size === 0 && queuesDrained()) {
        finalizeSession();
      }
    }

    /* Requeue and lifecycle */

    function requeueExistingUnit(unit) {
      uncountUnit(unit);
      if (!unit.node.isConnected) {
        dropUnit(unit);
        return;
      }
      if (unit.kind === 'text') {
        const currentValue = unit.node.nodeValue;
        if (currentValue !== unit.applied) {
          refreshOrDropTextUnit(unit, currentValue);
          return;
        }
      } else {
        const currentValue = unit.node.getAttribute(unit.attr);
        if (currentValue === null) {
          dropUnit(unit);
          return;
        }
        if (currentValue !== unit.applied) {
          refreshExistingAttrUnit(unit, currentValue);
          return;
        }
      }
      const split = splitForTranslation(unit.original);
      if (!split) {
        dropUnit(unit);
        return;
      }
      unit.leading = split.leading;
      unit.trailing = split.trailing;
      unit.parts = makeParts(split);
      unit.status = 'pending';
      enqueueAllParts(unit);
    }

    function restoreAllUnits() {
      for (const unit of Array.from(unitSet)) {
        restoreUnitValue(unit);
      }
    }

    function start(lang, startOptions) {
      if (active) {
        restart(lang, startOptions);
        return;
      }
      if (!lang) return;
      const opts = startOptions || {};
      active = true;
      engineLang = lang;
      engineNonce = opts.nonce || null;
      dynamicEnabled = opts.translateDynamic !== false;
      parserActive = typeof document !== 'undefined' && document.readyState === 'loading';
      generation++;
      resetAccumulators();
      clearTracking();

      scanDocument();
      connectObserver();
      pump();
    }

    function restart(lang, restartOptions) {
      if (!active) {
        start(lang, restartOptions);
        return;
      }
      if (!lang) return;
      const opts = restartOptions || {};

      disconnectObserver();
      generation++;
      resetAccumulators();
      engineLang = lang;
      engineNonce = opts.nonce || null;
      dynamicEnabled = opts.translateDynamic !== false;
      parserActive = typeof document !== 'undefined' && document.readyState === 'loading';

      for (const unit of Array.from(unitSet)) requeueExistingUnit(unit);
      scanDocument();
      connectObserver();
      pump();
    }

    function stop() {
      if (!active) return;
      active = false;
      parserActive = false;
      generation++;
      resetAccumulators();
      disconnectObserver();
      restoreAllUnits();
      clearTracking();
      engineLang = null;
      engineNonce = null;
    }

    function setDynamic(enabled) {
      const next = Boolean(enabled);
      if (!active) {
        dynamicEnabled = next;
        return;
      }
      if (next === dynamicEnabled) return;
      dynamicEnabled = next;
      if (!next) {
        // While the parser is still running keep observing: remaining parser
        // additions are initial content and are flushed at DOMContentLoaded.
        if (!parserActive) {
          disconnectObserver();
          pendingRoots.clear();
          if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
        }
        pump();
      } else {
        connectObserver();
        scanDocument();
        pump();
      }
    }

    return {
      start: start,
      restart: restart,
      stop: stop,
      setDynamic: setDynamic,
      isActive: function () { return active; },
      getLanguage: function () { return engineLang; },
      getNonce: function () { return engineNonce; }
    };
  }

  return {
    MAX_CHUNK_CHARS: MAX_CHUNK_CHARS,
    MAX_CHUNK_BYTES: MAX_CHUNK_BYTES,
    BATCH_MAX_ITEMS: BATCH_MAX_ITEMS,
    BATCH_MAX_CHARS: BATCH_MAX_CHARS,
    PART_MAX_ATTEMPTS: PART_MAX_ATTEMPTS,
    splitForTranslation: splitForTranslation,
    reconstructText: reconstructText,
    isTranslatableText: isTranslatableText,
    utf8ByteLength: utf8ByteLength,
    createEngine: createEngine
  };
});
