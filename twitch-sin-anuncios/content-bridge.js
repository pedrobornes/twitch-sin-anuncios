(function () {
    'use strict';

    const ENABLED_KEY = 'twitchSinAnuncios_enabled';
    const AUTORELOAD_KEY = 'twitchSinAnuncios_autoReload';
    const STATS_KEY = 'twitchSinAnuncios_stats';
    const SOURCE_MAIN = 'tsa-main';
    const SOURCE_BRIDGE = 'tsa-bridge';

    const defaults = {
        enabled: true,
        autoReload: true,
        stats: { blockedBreaks: 0, lastStatus: 'active', blockingAd: false, recoveries: 0 }
    };

    function writeLocal(enabled, autoReload, stats) {
        try {
            if (typeof enabled === 'boolean') {
                localStorage.setItem(ENABLED_KEY, enabled ? 'true' : 'false');
            }
            if (typeof autoReload === 'boolean') {
                localStorage.setItem(AUTORELOAD_KEY, autoReload ? 'true' : 'false');
            }
            if (stats) {
                localStorage.setItem(STATS_KEY, JSON.stringify(stats));
            }
        } catch (e) {}
    }

    function postConfig(enabled, autoReload, stats) {
        window.postMessage({
            source: SOURCE_BRIDGE,
            type: 'config',
            enabled: !!enabled,
            autoReload: autoReload !== false,
            blockedBreaks: stats && typeof stats.blockedBreaks === 'number' ? stats.blockedBreaks : 0,
            recoveries: stats && typeof stats.recoveries === 'number' ? stats.recoveries : 0
        }, '*');
    }

    function persist(partial) {
        chrome.storage.local.get(defaults, function (data) {
            const prevStats = data.stats || defaults.stats;
            const incoming = partial.stats || {};
            const next = {
                enabled: typeof partial.enabled === 'boolean' ? partial.enabled : data.enabled,
                autoReload: typeof partial.autoReload === 'boolean' ? partial.autoReload : data.autoReload !== false,
                stats: Object.assign({}, prevStats, incoming, {
                    recoveries: Math.max(incoming.recoveries || 0, prevStats.recoveries || 0),
                    blockedBreaks: Math.max(incoming.blockedBreaks || 0, prevStats.blockedBreaks || 0)
                })
            };
            chrome.storage.local.set(next);
            writeLocal(next.enabled, next.autoReload, next.stats);
        });
    }

    chrome.storage.local.get(defaults, function (data) {
        const enabled = data.enabled !== false;
        const autoReload = data.autoReload !== false;
        const stats = data.stats || defaults.stats;
        writeLocal(enabled, autoReload, stats);
        postConfig(enabled, autoReload, stats);
    });

    chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local') {
            return;
        }
        chrome.storage.local.get(defaults, function (data) {
            writeLocal(data.enabled !== false, data.autoReload !== false, data.stats || defaults.stats);
            postConfig(data.enabled !== false, data.autoReload !== false, data.stats || defaults.stats);
        });
    });

    window.addEventListener('message', function (event) {
        if (event.source !== window || !event.data || event.data.source !== SOURCE_MAIN) {
            return;
        }
        if (event.data.type === 'status' && event.data.payload) {
            const payload = event.data.payload;
            persist({
                stats: {
                    blockedBreaks: payload.blockedBreaks || 0,
                    lastStatus: payload.status || 'active',
                    blockingAd: !!payload.blockingAd,
                    recoveries: payload.recoveries || 0,
                    updatedAt: Date.now()
                }
            });
            return;
        }
        if (event.data.type === 'reload-tab') {
            chrome.runtime.sendMessage({ type: 'tsa-reload-tab' }, function () {
                void chrome.runtime.lastError;
            });
            return;
        }
        if (event.data.type === 'debug' && event.data.entry) {
            chrome.storage.local.get({ debugLog: [] }, function (data) {
                const log = Array.isArray(data.debugLog) ? data.debugLog.slice() : [];
                log.push(event.data.entry);
                while (log.length > 200) {
                    log.shift();
                }
                chrome.storage.local.set({ debugLog: log });
            });
        }
    });

    function pingMain() {
        window.postMessage({ source: SOURCE_BRIDGE, type: 'watchdog-ping' }, '*');
    }

    try {
        const port = chrome.runtime.connect({ name: 'tsa-watchdog' });
        port.onMessage.addListener(function (message) {
            if (message && message.type === 'tsa-watchdog-ping') {
                pingMain();
            }
        });
        port.onDisconnect.addListener(function () {
            void chrome.runtime.lastError;
        });
        chrome.runtime.sendMessage({ type: 'tsa-watchdog-hello' }, function () {
            void chrome.runtime.lastError;
        });
    } catch (e) {}

    chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
        if (!message || !message.type) {
            return;
        }
        if (message.type === 'tsa-get-status') {
            chrome.storage.local.get(defaults, function (data) {
                sendResponse({
                    enabled: data.enabled !== false,
                    autoReload: data.autoReload !== false,
                    stats: data.stats || defaults.stats
                });
            });
            return true;
        }
        if (message.type === 'tsa-set-enabled') {
            const enabled = !!message.enabled;
            persist({ enabled: enabled });
            writeLocal(enabled, null, null);
            chrome.storage.local.get(defaults, function (data) {
                postConfig(enabled, data.autoReload !== false, data.stats || defaults.stats);
            });
            sendResponse({ ok: true, enabled: enabled });
            return true;
        }
        if (message.type === 'tsa-set-auto-reload') {
            const autoReload = !!message.autoReload;
            persist({ autoReload: autoReload });
            chrome.storage.local.get(defaults, function (data) {
                writeLocal(data.enabled !== false, autoReload, data.stats || defaults.stats);
                postConfig(data.enabled !== false, autoReload, data.stats || defaults.stats);
            });
            sendResponse({ ok: true, autoReload: autoReload });
            return true;
        }
        if (message.type === 'tsa-reload-player') {
            window.postMessage({ source: SOURCE_BRIDGE, type: 'reload-player' }, '*');
            sendResponse({ ok: true });
            return true;
        }
        if (message.type === 'tsa-watchdog-ping') {
            pingMain();
            sendResponse({ ok: true });
            return true;
        }
    });
})();
