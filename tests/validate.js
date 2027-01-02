'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..', 'twitch-sin-anuncios');
const manifestPath = path.join(root, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

function assert(cond, message) {
    if (!cond) {
        throw new Error(message);
    }
}

assert(manifest.manifest_version === 3, 'manifest_version debe ser 3');
assert(manifest.name === 'Twitch Sin Anuncios', 'nombre incorrecto');
assert(manifest.author === 'Pedro Bornes', 'author debe ser Pedro Bornes');
assert(Array.isArray(manifest.permissions) && manifest.permissions.includes('storage'), 'falta permiso storage');
assert(manifest.permissions.includes('alarms'), 'falta permiso alarms');
['https://*.twitch.tv/*', 'https://*.ttvnw.net/*', 'https://gql.twitch.tv/*'].forEach(function (host) {
    assert(manifest.host_permissions.includes(host), 'falta host ' + host);
});
assert(manifest.content_scripts.length === 2, 'se esperaban 2 content scripts');
const main = manifest.content_scripts.find(function (cs) { return cs.world === 'MAIN'; });
const isolated = manifest.content_scripts.find(function (cs) { return cs.world === 'ISOLATED'; });
assert(main && main.run_at === 'document_start', 'MAIN debe ejecutarse en document_start');
assert(isolated && isolated.run_at === 'document_start', 'ISOLATED debe ejecutarse en document_start');
assert(main.js[0] === 'lib/config.js', 'config.js debe cargarse primero');
assert(main.js.includes('lib/playlist.js'), 'falta lib/playlist.js');
assert(main.js.includes('content-main.js'), 'falta content-main.js');
assert(isolated.js.includes('content-bridge.js'), 'falta content-bridge.js');
['https://www.twitch.tv/*', 'https://m.twitch.tv/*'].forEach(function (match) {
    assert(main.matches.includes(match) && isolated.matches.includes(match), 'falta match ' + match);
});

const required = [
    'manifest.json',
    'content-main.js',
    'content-bridge.js',
    'background.js',
    'popup.html',
    'popup.css',
    'popup.js',
    'lib/config.js',
    'lib/playlist.js',
    'icons/icon16.png',
    'icons/icon48.png',
    'icons/icon128.png',
    'README.md'
];
required.forEach(function (rel) {
    assert(fs.existsSync(path.join(root, rel)), 'falta ' + rel);
});

const jsFiles = [
    'content-main.js',
    'content-bridge.js',
    'popup.js',
    'lib/config.js',
    'lib/playlist.js',
    'background.js'
];
jsFiles.forEach(function (rel) {
    const file = path.join(root, rel);
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert(result.status === 0, rel + ' no pasa syntax check: ' + result.stderr);
    vm.createScript(fs.readFileSync(file, 'utf8'), { filename: rel });
});

['icon16.png', 'icon48.png', 'icon128.png'].forEach(function (name) {
    const buf = fs.readFileSync(path.join(root, 'icons', name));
    assert(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47, name + ' no es PNG');
});

const configSource = fs.readFileSync(path.join(root, 'lib/config.js'), 'utf8');
assert(configSource.includes('kimne78kx3ncx6brgo4mv6wki5h1ko'), 'config.js debe declarar CLIENT_ID');
['STALL_MS', 'WAITING_MS', 'HARD_RELOAD_MAX', 'HARD_RELOAD_WINDOW_MS', 'WATCHDOG_TICK_MS', 'PLAYER_RELOAD_AT_MS', 'TAB_RELOAD_AT_MS'].forEach(function (key) {
    assert(configSource.includes(key), 'config.js debe declarar ' + key);
});
const popupHtml = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
assert(popupHtml.includes('autoreload-toggle'), 'el popup debe tener el interruptor de recarga');
assert(popupHtml.includes('Recargar si se para'), 'el popup debe decir Recargar si se para');
assert(popupHtml.includes('By Raiken'), 'el popup debe ir firmado By Raiken');
assert(popupHtml.includes('recover-count'), 'el popup debe mostrar las recuperaciones');
assert(popupHtml.includes('Ver registro'), 'el popup debe tener Ver registro');
['content-main.js', 'lib/playlist.js', 'content-bridge.js', 'popup.js', 'background.js'].forEach(function (rel) {
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    assert(source.indexOf('kimne78kx3ncx6brgo4mv6wki5h1ko') === -1, rel + ' no debe repetir CLIENT_ID');
    assert(source.indexOf('ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9') === -1, rel + ' no debe repetir el hash GQL');
});

console.log('manifest y sintaxis correctos');
