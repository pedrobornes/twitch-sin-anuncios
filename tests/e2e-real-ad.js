'use strict';

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.resolve(__dirname, '..', 'twitch-sin-anuncios');
const CHANNELS = (process.env.TSA_CHANNELS || 'summit1g,pestily,valkyrae,quin69,ironmouse').split(',');
const MINUTES = Number(process.env.TSA_WATCH_MINUTES || 20);
const ARTIFACTS = process.env.TSA_ARTIFACT_DIR || '/tmp/tsa-ad-hunt/e2e';

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsa-realad-'));
    const context = await chromium.launchPersistentContext(userDataDir, {
        channel: 'chromium',
        headless: false,
        viewport: { width: 1400, height: 900 },
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
            '--disable-extensions-except=' + EXT,
            '--load-extension=' + EXT,
            '--autoplay-policy=no-user-gesture-required',
            '--no-first-run'
        ]
    });
    const page = context.pages()[0] || await context.newPage();
    const logs = [];
    page.on('console', (msg) => {
        const text = msg.text();
        if (text.indexOf('[Twitch Sin Anuncios]') !== -1) {
            logs.push(text);
        }
    });

    const started = Date.now();
    const until = started + MINUTES * 60 * 1000;
    let channelIdx = 0;
    let sawAdBreak = false;
    let sawCleanBackup = false;
    let sawPassThrough = false;
    let sawEnded = false;
    let sawAdUi = false;

    async function openChannel(login) {
        await page.goto('https://www.twitch.tv/' + login, { waitUntil: 'domcontentloaded', timeout: 60000 });
        try { await page.click('button:has-text("Proceed")', { timeout: 3000 }); } catch (e) {}
        try { await page.click('button:has-text("Start Watching")', { timeout: 2000 }); } catch (e) {}
        await sleep(8000);
    }

    await openChannel(CHANNELS[0]);

    while (Date.now() < until) {
        const state = await page.evaluate(async () => {
            const video = document.querySelector('[data-a-target="video-player"] video') || document.querySelector('video');
            const text = (document.querySelector('.channel-root') || document.body).innerText.slice(0, 1600);
            const t1 = video ? video.currentTime : 0;
            const f1 = video && video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
            await new Promise((r) => setTimeout(r, 1200));
            const f2 = video && video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
            return {
                advanced: video ? (!video.paused && (video.currentTime > t1 + 0.2 || f2 > f1 + 3)) : false,
                ended: /is offline|stream ended|está desconectado/i.test(text),
                adUi: !!document.querySelector('[data-a-target="video-ad-label"], .video-player__ad-banner, [data-test-selector="ad-banner-default-text"]'),
                badge: !!(document.getElementById('tsa-ad-badge')),
                href: location.href
            };
        }).catch((err) => ({ error: String(err) }));

        const recent = logs.slice(-30).join('\n');
        if (/anuncio detectado/.test(recent)) {
            sawAdBreak = true;
        }
        if (/copia limpia|usando copia limpia/.test(recent)) {
            sawCleanBackup = true;
        }
        if (/pass-through/.test(recent)) {
            sawPassThrough = true;
        }
        if (state.ended) {
            sawEnded = true;
        }
        if (state.adUi) {
            sawAdUi = true;
        }

        const sample = {
            t: new Date().toISOString(),
            state: state,
            sawAdBreak: sawAdBreak,
            sawCleanBackup: sawCleanBackup,
            sawPassThrough: sawPassThrough,
            sawEnded: sawEnded,
            sawAdUi: sawAdUi
        };
        fs.writeFileSync(path.join(ARTIFACTS, 'real-ad-report.json'), JSON.stringify({ sample: sample, logs: logs.slice(-80) }, null, 2));
        console.log(JSON.stringify(sample));

        if (sawAdBreak && (sawCleanBackup || sawPassThrough)) {
            await page.screenshot({ path: path.join(ARTIFACTS, 'during-break.png') });
            if (sawCleanBackup && !sawAdUi && !sawEnded) {
                break;
            }
        }

        if (!state.advanced && Date.now() - started > 20000) {
            channelIdx = (channelIdx + 1) % CHANNELS.length;
            await openChannel(CHANNELS[channelIdx]);
        }
        await sleep(8000);
    }

    await page.screenshot({ path: path.join(ARTIFACTS, 'end.png') });
    fs.writeFileSync(path.join(ARTIFACTS, 'real-ad-final.json'), JSON.stringify({
        sawAdBreak: sawAdBreak,
        sawCleanBackup: sawCleanBackup,
        sawPassThrough: sawPassThrough,
        sawEnded: sawEnded,
        sawAdUi: sawAdUi,
        logs: logs
    }, null, 2));
    await context.close();
    console.log('done', { sawAdBreak, sawCleanBackup, sawPassThrough, sawEnded, sawAdUi });
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
