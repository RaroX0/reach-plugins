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
  /** requestId -> { resolve, reject, timer } of requests that are still waiting for the host. */
  var pending = {};
  var requestCounter = 0;
  /** topic -> callbacks that want to hear about it; the app is only asked while a topic has listeners. */
  var listeners = { lockConnection: [], trainer: [] };
  /** How long the user gets to answer when asked to start a routine. */
  var START_ROUTINE_TIMEOUT_MS = 120000;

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

  function notify(topic, value) {
    listeners[topic].slice().forEach(function (callback) {
      try {
        callback(value);
      } catch (error) {
        // One listener failing must not keep the others from hearing it.
        global.setTimeout(function () {
          throw error;
        });
      }
    });
  }

  /** Sends a request the app answers by id; rejects with code 'timeout' when it does not. */
  function request(message, timeoutMs, timeoutText) {
    return ready().then(function () {
      return new Promise(function (resolve, reject) {
        requestCounter += 1;
        var requestId = 'rw-' + Date.now().toString(36) + '-' + requestCounter;

        pending[requestId] = {
          resolve: resolve,
          reject: reject,
          timer: global.setTimeout(function () {
            var error = new Error(timeoutText);
            error.code = 'timeout';
            settle(requestId, 'reject', error);
          }, timeoutMs)
        };

        message.requestId = requestId;
        post(message, hostOrigin);
      });
    });
  }

  /** Adds a listener for a topic and returns a function that removes it again. */
  function listen(topic, callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('A callback is required');
    }

    var topicListeners = listeners[topic];
    topicListeners.push(callback);

    // Asked for again by every new listener: the app answers each time with where things stand now.
    ready().then(function () {
      if (topicListeners.indexOf(callback) !== -1) {
        post({ type: 'subscribe', topic: topic }, hostOrigin);
      }
    });

    return function () {
      var index = topicListeners.indexOf(callback);
      if (index === -1) {
        return;
      }

      topicListeners.splice(index, 1);
      if (!topicListeners.length && hostOrigin) {
        post({ type: 'unsubscribe', topic: topic }, hostOrigin);
      }
    };
  }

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
        place: data.place,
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
    } else if (data.type === 'routineStarted' && typeof data.requestId === 'string') {
      settle(data.requestId, 'resolve', undefined);
    } else if (data.type === 'lockConnection') {
      notify('lockConnection', { connected: data.connected === true });
    } else if (data.type === 'trainer') {
      notify('trainer', {
        connected: data.connected === true,
        distance: typeof data.distance === 'number' ? data.distance : null,
        position: typeof data.position === 'number' ? data.position : null
      });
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
    return request({ type: 'getToken' }, TOKEN_TIMEOUT_MS, 'Reach did not answer the token request');
  }

  /**
   * Tells you whether the lockbox of the lock this widget is on is connected to the user's app over Bluetooth:
   * callback({ connected }) right away and again whenever it changes. Needs the lock:read scope and an installation
   * on a lock; without them the callback is never called. Returns a function that stops it.
   */
  function onLockConnection(callback) {
    return listen('lockConnection', callback);
  }

  /**
   * Tells you about the user's Reach trainer while the widget is open: callback({ connected, distance, position }),
   * at most about 10 times a second and only when something changed. `distance` is the raw sensor reading,
   * `position` goes from 0 (furthest) to 100 (closest) and is null until the user calibrated the trainer in the
   * app. Needs the trainer:read scope; without it the callback is never called. Returns a function that stops it.
   */
  function onTrainer(callback) {
    return listen('trainer', callback);
  }

  /**
   * Asks the user to start playing a schedule of the routine this widget is on (the id comes from your backend:
   * the plugin API's schedule endpoint or the routine's `schedules`). The app asks them first; the promise resolves
   * when they agreed and the mini-game is opening, which takes the user away from the widget. Needs the
   * routine:schedule scope and an installation on a routine. Rejects with an Error whose `code` is 'declined',
   * 'not_allowed', 'not_found', 'rate_limited' or 'timeout'.
   */
  function startRoutine(scheduleId) {
    return request(
      { type: 'startRoutine', scheduleId: scheduleId },
      START_ROUTINE_TIMEOUT_MS,
      'The user did not answer the request to start the routine'
    );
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
    onLockConnection: onLockConnection,
    onTrainer: onTrainer,
    startRoutine: startRoutine,
    /** The context of the last `init`, or null before ready() resolved. */
    getContext: function () {
      return context;
    }
  };
})(window);
