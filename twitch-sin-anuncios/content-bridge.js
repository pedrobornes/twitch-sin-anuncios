(function () {
    'use strict';

    const ENABLED_KEY = 'twitchSinAnuncios_enabled';
    const STATS_KEY = 'twitchSinAnuncios_stats';
    const SOURCE_MAIN = 'tsa-main';
    const SOURCE_BRIDGE = 'tsa-bridge';

    const defaults = {
        enabled: true,
        stats: { blockedBreaks: 0, lastStatus: 'active', blockingAd: false }
    };

    function writeLocal(enabled, stats) {
        try {
            localStorage.setItem(ENABLED_KEY, enabled ? 'true' : 'false');
            localStorage.setItem(STATS_KEY, JSON.stringify(stats || defaults.stats));
        } catch (e) {}
    }

    function postConfig(enabled, stats) {
        window.postMessage({
            source: SOURCE_BRIDGE,
            type: 'config',
            enabled: !!enabled,
            blockedBreaks: stats && typeof stats.blockedBreaks === 'number' ? stats.blockedBreaks : 0
        }, '*');
    }

    function persist(partial) {
        chrome.storage.local.get(defaults, function (data) {
            const next = {
                enabled: typeof partial.enabled === 'boolean' ? partial.enabled : data.enabled,
                stats: Object.assign({}, data.stats || defaults.stats, partial.stats || {})
            };
            chrome.storage.local.set(next);
            writeLocal(next.enabled, next.stats);
        });
    }

    chrome.storage.local.get(defaults, function (data) {
        const enabled = data.enabled !== false;
        const stats = data.stats || defaults.stats;
        writeLocal(enabled, stats);
        postConfig(enabled, stats);
    });

    chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local') {
            return;
        }
        chrome.storage.local.get(defaults, function (data) {
            writeLocal(data.enabled !== false, data.stats || defaults.stats);
            postConfig(data.enabled !== false, data.stats || defaults.stats);
        });
    });

    window.addEventListener('message', function (event) {
        if (event.source !== window || !event.data || event.data.source !== SOURCE_MAIN) {
            return;
        }
        if (event.data.type !== 'status' || !event.data.payload) {
            return;
        }
        const payload = event.data.payload;
        persist({
            stats: {
                blockedBreaks: payload.blockedBreaks || 0,
                lastStatus: payload.status || 'active',
                blockingAd: !!payload.blockingAd,
                updatedAt: Date.now()
            }
        });
    });

    chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
        if (!message || !message.type) {
            return;
        }
        if (message.type === 'tsa-get-status') {
            chrome.storage.local.get(defaults, function (data) {
                sendResponse({
                    enabled: data.enabled !== false,
                    stats: data.stats || defaults.stats
                });
            });
            return true;
        }
        if (message.type === 'tsa-set-enabled') {
            const enabled = !!message.enabled;
            persist({ enabled: enabled });
            writeLocal(enabled, null);
            postConfig(enabled, null);
            sendResponse({ ok: true, enabled: enabled });
            return true;
        }
        if (message.type === 'tsa-reload-player') {
            window.postMessage({ source: SOURCE_BRIDGE, type: 'reload-player' }, '*');
            sendResponse({ ok: true });
            return true;
        }
    });
})();
