'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const extDir = path.join(root, 'twitch-sin-anuncios');
const distDir = path.join(root, 'dist');
const zipName = 'twitch-sin-anuncios.zip';
const zipPath = path.join(distDir, zipName);

function run(command, args) {
    const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
    if (result.status !== 0) {
        process.exit(result.status || 1);
    }
}

run(process.execPath, [path.join(root, 'tests', 'validate.js')]);
run(process.execPath, [path.join(root, 'tests', 'playlist.test.js')]);

fs.mkdirSync(distDir, { recursive: true });
if (fs.existsSync(zipPath)) {
    fs.unlinkSync(zipPath);
}

const zip = spawnSync('zip', ['-r', zipPath, 'twitch-sin-anuncios', '-x', '*.DS_Store'], {
    cwd: root,
    stdio: 'inherit'
});
if (zip.status !== 0) {
    process.exit(zip.status || 1);
}

const listing = spawnSync('unzip', ['-l', zipPath], { encoding: 'utf8' });
if (!listing.stdout || listing.stdout.indexOf('twitch-sin-anuncios/manifest.json') === -1) {
    console.error('el zip no contiene twitch-sin-anuncios/manifest.json');
    process.exit(1);
}

if (process.env.TSA_ARTIFACT_DIR) {
    fs.mkdirSync(process.env.TSA_ARTIFACT_DIR, { recursive: true });
    fs.copyFileSync(zipPath, path.join(process.env.TSA_ARTIFACT_DIR, zipName));
}

console.log('paquete listo: ' + zipPath);
