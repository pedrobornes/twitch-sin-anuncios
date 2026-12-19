'use strict';

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.resolve(__dirname, '..', 'twitch-sin-anuncios');
const CHANNEL = process.env.TSA_CHANNEL || 'mastu';
const ARTIFACTS = process.env.TSA_ARTIFACT_DIR || path.join(__dirname, '..', 'dist', 'e2e');

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsa-chrome-'));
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
        extensionLoaded: false,
        extensionId: null,
        manifestErrors: [],
        pageErrors: [],
        consoleLogs: [],
        injection: {},
        playback: {},
        popup: {},
        ads: {}
    };

    const page = context.pages()[0] || await context.newPage();
    page.on('pageerror', (err) => report.pageErrors.push(String(err)));
    page.on('console', (msg) => {
        const text = msg.text();
        report.consoleLogs.push({ type: msg.type(), text: text });
        if (msg.type() === 'error') {
            report.pageErrors.push(text);
        }
    });

    await page.goto('chrome://extensions', { waitUntil: 'domcontentloaded' });
    await sleep(1500);
    const extInfo = await page.evaluate(() => {
        const manager = document.querySelector('extensions-manager');
        if (!manager || !manager.shadowRoot) {
            return { error: 'no manager' };
        }
        const itemList = manager.shadowRoot.querySelector('extensions-item-list');
        if (!itemList || !itemList.shadowRoot) {
            return { error: 'no item list' };
        }
        const items = Array.from(itemList.shadowRoot.querySelectorAll('extensions-item'));
        return items.map((item) => {
            const data = item.data || {};
            return {
                id: item.id,
                name: data.name,
                enabled: data.enabled,
                state: data.state,
                errors: (data.manifestErrors || []).concat(data.runtimeErrors || []).map((e) => e.message || String(e)),
                description: data.description
            };
        });
    });
    report.chromeExtensionsPage = extInfo;
    const ours = Array.isArray(extInfo) ? extInfo.find((item) => item.name === 'Twitch Sin Anuncios') : null;
    if (ours) {
        report.extensionLoaded = !!ours.enabled;
        report.extensionId = ours.id;
        report.manifestErrors = ours.errors || [];
    }
    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) {
        try {
            serviceWorker = await context.waitForEvent('serviceworker', { timeout: 8000 });
        } catch (e) {}
    }
    if (serviceWorker) {
        report.extensionId = report.extensionId || new URL(serviceWorker.url()).hostname;
        report.extensionLoaded = true;
        report.serviceWorkerUrl = serviceWorker.url();
        serviceWorker.on('console', (msg) => {
            report.consoleLogs.push({ type: msg.type(), text: 'SW: ' + msg.text() });
        });
    }

    await page.screenshot({ path: path.join(ARTIFACTS, 'e2e-extensions.png') });

    const twitch = await context.newPage();
    const twitchLogs = [];
    const twitchErrors = [];
    twitch.on('pageerror', (err) => twitchErrors.push(String(err)));
    twitch.on('console', (msg) => {
        twitchLogs.push({ type: msg.type(), text: msg.text() });
    });

    const channelUrl = 'https://www.twitch.tv/' + CHANNEL;
    await twitch.goto(channelUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    try {
        await twitch.click('button:has-text("Proceed")', { timeout: 5000 });
    } catch (e) {}
    try {
        await twitch.click('button:has-text("Start Watching")', { timeout: 2000 });
    } catch (e) {}
    await sleep(12000);

    const injection = await twitch.evaluate(() => {
        const logs = [];
        return {
            href: location.href,
            workerHooked: window.Worker && window.Worker.toString().indexOf('native code') === -1,
            fetchHooked: window.fetch && window.fetch.toString().indexOf('native code') === -1,
            blobHooked: window.Blob && window.Blob.toString().indexOf('[native code]') === -1,
            playlistApi: typeof window.TSAPlaylist === 'object',
            enabledFlag: localStorage.getItem('twitchSinAnuncios_enabled'),
            videoCount: document.querySelectorAll('video').length
        };
    });
    report.injection = injection;
    report.twitchErrors = twitchErrors;
    report.twitchLogs = twitchLogs.filter((l) => /Twitch Sin Anuncios|AD DEBUG|CSP|Content Security|Refused|Error/i.test(l.text)).slice(0, 80);

    const ourLogs = twitchLogs.filter((l) => l.text.indexOf('[Twitch Sin Anuncios]') !== -1).map((l) => l.text);
    report.ourLogs = ourLogs;

    await sleep(10000);
    const playback = await twitch.evaluate(async () => {
        const video = document.querySelector('video');
        if (!video) {
            return { hasVideo: false };
        }
        const t1 = video.currentTime;
        await new Promise((r) => setTimeout(r, 2500));
        const t2 = video.currentTime;
        return {
            hasVideo: true,
            paused: video.paused,
            readyState: video.readyState,
            currentTimeStart: t1,
            currentTimeEnd: t2,
            advanced: t2 > t1 + 0.4,
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight,
            error: video.error ? video.error.message : null
        };
    });
    report.playback = playback;
    await twitch.screenshot({ path: path.join(ARTIFACTS, 'e2e-twitch-channel.png') });

    const adUi = await twitch.evaluate(() => {
        const text = document.body ? document.body.innerText : '';
        const adSelectors = [
            '[data-a-target="video-ad-label"]',
            '[data-test-selector="ad-banner-default-text"]',
            '.video-player__ad-banner',
            '[data-test-selector="sda-wrapper"]'
        ];
        const visible = adSelectors.filter((sel) => {
            const el = document.querySelector(sel);
            return !!(el && el.offsetParent !== null);
        });
        return {
            visibleAdSelectors: visible,
            mentionsAdBreak: /commercial break|ad break|anuncio|publicidad|We'll be right back/i.test(text)
        };
    });
    report.ads = adUi;

    if (report.extensionId) {
        const popup = await context.newPage();
        const popupErrors = [];
        popup.on('pageerror', (err) => popupErrors.push(String(err)));
        await popup.goto('chrome-extension://' + report.extensionId + '/popup.html', { waitUntil: 'domcontentloaded' });
        await sleep(800);
        const popupState = await popup.evaluate(() => ({
            title: document.querySelector('h1') && document.querySelector('h1').textContent,
            status: document.getElementById('live-status') && document.getElementById('live-status').textContent,
            pill: document.getElementById('status-pill') && document.getElementById('status-pill').textContent,
            count: document.getElementById('blocked-count') && document.getElementById('blocked-count').textContent,
            toggle: document.getElementById('enabled-toggle') && document.getElementById('enabled-toggle').checked,
            reload: document.getElementById('reload-player') && document.getElementById('reload-player').textContent
        }));
        await popup.screenshot({ path: path.join(ARTIFACTS, 'e2e-popup.png') });

        await popup.click('label.switch');
        await sleep(500);
        const afterPause = await popup.evaluate(() => ({
            status: document.getElementById('live-status').textContent,
            toggle: document.getElementById('enabled-toggle').checked
        }));
        const storageAfterPause = await popup.evaluate(async () => {
            return await chrome.storage.local.get({ enabled: true, stats: {} });
        });

        await popup.reload({ waitUntil: 'domcontentloaded' });
        await sleep(500);
        const persistedPause = await popup.evaluate(() => ({
            status: document.getElementById('live-status').textContent,
            toggle: document.getElementById('enabled-toggle').checked
        }));

        await popup.click('label.switch');
        await sleep(400);
        const afterEnable = await popup.evaluate(() => ({
            status: document.getElementById('live-status').textContent,
            toggle: document.getElementById('enabled-toggle').checked
        }));
        const storageAfterEnable = await popup.evaluate(async () => {
            return await chrome.storage.local.get({ enabled: true, stats: {} });
        });

        report.popup = {
            errors: popupErrors,
            initial: popupState,
            afterPause: afterPause,
            storageAfterPause: storageAfterPause,
            persistedPause: persistedPause,
            afterEnable: afterEnable,
            storageAfterEnable: storageAfterEnable
        };
        await popup.screenshot({ path: path.join(ARTIFACTS, 'e2e-popup-toggled.png') });
    }

    fs.writeFileSync(path.join(ARTIFACTS, 'e2e-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
        extensionLoaded: report.extensionLoaded,
        extensionId: report.extensionId,
        manifestErrors: report.manifestErrors,
        ourLogs: report.ourLogs,
        injection: report.injection,
        playback: report.playback,
        ads: report.ads,
        popup: report.popup,
        twitchErrors: report.twitchErrors.slice(0, 20),
        pageErrors: report.pageErrors.slice(0, 20)
    }, null, 2));

    await context.close();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
