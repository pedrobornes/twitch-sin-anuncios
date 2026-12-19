(function () {
    'use strict';

    const LOG = '[Twitch Sin Anuncios]';
    const ENABLED_KEY = 'twitchSinAnuncios_enabled';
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

    function readEnabledFlag() {
        try {
            const raw = localStorage.getItem(ENABLED_KEY);
            if (raw === null || raw === undefined || raw === '') {
                return true;
            }
            return raw !== 'false' && raw !== '0';
        } catch (e) {
            return true;
        }
    }

    let enabled = readEnabledFlag();
    let blockedBreaks = 0;
    let blockingAd = false;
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

    function reportStatus(extra) {
        lastStatus = !enabled ? 'paused' : (blockingAd ? 'blocking' : 'active');
        const payload = Object.assign({
            enabled: enabled,
            status: lastStatus,
            blockingAd: blockingAd,
            blockedBreaks: blockedBreaks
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

    window.addEventListener('message', function (event) {
        if (event.source !== window || !event.data || event.data.source !== SOURCE_BRIDGE) {
            return;
        }
        if (event.data.type === 'config') {
            if (typeof event.data.enabled === 'boolean' && event.data.enabled !== enabled) {
                setEnabled(event.data.enabled);
            }
            if (typeof event.data.blockedBreaks === 'number' && event.data.blockedBreaks > blockedBreaks) {
                blockedBreaks = event.data.blockedBreaks;
            }
            reportStatus();
        } else if (event.data.type === 'reload-player') {
            recoverPlayer('manual');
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
                CountedThisBreak: false
            };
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
            if (!encodings) {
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
                }
            }
            let lastResort = null;
            const tryKind = async function () {
                for (let i = 0; i < types.length; i++) {
                    const type = types[i];
                    const failedAt = streamInfo.FailedBackupPlayerTypes.get(type);
                    if (failedAt && (Date.now() - failedAt) < C.FAILED_BACKUP_COOLDOWN_MS) {
                        continue;
                    }
                    try {
                        const result = await fetchBackupPlaylist(streamInfo, type, resolution, realFetch);
                        if (!result) {
                            continue;
                        }
                        if (!result.hasAds) {
                            return result;
                        }
                        lastResort = result;
                    } catch (err) {
                        streamInfo.FailedBackupPlayerTypes.set(type, Date.now());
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
            if (clean) {
                if (streamInfo.ActiveBackupPlayerType !== clean.type) {
                    const alignment = P.getBackupSequenceOffset(nativeM3u8, clean.text, false);
                    streamInfo.BackupSequenceOffset = alignment.offset;
                    console.log('[Twitch Sin Anuncios] copia limpia: ' + clean.type + (useSignedOut(streamInfo) ? ' (sin sesión)' : ' (con sesión)'));
                }
                streamInfo.ActiveBackupPlayerType = clean.type;
                if (clean.type !== C.BACKUP_LOW_QUALITY_TYPE && clean.type.indexOf(C.BACKUP_PIP_TYPE) !== 0) {
                    streamInfo.PinnedBackupPlayerType = clean.type;
                }
                return P.shiftMediaSequence(clean.text, streamInfo.BackupSequenceOffset);
            }
            return lastResort ? lastResort.text : null;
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
            if (!haveAds) {
                if (streamInfo.IsShowingAd) {
                    streamInfo.CleanPlaylistCount++;
                    if (streamInfo.CleanPlaylistCount >= C.CLEAN_PLAYLISTS_TO_END_BREAK) {
                        streamInfo.IsShowingAd = false;
                        streamInfo.ActiveBackupPlayerType = null;
                        streamInfo.BackupSequenceOffset = 0;
                        streamInfo.CleanPlaylistCount = 0;
                        streamInfo.CountedThisBreak = false;
                        if (streamInfo.LastServedBackupM3U8) {
                            const alignment = P.getBackupSequenceOffset(streamInfo.LastServedBackupM3U8, textStr, true);
                            streamInfo.ReturnSequenceOffset += alignment.offset;
                            streamInfo.LastServedBackupM3U8 = null;
                            textStr = P.shiftMediaSequence(textStr, alignment.offset);
                        }
                        postMessage({ key: 'TSA_AdState', value: { blocking: false, ended: true } });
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
                console.log('[Twitch Sin Anuncios] anuncio detectado (' + (streamInfo.IsMidroll ? 'midroll' : 'preroll') + ') en ' + streamInfo.ChannelName + ': ' + P.getMatchedAdSignifiers(textStr).join(', '));
                postMessage({ key: 'TSA_AdState', value: { blocking: true, started: true } });
            }

            const resolution = streamInfo.Urls[url];
            if (!resolution) {
                const stripped = P.stripAdSegments(textStr, adSegmentCache);
                return stripped.text;
            }

            const family = P.videoCodecFamily(resolution.Codecs);
            if ((family === 'hevc' || family === 'av1') && streamInfo.ModifiedM3U8) {
                postMessage({ key: 'TSA_ReloadPlayer', value: { kind: 'codec-swap' } });
            }

            let backupText = null;
            try {
                backupText = await findCleanBackup(streamInfo, resolution, realFetch, streamInfo.LastNativeM3U8 || textStr);
            } catch (err) {
                console.log('[Twitch Sin Anuncios] búsqueda de copia falló: ' + err.message);
            }
            if (backupText && !P.backupPlaylistHasAds(backupText)) {
                streamInfo.LastServedBackupM3U8 = backupText;
                if (!streamInfo.CountedThisBreak) {
                    streamInfo.CountedThisBreak = true;
                    postMessage({ key: 'TSA_AdBlocked', value: { channel: streamInfo.ChannelName } });
                }
                postMessage({ key: 'TSA_AdState', value: { blocking: true } });
                return backupText;
            }

            const stripped = P.stripAdSegments(textStr, adSegmentCache);
            if (stripped.stripped > 0) {
                if (!streamInfo.CountedThisBreak) {
                    streamInfo.CountedThisBreak = true;
                    postMessage({ key: 'TSA_AdBlocked', value: { channel: streamInfo.ChannelName, fallback: 'strip' } });
                }
                postMessage({ key: 'TSA_AdState', value: { blocking: true, stalled: !backupText } });
                if (!backupText) {
                    postMessage({ key: 'TSA_ReloadPlayer', value: { kind: 'backup-stall' } });
                }
                return stripped.text;
            }
            return backupText || textStr;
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
                blockingAd = !!value.blocking;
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
        if (now - lastRecoverAt < C.RECOVER_COOLDOWN_MS && kind !== 'manual') {
            return;
        }
        lastRecoverAt = now;
        const found = getPlayer();
        const video = document.querySelector('video');
        try {
            if (found && found.player && typeof found.player.play === 'function') {
                if (kind === 'post-ad' || kind === 'codec-swap' || kind === 'backup-stall' || kind === 'manual') {
                    if (found.state && typeof found.state.setSrc === 'function' && found.state.props) {
                        try {
                            found.state.setSrc({ isNewMediaPlayerInstance: kind !== 'post-ad', refreshAccessToken: true });
                            log('reproductor recargado (' + kind + ')');
                            return;
                        } catch (e) {}
                    }
                }
                found.player.pause();
                found.player.play();
                log('pause/play de recuperación (' + kind + ')');
                return;
            }
        } catch (e) {}
        if (video) {
            const paused = video.paused;
            video.pause();
            video.play().catch(function () {});
            if (paused) {
                video.pause();
            }
            log('recuperación sobre <video> (' + kind + ')');
        }
    }

    let lastVideoTime = 0;
    let frozenTicks = 0;
    function monitorPlayback() {
        if (!enabled) {
            return;
        }
        const video = document.querySelector('video');
        if (!video || video.paused || video.ended) {
            frozenTicks = 0;
            return;
        }
        if (Math.abs(video.currentTime - lastVideoTime) < 0.05) {
            frozenTicks++;
        } else {
            frozenTicks = 0;
        }
        lastVideoTime = video.currentTime;
        if (blockingAd && frozenTicks >= C.FREEZE_TICKS_RELOAD) {
            recoverPlayer(frozenTicks >= C.FREEZE_TICKS_STALL ? 'backup-stall' : 'freeze');
            frozenTicks = 0;
        }
        const overlay = document.querySelector('[data-test-selector="sda-wrapper"]');
        if (overlay && blockingAd) {
            overlay.style.display = 'none';
        }
    }

    setInterval(monitorPlayback, C.PLAYBACK_MONITOR_MS);

    log('content-main inyectado (document_start), bloqueo ' + (enabled ? 'activo' : 'pausado'));
    reportStatus();
})();
