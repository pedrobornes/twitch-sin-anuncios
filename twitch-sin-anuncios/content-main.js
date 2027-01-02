(function () {
    'use strict';

    const LOG = '[Twitch Sin Anuncios]';
    const ENABLED_KEY = 'twitchSinAnuncios_enabled';
    const AUTORELOAD_KEY = 'twitchSinAnuncios_autoReload';
    const PREFS_KEY = 'twitchSinAnuncios_playback';
    const HARD_RELOAD_KEY = 'twitchSinAnuncios_hardReloads';
    const SOURCE_MAIN = 'tsa-main';
    const SOURCE_BRIDGE = 'tsa-bridge';
    const P = globalThis.TSAPlaylist;
    const C = globalThis.TSAConfig;

    if (!P || !C) {
        console.error(LOG, 'faltan lib/config.js o lib/playlist.js');
        return;
    }

    const host = location.hostname;
    const path = location.pathname || '';
    if (host === 'clips.twitch.tv' || /^\/[^/]+\/clip\/[^/]+/.test(path)) {
        return;
    }

    function readFlag(key) {
        try {
            const raw = localStorage.getItem(key);
            if (raw === null || raw === undefined || raw === '') {
                return true;
            }
            return raw !== 'false' && raw !== '0';
        } catch (e) {
            return true;
        }
    }

    let enabled = readFlag(ENABLED_KEY);
    let autoReload = readFlag(AUTORELOAD_KEY);
    let blockedBreaks = 0;
    let recoveries = 0;
    try {
        const savedStats = JSON.parse(localStorage.getItem('twitchSinAnuncios_stats') || '{}');
        if (savedStats && typeof savedStats.blockedBreaks === 'number') {
            blockedBreaks = savedStats.blockedBreaks;
        }
        if (savedStats && typeof savedStats.recoveries === 'number') {
            recoveries = savedStats.recoveries;
        }
    } catch (e) {}
    let blockingAd = false;
    let adSwapAt = 0;
    let adRecoveryFails = 0;
    let passThroughAd = false;
    let savedMuteBeforeAd = null;
    let lastStatus = enabled ? 'active' : 'paused';

    const NativeWorker = window.Worker;
    const NativeBlob = window.Blob;
    const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
    const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);
    const nativeFetch = window.fetch.bind(window);
    window.realFetch = nativeFetch;

    const blobSources = new WeakMap();
    const blobUrlSources = new Map();
    const hookedWorkers = [];
    const readyWorkers = new WeakSet();
    let injectedBlobUrl = null;

    const gqlState = {
        clientId: P.CLIENT_ID,
        deviceId: null,
        authorization: null,
        integrity: null,
        clientVersion: null,
        clientSession: null
    };

    function log() {
        const args = Array.prototype.slice.call(arguments);
        args.unshift(LOG);
        console.log.apply(console, args);
    }

    function debugEvent(kind, extra) {
        const entry = Object.assign({
            t: Date.now(),
            kind: kind,
            channel: currentChannelSafe()
        }, extra || {});
        try {
            window.postMessage({ source: SOURCE_MAIN, type: 'debug', entry: entry }, '*');
        } catch (e) {}
    }

    function currentChannelSafe() {
        try {
            return currentChannel();
        } catch (e) {
            return null;
        }
    }

    function reportStatus(extra) {
        lastStatus = !enabled ? 'paused' : (blockingAd ? 'blocking' : 'active');
        const payload = Object.assign({
            enabled: enabled,
            autoReload: autoReload,
            status: lastStatus,
            blockingAd: blockingAd,
            blockedBreaks: blockedBreaks,
            recoveries: recoveries
        }, extra || {});
        try {
            window.postMessage({ source: SOURCE_MAIN, type: 'status', payload: payload }, '*');
        } catch (e) {}
    }

    function postToWorkers(message) {
        for (let i = 0; i < hookedWorkers.length; i++) {
            const worker = hookedWorkers[i];
            if (!readyWorkers.has(worker)) {
                continue;
            }
            try {
                worker.postMessage(message);
            } catch (e) {}
        }
    }

    function setEnabled(next) {
        enabled = !!next;
        try {
            localStorage.setItem(ENABLED_KEY, enabled ? 'true' : 'false');
        } catch (e) {}
        if (!enabled) {
            blockingAd = false;
        }
        postToWorkers({ key: 'TSA_SetEnabled', value: enabled });
        reportStatus();
        log(enabled ? 'bloqueo activado' : 'bloqueo pausado');
    }

    function setAutoReload(next) {
        autoReload = !!next;
        try {
            localStorage.setItem(AUTORELOAD_KEY, autoReload ? 'true' : 'false');
        } catch (e) {}
        if (!autoReload) {
            resetWatchdog();
        }
        reportStatus();
        log(autoReload ? 'recarga automática activada' : 'recarga automática pausada');
    }

    window.addEventListener('message', function (event) {
        if (event.source !== window || !event.data || event.data.source !== SOURCE_BRIDGE) {
            return;
        }
        if (event.data.type === 'config') {
            if (typeof event.data.enabled === 'boolean' && event.data.enabled !== enabled) {
                setEnabled(event.data.enabled);
            }
            if (typeof event.data.autoReload === 'boolean' && event.data.autoReload !== autoReload) {
                setAutoReload(event.data.autoReload);
            }
            if (typeof event.data.blockedBreaks === 'number' && event.data.blockedBreaks > blockedBreaks) {
                blockedBreaks = event.data.blockedBreaks;
            }
            if (typeof event.data.recoveries === 'number' && event.data.recoveries > recoveries) {
                recoveries = event.data.recoveries;
            }
            reportStatus();
        } else if (event.data.type === 'reload-player') {
            recoverPlayer('manual');
        } else if (event.data.type === 'watchdog-ping') {
            checkPlayback('ping');
        }
    });

    function maskAsNative(fn, name) {
        try {
            Object.defineProperty(fn, 'name', { value: name });
            fn.toString = function () {
                return 'function ' + name + '() { [native code] }';
            };
        } catch (e) {}
        return fn;
    }

    function blobPartsToText(parts) {
        if (!parts || !parts.length) {
            return '';
        }
        let text = '';
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (typeof part === 'string') {
                text += part;
            }
        }
        return text;
    }

    function looksLikeWorkerSource(text) {
        return typeof text === 'string' && text.length > 40 && (
            text.indexOf('importScripts') !== -1 ||
            text.indexOf('WorkerGlobalScope') !== -1 ||
            text.indexOf('onmessage') !== -1 ||
            text.indexOf('fetch') !== -1
        );
    }

    window.Blob = class Blob extends NativeBlob {
        constructor(parts, options) {
            super(parts, options);
            try {
                const text = blobPartsToText(parts);
                if (looksLikeWorkerSource(text)) {
                    blobSources.set(this, text);
                }
            } catch (e) {}
        }
    };

    URL.createObjectURL = maskAsNative(function (obj) {
        const url = nativeCreateObjectURL(obj);
        try {
            if (obj && blobSources.has(obj)) {
                blobUrlSources.set(url, blobSources.get(obj));
            }
        } catch (e) {}
        return url;
    }, 'createObjectURL');

    URL.revokeObjectURL = maskAsNative(function (url) {
        if (url === injectedBlobUrl) {
            return;
        }
        blobUrlSources.delete(url);
        return nativeRevokeObjectURL(url);
    }, 'revokeObjectURL');

    function syncFetchText(url) {
        const req = new XMLHttpRequest();
        req.open('GET', url, false);
        req.overrideMimeType('text/javascript');
        req.send();
        return req.responseText;
    }

    function getWorkerSource(url) {
        if (blobUrlSources.has(url)) {
            return blobUrlSources.get(url);
        }
        try {
            return syncFetchText(url);
        } catch (e) {
            return null;
        }
    }

    function isTwitchWorkerUrl(url) {
        try {
            const parsed = new URL(url, location.href);
            if (parsed.protocol === 'blob:') {
                return parsed.origin === location.origin || parsed.origin.endsWith('.twitch.tv') || location.hostname.endsWith('twitch.tv');
            }
            return parsed.hostname.endsWith('twitch.tv') || parsed.hostname.endsWith('ttvnw.net');
        } catch (e) {
            return typeof url === 'string' && url.indexOf('blob:') === 0;
        }
    }

    function createWorkerEngine(playlistApi, initialEnabled) {
        const P = playlistApi;
        const C = P.config;
        const BLANK_MP4_B64 = 'AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA';

        let enabled = initialEnabled !== false;
        let v2Api = false;
        let signedOutDeviceId = null;
        const pendingFetchRequests = new Map();
        const streamInfos = Object.create(null);
        const streamInfosByUrl = Object.create(null);
        const adSegmentCache = new Map();
        const gql = {
            clientId: P.CLIENT_ID,
            deviceId: null,
            authorization: undefined,
            integrity: null,
            clientVersion: null,
            clientSession: null
        };

        function blankMp4() {
            const raw = atob(BLANK_MP4_B64);
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) {
                bytes[i] = raw.charCodeAt(i);
            }
            return new Blob([bytes], { type: 'video/mp4' });
        }

        function createStreamInfo(channelName, encodingsM3u8, usherParams) {
            return {
                ChannelName: channelName,
                EncodingsM3U8: encodingsM3u8,
                UsherParams: usherParams,
                Urls: Object.create(null),
                ResolutionList: [],
                CreatedAt: Date.now(),
                LastSeenAt: Date.now(),
                IsShowingAd: false,
                IsMidroll: false,
                AdBreakStartedAt: 0,
                CleanPlaylistCount: 0,
                BackupEncodings: Object.create(null),
                BackupSessionStartedAt: Object.create(null),
                BackupSessionAdSince: Object.create(null),
                FailedBackupPlayerTypes: new Map(),
                ActiveBackupPlayerType: null,
                PinnedBackupPlayerType: null,
                BackupSequenceOffset: 0,
                ReturnSequenceOffset: 0,
                LastServedBackupM3U8: null,
                LastNativeM3U8: '',
                SignedInBackupMode: false,
                SignedInBackupFallback: false,
                SignedOutBackupFailures: 0,
                BackupSearch: null,
                ModifiedM3U8: null,
                CountedThisBreak: false,
                PassThroughThisBreak: false,
                RecoveryFails: 0
            };
        }

        function logDecision(text) {
            console.log('[Twitch Sin Anuncios] ' + text);
            postMessage({ key: 'TSA_Debug', value: { kind: 'ad', action: text } });
        }

        function endAdBreak(streamInfo, reason) {
            streamInfo.IsShowingAd = false;
            streamInfo.ActiveBackupPlayerType = null;
            streamInfo.BackupSequenceOffset = 0;
            streamInfo.CleanPlaylistCount = 0;
            streamInfo.CountedThisBreak = false;
            streamInfo.PassThroughThisBreak = false;
            streamInfo.RecoveryFails = 0;
            streamInfo.LastServedBackupM3U8 = null;
            logDecision('corte terminado (' + reason + ') en ' + streamInfo.ChannelName);
            postMessage({ key: 'TSA_AdState', value: { blocking: false, ended: true } });
        }

        function passThroughPlaylist(streamInfo, textStr, reason) {
            streamInfo.PassThroughThisBreak = true;
            streamInfo.LastPassThroughAt = Date.now();
            const remain = P.getAdBreakRemainingSec(textStr);
            logDecision('pass-through (' + reason + ') en ' + streamInfo.ChannelName);
            postMessage({ key: 'TSA_AdState', value: { blocking: true, passThrough: true, remain: remain } });
            return textStr;
        }

        function gqlRequest(body, signedOut) {
            if (!gql.deviceId) {
                gql.deviceId = P.randomId(32);
            }
            if (!signedOutDeviceId) {
                signedOutDeviceId = P.randomId(32);
            }
            let headers = {
                'Client-ID': gql.clientId || P.CLIENT_ID,
                'X-Device-Id': gql.deviceId
            };
            if (!signedOut) {
                if (gql.authorization) {
                    headers.Authorization = gql.authorization;
                }
                if (gql.integrity) {
                    headers['Client-Integrity'] = gql.integrity;
                }
                if (gql.clientSession) {
                    headers['Client-Session-Id'] = gql.clientSession;
                }
            } else {
                headers['X-Device-Id'] = signedOutDeviceId;
            }
            if (gql.clientVersion) {
                headers['Client-Version'] = gql.clientVersion;
            }
            return new Promise(function (resolve, reject) {
                const requestId = Math.random().toString(36).slice(2);
                const timeoutId = setTimeout(function () {
                    if (pendingFetchRequests.has(requestId)) {
                        pendingFetchRequests.delete(requestId);
                        reject(new Error('GQL timeout'));
                    }
                }, C.GQL_TIMEOUT_MS);
                pendingFetchRequests.set(requestId, { resolve: resolve, reject: reject, timeoutId: timeoutId });
                postMessage({
                    key: 'TSA_FetchRequest',
                    value: {
                        id: requestId,
                        url: C.GQL_URL,
                        options: {
                            method: 'POST',
                            body: JSON.stringify(body),
                            headers: headers
                        }
                    }
                });
            });
        }

        function useSignedOut(streamInfo) {
            return !(streamInfo && (streamInfo.SignedInBackupFallback || streamInfo.SignedInBackupMode));
        }

        function noteSignedOutResult(streamInfo, usable) {
            if (!useSignedOut(streamInfo)) {
                return;
            }
            if (usable) {
                streamInfo.SignedOutBackupFailures = 0;
                return;
            }
            streamInfo.SignedOutBackupFailures = (streamInfo.SignedOutBackupFailures || 0) + 1;
            if (streamInfo.SignedOutBackupFailures >= C.SIGNED_OUT_FAILURE_LIMIT) {
                streamInfo.SignedInBackupFallback = true;
                streamInfo.BackupEncodings = Object.create(null);
                console.log('[Twitch Sin Anuncios] copias sin sesión fallaron; se piden con la sesión iniciada');
            }
        }

        async function fetchBackupPlaylist(streamInfo, candidate, resolution, realFetch) {
            const parsed = P.parseBackupCandidate(candidate);
            const signedOut = useSignedOut(streamInfo);
            let encodings = streamInfo.BackupEncodings[candidate];
            const startedAt = streamInfo.BackupSessionStartedAt[candidate] || 0;
            const adSince = streamInfo.BackupSessionAdSince[candidate] || 0;
            const sessionAge = startedAt ? Date.now() - startedAt : 0;
            const adAge = adSince ? Date.now() - adSince : 0;
            if (encodings && adSince && adAge > C.BACKUP_SESSION_REFRESH_MS && sessionAge > C.BACKUP_SESSION_REFRESH_MS) {
                encodings = null;
                delete streamInfo.BackupEncodings[candidate];
            }
            if (!encodings || streamInfo.FreshBackupTokens) {
                encodings = null;
                const tokenResponse = await gqlRequest(P.buildPlaybackAccessTokenBody(streamInfo.ChannelName, candidate), signedOut);
                if (tokenResponse.status !== 200) {
                    streamInfo.FailedBackupPlayerTypes.set(candidate, Date.now());
                    return null;
                }
                const token = await tokenResponse.json();
                const spat = (token && token.data && token.data.streamPlaybackAccessToken) || (token && token.streamPlaybackAccessToken);
                if (!spat || !spat.signature || !spat.value) {
                    streamInfo.FailedBackupPlayerTypes.set(candidate, Date.now());
                    noteSignedOutResult(streamInfo, false);
                    return null;
                }
                const usherUrl = new URL('https://' + C.USHER_HOST + '/api/' + (v2Api ? 'v2/' : '') + 'channel/hls/' + streamInfo.ChannelName + '.m3u8' + streamInfo.UsherParams);
                usherUrl.searchParams.set('sig', spat.signature);
                usherUrl.searchParams.set('token', spat.value);
                if (signedOut) {
                    usherUrl.searchParams.set('play_session_id', P.randomPlaySessionId());
                }
                if (parsed.hasPlatformSuffix) {
                    usherUrl.searchParams.set('player_type', parsed.playerType);
                }
                const encodingsResponse = await realFetch(usherUrl.href);
                if (encodingsResponse.status !== 200) {
                    if (signedOut && encodingsResponse.status >= 400 && encodingsResponse.status < 500) {
                        noteSignedOutResult(streamInfo, false);
                    }
                    streamInfo.FailedBackupPlayerTypes.set(candidate, Date.now());
                    return null;
                }
                encodings = await encodingsResponse.text();
                streamInfo.BackupEncodings[candidate] = encodings;
                streamInfo.BackupSessionStartedAt[candidate] = Date.now();
                delete streamInfo.BackupSessionAdSince[candidate];
            }
            const mediaUrl = P.getStreamUrlForResolution(encodings, resolution, parsed.hasPlatformSuffix);
            if (!mediaUrl) {
                return null;
            }
            const mediaResponse = await realFetch(mediaUrl);
            if (mediaResponse.status !== 200) {
                delete streamInfo.BackupEncodings[candidate];
                return null;
            }
            const mediaText = await mediaResponse.text();
            if (!mediaText || mediaText.indexOf('#EXTINF') === -1) {
                noteSignedOutResult(streamInfo, false);
                return null;
            }
            noteSignedOutResult(streamInfo, true);
            const hasAds = P.backupPlaylistHasAds(mediaText);
            if (hasAds) {
                if (!streamInfo.BackupSessionAdSince[candidate]) {
                    streamInfo.BackupSessionAdSince[candidate] = Date.now();
                }
            } else {
                delete streamInfo.BackupSessionAdSince[candidate];
            }
            return { text: mediaText, hasAds: hasAds, type: candidate };
        }

        async function findCleanBackup(streamInfo, resolution, realFetch, nativeM3u8) {
            const coldStart = (Date.now() - streamInfo.CreatedAt) < C.COLD_START_MS;
            const types = P.buildBackupTypeOrder({
                isPreroll: !streamInfo.IsMidroll,
                coldStart: coldStart,
                pinned: streamInfo.PinnedBackupPlayerType,
                lowQualityFirst: true,
                sitePs4: true,
                androidBackups: true,
                pictureByPicture: true
            });
            if (streamInfo.ActiveBackupPlayerType) {
                const idx = types.indexOf(streamInfo.ActiveBackupPlayerType);
                if (idx > 0) {
                    types.splice(idx, 1);
                    types.unshift(streamInfo.ActiveBackupPlayerType);
                } else if (idx === -1) {
                    types.unshift(streamInfo.ActiveBackupPlayerType);
                }
            }
            const deadline = Date.now() + C.BACKUP_SEARCH_MS;
            const tryKind = async function () {
                const pending = types.map(async function (type) {
                    const failedAt = streamInfo.FailedBackupPlayerTypes.get(type);
                    if (failedAt && (Date.now() - failedAt) < C.FAILED_BACKUP_COOLDOWN_MS) {
                        logDecision('copia ' + type + ': en espera');
                        return null;
                    }
                    try {
                        const result = await fetchBackupPlaylist(streamInfo, type, resolution, realFetch);
                        if (!result) {
                            logDecision('copia ' + type + ': sin lista');
                            return null;
                        }
                        if (!P.playlistIsPlayable(result.text)) {
                            logDecision('copia ' + type + ': lista corta');
                            return null;
                        }
                        logDecision('copia ' + type + (result.hasAds ? ': con anuncio' : ': limpia') + (useSignedOut(streamInfo) ? ' (sin sesión)' : ' (con sesión)'));
                        return result;
                    } catch (err) {
                        streamInfo.FailedBackupPlayerTypes.set(type, Date.now());
                        logDecision('copia ' + type + ': ' + err.message);
                        return null;
                    }
                });
                const results = await Promise.all(pending);
                if (Date.now() > deadline) {
                    logDecision('búsqueda de copia fuera de tiempo');
                }
                for (let i = 0; i < types.length; i++) {
                    const result = results[i];
                    if (result && !result.hasAds) {
                        return result;
                    }
                }
                return null;
            };
            let clean = await tryKind();
            if (!clean && !streamInfo.SignedInBackupFallback) {
                streamInfo.SignedInBackupMode = !streamInfo.SignedInBackupMode;
                const parked = streamInfo.BackupEncodings;
                streamInfo.BackupEncodings = streamInfo.ParkedBackupEncodings || Object.create(null);
                streamInfo.ParkedBackupEncodings = parked;
                clean = await tryKind();
                if (!clean) {
                    streamInfo.SignedInBackupMode = !streamInfo.SignedInBackupMode;
                    const current = streamInfo.BackupEncodings;
                    streamInfo.BackupEncodings = streamInfo.ParkedBackupEncodings || Object.create(null);
                    streamInfo.ParkedBackupEncodings = current;
                }
            }
            streamInfo.FreshBackupTokens = false;
            if (clean) {
                if (streamInfo.ActiveBackupPlayerType !== clean.type) {
                    const alignment = P.getBackupSequenceOffset(nativeM3u8, clean.text, false);
                    streamInfo.BackupSequenceOffset = alignment.offset;
                    logDecision('copia limpia: ' + clean.type + (useSignedOut(streamInfo) ? ' (sin sesión)' : ' (con sesión)'));
                }
                streamInfo.ActiveBackupPlayerType = clean.type;
                streamInfo.PassThroughThisBreak = false;
                if (clean.type !== C.BACKUP_LOW_QUALITY_TYPE && clean.type.indexOf(C.BACKUP_PIP_TYPE) !== 0) {
                    streamInfo.PinnedBackupPlayerType = clean.type;
                }
                return P.shiftMediaSequence(clean.text, streamInfo.BackupSequenceOffset);
            }
            return null;
        }

        function registerMaster(url, encodingsM3u8, channelName, usherParams) {
            let streamInfo = streamInfos[channelName];
            if (!streamInfo) {
                streamInfo = createStreamInfo(channelName, encodingsM3u8, usherParams);
                streamInfos[channelName] = streamInfo;
            } else {
                streamInfo.EncodingsM3U8 = encodingsM3u8;
                streamInfo.UsherParams = usherParams;
            }
            const parsed = P.parseMasterPlaylist(encodingsM3u8);
            streamInfo.Urls = parsed.urls;
            streamInfo.ResolutionList = parsed.resolutionList;
            const keys = Object.keys(parsed.urls);
            for (let i = 0; i < keys.length; i++) {
                streamInfosByUrl[keys[i]] = streamInfo;
            }
            const enhanced = parsed.resolutionList.some(function (item) {
                const family = P.videoCodecFamily(item.Codecs);
                return family === 'hevc' || family === 'av1';
            });
            const avc = parsed.resolutionList.filter(function (item) {
                return P.videoCodecFamily(item.Codecs) === 'avc';
            });
            if (enhanced && avc.length) {
                const lines = encodingsM3u8.split(/\r?\n/);
                const kept = [];
                for (let i = 0; i < lines.length; i++) {
                    if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                        const family = P.videoCodecFamily(P.parseAttributes(lines[i]).CODECS);
                        if (family === 'hevc' || family === 'av1') {
                            i++;
                            continue;
                        }
                    }
                    kept.push(lines[i]);
                }
                streamInfo.ModifiedM3U8 = kept.join('\n');
                return streamInfo.ModifiedM3U8;
            }
            return encodingsM3u8;
        }

        async function processM3U8(url, textStr, realFetch) {
            if (!enabled) {
                return textStr;
            }
            if (P.isMasterPlaylist(textStr)) {
                return textStr;
            }
            const streamInfo = streamInfosByUrl[url];
            if (!streamInfo) {
                return textStr;
            }
            streamInfo.LastSeenAt = Date.now();
            if (P.isReplayPlaylist(url, textStr)) {
                return textStr;
            }
            if (streamInfo.ReturnSequenceOffset) {
                textStr = P.shiftMediaSequence(textStr, streamInfo.ReturnSequenceOffset);
            }
            const rawAds = P.hasAdTags(textStr);
            let haveAds = P.playlistHasActiveAds(textStr, C.MAIN_END_TRAILING_LIVE);
            if (rawAds && !haveAds) {
                const held = P.getHeldAdSegmentUrls(textStr);
                for (let i = 0; i < held.length; i++) {
                    adSegmentCache.set(held[i], Date.now());
                }
                textStr = textStr.replace(/^#EXT-X-START:[^\n]*\n?/gm, '');
            }
            if (streamInfo.IsShowingAd && streamInfo.AdBreakStartedAt && (Date.now() - streamInfo.AdBreakStartedAt) >= C.AD_BREAK_MAX_MS) {
                endAdBreak(streamInfo, 'tiempo máximo');
                return textStr;
            }
            if (!haveAds) {
                if (streamInfo.IsShowingAd) {
                    streamInfo.CleanPlaylistCount++;
                    if (streamInfo.CleanPlaylistCount >= C.CLEAN_PLAYLISTS_TO_END_BREAK) {
                        if (streamInfo.LastServedBackupM3U8) {
                            const alignment = P.getBackupSequenceOffset(streamInfo.LastServedBackupM3U8, textStr, true);
                            streamInfo.ReturnSequenceOffset += alignment.offset;
                            textStr = P.shiftMediaSequence(textStr, alignment.offset);
                        }
                        endAdBreak(streamInfo, 'sin marcas');
                        postMessage({ key: 'TSA_ReloadPlayer', value: { kind: 'post-ad' } });
                    }
                } else {
                    streamInfo.LastNativeM3U8 = textStr;
                }
                return textStr;
            }

            streamInfo.CleanPlaylistCount = 0;
            streamInfo.IsMidroll = P.isMidrollPlaylist(textStr);
            if (!streamInfo.IsShowingAd) {
                streamInfo.IsShowingAd = true;
                streamInfo.AdBreakStartedAt = Date.now();
                streamInfo.CountedThisBreak = false;
                streamInfo.PassThroughThisBreak = false;
                streamInfo.RecoveryFails = 0;
                streamInfo.FreshBackupTokens = true;
                streamInfo.BackupEncodings = Object.create(null);
                streamInfo.LastPassThroughAt = 0;
                logDecision('anuncio detectado (' + (streamInfo.IsMidroll ? 'midroll' : 'preroll') + ') en ' + streamInfo.ChannelName + ': ' + P.getMatchedAdSignifiers(textStr).join(', '));
                postMessage({ key: 'TSA_AdState', value: { blocking: true, started: true } });
            }

            if (streamInfo.PassThroughThisBreak && streamInfo.LastPassThroughAt && (Date.now() - streamInfo.LastPassThroughAt) < C.BACKUP_RETRY_MS) {
                return passThroughPlaylist(streamInfo, textStr, 'reintento pendiente');
            }

            const resolution = streamInfo.Urls[url];
            if (!resolution) {
                const stripped = P.stripAdSegments(textStr, adSegmentCache);
                if (P.playlistIsPlayable(stripped.text)) {
                    return stripped.text;
                }
                return passThroughPlaylist(streamInfo, textStr, 'lista recortada vacía');
            }

            const family = P.videoCodecFamily(resolution.Codecs);
            if ((family === 'hevc' || family === 'av1') && streamInfo.ModifiedM3U8) {
                postMessage({ key: 'TSA_ReloadPlayer', value: { kind: 'codec-swap' } });
            }

            let backupText = null;
            try {
                backupText = await findCleanBackup(streamInfo, resolution, realFetch, streamInfo.LastNativeM3U8 || textStr);
            } catch (err) {
                logDecision('búsqueda de copia falló: ' + err.message);
            }
            if (backupText && !P.backupPlaylistHasAds(backupText) && P.playlistIsPlayable(backupText)) {
                streamInfo.LastServedBackupM3U8 = backupText;
                if (!streamInfo.CountedThisBreak) {
                    streamInfo.CountedThisBreak = true;
                    postMessage({ key: 'TSA_AdBlocked', value: { channel: streamInfo.ChannelName } });
                }
                postMessage({ key: 'TSA_AdState', value: { blocking: true } });
                logDecision('usando copia limpia en ' + streamInfo.ChannelName);
                return backupText;
            }

            const stripped = P.stripAdSegments(textStr, adSegmentCache);
            if (stripped.stripped > 0 && P.playlistIsPlayable(stripped.text)) {
                if (!streamInfo.CountedThisBreak) {
                    streamInfo.CountedThisBreak = true;
                    postMessage({ key: 'TSA_AdBlocked', value: { channel: streamInfo.ChannelName, fallback: 'strip' } });
                }
                postMessage({ key: 'TSA_AdState', value: { blocking: true, stalled: !backupText } });
                logDecision('recorte de anuncios con ' + P.playlistSegmentCount(stripped.text) + ' segmentos');
                return stripped.text;
            }
            return passThroughPlaylist(streamInfo, textStr, 'sin copia usable');
        }

        function cloneResponse(body, response, url) {
            const out = new Response(body, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers
            });
            try {
                Object.defineProperty(out, 'url', { value: response.url || url || '', configurable: true });
                Object.defineProperty(out, 'redirected', { value: !!response.redirected, configurable: true });
                Object.defineProperty(out, 'type', { value: response.type || 'basic', configurable: true });
            } catch (e) {}
            return out;
        }

        function hookWorkerFetch() {
            const realFetch = fetch;
            const blank = blankMp4();
            fetch = async function (input, options) {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                if (!enabled) {
                    return realFetch(input, options);
                }
                if (url && adSegmentCache.has(url)) {
                    const blankResponse = new Response(blank, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
                    try { Object.defineProperty(blankResponse, 'url', { value: url, configurable: true }); } catch (e) {}
                    return blankResponse;
                }
                const isPlaylistUrl = typeof url === 'string' && (
                    url.indexOf('.m3u8') !== -1 ||
                    url.indexOf(C.USHER_HOST) !== -1
                );
                const response = await realFetch(input, options);
                if (!isPlaylistUrl || response.status !== 200) {
                    return response;
                }
                const text = await response.text();
                try {
                    if (url.indexOf('/channel/hls/') !== -1 && url.indexOf(C.BACKUP_PIP_TYPE) === -1 && P.isMasterPlaylist(text)) {
                        v2Api = url.indexOf('/api/v2/') !== -1;
                        const parsedUrl = new URL(url);
                        const channelName = P.channelNameFromUsherUrl(url);
                        if (channelName) {
                            const master = registerMaster(url, text, channelName, parsedUrl.search);
                            return cloneResponse(master, response, url);
                        }
                    }
                    if (P.isMediaPlaylist(text)) {
                        const processed = await processM3U8(url, text, realFetch);
                        return cloneResponse(processed, response, url);
                    }
                } catch (err) {
                    console.log('[Twitch Sin Anuncios] error al procesar m3u8: ' + err.message);
                }
                return cloneResponse(text, response, url);
            };
        }

        self.addEventListener('message', function (e) {
            const data = e.data || {};
            if (data.key === 'TSA_SetEnabled') {
                enabled = !!data.value;
            } else if (data.key === 'TSA_PassThrough') {
                const keys = Object.keys(streamInfos);
                for (let i = 0; i < keys.length; i++) {
                    streamInfos[keys[i]].PassThroughThisBreak = true;
                }
            } else if (data.key === 'TSA_UpdateGql') {
                const v = data.value || {};
                if (v.clientId) gql.clientId = v.clientId;
                if (v.deviceId) gql.deviceId = v.deviceId;
                if (v.authorization) gql.authorization = v.authorization;
                if (v.integrity) gql.integrity = v.integrity;
                if (v.clientVersion) gql.clientVersion = v.clientVersion;
                if (v.clientSession) gql.clientSession = v.clientSession;
            } else if (data.key === 'TSA_FetchResponse') {
                const responseData = data.value || {};
                if (pendingFetchRequests.has(responseData.id)) {
                    const pending = pendingFetchRequests.get(responseData.id);
                    clearTimeout(pending.timeoutId);
                    pendingFetchRequests.delete(responseData.id);
                    if (responseData.error) {
                        pending.reject(new Error(responseData.error));
                    } else {
                        const response = new Response(responseData.body, {
                            status: responseData.status,
                            statusText: responseData.statusText,
                            headers: responseData.headers
                        });
                        try {
                            Object.defineProperty(response, 'url', { value: responseData.url || C.GQL_URL, configurable: true });
                            Object.defineProperty(response, 'redirected', { value: !!responseData.redirected, configurable: true });
                            Object.defineProperty(response, 'type', { value: responseData.type || 'cors', configurable: true });
                        } catch (e) {}
                        pending.resolve(response);
                    }
                }
            }
        });

        hookWorkerFetch();
        console.log('[Twitch Sin Anuncios] worker HLS interceptado');
    }

    function injectWorker(originalSource) {
        const prelude = [
            'const TSAConfig = ' + JSON.stringify(C) + ';',
            'const TSAPlaylist = (' + P.createPlaylistApi.toString() + ')(TSAConfig);',
            '(' + createWorkerEngine.toString() + ')(TSAPlaylist, ' + (enabled ? 'true' : 'false') + ');',
            originalSource
        ].join('\n');
        if (injectedBlobUrl) {
            try { nativeRevokeObjectURL(injectedBlobUrl); } catch (e) {}
        }
        injectedBlobUrl = nativeCreateObjectURL(new NativeBlob([prelude], { type: 'text/javascript' }));
        return injectedBlobUrl;
    }

    function attachWorkerBridge(worker) {
        // El worker de IVS usa el primer mensaje como init (wasmBinaryUrl). Si llega otro antes, el player peta.
        let twitchReady = false;
        function syncWorkerConfig() {
            try {
                worker.postMessage({ key: 'TSA_SetEnabled', value: enabled });
                worker.postMessage({ key: 'TSA_UpdateGql', value: gqlState });
            } catch (e) {}
        }
        worker.addEventListener('message', function (event) {
            if (!twitchReady) {
                twitchReady = true;
                readyWorkers.add(worker);
                syncWorkerConfig();
            }
            const data = event.data || {};
            if (data.key === 'TSA_FetchRequest') {
                handleWorkerFetch(worker, data.value);
            } else if (data.key === 'TSA_AdState') {
                const value = data.value || {};
                const wasBlocking = blockingAd;
                blockingAd = !!value.blocking;
                if (blockingAd && !wasBlocking) {
                    adSwapAt = Date.now();
                    debugEvent('ad-swap', { action: 'start' });
                }
                if (!blockingAd) {
                    adSwapAt = 0;
                    adRecoveryFails = 0;
                    setPassThroughAd(false);
                } else if (value.passThrough) {
                    setPassThroughAd(true, value.remain);
                } else if (blockingAd) {
                    setPassThroughAd(false);
                }
                reportStatus({ stalled: !!value.stalled });
                if (value.stalled) {
                    recoverPlayer('backup-stall');
                }
            } else if (data.key === 'TSA_AdBlocked') {
                blockedBreaks += 1;
                blockingAd = true;
                reportStatus({ lastBlocked: data.value || {} });
            } else if (data.key === 'TSA_ReloadPlayer') {
                recoverPlayer((data.value && data.value.kind) || 'reload');
            } else if (data.key === 'TSA_Debug') {
                const value = data.value || {};
                debugEvent(value.kind || 'ad', { action: value.action || '' });
            }
        });
        hookedWorkers.push(worker);
        worker.__tsaSync = syncWorkerConfig;
    }

    async function handleWorkerFetch(worker, fetchRequest) {
        const controller = new AbortController();
        const timeoutId = setTimeout(function () { controller.abort(); }, C.GQL_TIMEOUT_MS);
        try {
            const response = await nativeFetch(fetchRequest.url, Object.assign({}, fetchRequest.options, { signal: controller.signal }));
            clearTimeout(timeoutId);
            const body = await response.text();
            worker.postMessage({
                key: 'TSA_FetchResponse',
                value: {
                    id: fetchRequest.id,
                    status: response.status,
                    statusText: response.statusText,
                    url: response.url,
                    redirected: response.redirected,
                    type: response.type,
                    headers: Object.fromEntries(response.headers.entries()),
                    body: body
                }
            });
        } catch (error) {
            clearTimeout(timeoutId);
            worker.postMessage({
                key: 'TSA_FetchResponse',
                value: { id: fetchRequest.id, error: error && error.message ? error.message : 'fetch failed' }
            });
        }
    }

    window.Worker = class Worker extends NativeWorker {
        constructor(scriptURL, options) {
            const url = String(scriptURL);
            if (!enabled || !isTwitchWorkerUrl(url)) {
                super(scriptURL, options);
                return;
            }
            const source = getWorkerSource(url);
            if (!source) {
                log('no se pudo leer el worker; se usa el original');
                super(scriptURL, options);
                return;
            }
            if (source.indexOf('TSAPlaylist') !== -1 && source.indexOf('hookWorkerFetch') !== -1) {
                super(scriptURL, options);
                attachWorkerBridge(this);
                return;
            }
            log('Worker interceptado — inyectando el motor anti-anuncios');
            super(injectWorker(source), options);
            attachWorkerBridge(this);
        }
    };
    try {
        Object.defineProperty(window.Worker, 'name', { value: 'Worker' });
    } catch (e) {}

    function headerValue(headers, name) {
        if (!headers) {
            return null;
        }
        if (typeof headers.get === 'function') {
            return headers.get(name) || headers.get(name.toLowerCase());
        }
        return headers[name] || headers[name.toLowerCase()] || null;
    }

    function captureGqlHeaders(url, init) {
        if (!url || String(url).indexOf('gql') === -1) {
            return;
        }
        const headers = init && init.headers;
        const deviceId = headerValue(headers, 'X-Device-Id') || headerValue(headers, 'Device-ID');
        const clientId = headerValue(headers, 'Client-ID') || headerValue(headers, 'Client-Id');
        const authorization = headerValue(headers, 'Authorization');
        const integrity = headerValue(headers, 'Client-Integrity');
        const version = headerValue(headers, 'Client-Version');
        const session = headerValue(headers, 'Client-Session-Id');
        let changed = false;
        if (deviceId && deviceId !== gqlState.deviceId) { gqlState.deviceId = deviceId; changed = true; }
        if (clientId && clientId !== gqlState.clientId) { gqlState.clientId = clientId; changed = true; }
        if (authorization && authorization !== gqlState.authorization) { gqlState.authorization = authorization; changed = true; }
        if (integrity && integrity !== gqlState.integrity) { gqlState.integrity = integrity; changed = true; }
        if (version && version !== gqlState.clientVersion) { gqlState.clientVersion = version; changed = true; }
        if (session && session !== gqlState.clientSession) { gqlState.clientSession = session; changed = true; }
        if (changed) {
            postToWorkers({ key: 'TSA_UpdateGql', value: gqlState });
        }
    }

    window.fetch = maskAsNative(function (input, init) {
        try {
            const url = typeof input === 'string' ? input : (input && input.url);
            captureGqlHeaders(url, init || (input && input.headers ? { headers: input.headers } : null));
            if (enabled && url && (String(url).indexOf(C.ADS_HOST) !== -1) && /\/videos\/|\/v\/\d+/.test(location.pathname)) {
                return Promise.reject(new TypeError('Failed to fetch'));
            }
        } catch (e) {}
        return nativeFetch(input, init);
    }, 'fetch');

    function findReactRoot() {
        const rootNode = document.querySelector('#root') || document.body;
        if (!rootNode) {
            return null;
        }
        const key = Object.keys(rootNode).find(function (k) {
            return k.indexOf('__reactContainer') === 0 || k.indexOf('__reactFiber') === 0;
        });
        return key ? rootNode[key] : null;
    }

    function findReactNode(root, predicate) {
        const seen = new Set();
        const stack = [root];
        while (stack.length) {
            const node = stack.pop();
            if (!node || seen.has(node)) {
                continue;
            }
            seen.add(node);
            try {
                if (predicate(node.stateNode) || predicate(node.memoizedProps) || predicate(node)) {
                    return node.stateNode && predicate(node.stateNode) ? node.stateNode : (predicate(node.memoizedProps) ? node.memoizedProps : node);
                }
            } catch (e) {}
            if (node.child) stack.push(node.child);
            if (node.sibling) stack.push(node.sibling);
            if (node.return && seen.size < 4) stack.push(node.return);
        }
        return null;
    }

    function getPlayer() {
        const root = findReactRoot();
        if (!root) {
            return null;
        }
        let player = findReactNode(root, function (node) {
            return node && node.setPlayerActive && node.props && node.props.mediaPlayerInstance;
        });
        player = player && player.props && player.props.mediaPlayerInstance ? player.props.mediaPlayerInstance : player;
        if (player && player.playerInstance) {
            player = player.playerInstance;
        }
        if (!player) {
            player = findReactNode(root, function (node) {
                return node && node.getHTMLVideoElement && node.core;
            });
        }
        const state = findReactNode(root, function (node) {
            return node && typeof node.setSrc === 'function';
        });
        return { player: player, state: state };
    }

    let lastRecoverAt = 0;
    function recoverPlayer(kind) {
        const now = Date.now();
        if (now - lastRecoverAt < C.RECOVER_COOLDOWN_MS && kind !== 'manual' && kind !== 'stall-soft' && kind !== 'stall-player') {
            return;
        }
        lastRecoverAt = now;
        debugEvent('recover-player', { action: kind });
        const found = getPlayer();
        const video = findVideo();
        const prefs = readVideoPrefs(video);
        try {
            if (found && found.player && typeof found.player.play === 'function') {
                if (kind === 'post-ad' || kind === 'codec-swap' || kind === 'backup-stall' || kind === 'manual' || kind === 'stall-player') {
                    if (found.state && typeof found.state.setSrc === 'function' && found.state.props) {
                        try {
                            found.state.setSrc({ isNewMediaPlayerInstance: kind !== 'post-ad', refreshAccessToken: true });
                            log('reproductor recargado (' + kind + ')');
                            restoreVideoPrefs(prefs);
                            return;
                        } catch (e) {}
                    }
                }
                if (kind === 'stall-soft') {
                    seekLiveEdge(video, found.player);
                }
                found.player.pause();
                found.player.play();
                log('pause/play de recuperación (' + kind + ')');
                restoreVideoPrefs(prefs);
                return;
            }
        } catch (e) {}
        if (video) {
            const paused = video.paused;
            if (kind === 'stall-soft') {
                seekLiveEdge(video, null);
            }
            video.pause();
            video.play().catch(function () {});
            if (paused && kind !== 'stall-soft' && kind !== 'stall-player') {
                video.pause();
            }
            restoreVideoPrefs(prefs);
            log('recuperación sobre <video> (' + kind + ')');
        }
    }

    const RESERVED_PATHS = {
        directory: 1, videos: 1, downloads: 1, jobs: 1, p: 1, turbo: 1,
        store: 1, inventory: 1, wallet: 1, subscriptions: 1, settings: 1,
        friends: 1, drops: 1, search: 1, login: 1, signup: 1, payments: 1,
        popout: 1, embed: 1, mod: 1, team: 1
    };

    function currentChannel() {
        const parts = (location.pathname || '').split('/').filter(Boolean);
        if (parts.length !== 1) {
            return null;
        }
        const login = parts[0].toLowerCase();
        if (RESERVED_PATHS[login] || !/^[a-z0-9_]{3,25}$/.test(login)) {
            return null;
        }
        return login;
    }

    function readVideoPrefs(video) {
        if (!video) {
            return null;
        }
        return { muted: !!video.muted, volume: video.volume };
    }

    function restoreVideoPrefs(prefs) {
        if (!prefs) {
            return;
        }
        const apply = function () {
            const video = findVideo();
            if (!video) {
                return;
            }
            try {
                video.muted = prefs.muted;
                if (typeof prefs.volume === 'number') {
                    video.volume = prefs.volume;
                }
            } catch (e) {}
        };
        apply();
        setTimeout(apply, 400);
        setTimeout(apply, 1500);
    }

    function seekLiveEdge(video, player) {
        try {
            if (player && typeof player.seekTo === 'function' && typeof player.getDuration === 'function') {
                const duration = player.getDuration();
                if (duration && isFinite(duration)) {
                    player.seekTo(Math.max(0, duration - 1.5));
                }
            }
        } catch (e) {}
        if (!video) {
            return;
        }
        try {
            if (video.seekable && video.seekable.length) {
                const end = video.seekable.end(video.seekable.length - 1);
                if (end - video.currentTime > 1.2) {
                    video.currentTime = Math.max(0, end - 1.2);
                }
            }
        } catch (e) {}
    }

    function playerRoot() {
        return document.querySelector('[data-a-target="video-player"]') ||
            document.querySelector('.video-player') ||
            document.querySelector('.video-ref') ||
            document.querySelector('[class*="video-player"]');
    }

    function findVideo() {
        const root = playerRoot();
        const list = root ? root.querySelectorAll('video') : document.querySelectorAll('video');
        let best = null;
        for (let i = 0; i < list.length; i++) {
            const video = list[i];
            if (!best) {
                best = video;
                continue;
            }
            if (!video.paused && video.readyState >= 2 && (best.paused || best.readyState < 2)) {
                best = video;
            } else if ((video.videoWidth || 0) > (best.videoWidth || 0)) {
                best = video;
            }
        }
        return best || document.querySelector('video');
    }

    function setPassThroughAd(on, remain) {
        passThroughAd = !!on;
        const video = findVideo();
        const root = playerRoot();
        let badge = document.getElementById('tsa-ad-badge');
        if (passThroughAd) {
            if (video) {
                if (savedMuteBeforeAd === null) {
                    savedMuteBeforeAd = !!video.muted;
                }
                try { video.muted = true; } catch (e) {}
            }
            if (root) {
                if (!badge) {
                    badge = document.createElement('div');
                    badge.id = 'tsa-ad-badge';
                    badge.style.cssText = 'position:absolute;left:12px;top:12px;z-index:20;background:rgba(0,0,0,.7);color:#fff;padding:4px 8px;border-radius:4px;font:12px sans-serif;pointer-events:none';
                    if (getComputedStyle(root).position === 'static') {
                        root.style.position = 'relative';
                    }
                    root.appendChild(badge);
                }
                badge.textContent = remain > 0 ? ('Anuncio, volviendo en ' + remain + 's') : 'Anuncio';
            }
            return;
        }
        if (badge && badge.parentNode) {
            badge.parentNode.removeChild(badge);
        }
        if (video && savedMuteBeforeAd !== null) {
            try { video.muted = savedMuteBeforeAd; } catch (e) {}
        }
        savedMuteBeforeAd = null;
    }

    function playerText() {
        const root = playerRoot();
        return root && root.innerText ? root.innerText : '';
    }

    function hasPlayerError() {
        const text = playerText();
        if (/error\s*#?\s*(1000|2000|3000|4000)|#1000|#2000|#3000|#4000/i.test(text)) {
            return true;
        }
        if (/network error|error de red|media error|playback error|error de reproducción/i.test(text)) {
            return true;
        }
        const video = findVideo();
        return !!(video && video.error);
    }

    function hasOfflineScreen() {
        const video = findVideo();
        if (video && sampleHasProgress(video)) {
            return false;
        }
        const main = document.querySelector('.channel-root') || document.querySelector('main') || playerRoot();
        const text = main && main.innerText ? main.innerText.slice(0, 1800) : playerText();
        return /is offline|está desconectado|está offline|channel is offline|no está en directo|stream ended|transmisión finalizada/i.test(text);
    }

    function sampleVideo(video) {
        if (!video) {
            return null;
        }
        let frames = 0;
        try {
            if (typeof video.getVideoPlaybackQuality === 'function') {
                frames = video.getVideoPlaybackQuality().totalVideoFrames || 0;
            }
        } catch (e) {}
        let bufferedEnd = 0;
        try {
            if (video.buffered && video.buffered.length) {
                bufferedEnd = video.buffered.end(video.buffered.length - 1);
            }
        } catch (e) {}
        return {
            t: video.currentTime || 0,
            frames: frames,
            bufferedEnd: bufferedEnd,
            readyState: video.readyState,
            paused: !!video.paused,
            ended: !!video.ended
        };
    }

    function sampleHasProgress(video) {
        const sample = sampleVideo(video);
        if (!sample || sample.paused || sample.ended) {
            return false;
        }
        if (!lastSample) {
            return sample.readyState >= 2;
        }
        return sample.t > lastSample.t + 0.05 || sample.frames > lastSample.frames + 1;
    }

    let liveCache = { login: '', live: null, at: 0 };
    function channelIsLive(login) {
        if (!login) {
            return Promise.resolve(true);
        }
        if (liveCache.login === login && Date.now() - liveCache.at < C.LIVE_CHECK_CACHE_MS && liveCache.live !== null) {
            return Promise.resolve(liveCache.live);
        }
        const timeout = new Promise(function (resolve) {
            setTimeout(function () {
                resolve(true);
            }, C.GQL_TIMEOUT_MS);
        });
        const request = nativeFetch(C.GQL_URL, {
            method: 'POST',
            headers: {
                'Client-ID': C.CLIENT_ID,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                query: '{ user(login: "' + login + '") { stream { id type } } }'
            })
        }).then(function (res) {
            return res.json();
        }).then(function (json) {
            if (!json || !json.data || !json.data.user) {
                return true;
            }
            const live = !!json.data.user.stream;
            liveCache = { login: login, live: live, at: Date.now() };
            return live;
        }).catch(function () {
            return true;
        });
        return Promise.race([request, timeout]);
    }

    function savePlaybackPrefs() {
        const video = findVideo();
        const prefs = {
            channel: currentChannel(),
            muted: video ? !!video.muted : false,
            volume: video ? video.volume : 1,
            quality: null,
            at: Date.now()
        };
        try {
            prefs.quality = localStorage.getItem('video-quality') || localStorage.getItem('s-qs-ts');
        } catch (e) {}
        try {
            sessionStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
        } catch (e) {}
    }

    function restoreSavedPlayback() {
        let prefs = null;
        try {
            prefs = JSON.parse(sessionStorage.getItem(PREFS_KEY) || 'null');
        } catch (e) {
            prefs = null;
        }
        if (!prefs || !prefs.at || Date.now() - prefs.at > C.PLAYBACK_PREFS_TTL_MS) {
            return;
        }
        if (prefs.channel && prefs.channel !== currentChannel()) {
            return;
        }
        restoreVideoPrefs(prefs);
        if (prefs.quality) {
            try {
                if (!localStorage.getItem('video-quality')) {
                    localStorage.setItem('video-quality', prefs.quality);
                }
            } catch (e) {}
        }
    }

    function hardReloadTimes() {
        try {
            const raw = JSON.parse(sessionStorage.getItem(HARD_RELOAD_KEY) || '[]');
            return Array.isArray(raw) ? raw : [];
        } catch (e) {
            return [];
        }
    }

    function canHardReload() {
        const now = Date.now();
        const recent = hardReloadTimes().filter(function (t) {
            return now - t < C.HARD_RELOAD_WINDOW_MS;
        });
        return recent.length < C.HARD_RELOAD_MAX;
    }

    function noteHardReload() {
        const now = Date.now();
        const recent = hardReloadTimes().filter(function (t) {
            return now - t < C.HARD_RELOAD_WINDOW_MS;
        });
        recent.push(now);
        try {
            sessionStorage.setItem(HARD_RELOAD_KEY, JSON.stringify(recent));
        } catch (e) {}
    }

    function hardReloadPage() {
        if (!canHardReload()) {
            log('tope de recargas alcanzado; se espera antes de volver a recargar');
            debugEvent('guard', { guard: 'hard-reload-cap', action: 'wait' });
            recoverStep = 2;
            recoverStartedAt = Date.now();
            return;
        }
        noteHardReload();
        savePlaybackPrefs();
        recoveries += 1;
        reportStatus();
        log('recarga completa de la pestaña');
        debugEvent('action', { action: 'tab-reload', reason: lastStallReason });
        try {
            window.postMessage({ source: SOURCE_MAIN, type: 'reload-tab' }, '*');
        } catch (e) {}
        setTimeout(function () {
            location.reload();
        }, 1200);
    }

    let lastVideoTime = 0;
    let lastFreezeTime = 0;
    let frozenTicks = 0;
    let lastAdvanceAt = Date.now();
    let lastSample = null;
    let stallSince = 0;
    let waitingSince = 0;
    let lowReadySince = 0;
    let errorSince = 0;
    let offlineSince = 0;
    let userPaused = false;
    let hadPlayed = false;
    let pageOpenedAt = Date.now();
    let recoverStep = 0;
    let recoverStartedAt = 0;
    let recoverBusy = false;
    let boundVideo = null;
    let lastHref = location.href;
    let lastStallReason = '';
    let lastGuardLogAt = 0;

    function resetWatchdog() {
        recoverStep = 0;
        recoverStartedAt = 0;
        recoverBusy = false;
        waitingSince = 0;
        lowReadySince = 0;
        errorSince = 0;
        offlineSince = 0;
        frozenTicks = 0;
        stallSince = 0;
        lastStallReason = '';
    }

    function noteProgress(sample) {
        lastSample = sample;
        lastVideoTime = sample ? sample.t : lastVideoTime;
        lastAdvanceAt = Date.now();
        waitingSince = 0;
        lowReadySince = 0;
        stallSince = 0;
        if (recoverStep) {
            recoveries += 1;
            reportStatus();
            log('el directo volvió a avanzar');
            debugEvent('resume', { action: 'progress', reason: lastStallReason });
            resetWatchdog();
        }
    }

    function sampleProgressed(sample) {
        if (!sample || !lastSample) {
            return false;
        }
        if (sample.paused || sample.ended) {
            return false;
        }
        return sample.t > lastSample.t + 0.05 || sample.frames > lastSample.frames + 1;
    }

    function onVideoPause() {
        if (userPaused) {
            resetWatchdog();
        }
    }

    function onVideoPlay() {
        userPaused = false;
        hadPlayed = true;
    }

    function onVideoWaiting() {
        if (!waitingSince) {
            waitingSince = Date.now();
        }
    }

    function onVideoPlaying() {
        waitingSince = 0;
        hadPlayed = true;
        userPaused = false;
    }

    function onVideoError() {
        if (!errorSince) {
            errorSince = Date.now();
        }
    }

    function bindVideo(video) {
        if (!video) {
            boundVideo = null;
            return;
        }
        if (boundVideo === video) {
            return;
        }
        if (boundVideo) {
            boundVideo.removeEventListener('timeupdate', onBoundTimeUpdate);
            boundVideo.removeEventListener('waiting', onVideoWaiting);
            boundVideo.removeEventListener('stalled', onVideoWaiting);
            boundVideo.removeEventListener('playing', onVideoPlaying);
            boundVideo.removeEventListener('play', onVideoPlay);
            boundVideo.removeEventListener('pause', onVideoPause);
            boundVideo.removeEventListener('error', onVideoError);
        }
        boundVideo = video;
        lastSample = sampleVideo(video);
        lastVideoTime = video.currentTime || 0;
        lastAdvanceAt = Date.now();
        stallSince = 0;
        video.addEventListener('timeupdate', onBoundTimeUpdate);
        video.addEventListener('waiting', onVideoWaiting);
        video.addEventListener('stalled', onVideoWaiting);
        video.addEventListener('playing', onVideoPlaying);
        video.addEventListener('play', onVideoPlay);
        video.addEventListener('pause', onVideoPause);
        video.addEventListener('error', onVideoError);
        debugEvent('video', { action: 'rebind' });
        restoreSavedPlayback();
    }

    function onBoundTimeUpdate() {
        checkPlayback('timeupdate');
    }

    function clickLooksLikePause(target) {
        if (!target || !target.closest) {
            return false;
        }
        return !!(
            target.closest('[data-a-target="player-play-pause-button"]') ||
            target.closest('[data-a-target="player-overlay-click-handler"]')
        );
    }

    document.addEventListener('click', function (event) {
        if (!clickLooksLikePause(event.target)) {
            return;
        }
        setTimeout(function () {
            const video = findVideo();
            userPaused = !!(video && video.paused);
            if (userPaused) {
                debugEvent('guard', { guard: 'user-paused' });
                resetWatchdog();
            }
        }, 0);
    }, true);

    document.addEventListener('keydown', function (event) {
        if (event.code !== 'Space' && event.key !== 'k' && event.key !== 'K') {
            return;
        }
        const tag = event.target && event.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (event.target && event.target.isContentEditable)) {
            return;
        }
        setTimeout(function () {
            const video = findVideo();
            userPaused = !!(video && video.paused);
            if (userPaused) {
                debugEvent('guard', { guard: 'user-paused' });
                resetWatchdog();
            }
        }, 0);
    }, true);

    function supposedToPlay(video) {
        if (userPaused) {
            return false;
        }
        if (!video) {
            return hadPlayed || hasOfflineScreen() || hasPlayerError();
        }
        if (video.ended) {
            return true;
        }
        if (video.paused && !hadPlayed && Date.now() - pageOpenedAt < C.PAGE_SETTLE_MS) {
            return false;
        }
        return true;
    }

    function stallReason(video, sample) {
        const now = Date.now();
        if (hasPlayerError()) {
            if (!errorSince) {
                errorSince = now;
            }
            if (now - errorSince >= C.ERROR_GRACE_MS) {
                return 'error';
            }
        } else {
            errorSince = 0;
        }
        if (hasOfflineScreen()) {
            if (!offlineSince) {
                offlineSince = now;
            }
            if (now - offlineSince >= C.OFFLINE_GRACE_MS) {
                return 'offline';
            }
        } else {
            offlineSince = 0;
        }
        if (!video || !sample) {
            if (hadPlayed && now - lastAdvanceAt >= C.STALL_MS) {
                return 'missing-video';
            }
            return null;
        }
        if (sample.readyState <= 2 && !sample.paused) {
            if (!lowReadySince) {
                lowReadySince = now;
            }
            if (now - lowReadySince >= C.WAITING_MS) {
                return 'readyState';
            }
        } else {
            lowReadySince = 0;
        }
        if (waitingSince && now - waitingSince >= C.WAITING_MS) {
            return 'waiting';
        }
        if (sample.paused && hadPlayed && !userPaused && now - lastAdvanceAt >= C.STALL_MS) {
            return 'paused';
        }
        if (!sample.paused && now - lastAdvanceAt >= C.STALL_MS) {
            return 'stall';
        }
        return null;
    }

    function adSwapInProgress() {
        if (!adSwapAt) {
            return false;
        }
        return Date.now() - adSwapAt < C.AD_SWAP_GRACE_MS;
    }

    function logGuard(guard) {
        const now = Date.now();
        if (now - lastGuardLogAt < 4000) {
            return;
        }
        lastGuardLogAt = now;
        debugEvent('guard', { guard: guard, reason: lastStallReason });
    }

    function beginSoftRecover(reason) {
        recoverBusy = true;
        recoverStep = 1;
        recoverStartedAt = stallSince || Date.now();
        lastStallReason = reason;
        log('directo parado (' + reason + '); se intenta un arreglo suave');
        debugEvent('stall', { reason: reason, action: 'soft' });
        if (blockingAd) {
            adRecoveryFails += 1;
            if (adRecoveryFails >= C.AD_RECOVERY_FAIL_LIMIT) {
                postToWorkers({ key: 'TSA_PassThrough', value: { channel: currentChannel() } });
                setPassThroughAd(true);
                debugEvent('ad', { action: 'pass-through tras recuperaciones fallidas' });
            }
        }
        recoverPlayer('stall-soft');
        recoverBusy = false;
    }

    function playbackResumed(video) {
        const sample = sampleVideo(video);
        return !!(sample && sampleProgressed(sample));
    }

    function continueRecover() {
        const video = findVideo();
        bindVideo(video);
        const sample = sampleVideo(video);
        if (sample && sampleProgressed(sample)) {
            noteProgress(sample);
            return;
        }
        const elapsed = Date.now() - (stallSince || recoverStartedAt || Date.now());
        if (recoverStep < 2 && elapsed >= C.PLAYER_RELOAD_AT_MS) {
            recoverStep = 2;
            recoverStartedAt = Date.now();
            log('sigue parado; se recarga el reproductor');
            debugEvent('action', { action: 'player-reload', reason: lastStallReason });
            recoverPlayer('stall-player');
            return;
        }
        if (recoverStep < 3 && elapsed >= C.TAB_RELOAD_AT_MS) {
            recoverStep = 3;
            recoverStartedAt = Date.now();
            hardReloadPage();
        }
    }

    function checkPlayback(source) {
        if (location.href !== lastHref) {
            lastHref = location.href;
            pageOpenedAt = Date.now();
            hadPlayed = false;
            userPaused = false;
            lastAdvanceAt = Date.now();
            lastSample = null;
            blockingAd = false;
            adSwapAt = 0;
            adRecoveryFails = 0;
            setPassThroughAd(false);
            resetWatchdog();
        }
        const login = currentChannel();
        const video = findVideo();
        bindVideo(video);
        if (video && !video.paused && !video.ended) {
            userPaused = false;
        }
        const sample = sampleVideo(video);
        if (sample && !sample.paused && !sample.ended) {
            hadPlayed = true;
        }
        const progressed = sampleProgressed(sample);
        if (progressed) {
            noteProgress(sample);
        } else if (sample && !lastSample) {
            lastSample = sample;
        }
        if (!progressed && hadPlayed && !userPaused && !stallSince) {
            stallSince = Date.now();
        }

        if (enabled) {
            if (!video || video.paused || video.ended) {
                frozenTicks = 0;
            } else if (Math.abs(video.currentTime - lastFreezeTime) < 0.05) {
                frozenTicks++;
            } else {
                frozenTicks = 0;
            }
            if (video) {
                lastFreezeTime = video.currentTime;
            }
            if (blockingAd && frozenTicks >= C.FREEZE_TICKS_RELOAD && Date.now() - adSwapAt < C.GUARD_MAX_MS) {
                recoverPlayer(frozenTicks >= C.FREEZE_TICKS_STALL ? 'backup-stall' : 'freeze');
                frozenTicks = 0;
            }
            const overlay = document.querySelector('[data-test-selector="sda-wrapper"]');
            if (overlay && blockingAd) {
                overlay.style.display = 'none';
            }
        }

        if (!autoReload || !login || recoverBusy) {
            return;
        }
        if (userPaused) {
            return;
        }
        if (recoverStep) {
            continueRecover();
            return;
        }
        if (!supposedToPlay(video)) {
            return;
        }
        if (adSwapInProgress()) {
            logGuard('ad-swap');
            return;
        }
        if (!hadPlayed && Date.now() - pageOpenedAt < C.PAGE_SETTLE_MS && !hasOfflineScreen() && !hasPlayerError()) {
            return;
        }
        const reason = stallReason(video, sample);
        if (!reason) {
            return;
        }
        lastStallReason = reason;
        recoverBusy = true;
        channelIsLive(login).then(function (live) {
            recoverBusy = false;
            if (!autoReload || userPaused || recoverStep) {
                return;
            }
            if (!live) {
                logGuard('offline');
                return;
            }
            if (playbackResumed(findVideo())) {
                return;
            }
            beginSoftRecover(reason + (source ? '/' + source : ''));
        }).catch(function () {
            recoverBusy = false;
            beginSoftRecover(reason + (source ? '/' + source : ''));
        });
    }

    function startWatchdogWorker() {
        try {
            const src = 'setInterval(function(){ postMessage(1); }, ' + C.WATCHDOG_TICK_MS + ');';
            const url = nativeCreateObjectURL(new NativeBlob([src], { type: 'text/javascript' }));
            const worker = new NativeWorker(url);
            worker.onmessage = function () {
                checkPlayback('tick');
            };
        } catch (e) {
            setInterval(function () {
                checkPlayback('interval');
            }, C.WATCHDOG_TICK_MS);
        }
    }

    function watchVideoTree() {
        if (!document.documentElement || typeof MutationObserver === 'undefined') {
            return;
        }
        const observer = new MutationObserver(function () {
            const video = findVideo();
            if (video !== boundVideo) {
                bindVideo(video);
                checkPlayback('mutation');
            }
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    startWatchdogWorker();
    watchVideoTree();
    setInterval(function () {
        checkPlayback('interval');
    }, C.WATCHDOG_TICK_MS);
    restoreSavedPlayback();

    log('content-main inyectado (document_start), bloqueo ' + (enabled ? 'activo' : 'pausado'));
    reportStatus();
})();
