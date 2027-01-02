const WATCHDOG_ALARM = 'tsa-watchdog';

const defaults = {
    enabled: true,
    autoReload: true,
    stats: { blockedBreaks: 0, lastStatus: 'active', blockingAd: false, recoveries: 0 }
};

chrome.runtime.onInstalled.addListener(function () {
    chrome.storage.local.get(defaults, function (data) {
        chrome.storage.local.set({
            enabled: data.enabled !== false,
            autoReload: data.autoReload !== false,
            stats: Object.assign({}, defaults.stats, data.stats || {})
        });
    });
    chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
});

chrome.runtime.onStartup.addListener(function () {
    chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
});

function pingTwitchTabs() {
    chrome.tabs.query({ url: ['https://www.twitch.tv/*', 'https://m.twitch.tv/*'] }, function (tabs) {
        if (!tabs) {
            return;
        }
        for (let i = 0; i < tabs.length; i++) {
            if (!tabs[i].id) {
                continue;
            }
            chrome.tabs.sendMessage(tabs[i].id, { type: 'tsa-watchdog-ping' }, function () {
                void chrome.runtime.lastError;
            });
        }
    });
}

chrome.alarms.onAlarm.addListener(function (alarm) {
    if (alarm && alarm.name === WATCHDOG_ALARM) {
        pingTwitchTabs();
    }
});

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || !message.type) {
        return;
    }
    if (message.type === 'tsa-reload-tab') {
        const tabId = sender.tab && sender.tab.id;
        if (!tabId) {
            sendResponse({ ok: false });
            return;
        }
        chrome.tabs.reload(tabId, function () {
            sendResponse({ ok: !chrome.runtime.lastError });
        });
        return true;
    }
    if (message.type === 'tsa-watchdog-hello') {
        chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
        sendResponse({ ok: true });
        return;
    }
});

const ports = [];

chrome.runtime.onConnect.addListener(function (port) {
    if (!port || port.name !== 'tsa-watchdog') {
        return;
    }
    ports.push(port);
    const timer = setInterval(function () {
        try {
            port.postMessage({ type: 'tsa-watchdog-ping' });
        } catch (e) {}
    }, 2000);
    port.onDisconnect.addListener(function () {
        clearInterval(timer);
        const idx = ports.indexOf(port);
        if (idx !== -1) {
            ports.splice(idx, 1);
        }
    });
});
