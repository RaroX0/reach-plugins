/*!
 * Reach Restraints widget SDK, protocol version 1.
 *
 * Load this from the page you registered as your plugin's widget URL:
 *
 *   <script src="https://<reach app>/plugin-sdk/reach-widget.js"></script>
 *   <script>
 *     ReachWidget.ready().then(async context => {
 *       const { token } = await ReachWidget.getToken();
 *       // Send the token to YOUR backend. It exchanges it with the plugin API
 *       // (POST /v1/widget-tokens/exchange, authenticated with the bot token) to learn
 *       // which user is looking at which installation. Never put the bot token in this page.
 *       ReachWidget.autoResize();
 *     });
 *   </script>
 *
 * The app side of this protocol lives in src/shared/plugins/pluginWidgetBridge.ts.
 */
(function (global) {
  'use strict';

  var WIDGET_SOURCE = 'reach-widget';
  var HOST_SOURCE = 'reach-host';
  var READY_RETRY_MS = 500;
  var READY_TIMEOUT_MS = 10000;
  var TOKEN_TIMEOUT_MS = 15000;

  /** Origin of the app that framed us; pinned by the first `init` and never changed afterwards. */
  var hostOrigin = null;
  /** Optional allow-list for that origin, see configure(). */
  var allowedOrigins = null;
  var context = null;
  var readyPromise = null;
  /** requestId -> { resolve, reject, timer } of token requests that are still waiting for the host. */
  var pending = {};
  var requestCounter = 0;

  function isEmbedded() {
    return !!global.parent && global.parent !== global;
  }

  function post(message, targetOrigin) {
    message.source = WIDGET_SOURCE;
    global.parent.postMessage(message, targetOrigin);
  }

  function settle(requestId, action, value) {
    var entry = pending[requestId];
    if (!entry) {
      return;
    }

    delete pending[requestId];
    global.clearTimeout(entry.timer);
    entry[action](value);
  }

  function isTrustedOrigin(origin) {
    if (hostOrigin) {
      return origin === hostOrigin;
    }

    return !allowedOrigins || allowedOrigins.indexOf(origin) !== -1;
  }

  var onInit = null;

  function onMessage(event) {
    var data = event.data;

    if (event.source !== global.parent || !data || typeof data !== 'object' || data.source !== HOST_SOURCE) {
      return;
    }

    if (!isTrustedOrigin(event.origin)) {
      return;
    }

    if (data.type === 'init') {
      if (!hostOrigin) {
        hostOrigin = event.origin;
      }

      context = {
        version: data.version,
        installationId: data.installationId,
        pluginId: data.pluginId,
        category: data.category,
        lockId: data.lockId || null,
        routineId: data.routineId || null,
        linkedInstallationIds: data.linkedInstallationIds || [],
        locale: data.locale || 'en',
        hostOrigin: hostOrigin
      };

      if (onInit) {
        onInit(context);
      }
    } else if (data.type === 'token' && typeof data.requestId === 'string') {
      settle(data.requestId, 'resolve', { token: data.token, expiresAt: data.expiresAt });
    } else if (data.type === 'error' && typeof data.requestId === 'string') {
      var error = new Error(data.message || 'The request was rejected by Reach');
      error.code = data.code;
      settle(data.requestId, 'reject', error);
    }
  }

  global.addEventListener('message', onMessage);

  /**
   * Restrict which Reach origins this widget talks to, e.g. { allowedOrigins: ['https://app.example.com'] }.
   * Call it before ready(). Without it the first page that frames the widget and answers is accepted; that page
   * can only ever hand over a widget token, and a forged token is rejected when your backend exchanges it.
   */
  function configure(options) {
    if (options && Array.isArray(options.allowedOrigins)) {
      allowedOrigins = options.allowedOrigins.slice();
    }
  }

  /** Announces the widget to the app and resolves with the context it answers with. Safe to call repeatedly. */
  function ready() {
    if (readyPromise) {
      return readyPromise;
    }

    readyPromise = new Promise(function (resolve, reject) {
      if (!isEmbedded()) {
        reject(new Error('ReachWidget only works inside the Reach app'));
        return;
      }

      // The app starts listening when its tile has rendered, which can be after this script ran.
      var retry = global.setInterval(announce, READY_RETRY_MS);
      var timeout = global.setTimeout(function () {
        global.clearInterval(retry);
        onInit = null;
        readyPromise = null;
        reject(new Error('Reach did not answer; is this page opened inside the Reach app?'));
      }, READY_TIMEOUT_MS);

      onInit = function (value) {
        global.clearInterval(retry);
        global.clearTimeout(timeout);
        onInit = null;
        resolve(value);
      };

      function announce() {
        // Nothing secret in here, and the app's origin is not known yet.
        post({ type: 'ready' }, '*');
      }

      announce();
    });

    return readyPromise;
  }

  /**
   * Asks the app for a single-use widget token (valid for 60 seconds). Resolves with { token, expiresAt }.
   * Rejects with an Error whose `code` is 'rate_limited', 'token_failed' or 'timeout'.
   */
  function getToken() {
    return ready().then(function () {
      return new Promise(function (resolve, reject) {
        requestCounter += 1;
        var requestId = 'rw-' + Date.now().toString(36) + '-' + requestCounter;

        pending[requestId] = {
          resolve: resolve,
          reject: reject,
          timer: global.setTimeout(function () {
            var error = new Error('Reach did not answer the token request');
            error.code = 'timeout';
            settle(requestId, 'reject', error);
          }, TOKEN_TIMEOUT_MS)
        };

        post({ type: 'getToken', requestId: requestId }, hostOrigin);
      });
    });
  }

  /** Asks the app to give the widget this height in CSS pixels (the app clamps it to 80..800). */
  function resize(height) {
    if (!hostOrigin || typeof height !== 'number' || !isFinite(height)) {
      return;
    }

    post({ type: 'resize', height: Math.ceil(height) }, hostOrigin);
  }

  /**
   * Keeps the widget as tall as its content. Returns a function that stops it. On the dashboard tiles have a
   * fixed size and the request is ignored, so make the page scroll or fit on its own as well.
   */
  function autoResize() {
    var element = global.document.documentElement;
    var report = function () {
      resize(element.scrollHeight);
    };

    report();

    if (typeof global.ResizeObserver !== 'function') {
      global.addEventListener('resize', report);
      return function () {
        global.removeEventListener('resize', report);
      };
    }

    var observer = new global.ResizeObserver(report);
    observer.observe(global.document.body || element);
    return function () {
      observer.disconnect();
    };
  }

  global.ReachWidget = {
    version: 1,
    configure: configure,
    ready: ready,
    getToken: getToken,
    resize: resize,
    autoResize: autoResize,
    /** The context of the last `init`, or null before ready() resolved. */
    getContext: function () {
      return context;
    }
  };
})(window);
