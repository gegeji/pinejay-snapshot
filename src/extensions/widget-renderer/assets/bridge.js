(function () {
  if (!window.morphdom) {
    console.error('[widget bridge] morphdom not loaded');
    window.parent.postMessage({ type: 'widget-render-error', message: 'widget runtime failed to load' }, '*');
    return;
  }
  var root = document.getElementById('content') || document.body;
  var _agentRequestPending = false;
  var _scriptsRunning = false;
  var _authorReadyPromises = [];

  window.nanoclawWaitUntilReady = function (promise) {
    if (!promise || typeof promise.then !== 'function') {
      throw new Error('nanoclawWaitUntilReady requires a Promise');
    }
    _authorReadyPromises.push(Promise.resolve(promise));
  };

  function renderError(message) {
    _scriptsRunning = false;
    window.parent.postMessage({ type: 'widget-render-error', message: String(message || 'widget render failed') }, '*');
  }

  function stylesheetsReady() {
    return Promise.all(
      Array.prototype.slice.call(root.querySelectorAll('link[rel~="stylesheet"]')).map(function (link) {
        if (link.sheet) return Promise.resolve();
        return new Promise(function (resolve, reject) {
          link.addEventListener(
            'load',
            function () {
              resolve();
            },
            { once: true },
          );
          link.addEventListener(
            'error',
            function () {
              reject(new Error('stylesheet failed to load: ' + link.getAttribute('href')));
            },
            { once: true },
          );
        });
      }),
    );
  }

  function libraryFontsReady() {
    if (!document.fonts || typeof document.fonts.load !== 'function') return Promise.resolve();
    var library = {};
    var weights = {};
    document.fonts.forEach(function (face) {
      var family = String(face.family).replace(/^["']|["']$/g, '');
      if (family !== 'NanoClaw Hiragino Sans') {
        var key = family.toLowerCase();
        library[key] = family;
        (weights[key] || (weights[key] = [])).push(Number(face.weight));
      }
    });
    var runs = {};
    Array.prototype.slice.call(root.querySelectorAll('*')).forEach(function (el) {
      if (/^(?:script|style|template|noscript)$/i.test(el.tagName)) return;
      var text = '';
      for (var i = 0; i < el.childNodes.length; i++) {
        if (el.childNodes[i].nodeType === 3) text += el.childNodes[i].nodeValue;
      }
      text = text.replace(/\s+/g, '');
      if (!text) return;
      var style = getComputedStyle(el);
      var named = style.fontFamily
        .split(',')
        .map(function (item) {
          return item
            .trim()
            .replace(/^["']|["']$/g, '')
            .toLowerCase();
        })
        .filter(function (item) {
          return library[item];
        });
      var weight = Number(style.fontWeight);
      if (named.length === 0) {
        if (weight !== 400 && weight !== 600) {
          if (!window.nanoclawSnapFontWeights) {
            throw new Error('system font has no supported ' + weight + ' weight; use 400 or 600');
          }
          el.style.setProperty('font-weight', weight >= 500 ? '600' : '400', 'important');
        }
        return;
      }
      named.forEach(function (family) {
        if (weights[family].indexOf(weight) === -1) {
          throw new Error('library font ' + library[family] + ' has no ' + weight + ' weight');
        }
      });
      var font = style.fontStyle + ' ' + style.fontWeight + ' 16px ' + style.fontFamily;
      var run = runs[font] || (runs[font] = { named: named, text: '' });
      if (run.text.length < 400) run.text += text;
    });
    return Promise.all(
      Object.keys(runs).map(function (font) {
        var run = runs[font];
        return document.fonts.load(font, run.text).then(function (faces) {
          var loaded = faces.some(function (face) {
            return (
              run.named.indexOf(
                String(face.family)
                  .replace(/^["']|["']$/g, '')
                  .toLowerCase(),
              ) !== -1
            );
          });
          if (!loaded) {
            throw new Error(
              'library font did not load: ' +
                run.named
                  .map(function (n) {
                    return library[n];
                  })
                  .join(', '),
            );
          }
        });
      }),
    );
  }

  function waitForStableRender() {
    var mathReady = Promise.resolve();
    if (window.MathJax && window.MathJax.startup && window.MathJax.startup.promise) {
      mathReady = Promise.resolve(window.MathJax.startup.promise);
    }
    var fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
    var authorReady = Promise.all(_authorReadyPromises.slice());
    var imagesReady = Promise.all(
      Array.prototype.slice.call(root.querySelectorAll('img')).map(function (img) {
        var loaded = img.complete && img.naturalWidth > 0;
        if (loaded) return typeof img.decode === 'function' ? img.decode() : Promise.resolve();
        if (img.complete) return Promise.reject(new Error('widget image failed to load'));
        return new Promise(function (resolve, reject) {
          img.addEventListener(
            'load',
            function () {
              if (typeof img.decode === 'function') img.decode().then(resolve, reject);
              else resolve();
            },
            { once: true },
          );
          img.addEventListener(
            'error',
            function () {
              reject(new Error('widget image failed to load'));
            },
            { once: true },
          );
        });
      }),
    );
    return mathReady
      .then(stylesheetsReady)
      .then(libraryFontsReady)
      .then(function () {
        return fontsReady;
      })
      .then(function () {
        return imagesReady;
      })
      .then(function () {
        return authorReady;
      })
      .then(function () {
        return new Promise(function (resolve) {
          requestAnimationFrame(function () {
            requestAnimationFrame(resolve);
          });
        });
      });
  }

  function runScriptsSequentially(scripts, index) {
    if (index >= scripts.length) {
      waitForStableRender()
        .then(function () {
          _scriptsRunning = false;
          report();
          window.parent.postMessage({ type: 'widget-ready' }, '*');
        })
        .catch(function (err) {
          renderError(err && err.message);
        });
      return;
    }
    var old = scripts[index];
    var s = document.createElement('script');
    for (var j = 0; j < old.attributes.length; j++) {
      s.setAttribute(old.attributes[j].name, old.attributes[j].value);
    }
    if (!old.src) s.textContent = old.textContent;
    if (old.src) {
      s.addEventListener(
        'load',
        function () {
          runScriptsSequentially(scripts, index + 1);
        },
        { once: true },
      );
      s.addEventListener(
        'error',
        function () {
          renderError('widget script failed to load');
        },
        { once: true },
      );
      old.parentNode.replaceChild(s, old);
      return;
    }
    old.parentNode.replaceChild(s, old);
    runScriptsSequentially(scripts, index + 1);
  }

  var agentActionSelector = '[data-nanoclaw-agent-action], [onclick*="sendPrompt"]';
  function setAgentActionDisabled(el, disabled) {
    if (!el || el.nodeType !== 1) return;
    if (disabled) {
      if (!el.hasAttribute('data-nanoclaw-disabled-before-agent')) {
        el.setAttribute('data-nanoclaw-disabled-before-agent', el.disabled ? 'true' : 'false');
        el.setAttribute('data-nanoclaw-aria-disabled-before-agent', el.getAttribute('aria-disabled') || '');
      }
      if ('disabled' in el) el.disabled = true;
      el.setAttribute('aria-disabled', 'true');
      el.setAttribute('data-nanoclaw-agent-pending', 'true');
    } else if (el.hasAttribute('data-nanoclaw-disabled-before-agent')) {
      if ('disabled' in el) el.disabled = el.getAttribute('data-nanoclaw-disabled-before-agent') === 'true';
      var oldAria = el.getAttribute('data-nanoclaw-aria-disabled-before-agent');
      if (oldAria) el.setAttribute('aria-disabled', oldAria);
      else el.removeAttribute('aria-disabled');
      el.removeAttribute('data-nanoclaw-disabled-before-agent');
      el.removeAttribute('data-nanoclaw-aria-disabled-before-agent');
      el.removeAttribute('data-nanoclaw-agent-pending');
    }
  }
  function applyAgentRequestStatus(status) {
    _agentRequestPending = status === 'pending';
    document.documentElement.setAttribute('data-agent-request-pending', _agentRequestPending ? 'true' : 'false');
    var actions = document.querySelectorAll(agentActionSelector);
    for (var i = 0; i < actions.length; i++) setAgentActionDisabled(actions[i], _agentRequestPending);
  }

  var _state = null;
  window.nanoclawState = function () {
    return _state;
  };
  window.nanoclawSetState = function (newState, source) {
    _state = newState;
    window.parent.postMessage(
      { type: 'state-change', state: newState, source: source === 'auto' ? 'auto' : 'user' },
      '*',
    );
  };
  window.nanoclawRequestUpdate = function (reason) {
    window.parent.postMessage({ type: 'request-update', reason: String(reason || '') }, '*');
  };
  function deliverState(next) {
    _state = next;
    try {
      document.dispatchEvent(new CustomEvent('nanoclaw:state', { detail: next }));
    } catch (err) {
      console.error('[widget bridge] state dispatch failed', err);
    }
  }
  function applyPatch(base, ops) {
    var doc = base == null ? {} : JSON.parse(JSON.stringify(base));
    for (var i = 0; i < (ops || []).length; i++) {
      var op = ops[i];
      if (!op || typeof op.path !== 'string') continue;
      var parts = op.path
        .split('/')
        .slice(1)
        .map(function (p) {
          return p.replace(/~1/g, '/').replace(/~0/g, '~');
        });
      var parent = doc;
      for (var j = 0; j < parts.length - 1; j++) {
        if (parent[parts[j]] == null) parent[parts[j]] = {};
        parent = parent[parts[j]];
      }
      var key = parts[parts.length - 1];
      if (op.op === 'remove') delete parent[key];
      else parent[key] = op.value;
    }
    return doc;
  }

  window.addEventListener('message', function (e) {
    var d = e.data || {};
    if (d.type === 'set-content') {
      var target = document.createElement('div');
      target.id = 'content';
      target.innerHTML = d.html;
      window.morphdom(root, target, {
        onBeforeElUpdated: function (from, to) {
          return !from.isEqualNode(to);
        },
        onNodeAdded: function (node) {
          if (node.nodeType === 1 && node.tagName !== 'STYLE' && node.tagName !== 'SCRIPT') {
            node.style.animation = '_fadeIn 0.3s ease both';
          }
          return node;
        },
      });
      applyAgentRequestStatus(_agentRequestPending ? 'pending' : 'idle');
    } else if (d.type === 'run-scripts') {
      if (_scriptsRunning) return;
      _scriptsRunning = true;
      _authorReadyPromises = [];
      runScriptsSequentially(Array.prototype.slice.call(root.querySelectorAll('script')), 0);
    } else if (d.type === 'set-theme') {
      document.documentElement.setAttribute('data-theme', d.theme);
    } else if (d.type === 'set-state') {
      deliverState(d.state);
    } else if (d.type === 'apply-patch') {
      deliverState(applyPatch(_state, d.patch));
    } else if (d.type === 'agent-request-status') {
      applyAgentRequestStatus(d.status);
    }
  });

  window.sendPrompt = function (text) {
    var active = document.activeElement;
    if (active && active.closest) {
      var action = active.closest('button, [role="button"], input[type="button"], input[type="submit"]');
      if (action) action.setAttribute('data-nanoclaw-agent-action', '');
    }
    if (_agentRequestPending) {
      applyAgentRequestStatus('pending');
      return;
    }
    window.parent.postMessage({ type: 'send-prompt', text: text }, '*');
  };
  window.openLink = function (url) {
    window.parent.postMessage({ type: 'open-link', url: url }, '*');
  };

  document.addEventListener('click', function (e) {
    var action = e.target && e.target.closest && e.target.closest(agentActionSelector);
    if (_agentRequestPending && action) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (a && a.href && a.href.indexOf('http') === 0) {
      e.preventDefault();
      window.parent.postMessage({ type: 'open-link', url: a.href }, '*');
    }
  });

  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(function () {
      if (_agentRequestPending) applyAgentRequestStatus('pending');
    }).observe(root, { childList: true, subtree: true });
  }

  var report = function () {
    window.parent.postMessage(
      {
        type: 'widget-resize',
        height: root.scrollHeight || document.body.scrollHeight,
        width: root.scrollWidth || document.body.scrollWidth,
      },
      '*',
    );
  };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(report).observe(root);
  var ri = setInterval(report, 300);
  setTimeout(function () {
    clearInterval(ri);
  }, 15000);
})();
