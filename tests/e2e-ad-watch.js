'use strict';

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.resolve(__dirname, '..', 'twitch-sin-anuncios');
const CHANNEL = process.env.TSA_CHANNEL || 'summit1g';
const MINUTES = Number(process.env.TSA_WATCH_MINUTES || 25);
const ARTIFACTS = process.env.TSA_ARTIFACT_DIR || path.join(__dirname, '..', 'dist', 'e2e-ad-watch');
const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function rid(n) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    for (let i = 0; i < n; i++) {
        out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
}

async function nativeHasAds(login) {
    const body = {
        operationName: 'PlaybackAccessToken',
        variables: { isLive: true, login: login, isVod: false, vodID: '', playerType: 'site', platform: 'web' },
        extensions: { persistedQuery: { version: 1, sha256Hash: HASH } }
    };
    const json = await (await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: { 'Client-ID': CLIENT_ID, 'X-Device-Id': rid(32), 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    })).json();
    const spat = json.data && json.data.streamPlaybackAccessToken;
    if (!spat) {
        return { ok: false };
    }
    const usher = new URL('https://usher.ttvnw.net/api/channel/hls/' + login + '.m3u8');
    usher.searchParams.set('sig', spat.signature);
    usher.searchParams.set('token', spat.value);
    usher.searchParams.set('allow_source', 'true');
    const master = await (await fetch(usher)).text();
    const lines = master.split(/\r?\n/);
    let mediaUrl = null;
    for (let i = 0; i < lines.length - 1; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
            mediaUrl = lines[i + 1].trim();
            break;
        }
    }
    const media = await (await fetch(mediaUrl)).text();
    const live = (media.match(/,live/g) || []).length;
    const segs = (media.match(/#EXTINF/g) || []).length;
    return {
        ok: true,
        ads: /stitched-ad|twitch-stitched|EXT-X-CUE-OUT|twitch-maf-ad/.test(media),
        live: live,
        segs: segs
    };
}

async function main() {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsa-watch-'));
    const context = await chromium.launchPersistentContext(userDataDir, {
        channel: 'chromium',
        headless: false,
        viewport: { width: 1400, height: 900 },
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
            '--disable-extensions-except=' + EXT,
            '--load-extension=' + EXT,
            '--no-first-run',
            '--autoplay-policy=no-user-gesture-required'
        ]
    });
    const page = context.pages()[0] || await context.newPage();
    await page.goto('https://www.twitch.tv/' + CHANNEL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    try { await page.click('button:has-text("Proceed")', { timeout: 4000 }); } catch (e) {}
    try { await page.click('button:has-text("Start Watching")', { timeout: 2000 }); } catch (e) {}
    await sleep(12000);

    const sw = context.serviceWorkers().find((w) => w.url().indexOf('background.js') !== -1);
    const extensionId = sw ? new URL(sw.url()).hostname : null;
    const samples = [];
    const started = Date.now();
    const until = started + MINUTES * 60 * 1000;
    let endedHits = 0;
    let stalledHits = 0;
    let adHits = 0;
    let blockingStuck = 0;

    while (Date.now() < until) {
        const pageState = await page.evaluate(async () => {
            const video = document.querySelector('[data-a-target="video-player"] video') || document.querySelector('video');
            const text = (document.querySelector('.channel-root') || document.body).innerText.slice(0, 1800);
            const t1 = video ? video.currentTime : 0;
            const f1 = video && video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
            await new Promise((r) => setTimeout(r, 1500));
            const f2 = video && video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
            return {
                paused: video ? video.paused : true,
                advanced: video ? (video.currentTime > t1 + 0.2 || f2 > f1 + 3) : false,
                endedScreen: /is offline|stream ended|está desconectado|channel is offline/i.test(text),
                href: location.href
            };
        }).catch((err) => ({ error: String(err) }));

        let stats = null;
        if (extensionId) {
            const popup = await context.newPage();
            await popup.goto('chrome-extension://' + extensionId + '/popup.html', { waitUntil: 'domcontentloaded' });
            stats = await popup.evaluate(async () => chrome.storage.local.get({ stats: {} }));
            await popup.close();
        }
        const playlist = await nativeHasAds(CHANNEL).catch((err) => ({ ok: false, error: String(err) }));
        if (playlist.ads) {
            adHits++;
        }
        if (pageState.endedScreen) {
            endedHits++;
        }
        if (!pageState.advanced) {
            stalledHits++;
        }
        if (stats && stats.stats && stats.stats.blockingAd && !playlist.ads) {
            blockingStuck++;
        }
        const sample = {
            t: new Date().toISOString(),
            pageState: pageState,
            stats: stats && stats.stats,
            playlist: playlist
        };
        samples.push(sample);
        fs.writeFileSync(path.join(ARTIFACTS, 'watch-report.json'), JSON.stringify({
            channel: CHANNEL,
            minutes: MINUTES,
            endedHits: endedHits,
            stalledHits: stalledHits,
            adHits: adHits,
            blockingStuck: blockingStuck,
            samples: samples
        }, null, 2));
        console.log(JSON.stringify({
            t: sample.t,
            advanced: pageState.advanced,
            ended: pageState.endedScreen,
            ads: playlist.ads,
            blockingAd: stats && stats.stats && stats.stats.blockingAd,
            blockedBreaks: stats && stats.stats && stats.stats.blockedBreaks
        }));
        await sleep(18000);
    }

    await page.screenshot({ path: path.join(ARTIFACTS, 'watch-end.png') });
    await context.close();
    if (endedHits > 0) {
        throw new Error('apareció la pantalla de directo terminado');
    }
    console.log('watch ok', { endedHits, stalledHits, adHits, blockingStuck, samples: samples.length });
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
