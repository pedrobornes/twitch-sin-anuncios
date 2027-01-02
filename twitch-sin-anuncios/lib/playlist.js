(function (root) {
    'use strict';

    function loadConfig() {
        if (root.TSAConfig) {
            return root.TSAConfig;
        }
        if (typeof require === 'function') {
            return require('./config.js');
        }
        return null;
    }

    function createPlaylistApi(config) {
        const C = config || loadConfig();
        if (!C) {
            throw new Error('TSAConfig no está disponible');
        }
        const AD_SIGNIFIERS = C.AD_SIGNIFIERS;
        const KNOWN_NON_AD_SIGNIFIERS = C.KNOWN_NON_AD_SIGNIFIERS;
        const AD_SEGMENT_URL_PATTERNS = C.AD_SEGMENT_URL_PATTERNS;
        const CLIENT_ID = C.CLIENT_ID;
        const PLAYBACK_ACCESS_TOKEN_HASH = C.PLAYBACK_ACCESS_TOKEN_HASH;
        const BACKUP_PLAYER_TYPES = C.BACKUP_PLAYER_TYPES;

        function hasAdTags(textStr) {
            if (typeof textStr !== 'string' || !textStr) {
                return false;
            }
            return AD_SIGNIFIERS.some((s) => s && textStr.includes(s));
        }

        function getMatchedAdSignifiers(textStr) {
            if (typeof textStr !== 'string') {
                return [];
            }
            return AD_SIGNIFIERS.filter((s) => textStr.includes(s));
        }

        function parseAttributes(str) {
            if (!str) {
                return {};
            }
            if (str.charCodeAt(0) === 35) {
                const idx = str.indexOf(':');
                if (idx !== -1) {
                    str = str.slice(idx + 1);
                }
            }
            const out = {};
            const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
            let match;
            while ((match = re.exec(str)) !== null) {
                const key = match[1];
                const raw = match[2];
                const unquoted = match[3] !== undefined ? match[3] : raw;
                const num = Number(unquoted);
                out[key] = unquoted !== '' && !Number.isNaN(num) && match[3] === undefined ? num : unquoted;
            }
            return out;
        }

        function videoCodecFamily(codecs) {
            if (!codecs) {
                return 'unknown';
            }
            const parts = String(codecs).toLowerCase().split(',');
            for (let i = 0; i < parts.length; i++) {
                const c = parts[i].trim();
                if (c.startsWith('avc')) {
                    return 'avc';
                }
                if (c.startsWith('hev') || c.startsWith('hvc')) {
                    return 'hevc';
                }
                if (c.startsWith('av0')) {
                    return 'av1';
                }
            }
            return 'unknown';
        }

        function getLiveResumeMs(textStr) {
            if (typeof textStr !== 'string') {
                return 0;
            }
            let lastAdStartMs = 0;
            const liveStarts = [];
            for (const line of textStr.split('\n')) {
                if (!line.startsWith('#EXT-X-DATERANGE')) {
                    continue;
                }
                const sm = line.match(/START-DATE="([^"]+)"/);
                const startMs = sm ? Date.parse(sm[1]) : NaN;
                if (!Number.isFinite(startMs)) {
                    continue;
                }
                if (line.indexOf(C.STREAM_SOURCE_CLASS) !== -1) {
                    if (line.indexOf(C.LIVE_STREAM_SOURCE) !== -1) {
                        liveStarts.push(startMs);
                    }
                } else if (line.indexOf(C.STITCHED_AD_CLASS) !== -1 && /[,:]DURATION=[0-9.]+/.test(line)) {
                    lastAdStartMs = Math.max(lastAdStartMs, startMs);
                }
            }
            let liveResumeMs = 0;
            for (const ls of liveStarts) {
                if (lastAdStartMs > 0 && ls > lastAdStartMs && (liveResumeMs === 0 || ls < liveResumeMs)) {
                    liveResumeMs = ls;
                }
            }
            return liveResumeMs;
        }

        function getLiveMarkerAdOver(textStr, minTrailingLive) {
            const liveResumeMs = getLiveResumeMs(textStr);
            let trailingLive = 0;
            if (liveResumeMs > 0) {
                const lines = textStr.split('\n');
                for (let i = lines.length - 1; i >= 0; i--) {
                    if (!lines[i].startsWith('#EXTINF')) {
                        continue;
                    }
                    if (!lines[i].includes(C.LIVE_SEGMENT_TITLE)) {
                        break;
                    }
                    trailingLive++;
                }
            }
            return {
                over: liveResumeMs > 0 && trailingLive >= minTrailingLive,
                trailingLive: trailingLive
            };
        }

        function playlistHasActiveAds(textStr, minTrailingLive) {
            if (!hasAdTags(textStr)) {
                return false;
            }
            const minLive = typeof minTrailingLive === 'number' ? minTrailingLive : C.MAIN_END_TRAILING_LIVE;
            return !getLiveMarkerAdOver(textStr, minLive).over;
        }

        function backupPlaylistHasAds(textStr) {
            return playlistHasActiveAds(textStr, C.BACKUP_END_TRAILING_LIVE);
        }

        function getHeldAdSegmentUrls(textStr) {
            const lines = String(textStr || '').split('\n');
            const urls = [];
            for (let i = 0; i < lines.length - 1; i++) {
                if (lines[i].startsWith('#EXTINF') && !lines[i].includes(C.LIVE_SEGMENT_TITLE)) {
                    urls.push(lines[i + 1].trim());
                }
            }
            return urls;
        }

        function isAdSegmentUrl(url) {
            if (!url) {
                return false;
            }
            return AD_SEGMENT_URL_PATTERNS.some((p) => url.includes(p));
        }

        function parseBackupCandidate(candidate) {
            const raw = String(candidate || '');
            let playerType = raw;
            let platform = raw === C.BACKUP_LOW_QUALITY_TYPE ? C.AUTOPLAY_PLATFORM : C.DEFAULT_PLATFORM;
            const dash = raw.lastIndexOf('-');
            if (dash > 0) {
                const suffix = raw.slice(dash + 1).toLowerCase();
                if (C.BACKUP_PLATFORM_SUFFIXES.indexOf(suffix) !== -1) {
                    platform = suffix;
                    playerType = raw.slice(0, dash);
                }
            }
            return {
                playerType: playerType,
                platform: platform,
                hasPlatformSuffix: playerType !== raw
            };
        }

        function buildPlaybackAccessTokenBody(channelName, candidate) {
            const parsed = parseBackupCandidate(candidate);
            return {
                operationName: 'PlaybackAccessToken',
                variables: {
                    isLive: true,
                    login: channelName,
                    isVod: false,
                    vodID: '',
                    playerType: parsed.playerType,
                    platform: parsed.platform
                },
                extensions: {
                    persistedQuery: {
                        version: 1,
                        sha256Hash: PLAYBACK_ACCESS_TOKEN_HASH
                    }
                }
            };
        }

        function buildBackupTypeOrder(options) {
            const opts = options || {};
            const isPreroll = !!opts.isPreroll;
            const coldStart = !!opts.coldStart;
            const pinned = opts.pinned || null;
            const types = [];
            if (opts.sitePs4 !== false) {
                types.push(C.BACKUP_PREROLL_TYPE);
            }
            types.push('popout');
            types.push('mobile_web');
            if (opts.lowQualityFirst !== false) {
                types.push(C.BACKUP_LOW_QUALITY_TYPE);
            }
            types.push.apply(types, BACKUP_PLAYER_TYPES);
            if ((isPreroll || coldStart) && opts.lowQualityFirst === false) {
                types.push(C.BACKUP_LOW_QUALITY_TYPE);
            }
            if ((isPreroll || coldStart) && opts.androidBackups !== false) {
                const autoplayAt = types.indexOf(C.BACKUP_LOW_QUALITY_TYPE);
                const insertAt = autoplayAt >= 0 ? autoplayAt + 1 : types.length;
                types.splice(insertAt, 0, C.BACKUP_ANDROID_TYPE);
            }
            if ((isPreroll || coldStart) && opts.pictureByPicture !== false) {
                types.push(C.BACKUP_PIP_TYPE);
                if (opts.androidBackups !== false) {
                    types.push(C.BACKUP_PIP_ANDROID_TYPE);
                }
            } else if (!isPreroll && !coldStart && opts.pictureByPicture !== false && opts.androidBackups !== false) {
                types.push(C.BACKUP_PIP_ANDROID_TYPE);
            }
            if (pinned) {
                const idx = types.indexOf(pinned);
                if (idx > 0) {
                    types.splice(idx, 1);
                    types.unshift(pinned);
                }
            }
            return types.filter(function (type, idx) {
                return types.indexOf(type) === idx;
            });
        }

        function getAdBreakRemainingSec(textStr) {
            if (typeof textStr !== 'string') {
                return 0;
            }
            let remain = 0;
            const now = Date.now();
            for (const line of textStr.split('\n')) {
                if (line.indexOf(C.STITCHED_AD_CLASS) === -1 && line.indexOf('twitch-maf-ad') === -1) {
                    continue;
                }
                const sm = line.match(/START-DATE="([^"]+)"/);
                const dm = line.match(/DURATION=([0-9.]+)/);
                const startMs = sm ? Date.parse(sm[1]) : NaN;
                const dur = dm ? Number(dm[1]) : 0;
                if (!Number.isFinite(startMs) || !dur) {
                    continue;
                }
                remain = Math.max(remain, Math.ceil((startMs + dur * 1000 - now) / 1000));
            }
            return remain > 0 ? remain : 0;
        }

        function getStreamUrlForResolution(encodingsM3u8, resolutionInfo, sameCodecOnly) {
            if (!encodingsM3u8 || !resolutionInfo) {
                return null;
            }
            const targetFamily = sameCodecOnly ? videoCodecFamily(resolutionInfo.Codecs) : 'unknown';
            let videoNameUrl = null;
            const encodingsLines = encodingsM3u8.split(/\r?\n/);
            const targetParts = String(resolutionInfo.Resolution || '0x0').split('x').map(Number);
            const targetWidth = targetParts[0] || 0;
            const targetHeight = targetParts[1] || 0;
            let matchedResolutionUrl = null;
            let matchedFrameRate = false;
            let closestResolutionUrl = null;
            let closestResolutionDifference = Infinity;
            for (let i = 0; i < encodingsLines.length - 1; i++) {
                const nextLine = encodingsLines[i + 1] ? encodingsLines[i + 1].trim() : '';
                if (encodingsLines[i].startsWith('#EXT-X-STREAM-INF') && nextLine && !nextLine.startsWith('#') && (nextLine.includes('.m3u8') || nextLine.includes('://'))) {
                    const attributes = parseAttributes(encodingsLines[i]);
                    const resolution = attributes.RESOLUTION;
                    const frameRate = attributes['FRAME-RATE'];
                    if (resolution && targetFamily !== 'unknown') {
                        const family = videoCodecFamily(attributes.CODECS);
                        if (family !== 'unknown' && family !== targetFamily) {
                            continue;
                        }
                    }
                    if (resolution && sameCodecOnly && !videoNameUrl && resolutionInfo.Video && attributes.VIDEO === resolutionInfo.Video) {
                        videoNameUrl = encodingsLines[i + 1];
                    }
                    if (resolution) {
                        if (resolution == resolutionInfo.Resolution && (!matchedResolutionUrl || (!matchedFrameRate && frameRate == resolutionInfo.FrameRate))) {
                            matchedResolutionUrl = encodingsLines[i + 1];
                            matchedFrameRate = frameRate == resolutionInfo.FrameRate;
                            if (matchedFrameRate) {
                                return matchedResolutionUrl;
                            }
                        }
                        const parts = String(resolution).split('x').map(Number);
                        const difference = Math.abs((parts[0] * parts[1]) - (targetWidth * targetHeight));
                        if (difference < closestResolutionDifference) {
                            closestResolutionUrl = encodingsLines[i + 1];
                            closestResolutionDifference = difference;
                        }
                    }
                }
            }
            if (matchedResolutionUrl) {
                return matchedResolutionUrl;
            }
            if (sameCodecOnly && videoNameUrl && !matchedResolutionUrl) {
                return videoNameUrl;
            }
            if (sameCodecOnly && !closestResolutionUrl) {
                return getStreamUrlForResolution(encodingsM3u8, resolutionInfo, false);
            }
            return closestResolutionUrl;
        }

        function parseMasterPlaylist(encodingsM3u8) {
            const urls = {};
            const resolutionList = [];
            const lines = String(encodingsM3u8 || '').split(/\r?\n/);
            for (let i = 0; i < lines.length - 1; i++) {
                if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1] && (lines[i + 1].includes('.m3u8') || lines[i + 1].includes('://'))) {
                    const attributes = parseAttributes(lines[i]);
                    const resolution = attributes.RESOLUTION;
                    if (resolution) {
                        const resolutionInfo = {
                            Resolution: String(resolution),
                            FrameRate: attributes['FRAME-RATE'],
                            Codecs: attributes.CODECS || '',
                            Audio: attributes.AUDIO || '',
                            Video: attributes.VIDEO || '',
                            Subtitles: attributes.SUBTITLES || '',
                            Url: lines[i + 1].trim()
                        };
                        urls[resolutionInfo.Url] = resolutionInfo;
                        resolutionList.push(resolutionInfo);
                    }
                }
            }
            return { urls: urls, resolutionList: resolutionList };
        }

        function getBackupSequenceOffset(nativeM3u8, backupM3u8, nearest) {
            const seqInfo = (m3u8) => {
                const first = parseInt((m3u8.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1], 10);
                const count = (m3u8.match(/#EXTINF/g) || []).length;
                const pdts = m3u8.match(/#EXT-X-PROGRAM-DATE-TIME:[^\n]+/g);
                const segDur = Math.max(0, ...(m3u8.match(/#EXTINF:[\d.]+/g) || []).map((tag) => parseFloat(tag.substring(8)) || 0));
                return {
                    first: first,
                    last: first + count - 1,
                    newest: pdts ? Date.parse(pdts[pdts.length - 1].substring(25)) : NaN,
                    segDur: segDur > 0 ? segDur : 2
                };
            };
            const nativeInfo = seqInfo(nativeM3u8);
            const backupInfo = seqInfo(backupM3u8);
            if (isNaN(nativeInfo.last) || isNaN(backupInfo.last) || isNaN(nativeInfo.newest) || isNaN(backupInfo.newest)) {
                return { offset: 0, nativeInfo: nativeInfo, backupInfo: backupInfo };
            }
            const steps = (nativeInfo.newest - backupInfo.newest) / 1000 / backupInfo.segDur;
            const offset = (nativeInfo.last - backupInfo.last) - (nearest ? Math.round(steps) : Math.floor(steps));
            return { offset: offset, nativeInfo: nativeInfo, backupInfo: backupInfo };
        }

        function shiftMediaSequence(m3u8, offset) {
            if (!offset) {
                return m3u8;
            }
            const first = parseInt((m3u8.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1], 10);
            let drop = 0;
            if (!isNaN(first) && first + offset < 0) {
                const segCount = (m3u8.match(/#EXTINF/g) || []).length;
                drop = Math.min(-(first + offset), Math.max(segCount - 1, 0));
            }
            let droppedDiscontinuities = 0;
            if (drop > 0) {
                let remaining = drop;
                const kept = [];
                for (const line of m3u8.split('\n')) {
                    if (remaining > 0) {
                        const tag = line.trim();
                        if (tag.startsWith('#EXTINF') || tag.startsWith('#EXT-X-PROGRAM-DATE-TIME') || tag.startsWith('#EXT-X-BYTERANGE')) {
                            continue;
                        }
                        if (tag === '#EXT-X-DISCONTINUITY') {
                            droppedDiscontinuities++;
                            continue;
                        }
                        if (tag && !tag.startsWith('#')) {
                            remaining--;
                            continue;
                        }
                    }
                    kept.push(line);
                }
                m3u8 = kept.join('\n');
            }
            const renumber = (seq) => Math.max(parseInt(seq, 10) + offset + drop, 0);
            m3u8 = m3u8.replace(/#EXT-X-MEDIA-SEQUENCE:(\d+)/, (match, seq) => '#EXT-X-MEDIA-SEQUENCE:' + renumber(seq))
                .replace(/#EXT-X-TWITCH-LIVE-SEQUENCE:(\d+)/, (match, seq) => '#EXT-X-TWITCH-LIVE-SEQUENCE:' + renumber(seq));
            if (droppedDiscontinuities > 0) {
                if (/#EXT-X-DISCONTINUITY-SEQUENCE:\d+/.test(m3u8)) {
                    m3u8 = m3u8.replace(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/, (match, seq) => '#EXT-X-DISCONTINUITY-SEQUENCE:' + (parseInt(seq, 10) + droppedDiscontinuities));
                } else {
                    m3u8 = m3u8.replace(/(#EXT-X-MEDIA-SEQUENCE:\d+)/, '$1\n#EXT-X-DISCONTINUITY-SEQUENCE:' + droppedDiscontinuities);
                }
            }
            return m3u8;
        }

        function stripAdSegments(textStr, adUrlCache) {
            const cache = adUrlCache || null;
            const lines = String(textStr || '').split(/\r?\n/);
            const kept = [];
            let stripped = 0;
            let pendingTags = [];
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (line.startsWith('#EXTINF')) {
                    const url = (lines[i + 1] || '').trim();
                    const isLive = line.includes(C.LIVE_SEGMENT_TITLE);
                    const cached = cache && url && cache.has(url);
                    const adUrl = isAdSegmentUrl(url);
                    if ((!isLive && url && !url.startsWith('#')) || cached || adUrl) {
                        if (cache && url) {
                            cache.set(url, Date.now());
                        }
                        stripped++;
                        pendingTags = [];
                        i++;
                        continue;
                    }
                    kept.push.apply(kept, pendingTags);
                    pendingTags = [];
                    kept.push(line);
                    continue;
                }
                if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME') || line.startsWith('#EXT-X-BYTERANGE') || line === '#EXT-X-DISCONTINUITY') {
                    pendingTags.push(line);
                    continue;
                }
                if (pendingTags.length && line && !line.startsWith('#')) {
                    pendingTags = [];
                } else if (pendingTags.length) {
                    kept.push.apply(kept, pendingTags);
                    pendingTags = [];
                }
                if (line.startsWith('#EXT-X-DATERANGE') && hasAdTags(line)) {
                    continue;
                }
                kept.push(line);
            }
            if (pendingTags.length) {
                kept.push.apply(kept, pendingTags);
            }
            return { text: kept.join('\n'), stripped: stripped };
        }

        function playlistSegmentCount(textStr) {
            return (String(textStr || '').match(/#EXTINF/g) || []).length;
        }

        function playlistIsPlayable(textStr, minSegments) {
            const min = typeof minSegments === 'number' ? minSegments : (C.MIN_PLAYLIST_SEGMENTS || 2);
            return playlistSegmentCount(textStr) >= min;
        }

        function isMediaPlaylist(textStr) {
            return typeof textStr === 'string' && textStr.includes('#EXTINF');
        }

        function isMasterPlaylist(textStr) {
            return typeof textStr === 'string' && textStr.includes('#EXT-X-STREAM-INF');
        }

        function isReplayPlaylist(url, textStr) {
            if (url && (url.includes('/vod/') || url.includes('/v1/vod/'))) {
                return true;
            }
            return typeof textStr === 'string' && textStr.includes('#EXT-X-ENDLIST') && textStr.includes('#EXTINF');
        }

        function channelNameFromUsherUrl(url) {
            try {
                const parsed = new URL(url);
                if (parsed.hostname !== C.USHER_HOST) {
                    return null;
                }
                const match = parsed.pathname.match(/([^\/]+)(?=\.\w+$)/);
                return match ? match[1] : null;
            } catch (e) {
                return null;
            }
        }

        function randomId(length) {
            const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
            let out = '';
            for (let i = 0; i < length; i++) {
                out += chars.charAt(Math.floor(Math.random() * chars.length));
            }
            return out;
        }

        function randomPlaySessionId() {
            const hex = '0123456789abcdef';
            let out = '';
            for (let i = 0; i < 32; i++) {
                out += hex.charAt(Math.floor(Math.random() * hex.length));
            }
            return out;
        }

        function isMidrollPlaylist(textStr) {
            if (typeof textStr !== 'string') {
                return false;
            }
            for (let i = 0; i < C.MIDROLL_MARKERS.length; i++) {
                if (textStr.indexOf(C.MIDROLL_MARKERS[i]) !== -1) {
                    return true;
                }
            }
            return false;
        }

        return {
            config: C,
            AD_SIGNIFIERS: AD_SIGNIFIERS,
            KNOWN_NON_AD_SIGNIFIERS: KNOWN_NON_AD_SIGNIFIERS,
            AD_SEGMENT_URL_PATTERNS: AD_SEGMENT_URL_PATTERNS,
            CLIENT_ID: CLIENT_ID,
            PLAYBACK_ACCESS_TOKEN_HASH: PLAYBACK_ACCESS_TOKEN_HASH,
            BACKUP_PLAYER_TYPES: BACKUP_PLAYER_TYPES,
            hasAdTags: hasAdTags,
            getMatchedAdSignifiers: getMatchedAdSignifiers,
            parseAttributes: parseAttributes,
            videoCodecFamily: videoCodecFamily,
            getLiveResumeMs: getLiveResumeMs,
            getLiveMarkerAdOver: getLiveMarkerAdOver,
            playlistHasActiveAds: playlistHasActiveAds,
            backupPlaylistHasAds: backupPlaylistHasAds,
            getHeldAdSegmentUrls: getHeldAdSegmentUrls,
            isAdSegmentUrl: isAdSegmentUrl,
            parseBackupCandidate: parseBackupCandidate,
            buildPlaybackAccessTokenBody: buildPlaybackAccessTokenBody,
            buildBackupTypeOrder: buildBackupTypeOrder,
            getAdBreakRemainingSec: getAdBreakRemainingSec,
            getStreamUrlForResolution: getStreamUrlForResolution,
            parseMasterPlaylist: parseMasterPlaylist,
            getBackupSequenceOffset: getBackupSequenceOffset,
            shiftMediaSequence: shiftMediaSequence,
            stripAdSegments: stripAdSegments,
            playlistSegmentCount: playlistSegmentCount,
            playlistIsPlayable: playlistIsPlayable,
            isMediaPlaylist: isMediaPlaylist,
            isMasterPlaylist: isMasterPlaylist,
            isReplayPlaylist: isReplayPlaylist,
            isMidrollPlaylist: isMidrollPlaylist,
            channelNameFromUsherUrl: channelNameFromUsherUrl,
            randomId: randomId,
            randomPlaySessionId: randomPlaySessionId
        };
    }

    const api = createPlaylistApi(loadConfig());
    api.createPlaylistApi = createPlaylistApi;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    root.TSAPlaylist = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
