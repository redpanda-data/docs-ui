/* eslint-disable */
/**
 * Bloblang Interactive Features
 *
 * Adds interactive UX enhancements to Bloblang code blocks:
 * - Inline documentation tooltips for functions/methods
 * - "Try It" button to execute code in mini-playground
 * - Quick actions (copy, share, format)
 */

(function() {
  'use strict';

  // State
  let bloblangDocs = null;
  let docsLoading = false;
  let docsLoadQueue = [];
  // 'connect' when bloblangDocs came from the Connect JSON, 'fallback' when it
  // is the hand-written bloblang-docs.json. Inline macro tooltips use only
  // 'connect': the fallback file is older than the data and differs from it.
  let bloblangDocsSource = null;

  /**
   * Check if a value is an unresolved Antora resource ID
   * (resolve-resource returns the raw ID when resource not found)
   */
  function isUnresolvedResourceId(value) {
    return value && (value.startsWith('attachment$') || value.startsWith('page$'));
  }

  /**
   * Get Connect JSON URL from meta tag (resolved by Antora)
   */
  function getConnectJsonUrl() {
    const meta = document.querySelector('meta[name="connect-json-url"]');
    const value = meta?.content;
    // If unresolved resource ID, return null to trigger fallback
    return (value && !isUnresolvedResourceId(value)) ? value : null;
  }

  /**
   * Get Connect functions page URL from meta tag
   */
  function getConnectFunctionsUrl() {
    const meta = document.querySelector('meta[name="connect-functions-url"]');
    const value = meta?.content;
    return (value && !isUnresolvedResourceId(value)) ? value : '/redpanda-connect/guides/bloblang/functions/';
  }

  /**
   * Get Connect methods page URL from meta tag
   */
  function getConnectMethodsUrl() {
    const meta = document.querySelector('meta[name="connect-methods-url"]');
    const value = meta?.content;
    return (value && !isUnresolvedResourceId(value)) ? value : '/redpanda-connect/guides/bloblang/methods/';
  }

  /**
   * Get Connect playground page URL from meta tag
   */
  function getConnectPlaygroundUrl() {
    const meta = document.querySelector('meta[name="connect-playground-url"]');
    const value = meta?.content;
    return (value && !isUnresolvedResourceId(value)) ? value : '/redpanda-connect/guides/bloblang/playground/';
  }

  /**
   * Check if running in preview/development mode
   */
  function isPreviewMode() {
    return (
      window.location.hostname.includes('docs-ui.netlify.app') ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1'
    );
  }

  /**
   * Track Connect JSON URLs that recently returned HTTP 404/410, so a URL
   * that is known not to exist (for example, a version whose JSON was never
   * generated) is not re-requested on every page view. Transient failures
   * (429, 5xx, network errors) are never recorded here.
   */
  const FETCH_FAILURE_KEY = 'connect-json-fetch-failures';
  const FETCH_FAILURE_TTL = 60 * 60 * 1000; // 1 hour

  function readFetchFailures() {
    try {
      const parsed = JSON.parse(localStorage.getItem(FETCH_FAILURE_KEY) || '{}');
      const now = Date.now();
      const fresh = {};
      Object.keys(parsed).forEach((url) => {
        if (now - parsed[url] < FETCH_FAILURE_TTL) fresh[url] = parsed[url];
      });
      return fresh;
    } catch (e) {
      return {};
    }
  }

  function hasRecentFetchFailure(url) {
    return url in readFetchFailures();
  }

  function markFetchFailure(url) {
    try {
      const failures = readFetchFailures();
      failures[url] = Date.now();
      localStorage.setItem(FETCH_FAILURE_KEY, JSON.stringify(failures));
    } catch (e) {
      // localStorage not available
    }
  }

  /**
   * Parse a Bloblang snippet into mapping, input, and metadata sections.
   * Looks for # In: and # Meta: comment directives.
   * # Out: lines are ignored.
   */
  function parseBloblangSnippet(rawSnippet) {
    const mappingLines = [];
    const inputLines = [];
    const metaLines = [];

    let inSeen = false;
    let metaSeen = false;
    let ignoreAll = false;
    let skip = false;
    let currentSection = 'mapping';

    const lines = rawSnippet.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (ignoreAll) continue;

      // Check for # Skip: directive (disables Try It button)
      if (trimmed.startsWith('# Skip:')) {
        const value = trimmed.slice('# Skip:'.length).trim().toLowerCase();
        if (value === 'true' || value === '1' || value === 'yes') {
          skip = true;
        }
        continue;
      }

      // Ignore # Out: and # Output: lines
      if (trimmed.startsWith('# Out:') || trimmed.startsWith('# Output:')) continue;

      // Check for # In: or # Input: directive
      if (trimmed.startsWith('# In:') || trimmed.startsWith('# Input:')) {
        if (!inSeen) {
          inSeen = true;
          currentSection = 'in';
          // Extract content after the directive (handle both # In: and # Input:)
          const colonIndex = trimmed.indexOf(':');
          const afterDirective = trimmed.slice(colonIndex + 1).trim();
          if (afterDirective) inputLines.push(afterDirective);
        } else {
          ignoreAll = true;
        }
        continue;
      }

      // Check for # Meta: directive
      if (trimmed.startsWith('# Meta:')) {
        if (!metaSeen) {
          metaSeen = true;
          currentSection = 'meta';
          const afterMeta = trimmed.slice('# Meta:'.length).trim();
          if (afterMeta) metaLines.push(afterMeta);
        } else {
          ignoreAll = true;
        }
        continue;
      }

      switch (currentSection) {
        case 'mapping':
          mappingLines.push(line);
          break;
        case 'in':
          // Support multi-line commented input (# prefix on each line)
          if (trimmed.startsWith('#')) {
            // Strip the # and any leading whitespace
            const content = trimmed.slice(1).trim();
            if (content) inputLines.push(content);
          } else if (trimmed === '') {
            // Allow empty lines within the block
            continue;
          } else {
            // Non-comment line - we've exited the input section
            currentSection = 'mapping';
            mappingLines.push(line);
          }
          break;
        case 'meta':
          // Support multi-line commented metadata (# prefix on each line)
          if (trimmed.startsWith('#')) {
            const content = trimmed.slice(1).trim();
            if (content) metaLines.push(content);
          } else if (trimmed === '') {
            continue;
          } else {
            currentSection = 'mapping';
            mappingLines.push(line);
          }
          break;
      }
    }

    return {
      mapping: mappingLines.join('\n').trim(),
      input: inputLines.join('\n').trim(),
      meta: metaLines.join('\n').trim(),
      skip: skip
    };
  }

  /**
   * Try to fetch Connect JSON. The connect-json-url meta tag - resolved at
   * build time against the attachments that actually exist in the catalog
   * (set-available-attachment-versions extension in
   * docs-extensions-and-macros) - is the only production source: only the
   * newest connect-<version>.json is hosted, so guessing other versions can
   * only produce 404s.
   */
  async function tryFetchConnectJSON() {
    try {
      let url;

      // In preview mode, always use static fallback (resolved URLs won't exist).
      // The UI preview copies a trimmed fixture there (preview-src/_data).
      if (isPreviewMode()) {
        const rootPath = typeof uiRootPath !== 'undefined' ? uiRootPath : '/_';
        url = `${rootPath}/connect.json`;
      } else {
        url = getConnectJsonUrl();

        if (!url || hasRecentFetchFailure(url)) {
          return null;
        }
      }

      const response = await fetch(url);

      if (!response.ok) {
        // Only mark deterministic missing-resource responses (404/410).
        // Transient failures (429, 5xx) are not cached, so the next page
        // view retries them.
        if (!isPreviewMode() && (response.status === 404 || response.status === 410)) {
          markFetchFailure(url);
        }
        return null;
      }

      const data = await response.json();
      return data;
    } catch (e) {
      // Silent fail - expected when trying fallback versions
      return null;
    }
  }

  // One request per page for the Connect JSON, shared by the code-block
  // tooltips here and the inline macro tooltips (28-macro-tooltips.js).
  let connectDataPromise = null;
  function loadConnectData() {
    if (!connectDataPromise) connectDataPromise = tryFetchConnectJSON();
    return connectDataPromise;
  }

  /**
   * Transform Connect JSON into documentation format
   */
  // The data has no return types, and a parameter has a default only when
  // the Connect JSON gives one, so neither is filled in here.
  function toParam(p) {
    const param = {
      name: p.name,
      type: p.type || 'any',
      description: p.description || ''
    };
    if (Object.prototype.hasOwnProperty.call(p, 'default')) param.default = p.default;
    if (p.is_optional) param.optional = true;
    return param;
  }

  function transformConnectData(data) {
    const docs = {
      functions: {},
      methods: {}
    };

    // Transform Bloblang functions
    if (Array.isArray(data['bloblang-functions'])) {
      data['bloblang-functions'].forEach(fn => {
        const params = fn.params && fn.params.named ? fn.params.named.map(toParam) : [];

        const paramSignature = params.length > 0
          ? params.map(p => p.name).join(', ')
          : '';

        docs.functions[fn.name] = {
          signature: `${fn.name}(${paramSignature})`,
          description: fn.description || '',
          parameters: params,
          category: fn.category || 'general',
          url: `${getConnectFunctionsUrl()}#${fn.name.toLowerCase().replace(/_/g, '-')}`
        };

        // Add example if available
        if (fn.examples && fn.examples.length > 0) {
          const example = fn.examples[0];
          if (example.mapping) {
            docs.functions[fn.name].example = example.mapping;
          }
        }
      });
    }

    // Transform Bloblang methods
    if (Array.isArray(data['bloblang-methods'])) {
      data['bloblang-methods'].forEach(method => {
        const params = method.params && method.params.named ? method.params.named.map(toParam) : [];

        const paramSignature = params.length > 0
          ? params.map(p => p.name).join(', ')
          : '';

        docs.methods[method.name] = {
          signature: `${method.name}(${paramSignature})`,
          description: method.description || '',
          parameters: params,
          category: method.categories && method.categories.length > 0 ? method.categories[0].Category : 'general',
          url: `${getConnectMethodsUrl()}#${method.name.toLowerCase().replace(/_/g, '-')}`
        };

        // Add example if available
        if (method.examples && method.examples.length > 0) {
          const example = method.examples[0];
          if (example.mapping) {
            docs.methods[method.name].example = example.mapping;
          }
        }
      });
    }

    return docs;
  }

  /**
   * Load Bloblang documentation from Connect JSON
   */
  async function loadBloblangDocs() {
    if (bloblangDocs) {
      return bloblangDocs;
    }

    if (docsLoading) {
      return new Promise((resolve) => {
        docsLoadQueue.push(resolve);
      });
    }

    docsLoading = true;

    try {
      // On the docs-ui preview site this is the preview's trimmed fixture
      const data = await loadConnectData();

      // Transform data to our format
      if (data) {
        bloblangDocs = transformConnectData(data);
        bloblangDocsSource = 'connect';
      } else {
        bloblangDocsSource = 'fallback';
        // Fallback to static file if available (or primary source on localhost)
        try {
          var response = await fetch(uiRootPath + '/bloblang-docs.json');
          bloblangDocs = await response.json();
        } catch (err) {
          // No documentation available - tooltips will be disabled
          bloblangDocs = { functions: {}, methods: {} };
        }
      }

      docsLoading = false;

      // Resolve all queued promises
      for (const resolve of docsLoadQueue) {
        resolve(bloblangDocs);
      }
      docsLoadQueue = [];

      return bloblangDocs;
    } catch (error) {
      // Unexpected error - tooltips will be disabled
      docsLoading = false;
      bloblangDocs = { functions: {}, methods: {} };
      bloblangDocsSource = 'fallback';

      // Resolve all queued promises with fallback
      for (const resolve of docsLoadQueue) {
        resolve(bloblangDocs);
      }
      docsLoadQueue = [];

      return bloblangDocs;
    }
  }

  /**
   * Create HTML for documentation tooltip
   */
  function createDocTooltip(doc) {
    let html = `
      <div class="bloblang-doc-tooltip">
        <div class="doc-signature"><code>${escapeHtml(doc.signature)}</code></div>
    `;
    if (doc.description) {
      html += `<div class="doc-description">${formatDescription(doc.description)}</div>`;
    }

    if (doc.parameters && doc.parameters.length > 0) {
      html += '<div class="doc-parameters"><strong>Parameters:</strong><ul>';
      doc.parameters.forEach(param => {
        const facts = [escapeHtml(param.type)];
        if (param.optional) facts.push('optional');
        if (param.default !== undefined) facts.push(`default: <code>${escapeHtml(formatValue(param.default))}</code>`);
        html += `<li><code>${escapeHtml(param.name)}</code> (${facts.join(', ')}): ${formatDescription(param.description)}</li>`;
      });
      html += '</ul></div>';
    }

    if (doc.returns) {
      html += `<div class="doc-returns"><strong>Returns:</strong> <code>${escapeHtml(doc.returns)}</code></div>`;
    }

    if (doc.example) {
      html += `<div class="doc-example"><pre><code>${escapeHtml(doc.example)}</code></pre></div>`;
    }

    if (doc.url) {
      html += `<a href="${escapeHtml(doc.url).replace(/"/g, '&quot;')}" target="_blank" rel="noopener" class="doc-link">View full documentation →</a>`;
    }

    html += '</div>';
    return html;
  }

  /**
   * Escape HTML to prevent XSS
   */
  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * Format description text - escape HTML but convert backticks to <code> tags
   */
  function formatDescription(text) {
    if (!text) return '';
    // First escape HTML
    const escaped = escapeHtml(text);
    // Connect and rpk descriptions are AsciiDoc. A link inside a tooltip
    // would point at a page the description was written for, not this one,
    // so xref:, link: and URL macros, and <<id,text>> references, render as
    // their text. The published Connect data carries the same links already
    // converted to <a href> HTML, which is escaped by now, so those render as
    // their text too.
    const linked = escaped
      .replace(/&lt;a\s(?:(?!&gt;)[\s\S])*&gt;([\s\S]*?)&lt;\/a&gt;/g, '$1')
      .replace(/\bxref:([^\s[\]]+)\[([^\]]*)\]/g, (m, target, label) => label || target.replace(/^.*[:/]/, '').replace(/\.adoc(#.*)?$/, ''))
      .replace(/\b(?:link:)?((?:https?:\/\/|mailto:)[^\s[\]]+)\[([^\]]*)\]/g, (m, url, label) => label.replace(/\^$/, '') || url)
      .replace(/\blink:([^\s[\]]+)\[([^\]]*)\]/g, (m, url, label) => label.replace(/\^$/, '') || url)
      .replace(/&lt;&lt;([^,&]+)(?:,\s*((?:(?!&gt;&gt;).)*?))?&gt;&gt;/g, (m, id, label) => label || id);
    // Then convert backtick-wrapped text to <code> tags
    return linked.replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  // A default as the data spells it, as JSON: "text", 1, true, [], {}.
  function formatValue(value) {
    return JSON.stringify(value);
  }

  /**
   * Can this device take touch input at all? True on phones and tablets, but
   * also on touch-capable laptops (Surface, most Windows laptops, Chromebooks,
   * an iPad with a trackpad), so it says nothing about the input in use. Only
   * ever used for hints that have to be set before anyone activates an
   * element. Tooltip behaviour reads tippy.currentInput.isTouch instead; see
   * 12-activate-tooltips.js.
   */
  function canTouchDevice() {
    return 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  }

  /**
   * Add tooltips to Bloblang tokens
   */
  function addDocumentationTooltips(codeBlock) {
    const canTouch = canTouchDevice();

    if (!window.tippy) {
      console.warn('Tippy.js not loaded, skipping Bloblang tooltips');
      return;
    }

    loadBloblangDocs().then(docs => {
      if (!docs) return;

      // Tippy configuration. One trigger for every device: see the touch
      // note below.
      const getTippyConfig = (doc) => ({
        content: createDocTooltip(doc),
        allowHTML: true,
        interactive: true,
        theme: 'bloblang-doc',
        placement: 'top',
        maxWidth: 450,
        appendTo: document.body,
        // touch: true on every device, so a tap opens the tooltip through the
        // emulated mouseenter it fires instead of needing a long press, and
        // hover and keyboard focus keep working for a reader on a
        // touch-capable laptop who is using a mouse. Picking the trigger from
        // a load-time capability sniff took hover away from those readers.
        // None of these tokens is a link, so there is no navigation to
        // intercept the way 12-activate-tooltips.js has to.
        touch: true,
        trigger: 'mouseenter focus',
        // Always true, never 'toggle': tippy compares this with === true
        // before hiding on an outside press, so 'toggle' leaves a touch
        // reader unable to dismiss. See 12-activate-tooltips.js.
        hideOnClick: true,
        // Same show delay as the glossary and enterprise tooltips, so
        // dragging the cursor across a code block doesn't fire previews.
        delay: [200, 0],
        popperOptions: {
          modifiers: [
            { name: 'preventOverflow', options: { boundary: 'viewport' } },
            { name: 'flip', options: { fallbackPlacements: ['bottom', 'top'] } },
          ],
        },
        onShow(instance) {
          // Only one tooltip open at a time.
          //
          // This replaces a loop over .tippy-box elements that never hid
          // anything: instance.popper is the [data-tippy-root] wrapper and
          // .tippy-box is its child, so the "is this mine" check was always
          // true, and tippy assigns _tippy to the reference and to that
          // wrapper, never to the box itself, so box._tippy was always
          // undefined and the guard swallowed it. hideAll is tippy's own API
          // for this and reaches every mounted instance.
          tippy.hideAll({ exclude: instance });
        }
      });

      // Add tooltips to functions
      codeBlock.querySelectorAll('.token.function').forEach(el => {
        // Already decorated? Leave it alone. This function runs three times
        // over the same block in the worst case: on DOMContentLoaded, from
        // Prism's 'complete' hook, and from 17-bloblang-yaml.js through
        // window.addBloblangTooltips. tippy() on an element that already has
        // an instance adds another one rather than replacing it, so one tap
        // opened three identical popovers, and the one-at-a-time rule could
        // not help: each instance's onShow excludes only itself and hides the
        // other two, which the same event then re-shows.
        if (el._tippy) return;
        const functionName = el.textContent.trim();
        const doc = docs.functions[functionName];

        if (doc) {
          el.classList.add('has-documentation');
          el.style.cursor = 'help';
          el.setAttribute('tabindex', '0');
          el.setAttribute('role', 'button');
          el.setAttribute('aria-label', `${functionName} function documentation`);
          if (canTouch) {
            el.setAttribute('aria-haspopup', 'dialog');
          }

          tippy(el, getTippyConfig(doc));
        }
      });

      // Add tooltips to methods
      codeBlock.querySelectorAll('.token.method').forEach(el => {
        if (el._tippy) return; // see the note on the function loop above
        const methodText = el.textContent.trim();
        const methodName = methodText.replace(/^\./, '').replace(/\(\)$/, '');
        const doc = docs.methods[methodName];

        if (doc) {
          el.classList.add('has-documentation');
          el.style.cursor = 'help';
          el.setAttribute('tabindex', '0');
          el.setAttribute('role', 'button');
          el.setAttribute('aria-label', `${methodName} method documentation`);
          if (canTouch) {
            el.setAttribute('aria-haspopup', 'dialog');
          }

          tippy(el, getTippyConfig(doc));
        }
      });

      // Add keyboard accessibility. Bound once per element for the same
      // reason as the tooltips above: this runs again for the same block.
      codeBlock.querySelectorAll('.has-documentation').forEach(el => {
        if (el.dataset.bloblangKeysBound) return;
        el.dataset.bloblangKeysBound = 'true';
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            el._tippy && el._tippy.show();
          } else if (e.key === 'Escape') {
            el._tippy && el._tippy.hide();
          }
        });
      });
    });
  }

  /**
   * Add "Try It" button to code block
   */
  function addTryItButton(listingBlock, code) {
    const toolbox = listingBlock.querySelector('.source-toolbox');
    if (!toolbox) return;

    // Check if already has button
    if (toolbox.querySelector('.try-bloblang-button')) return;

    // Parse the code block to extract mapping, input, and metadata from comments
    const parsed = parseBloblangSnippet(code);

    // Skip if # Skip: true directive is present
    if (parsed.skip) return;

    // Helper to get attribute from listingblock, pre, or code element
    const getDataAttr = (name) => {
      const pre = listingBlock.querySelector('pre');
      const codeEl = listingBlock.querySelector('code');
      return listingBlock.getAttribute(name) ||
             (pre && pre.getAttribute(name)) ||
             (codeEl && codeEl.getAttribute(name));
    };

    // Use parsed values, with fallbacks from data attributes or defaults
    const mapping = parsed.mapping || code;
    const inputData = parsed.input || getDataAttr('data-bloblang-input') || '{}';
    const metadata = parsed.meta || getDataAttr('data-bloblang-metadata') || '{}';

    const button = document.createElement('button');
    button.className = 'try-bloblang-button';
    button.textContent = 'Try it';
    button.setAttribute('aria-label', 'Try this Bloblang mapping');

    button.addEventListener('click', () => {
      openBloblangPlayground(mapping, inputData, metadata);
    });

    // Preload WASM and scripts on hover for faster "Try It" experience
    button.addEventListener('mouseenter', () => {
      loadRequiredScripts().then(() => loadBloblangWasm());
    }, { once: true });

    // Add to toolbox
    toolbox.appendChild(button);

    // Initialize tooltip if tippy is available. touch: false rather than
    // skipping the tooltip on any device that could take touch: a mouse user
    // on a touch-capable laptop was losing the label, and on a real touch
    // screen this button does something when you tap it, so a tooltip on tap
    // would fire alongside the action. A long press still shows it there.
    if (window.tippy) {
      button.setAttribute('data-tippy-content', 'Execute this mapping in a mini-playground');
      tippy(button, {
        touch: false,
        delay: [200, 0],
        // Only one tooltip open at a time, as everywhere else.
        onShow (instance) {
          tippy.hideAll({ exclude: instance });
        },
      });
    }
  }

  // WASM and script loading state
  let wasmLoading = false;
  let wasmLoaded = false;
  let wasmLoadPromise = null;
  let scriptsLoaded = false;
  let scriptsLoadPromise = null;

  /**
   * Dynamically load a script
   */
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      // Check if already loaded
      if (document.querySelector(`script[src="${src}"]`)) {
        resolve();
        return;
      }

      const script = document.createElement('script');
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(script);
    });
  }

  /**
   * Load required scripts for the mini-playground (Ace, wasm_exec)
   */
  function loadRequiredScripts() {
    if (scriptsLoaded) {
      return Promise.resolve();
    }

    if (scriptsLoadPromise) {
      return scriptsLoadPromise;
    }

    const rootPath = typeof uiRootPath !== 'undefined' ? uiRootPath : '/_';

    scriptsLoadPromise = Promise.all([
      // Load wasm_exec.js if Go is not defined
      typeof Go === 'undefined' ? loadScript(rootPath + '/js/vendor/wasm_exec.js') : Promise.resolve(),
      // Load Ace if not defined
      typeof ace === 'undefined' ? loadScript(rootPath + '/js/vendor/ace/ace.js') : Promise.resolve()
    ]).then(() => {
      // Load Ace dependencies after ace.js
      const acePromises = [];
      if (typeof ace !== 'undefined') {
        acePromises.push(
          loadScript(rootPath + '/js/vendor/ace/theme-github.js'),
          loadScript(rootPath + '/js/vendor/ace/mode-json.js'),
          loadScript(rootPath + '/js/vendor/ace/mode-bloblang.js')
        );
      }
      return Promise.all(acePromises);
    }).then(() => {
      scriptsLoaded = true;
    });

    return scriptsLoadPromise;
  }

  /**
   * Load the Bloblang WASM module on demand
   */
  function loadBloblangWasm() {
    if (wasmLoaded && window.blobl) {
      return Promise.resolve();
    }

    if (wasmLoading && wasmLoadPromise) {
      return wasmLoadPromise;
    }

    wasmLoading = true;

    // WASM path varies by build type:
    // - Production/Netlify: /blobl.wasm (site root)
    // - UI Preview (local dev): /_/blobl.wasm
    // Use isUiPreview variable set in head-scripts.hbs to determine correct path
    const rootPath = typeof uiRootPath !== 'undefined' ? uiRootPath : '/_';
    const siteRoot = typeof siteRootPath !== 'undefined' ? siteRootPath : '';
    const isPreview = typeof isUiPreview !== 'undefined' ? isUiPreview : false;

    // Select the correct path based on environment - no fallback to avoid 404s
    const wasmPath = isPreview ? rootPath + '/blobl.wasm' : siteRoot + '/blobl.wasm';

    wasmLoadPromise = new Promise((resolve, reject) => {
      loadRequiredScripts()
        .then(() => {
          if (typeof Go === 'undefined') {
            reject(new Error('Go WASM runtime not available'));
            return;
          }

          const go = new Go();
          fetch(wasmPath)
            .then((response) => {
              if (!response.ok) {
                throw new Error('WASM file not found at ' + wasmPath);
              }
              const responseClone = response.clone();
              return WebAssembly.instantiateStreaming(response, go.importObject)
                .catch(async () => {
                  const bytes = await responseClone.arrayBuffer();
                  return WebAssembly.instantiate(bytes, go.importObject);
                });
            })
            .then((result) => {
              go.run(result.instance);
              wasmLoaded = true;
              wasmLoading = false;
              resolve();
            })
            .catch(reject);
        })
        .catch(reject);
    });

    return wasmLoadPromise;
  }

  /**
   * Initialize an Ace editor instance
   */
  function initAceEditor(elementId, mode, readOnly, initialValue, options = {}) {
    if (typeof ace === 'undefined') {
      return null;
    }

    const editor = ace.edit(elementId);

    // Set theme - use github if available, otherwise use a built-in light theme
    try {
      editor.setTheme('ace/theme/github');
    } catch (e) {
      // Fallback - textmate is a built-in light theme
      console.warn('GitHub theme not available, using default');
    }

    editor.session.setMode(mode);
    editor.setReadOnly(readOnly);
    editor.setValue(initialValue || '', -1);

    // Build editor options - if maxLines is null, don't set it (use CSS height instead)
    const editorOptions = {
      fontSize: '13px',
      showPrintMargin: false,
      showGutter: true,
      highlightActiveLine: !readOnly,
      tabSize: 2,
      useSoftTabs: true,
      wrap: true,
      minLines: options.minLines || 4,
      useWorker: false  // Disable workers to avoid 404s for missing worker files
    };

    // Only set maxLines if not explicitly null (null = use CSS height with scrollbar)
    if (options.maxLines !== null) {
      editorOptions.maxLines = options.maxLines !== undefined ? options.maxLines : 15;
    }

    editor.setOptions(editorOptions);

    // Force light background via CSS as fallback
    const container = document.getElementById(elementId);
    if (container) {
      container.style.backgroundColor = '#fff';
    }

    return editor;
  }

  /**
   * Encodes a string as base64 using UTF-8.
   * Matches the encoding used by the main playground.
   */
  function encodeBase64(str) {
    const utf8Bytes = new TextEncoder().encode(str);
    let binaryStr = '';
    for (let i = 0; i < utf8Bytes.length; i++) {
      binaryStr += String.fromCharCode(utf8Bytes[i]);
    }
    return window.btoa(binaryStr);
  }

  /**
   * Build the full playground URL with encoded parameters
   */
  function buildPlaygroundUrl(input, mapping, meta) {
    const baseUrl = getConnectPlaygroundUrl();
    const params = new URLSearchParams();

    if (input) {
      params.set('input', encodeBase64(input));
    }
    if (mapping) {
      params.set('map', encodeBase64(mapping));
    }
    // Always include meta to prevent main playground from showing "Loading..."
    params.set('meta', encodeBase64(meta || '{}'));

    const queryString = params.toString();
    return queryString ? `${baseUrl}?${queryString}` : baseUrl;
  }

  /**
   * Open mini-playground modal
   */
  function openBloblangPlayground(mapping, inputData, metadata) {
    // Create modal overlay
    const overlay = document.createElement('div');
    overlay.className = 'bloblang-playground-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'playground-title');

    // Build initial playground URL with current data
    const initialPlaygroundUrl = buildPlaygroundUrl(inputData || '{}', mapping, metadata || '{}');

    overlay.innerHTML = `
      <div class="bloblang-mini-playground" role="dialog" aria-modal="true" aria-labelledby="playground-title">
        <div class="mini-playground-header">
          <h3 id="playground-title">Bloblang Playground</h3>
          <button class="mini-playground-close" aria-label="Close playground">&times;</button>
        </div>
        <div class="mini-playground-body">
          <div class="mini-playground-section">
            <span id="mini-input-label" class="mini-playground-label">Input</span>
            <div id="mini-playground-input" class="mini-ace-editor" aria-labelledby="mini-input-label" role="textbox" aria-multiline="true"></div>
          </div>
          <div class="mini-playground-section mini-playground-section-mapping">
            <span id="mini-mapping-label" class="mini-playground-label">Mapping</span>
            <div id="mini-playground-mapping" class="mini-ace-editor" aria-labelledby="mini-mapping-label" role="textbox" aria-multiline="true"></div>
          </div>
          <div class="mini-playground-section">
            <span id="mini-output-label" class="mini-playground-label">Output</span>
            <div id="mini-playground-output" class="mini-ace-editor" aria-labelledby="mini-output-label" role="textbox" aria-multiline="true" aria-readonly="true"></div>
          </div>
        </div>
        <div class="mini-playground-footer">
          <div class="mini-playground-status" role="status" aria-live="polite" aria-atomic="true">Loading...</div>
          <div class="mini-playground-actions">
            <button class="mini-playground-button mini-playground-run" disabled>Run</button>
            <button class="mini-playground-button mini-playground-copy-output" aria-label="Copy output to clipboard">Copy Output</button>
            <a href="${initialPlaygroundUrl}" target="_blank" rel="noopener" class="mini-playground-link" aria-label="Open Full Playground in new window">Open Full Playground →</a>
            <span class="mini-playground-shortcut-hint" aria-hidden="true"><kbd>Ctrl</kbd>+<kbd>Enter</kbd> to run</span>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    // Get elements
    const modal = overlay.querySelector('.bloblang-mini-playground');
    const closeBtn = overlay.querySelector('.mini-playground-close');
    const runBtn = overlay.querySelector('.mini-playground-run');
    const copyBtn = overlay.querySelector('.mini-playground-copy-output');
    const statusEl = overlay.querySelector('.mini-playground-status');

    // Focus trap for accessibility
    function setupFocusTrap() {
      const focusableSelector = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

      modal.addEventListener('keydown', (e) => {
        if (e.key !== 'Tab') return;

        const focusableElements = Array.from(modal.querySelectorAll(focusableSelector));
        if (focusableElements.length === 0) return;

        const firstEl = focusableElements[0];
        const lastEl = focusableElements[focusableElements.length - 1];

        if (e.shiftKey && document.activeElement === firstEl) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && document.activeElement === lastEl) {
          e.preventDefault();
          firstEl.focus();
        }
      });

      // Focus first focusable element (close button)
      closeBtn.focus();
    }

    setupFocusTrap();

    // Editor references (will be set after scripts load)
    let inputEditor = null;
    let mappingEditor = null;
    let outputEditor = null;

    // Show loading status
    showStatus('Loading editor...', 'info');

    // Load required scripts first, then initialize editors and WASM
    loadRequiredScripts()
      .then(() => {
        // Initialize Ace editors after scripts are loaded
        // Disable maxLines auto-sizing so CSS controls height and Ace scrollbar works
        inputEditor = initAceEditor('mini-playground-input', 'ace/mode/json', false, inputData || '{}', { maxLines: null });
        mappingEditor = initAceEditor('mini-playground-mapping', 'ace/mode/bloblang', false, mapping, { maxLines: null });
        outputEditor = initAceEditor('mini-playground-output', 'ace/mode/json', true, '', { maxLines: null });

        // Force resize after initialization to ensure scrollbars work
        if (inputEditor) inputEditor.resize(true);
        if (mappingEditor) mappingEditor.resize(true);
        if (outputEditor) outputEditor.resize(true);

        // Add keyboard shortcut for running
        if (mappingEditor) {
          mappingEditor.commands.addCommand({
            name: 'runMapping',
            bindKey: { win: 'Ctrl-Enter', mac: 'Cmd-Enter' },
            exec: runMapping
          });
        }
        if (inputEditor) {
          inputEditor.commands.addCommand({
            name: 'runMapping',
            bindKey: { win: 'Ctrl-Enter', mac: 'Cmd-Enter' },
            exec: runMapping
          });
          inputEditor.focus();
        }

        showStatus('Loading...', 'info');

        // Now load WASM
        return loadBloblangWasm();
      })
      .then(() => {
        showStatus('Ready', 'ready');
        runBtn.disabled = false;
        // Focus mapping editor
        if (mappingEditor) {
          mappingEditor.focus();
        }
      })
      .catch((err) => {
        showStatus('Failed to load: ' + err.message, 'error');
        console.error('Mini-playground load error:', err);
      });

    // Close handlers
    function closePlayground() {
      document.removeEventListener('keydown', handleEscape);
      // Destroy Ace editors
      if (inputEditor) inputEditor.destroy();
      if (mappingEditor) mappingEditor.destroy();
      if (outputEditor) outputEditor.destroy();
      overlay.remove();
    }

    function handleEscape(e) {
      if (e.key === 'Escape') {
        closePlayground();
      }
    }

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closePlayground();
    });
    closeBtn.addEventListener('click', closePlayground);
    document.addEventListener('keydown', handleEscape);

    // Run mapping
    function runMapping() {
      const currentMapping = mappingEditor ? mappingEditor.getValue() : '';
      const currentInput = inputEditor ? inputEditor.getValue() : '{}';

      if (!currentMapping.trim()) {
        showStatus('Please enter a mapping', 'error');
        return;
      }

      if (!window.blobl) {
        showStatus('WASM not loaded yet', 'error');
        return;
      }

      try {
        showStatus('Running...', 'info');
        const result = window.blobl(currentMapping, currentInput, '{}');

        if (typeof result === 'string' && result.startsWith('Error:')) {
          showStatus(result, 'error');
          if (outputEditor) {
            outputEditor.setValue('', -1);
            outputEditor.scrollToRow(0);
          }
        } else {
          // Format JSON if possible
          let formattedResult = result;
          try {
            const parsed = JSON.parse(result);
            // Extract .msg field like main playground does
            const message = parsed.msg !== undefined ? parsed.msg : parsed;
            formattedResult = JSON.stringify(message, null, 2);
          } catch {
            // Not JSON, use as-is
          }
          if (outputEditor) {
            outputEditor.setValue(formattedResult, -1);
            // Resize to recalculate scrollbar after content change
            outputEditor.resize(true);
            // Explicitly scroll to top to fix Firefox rendering issue
            outputEditor.scrollToRow(0);
          }
          showStatus('Success!', 'success');
        }
      } catch (error) {
        showStatus('Error: ' + error.message, 'error');
        if (outputEditor) {
          outputEditor.setValue('', -1);
          outputEditor.scrollToRow(0);
        }
      }
    }

    function showStatus(message, type) {
      statusEl.textContent = message;
      statusEl.className = 'mini-playground-status mini-playground-status-' + type;

      // Use assertive announcements for errors, polite for other messages
      if (type === 'error') {
        statusEl.setAttribute('role', 'alert');
        statusEl.setAttribute('aria-live', 'assertive');
      } else {
        statusEl.setAttribute('role', 'status');
        statusEl.setAttribute('aria-live', 'polite');
      }

      if (type === 'success') {
        setTimeout(() => {
          if (statusEl.textContent === message) {
            statusEl.textContent = 'Ready';
            statusEl.className = 'mini-playground-status mini-playground-status-ready';
          }
        }, 2000);
      }
    }

    // Copy output
    function copyOutput() {
      const output = outputEditor ? outputEditor.getValue() : '';
      if (!output) {
        showStatus('No output to copy', 'error');
        return;
      }

      // Try modern clipboard API first, fall back to execCommand
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(output).then(() => {
          showStatus('Copied!', 'success');
        }).catch(() => {
          fallbackCopy(output);
        });
      } else {
        fallbackCopy(output);
      }
    }

    // Fallback copy method for older browsers or non-HTTPS
    function fallbackCopy(text) {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
        showStatus('Copied!', 'success');
      } catch (e) {
        showStatus('Failed to copy', 'error');
      }
      document.body.removeChild(textarea);
    }

    // Event listeners
    runBtn.addEventListener('click', runMapping);
    copyBtn.addEventListener('click', copyOutput);

    // Update playground link with current editor state when clicked
    const playgroundLink = overlay.querySelector('.mini-playground-link');
    if (playgroundLink) {
      playgroundLink.addEventListener('click', (e) => {
        // Get current editor values
        const currentInput = inputEditor ? inputEditor.getValue() : '{}';
        const currentMapping = mappingEditor ? mappingEditor.getValue() : '';
        // Build URL with encoded parameters
        const url = buildPlaygroundUrl(currentInput, currentMapping, '{}');
        playgroundLink.href = url;
      });
    }
  }

  /**
   * Initialize Bloblang interactive features
   */
  function initializeBloblang() {
    // Find all Bloblang code blocks
    const bloblangBlocks = document.querySelectorAll(
      'pre > code.language-bloblang, pre > code.language-blobl'
    );

    bloblangBlocks.forEach(codeBlock => {
      const listingBlock = codeBlock.closest('.listingblock');
      if (!listingBlock) return;

      // Add documentation tooltips
      addDocumentationTooltips(codeBlock);

      // Add Try It button
      const code = codeBlock.textContent;
      addTryItButton(listingBlock, code);
    });
  }

  // Initialize when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeBloblang);
  } else {
    initializeBloblang();
  }

  // Also initialize after Prism highlighting completes
  if (window.Prism && Prism.hooks) {
    Prism.hooks.add('complete', (env) => {
      if (env.language === 'bloblang' || env.language === 'blobl') {
        setTimeout(() => {
          const codeBlock = env.element;
          const listingBlock = codeBlock.closest('.listingblock');
          if (listingBlock) {
            addDocumentationTooltips(codeBlock);
            const code = codeBlock.textContent;
            addTryItButton(listingBlock, code);
          }
        }, 100);
      }
    });
  }

  // Export for use by other modules (e.g., 17-bloblang-yaml.js)
  window.addBloblangTooltips = addDocumentationTooltips;

  // Shared with 28-macro-tooltips.js, which decorates the inline blobl: and
  // connect: macros: one Connect JSON request, one Bloblang tooltip renderer.
  window.redpandaConnectDocs = {
    loadConnectData,
    // Resolves to the Bloblang docs only when they came from the Connect
    // JSON, otherwise null.
    loadBloblangDocsFromData: () => loadBloblangDocs().then(docs => (bloblangDocsSource === 'connect' ? docs : null)),
    createDocTooltip,
    formatDescription,
    formatValue
  };
})();
