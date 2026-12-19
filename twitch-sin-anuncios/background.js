chrome.runtime.onInstalled.addListener(function () {
    chrome.storage.local.get({ enabled: true, stats: { blockedBreaks: 0 } }, function (data) {
        chrome.storage.local.set({
            enabled: data.enabled !== false,
            stats: data.stats || { blockedBreaks: 0, lastStatus: 'active', blockingAd: false }
        });
    });
});
