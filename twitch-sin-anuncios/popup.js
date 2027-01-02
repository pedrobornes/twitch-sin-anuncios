(function () {
    'use strict';

    const defaults = {
        enabled: true,
        autoReload: true,
        stats: { blockedBreaks: 0, lastStatus: 'active', blockingAd: false, recoveries: 0 }
    };

    const toggle = document.getElementById('enabled-toggle');
    const autoToggle = document.getElementById('autoreload-toggle');
    const hint = document.getElementById('toggle-hint');
    const autoHint = document.getElementById('autoreload-hint');
    const pill = document.getElementById('status-pill');
    const blockedCount = document.getElementById('blocked-count');
    const recoverCount = document.getElementById('recover-count');
    const liveStatus = document.getElementById('live-status');
    const reloadBtn = document.getElementById('reload-player');
    const feedback = document.getElementById('feedback');
    const debugToggle = document.getElementById('debug-toggle');
    const debugLog = document.getElementById('debug-log');
    let debugOpen = false;

    function formatDebug(entries) {
        if (!entries || !entries.length) {
            return 'Sin eventos todavía.';
        }
        return entries.slice(-40).map(function (entry) {
            const when = entry && entry.t ? new Date(entry.t).toLocaleTimeString('es-ES') : '';
            const bits = [when, entry.kind || '', entry.reason || '', entry.action || '', entry.guard || ''];
            return bits.filter(Boolean).join(' · ');
        }).join('\n');
    }

    function refreshDebug() {
        if (!debugOpen) {
            return;
        }
        chrome.storage.local.get({ debugLog: [] }, function (data) {
            debugLog.hidden = false;
            debugLog.textContent = formatDebug(data.debugLog);
        });
    }

    function statusLabel(enabled, stats) {
        if (!enabled) {
            return 'Pausado';
        }
        if (stats && (stats.blockingAd || stats.lastStatus === 'blocking')) {
            return 'Bloqueando anuncio';
        }
        return 'Activo';
    }

    function render(enabled, autoReload, stats) {
        const label = statusLabel(enabled, stats);
        toggle.checked = !!enabled;
        autoToggle.checked = autoReload !== false;
        hint.textContent = enabled ? 'Activado: los anuncios SSAI se bloquean' : 'Pausado: Twitch muestra los anuncios';
        autoHint.textContent = autoReload !== false
            ? 'Si el directo se queda pillado, se recarga solo'
            : 'Pausado: si se para, hay que recargar a mano';
        blockedCount.textContent = String((stats && stats.blockedBreaks) || 0);
        recoverCount.textContent = String((stats && stats.recoveries) || 0);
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
            render(data.enabled !== false, data.autoReload !== false, data.stats || defaults.stats);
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
                render(response.enabled !== false, response.autoReload !== false, response.stats || defaults.stats);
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

    autoToggle.addEventListener('change', function () {
        const autoReload = autoToggle.checked;
        chrome.storage.local.set({ autoReload: autoReload }, function () {
            chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
                const tab = tabs && tabs[0];
                if (tab && tab.id) {
                    chrome.tabs.sendMessage(tab.id, { type: 'tsa-set-auto-reload', autoReload: autoReload }, function () {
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

    debugToggle.addEventListener('click', function () {
        debugOpen = !debugOpen;
        debugToggle.textContent = debugOpen ? 'Ocultar registro' : 'Ver registro';
        debugLog.hidden = !debugOpen;
        refreshDebug();
    });

    chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local') {
            refresh();
            refreshDebug();
        }
    });

    refresh();
    setInterval(refresh, 1000);
})();
