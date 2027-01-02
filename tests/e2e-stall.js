'use strict';

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.resolve(__dirname, '..', 'twitch-sin-anuncios');
const CHANNEL = process.env.TSA_CHANNEL || 'pestily';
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
            const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
            const video = (root && root.querySelector('video')) || document.querySelector('video');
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
    return (capturedLogs || []).concat(fromPage);
}

async function readDebugLog(context, extensionId) {
    if (!extensionId) {
        return [];
    }
    const popup = await context.newPage();
    await popup.goto('chrome-extension://' + extensionId + '/popup.html', { waitUntil: 'domcontentloaded' });
    const log = await popup.evaluate(async () => {
        const data = await chrome.storage.local.get({ debugLog: [] });
        return data.debugLog || [];
    });
    await popup.close();
    return log;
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
        offline: null,
        replacedVideo: null,
        hiddenPause: null,
        userPause: null,
        popup: null,
        debugLog: [],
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

    await page.goto('https://www.twitch.tv/' + CHANNEL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await dismissGates(page);
    const playback = await waitForPlayback(page, 45000);
    report.playback = playback;
    await page.screenshot({ path: path.join(ARTIFACTS, 'stall-playing.png') });
    if (!playback) {
        fs.writeFileSync(path.join(ARTIFACTS, 'stall-report.json'), JSON.stringify(report, null, 2));
        throw new Error('el directo no empezó a reproducirse');
    }

    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0
    });
    await sleep(15000);
    await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1
    });
    await dismissGates(page);
    const afterOffline = await waitForPlayback(page, 30000);
    report.offline = {
        recovered: !!afterOffline,
        playback: afterOffline,
        logs: await ourLogs(page, capturedLogs)
    };
    await page.screenshot({ path: path.join(ARTIFACTS, 'stall-after-offline.png') });

    await waitForPlayback(page, 15000);
    await page.evaluate(() => {
        const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
        const video = (root && root.querySelector('video')) || document.querySelector('video');
        if (!video || !video.parentNode) {
            return;
        }
        const clone = video.cloneNode(false);
        clone.muted = video.muted;
        clone.volume = video.volume;
        video.parentNode.replaceChild(clone, video);
        window.__tsaReplacedVideo = clone;
    });
    await sleep(8000);
    await dismissGates(page);
    const afterReplace = await waitForPlayback(page, 30000);
    report.replacedVideo = {
        recovered: !!afterReplace,
        playback: afterReplace,
        logs: await ourLogs(page, capturedLogs)
    };
    await page.screenshot({ path: path.join(ARTIFACTS, 'stall-after-replace.png') });

    await waitForPlayback(page, 15000);
    const other = await context.newPage();
    await other.goto('about:blank');
    await other.bringToFront();
    let hiddenState = { hidden: false };
    try {
        const session = await context.newCDPSession(page);
        const win = await session.send('Browser.getWindowForTarget');
        await session.send('Browser.setWindowBounds', {
            windowId: win.windowId,
            bounds: { windowState: 'minimized' }
        });
        hiddenState = { minimized: true };
    } catch (e) {
        hiddenState.cdpError = String(e);
    }
    await page.evaluate(() => {
        const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
        const video = (root && root.querySelector('video')) || document.querySelector('video');
        if (video) {
            video.pause();
        }
    });
    await sleep(12000);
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
        wasHidden: !!(hiddenState.minimized || hiddenState.hidden),
        hiddenState: hiddenState,
        recovered: !!afterHidden,
        playback: afterHidden,
        logs: await ourLogs(page, capturedLogs)
    };
    await other.close();
    await page.screenshot({ path: path.join(ARTIFACTS, 'stall-after-hidden.png') });

    const pauseBtn = await page.$('[data-a-target="player-play-pause-button"]');
    if (pauseBtn) {
        await waitForPlayback(page, 15000);
        await page.hover('[data-a-target="video-player"]').catch(() => {});
        await pauseBtn.click({ force: true });
        await sleep(9000);
        report.userPause = await page.evaluate(() => {
            const root = document.querySelector('[data-a-target="video-player"]');
            const video = (root && root.querySelector('video')) || document.querySelector('video');
            return video ? { paused: video.paused, currentTime: video.currentTime } : null;
        });
    }

    const workers = context.serviceWorkers();
    let serviceWorker = workers.find((worker) => worker.url().indexOf('background.js') !== -1) || null;
    if (!serviceWorker) {
        try {
            serviceWorker = await context.waitForEvent('serviceworker', { timeout: 8000 });
        } catch (e) {}
    }
    let extensionId = null;
    if (serviceWorker && serviceWorker.url().indexOf('chrome-extension://') === 0) {
        extensionId = new URL(serviceWorker.url()).hostname;
        const popup = await context.newPage();
        await popup.goto('chrome-extension://' + extensionId + '/popup.html', { waitUntil: 'domcontentloaded' });
        await sleep(800);
        await popup.click('#debug-toggle');
        await sleep(400);
        report.popup = await popup.evaluate(() => ({
            autoReload: document.getElementById('autoreload-toggle') && document.getElementById('autoreload-toggle').checked,
            recoveries: document.getElementById('recover-count') && document.getElementById('recover-count').textContent,
            hint: document.getElementById('autoreload-hint') && document.getElementById('autoreload-hint').textContent,
            signature: document.querySelector('.subtitle') && document.querySelector('.subtitle').textContent,
            debugLink: document.getElementById('debug-toggle') && document.getElementById('debug-toggle').textContent,
            debugVisible: document.getElementById('debug-log') && !document.getElementById('debug-log').hidden,
            debugText: document.getElementById('debug-log') && document.getElementById('debug-log').textContent
        }));
        await popup.screenshot({ path: path.join(ARTIFACTS, 'stall-popup.png') });
        await popup.close();
    }

    report.debugLog = await readDebugLog(context, extensionId);
    report.logs = await ourLogs(page, capturedLogs);
    fs.writeFileSync(path.join(ARTIFACTS, 'stall-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
        playback: report.playback,
        offline: report.offline && { recovered: report.offline.recovered, playback: report.offline.playback },
        replacedVideo: report.replacedVideo && { recovered: report.replacedVideo.recovered, playback: report.replacedVideo.playback },
        hiddenPause: report.hiddenPause && { recovered: report.hiddenPause.recovered, wasHidden: report.hiddenPause.wasHidden },
        userPause: report.userPause,
        popup: report.popup,
        debugCount: report.debugLog.length,
        debugTail: report.debugLog.slice(-12)
    }, null, 2));

    const failed = [];
    if (!report.offline || !report.offline.recovered) {
        failed.push('no recuperó tras cortar la red');
    }
    if (!report.replacedVideo || !report.replacedVideo.recovered) {
        failed.push('no recuperó tras sustituir el vídeo');
    }
    if (!report.hiddenPause || !report.hiddenPause.recovered) {
        failed.push('no recuperó con la pestaña oculta');
    }
    if (report.userPause && report.userPause.paused !== true) {
        failed.push('reanudó un pause manual');
    }
    if (!report.popup || report.popup.autoReload !== true || report.popup.signature !== 'By Raiken' || !report.popup.debugVisible) {
        failed.push('el popup no muestra el interruptor, la firma o el registro');
    }
    if (!report.debugLog.length) {
        failed.push('el registro de depuración está vacío');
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
