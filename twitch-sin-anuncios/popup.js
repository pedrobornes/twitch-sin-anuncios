(function () {
    'use strict';

    const defaults = {
        enabled: true,
        stats: { blockedBreaks: 0, lastStatus: 'active', blockingAd: false }
    };

    const toggle = document.getElementById('enabled-toggle');
    const hint = document.getElementById('toggle-hint');
    const pill = document.getElementById('status-pill');
    const blockedCount = document.getElementById('blocked-count');
    const liveStatus = document.getElementById('live-status');
    const reloadBtn = document.getElementById('reload-player');
    const feedback = document.getElementById('feedback');

    function statusLabel(enabled, stats) {
        if (!enabled) {
            return 'Pausado';
        }
        if (stats && (stats.blockingAd || stats.lastStatus === 'blocking')) {
            return 'Bloqueando anuncio';
        }
        return 'Activo';
    }

    function render(enabled, stats) {
        const label = statusLabel(enabled, stats);
        toggle.checked = !!enabled;
        hint.textContent = enabled ? 'Activado: los anuncios SSAI se bloquean' : 'Pausado: Twitch muestra los anuncios';
        blockedCount.textContent = String((stats && stats.blockedBreaks) || 0);
        liveStatus.textContent = label;
        pill.textContent = label;
        pill.className = 'pill ' + (label === 'Pausado' ? 'pill-paused' : label === 'Bloqueando anuncio' ? 'pill-blocking' : 'pill-active');
    }

    function showFeedback(text) {
        feedback.hidden = false;
        feedback.textContent = text;
    }

    function refresh() {
        chrome.storage.local.get(defaults, function (data) {
            render(data.enabled !== false, data.stats || defaults.stats);
        });
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
            const tab = tabs && tabs[0];
            if (!tab || !tab.id) {
                return;
            }
            chrome.tabs.sendMessage(tab.id, { type: 'tsa-get-status' }, function (response) {
                if (chrome.runtime.lastError || !response) {
                    return;
                }
                render(response.enabled !== false, response.stats || defaults.stats);
            });
        });
    }

    toggle.addEventListener('change', function () {
        const enabled = toggle.checked;
        chrome.storage.local.set({ enabled: enabled }, function () {
            chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
                const tab = tabs && tabs[0];
                if (tab && tab.id) {
                    chrome.tabs.sendMessage(tab.id, { type: 'tsa-set-enabled', enabled: enabled }, function () {
                        void chrome.runtime.lastError;
                    });
                }
            });
            refresh();
        });
    });

    reloadBtn.addEventListener('click', function () {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
            const tab = tabs && tabs[0];
            if (!tab || !tab.id) {
                showFeedback('No hay una pestaña activa.');
                return;
            }
            chrome.tabs.sendMessage(tab.id, { type: 'tsa-get-status' }, function (response) {
                if (chrome.runtime.lastError || !response) {
                    showFeedback('Abre un canal de Twitch para recargar el reproductor.');
                    return;
                }
                chrome.tabs.reload(tab.id, function () {
                    showFeedback('Pestaña de Twitch recargada.');
                });
            });
        });
    });

    chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local') {
            refresh();
        }
    });

    refresh();
    setInterval(refresh, 1000);
})();
