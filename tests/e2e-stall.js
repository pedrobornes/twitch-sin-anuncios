'use strict';

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.resolve(__dirname, '..', 'twitch-sin-anuncios');
const CHANNEL = process.env.TSA_CHANNEL || 'chess';
const ARTIFACTS = process.env.TSA_ARTIFACT_DIR || path.join(__dirname, '..', 'dist', 'e2e-stall');

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function dismissGates(page) {
    const labels = ['Proceed', 'Start Watching', 'Accept', 'Aceptar', 'Empezar a ver', 'Yes, I am 18 or older'];
    for (let i = 0; i < labels.length; i++) {
        try {
            await page.click('button:has-text("' + labels[i] + '")', { timeout: 1500 });
        } catch (e) {}
    }
}

async function waitForPlayback(page, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const state = await page.evaluate(async () => {
            const videos = Array.from(document.querySelectorAll('video'));
            const video = videos.find((item) => item.readyState >= 2) || videos[0];
            if (!video) {
                return { ok: false };
            }
            const t1 = video.currentTime;
            const frames1 = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
            await new Promise((r) => setTimeout(r, 1200));
            const frames2 = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
            return {
                ok: !video.paused && (video.currentTime > t1 + 0.3 || frames2 > frames1 + 5),
                paused: video.paused,
                t1: t1,
                t2: video.currentTime,
                frames1: frames1,
                frames2: frames2,
                hidden: document.hidden
            };
        }).catch(() => ({ ok: false }));
        if (state.ok) {
            return state;
        }
        await dismissGates(page);
        await sleep(1000);
    }
    return null;
}

async function ourLogs(page, capturedLogs) {
    const fromPage = await page.evaluate(() => window.__tsaLogs || []).catch(() => []);
    const merged = [];
    (capturedLogs || []).concat(fromPage).forEach((line) => {
        merged.push(line);
    });
    return merged;
}

async function main() {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsa-stall-'));
    const context = await chromium.launchPersistentContext(userDataDir, {
        channel: 'chromium',
        headless: false,
        viewport: { width: 1400, height: 900 },
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
            '--disable-extensions-except=' + EXT,
            '--load-extension=' + EXT,
            '--no-first-run',
            '--no-default-browser-check',
            '--autoplay-policy=no-user-gesture-required'
        ]
    });

    const report = {
        channel: CHANNEL,
        playback: null,
        unexpectedPause: null,
        hiddenPause: null,
        userPause: null,
        frozenTime: null,
        popup: null,
        logs: []
    };

    const page = context.pages()[0] || await context.newPage();
    const capturedLogs = [];
    page.on('console', (msg) => {
        const text = msg.text();
        if (text.indexOf('[Twitch Sin Anuncios]') !== -1) {
            capturedLogs.push(text);
        }
    });
    await page.addInitScript(() => {
        window.__tsaLogs = [];
        const orig = console.log;
        console.log = function () {
            try {
                const text = Array.prototype.slice.call(arguments).join(' ');
                if (text.indexOf('[Twitch Sin Anuncios]') !== -1) {
                    window.__tsaLogs.push(text);
                }
            } catch (e) {}
            return orig.apply(console, arguments);
        };
    });

    await page.goto('https://www.twitch.tv/' + CHANNEL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await dismissGates(page);
    const playback = await waitForPlayback(page, 45000);
    report.playback = playback;
    await page.screenshot({ path: path.join(ARTIFACTS, 'stall-playing.png') });
    if (!playback) {
        fs.writeFileSync(path.join(ARTIFACTS, 'stall-report.json'), JSON.stringify(report, null, 2));
        throw new Error('el directo no empezó a reproducirse');
    }

    await page.evaluate(() => {
        const video = document.querySelector('video');
        video.pause();
    });
    await sleep(9000);
    await dismissGates(page);
    const afterUnexpected = await waitForPlayback(page, 25000);
    report.unexpectedPause = {
        recovered: !!afterUnexpected,
        playback: afterUnexpected,
        logs: await ourLogs(page, capturedLogs)
    };
    await page.screenshot({ path: path.join(ARTIFACTS, 'stall-after-pause.png') });

    const other = await context.newPage();
    await other.goto('about:blank');
    await other.bringToFront();
    await sleep(500);
    let hiddenState = await page.evaluate(() => ({ hidden: document.hidden, visibility: document.visibilityState }));
    try {
        const session = await context.newCDPSession(page);
        const win = await session.send('Browser.getWindowForTarget');
        await session.send('Browser.setWindowBounds', {
            windowId: win.windowId,
            bounds: { windowState: 'minimized' }
        });
        await sleep(400);
        hiddenState = await page.evaluate(() => ({ hidden: document.hidden, visibility: document.visibilityState, minimized: true }));
    } catch (e) {
        hiddenState.cdpError = String(e);
    }
    await page.evaluate(() => {
        const video = document.querySelector('video');
        if (video) {
            video.pause();
        }
    });
    await sleep(10000);
    try {
        const session = await context.newCDPSession(page);
        const win = await session.send('Browser.getWindowForTarget');
        await session.send('Browser.setWindowBounds', {
            windowId: win.windowId,
            bounds: { windowState: 'normal' }
        });
    } catch (e) {}
    await page.bringToFront();
    await dismissGates(page);
    const afterHidden = await waitForPlayback(page, 25000);
    report.hiddenPause = {
        wasHidden: !!(hiddenState.hidden || hiddenState.visibility === 'hidden' || hiddenState.minimized),
        hiddenState: hiddenState,
        recovered: !!afterHidden,
        playback: afterHidden,
        logs: await ourLogs(page, capturedLogs)
    };
    await other.close();
    await page.screenshot({ path: path.join(ARTIFACTS, 'stall-after-hidden.png') });

    await waitForPlayback(page, 15000);
    await page.evaluate(() => {
        const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
        const video = (root && root.querySelector('video')) || document.querySelector('video');
        if (!video) {
            return;
        }
        const frozen = video.currentTime;
        Object.defineProperty(video, 'currentTime', {
            configurable: true,
            get: function () { return frozen; },
            set: function () {}
        });
        window.__tsaFrozenVideo = video;
    });
    await sleep(28000);
    await dismissGates(page);
    const freezeState = await page.evaluate(() => {
        const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
        const video = (root && root.querySelector('video')) || document.querySelector('video');
        return {
            replaced: !window.__tsaFrozenVideo || window.__tsaFrozenVideo !== video || !document.contains(window.__tsaFrozenVideo),
            paused: video ? video.paused : true
        };
    });
    const afterFreeze = await waitForPlayback(page, 30000);
    report.frozenTime = {
        recovered: !!afterFreeze && freezeState.replaced,
        freezeState: freezeState,
        playback: afterFreeze,
        logs: await ourLogs(page, capturedLogs)
    };
    await page.screenshot({ path: path.join(ARTIFACTS, 'stall-after-freeze.png') });

    const pauseBtn = await page.$('[data-a-target="player-play-pause-button"]');
    if (pauseBtn) {
        await waitForPlayback(page, 15000);
        await page.hover('[data-a-target="video-player"]').catch(() => {});
        await pauseBtn.click({ force: true });
        await sleep(9000);
        const stillPaused = await page.evaluate(() => {
            const root = document.querySelector('[data-a-target="video-player"]');
            const video = (root && root.querySelector('video')) || document.querySelector('video');
            return video ? { paused: video.paused, currentTime: video.currentTime } : null;
        });
        report.userPause = stillPaused;
    }

    const workers = context.serviceWorkers();
    let serviceWorker = workers.find((worker) => worker.url().indexOf('background.js') !== -1) || null;
    if (!serviceWorker) {
        try {
            serviceWorker = await context.waitForEvent('serviceworker', { timeout: 8000 });
        } catch (e) {}
    }
    if (serviceWorker && serviceWorker.url().indexOf('chrome-extension://') === 0) {
        const extensionId = new URL(serviceWorker.url()).hostname;
        const popup = await context.newPage();
        await popup.goto('chrome-extension://' + extensionId + '/popup.html', { waitUntil: 'domcontentloaded' });
        await sleep(800);
        report.popup = await popup.evaluate(() => ({
            autoReload: document.getElementById('autoreload-toggle') && document.getElementById('autoreload-toggle').checked,
            recoveries: document.getElementById('recover-count') && document.getElementById('recover-count').textContent,
            hint: document.getElementById('autoreload-hint') && document.getElementById('autoreload-hint').textContent,
            signature: document.querySelector('.subtitle') && document.querySelector('.subtitle').textContent
        }));
        await popup.screenshot({ path: path.join(ARTIFACTS, 'stall-popup.png') });
        await popup.close();
    }

    report.logs = await ourLogs(page, capturedLogs);
    fs.writeFileSync(path.join(ARTIFACTS, 'stall-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));

    const failed = [];
    if (!report.unexpectedPause || !report.unexpectedPause.recovered) {
        failed.push('no recuperó un pause inesperado');
    }
    if (!report.hiddenPause || !report.hiddenPause.recovered) {
        failed.push('no recuperó con la pestaña oculta');
    }
    if (report.hiddenPause && report.hiddenPause.wasHidden !== true && !(report.hiddenPause.hiddenState && report.hiddenPause.hiddenState.minimized)) {
        failed.push('la pestaña no llegó a ocultarse');
    }
    if (report.userPause && report.userPause.paused !== true) {
        failed.push('reanudó un pause manual');
    }
    if (!report.frozenTime || !report.frozenTime.recovered) {
        failed.push('no recuperó un currentTime congelado');
    }
    if (!report.popup || report.popup.autoReload !== true || report.popup.signature !== 'By Raiken') {
        failed.push('el popup no muestra el interruptor o la firma');
    }

    await context.close();
    if (failed.length) {
        throw new Error(failed.join('; '));
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
