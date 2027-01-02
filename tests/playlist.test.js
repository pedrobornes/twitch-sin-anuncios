'use strict';

const assert = require('assert');
const playlist = require('../twitch-sin-anuncios/lib/playlist.js');

const CLEAN_MEDIA = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:10',
    '#EXT-X-TWITCH-LIVE-SEQUENCE:10',
    '#EXT-X-PROGRAM-DATE-TIME:2026-12-19T12:00:00.000Z',
    '#EXTINF:2.000,live',
    'https://video.example/live10.ts',
    '#EXT-X-PROGRAM-DATE-TIME:2026-12-19T12:00:02.000Z',
    '#EXTINF:2.000,live',
    'https://video.example/live11.ts',
    '#EXT-X-PROGRAM-DATE-TIME:2026-12-19T12:00:04.000Z',
    '#EXTINF:2.000,live',
    'https://video.example/live12.ts',
    '#EXT-X-PROGRAM-DATE-TIME:2026-12-19T12:00:06.000Z',
    '#EXTINF:2.000,live',
    'https://video.example/live13.ts'
].join('\n');

const AD_MEDIA = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:20',
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-19T12:01:00.000Z",DURATION=30.0,X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL",X-TV-TWITCH-AD-POD-LENGTH="1"',
    '#EXT-X-PROGRAM-DATE-TIME:2026-12-19T12:01:00.000Z',
    '#EXTINF:2.000,Amazon|123',
    'https://video.example/adsquared/ad0.ts',
    '#EXTINF:2.000,Amazon|123',
    'https://video.example/ad1.ts'
].join('\n');

const LEFTOVER_MARKERS = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:40',
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-19T12:01:00.000Z",DURATION=30.0',
    '#EXT-X-DATERANGE:ID="source-1",CLASS="twitch-stream-source",START-DATE="2026-12-19T12:01:30.000Z",X-TV-TWITCH-STREAM-SOURCE="live"',
    '#EXTINF:1.000,Amazon|123',
    'https://video.example/ad-end.ts',
    '#EXT-X-PROGRAM-DATE-TIME:2026-12-19T12:01:30.000Z',
    '#EXTINF:2.000,live',
    'https://video.example/live40.ts',
    '#EXTINF:2.000,live',
    'https://video.example/live41.ts',
    '#EXTINF:2.000,live',
    'https://video.example/live42.ts',
    '#EXTINF:2.000,live',
    'https://video.example/live43.ts'
].join('\n');

const MASTER = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
    'https://video.example/chunked/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=60.000,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="720p60"',
    'https://video.example/720p60/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,FRAME-RATE=30.000,CODECS="avc1.4D401E,mp4a.40.2",VIDEO="360p"',
    'https://video.example/360p/index.m3u8'
].join('\n');

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log('ok  ' + name);
}

test('detecta los marcadores SSAI vigentes en diciembre de 2026', function () {
    assert.strictEqual(playlist.hasAdTags(CLEAN_MEDIA), false);
    assert.strictEqual(playlist.hasAdTags(AD_MEDIA), true);
    assert.deepStrictEqual(playlist.getMatchedAdSignifiers(AD_MEDIA), ['stitched-ad', 'twitch-stitched']);
    assert.strictEqual(playlist.hasAdTags('#EXT-X-CUE-OUT:30'), true);
    assert.strictEqual(playlist.hasAdTags('#EXT-X-DATERANGE:CLASS="twitch-maf-ad"'), true);
    assert.strictEqual(playlist.hasAdTags('#EXT-X-DATERANGE:CLASS="twitch-trigger"'), false);
    assert.strictEqual(playlist.hasAdTags('#EXT-X-DATERANGE:CLASS="twitch-session"'), false);
});

test('el marcador live cierra el corte cuando hay segmentos live detrás', function () {
    const over = playlist.getLiveMarkerAdOver(LEFTOVER_MARKERS, 4);
    assert.strictEqual(over.over, true);
    assert.strictEqual(over.trailingLive, 4);
    assert.strictEqual(playlist.playlistHasActiveAds(LEFTOVER_MARKERS, 4), false);
    assert.strictEqual(playlist.playlistHasActiveAds(AD_MEDIA, 4), true);
    assert.strictEqual(playlist.backupPlaylistHasAds(AD_MEDIA), true);
});

test('parsea el master y elige la variante por resolución', function () {
    const parsed = playlist.parseMasterPlaylist(MASTER);
    assert.strictEqual(parsed.resolutionList.length, 3);
    assert.strictEqual(parsed.urls['https://video.example/chunked/index.m3u8'].Resolution, '1920x1080');
    const url = playlist.getStreamUrlForResolution(MASTER, parsed.resolutionList[0], false);
    assert.strictEqual(url, 'https://video.example/chunked/index.m3u8');
    const closest = playlist.getStreamUrlForResolution(MASTER, { Resolution: '1600x900', FrameRate: 60, Codecs: 'avc1.64002A' }, false);
    assert.strictEqual(closest, 'https://video.example/720p60/index.m3u8');
});

test('parsea candidatos de copia con plataforma site-PS4 y autoplay', function () {
    assert.deepStrictEqual(playlist.parseBackupCandidate('site-PS4'), {
        playerType: 'site',
        platform: 'ps4',
        hasPlatformSuffix: true
    });
    assert.deepStrictEqual(playlist.parseBackupCandidate('autoplay'), {
        playerType: 'autoplay',
        platform: 'android',
        hasPlatformSuffix: false
    });
    assert.deepStrictEqual(playlist.parseBackupCandidate('picture-by-picture-android'), {
        playerType: 'picture-by-picture',
        platform: 'android',
        hasPlatformSuffix: true
    });
    const body = playlist.buildPlaybackAccessTokenBody('examplechannel', 'site-PS4');
    assert.strictEqual(body.operationName, 'PlaybackAccessToken');
    assert.strictEqual(body.variables.playerType, 'site');
    assert.strictEqual(body.variables.platform, 'ps4');
    assert.strictEqual(body.variables.login, 'examplechannel');
    assert.strictEqual(body.extensions.persistedQuery.sha256Hash, playlist.PLAYBACK_ACCESS_TOKEN_HASH);
    assert.strictEqual(playlist.CLIENT_ID, playlist.config.CLIENT_ID);
    assert.strictEqual(playlist.PLAYBACK_ACCESS_TOKEN_HASH, playlist.config.PLAYBACK_ACCESS_TOKEN_HASH);
});

test('el orden de copias prueba site-PS4, popout y mobile_web', function () {
    const preroll = playlist.buildBackupTypeOrder({ isPreroll: true, coldStart: true });
    assert.strictEqual(preroll[0], 'site-PS4');
    assert.ok(preroll.includes('autoplay'));
    assert.ok(preroll.includes('embed'));
    assert.ok(preroll.includes('popout'));
    assert.ok(preroll.includes('picture-by-picture'));
    assert.ok(preroll.includes('thunderdome'));
    const midroll = playlist.buildBackupTypeOrder({ isPreroll: false, coldStart: false });
    assert.strictEqual(midroll[0], 'site-PS4');
    assert.ok(midroll.includes('popout'));
    assert.ok(midroll.includes('mobile_web'));
    assert.ok(midroll.includes('autoplay'));
    assert.ok(playlist.getAdBreakRemainingSec(AD_MEDIA) >= 0);
});

test('renumera la copia para alinearla con la emisión nativa', function () {
    const native = CLEAN_MEDIA;
    const backup = CLEAN_MEDIA.replace('#EXT-X-MEDIA-SEQUENCE:10', '#EXT-X-MEDIA-SEQUENCE:30')
        .replace('#EXT-X-TWITCH-LIVE-SEQUENCE:10', '#EXT-X-TWITCH-LIVE-SEQUENCE:30');
    const alignment = playlist.getBackupSequenceOffset(native, backup, false);
    assert.strictEqual(alignment.offset, -20);
    const shifted = playlist.shiftMediaSequence(backup, alignment.offset);
    assert.ok(shifted.includes('#EXT-X-MEDIA-SEQUENCE:10'));
    assert.ok(shifted.includes('#EXT-X-TWITCH-LIVE-SEQUENCE:10'));
});

test('elimina segmentos de anuncio y conserva los segmentos live', function () {
    const mixed = [
        '#EXTM3U',
        '#EXT-X-MEDIA-SEQUENCE:1',
        '#EXTINF:2.000,live',
        'https://video.example/live1.ts',
        '#EXTINF:2.000,Amazon|9',
        'https://video.example/adsquared/ad.ts',
        '#EXTINF:2.000,live',
        'https://video.example/live2.ts'
    ].join('\n');
    const cache = new Map();
    const stripped = playlist.stripAdSegments(mixed, cache);
    assert.strictEqual(stripped.stripped, 1);
    assert.ok(stripped.text.includes('live1.ts'));
    assert.ok(stripped.text.includes('live2.ts'));
    assert.ok(!stripped.text.includes('adsquared'));
    assert.ok(cache.has('https://video.example/adsquared/ad.ts'));
});

test('reconoce usher y listas de replay', function () {
    assert.strictEqual(
        playlist.channelNameFromUsherUrl('https://usher.ttvnw.net/api/channel/hls/examplechannel.m3u8?sig=1'),
        'examplechannel'
    );
    assert.strictEqual(playlist.isReplayPlaylist('https://video.example/v1/vod/123/index.m3u8', CLEAN_MEDIA), true);
    assert.strictEqual(playlist.isMediaPlaylist(CLEAN_MEDIA), true);
    assert.strictEqual(playlist.isMasterPlaylist(MASTER), true);
    assert.strictEqual(playlist.isMidrollPlaylist(AD_MEDIA), true);
    assert.strictEqual(playlist.isMidrollPlaylist(CLEAN_MEDIA), false);
});

console.log('\n' + passed + ' pruebas superadas');
