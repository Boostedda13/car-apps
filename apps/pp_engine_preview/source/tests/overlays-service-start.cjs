'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readJson } = require('../tools/pp-data-overlays/config');

test('registry mode can allow a trusted writer group while the shared group and other users stay excluded', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'pp-registrar-test-'));
    const entry = path.join(folder, 'pp_engine_preview.json');
    try {
        writeFileSync(entry, '{"userId":12227}');
        chmodSync(entry, 0o660);
        assert.deepEqual(await readJson(entry, 100, [process.getuid()], [process.getgid()]), { userId: 12227 });
        await assert.rejects(readJson(entry, 100, [process.getuid()]), /Unexpected file/);
        chmodSync(entry, 0o662);
        await assert.rejects(readJson(entry, 100, [process.getuid()], [process.getgid()]), /Unexpected file/);
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
});

test('the companion serves Settings while its renderer client is missing and replays the latest state on recovery', async () => {
    const service = path.resolve(__dirname, '../tools/pp-data-overlays/service.js');
    const load = createRequire(service);
    const config = load('./config');
    const server = new EventEmitter();
    const process = new EventEmitter();
    const timers = new Map();
    const filesystem = [];
    const warnings = [];
    const settings = [];
    const recoveredFor = [];
    const preferences = { thresholds: { rpm: { alarm: 7481, alarmOff: true } } };
    const drawn = [];
    let connect;
    let rendererAvailable = false;
    let registeredUid;
    let catalogScans = 0;
    let rendererAttempts = 0;
    let stripClosed = false;
    let serverClosed = false;
    let modeStarted = false;
    let modeClosed = false;
    let reportHeat;
    const driver = 'driver.heat';
    const passenger = 'passenger.heat';
    const wheel = 'driver.wheel';
    const heat = { [driver]: { level: 1, max: 4 }, [passenger]: { level: 0, max: 3 } };
    const scans = [];
    const heatFrames = [];
    const released = [];
    const heatTextures = [];
    let showArtwork;
    const artworkReady = new Promise((resolve) => { showArtwork = resolve; });
    const tick = () => new Promise(setImmediate);
    const timer = (callback, delay) => {
        const id = Symbol();
        timers.set(id, { callback, delay });
        return id;
    };
    const cancel = (id) => timers.delete(id);
    const chmod = (file, mode, done) => { filesystem.push(['chmod', file, mode]); done(); };
    const chown = (file, uid, gid, done) => { filesystem.push(['chown', file, uid, gid]); done(); };
    server.listen = (file, ready) => { filesystem.push(['listen', file]); ready(); };
    server.close = () => { serverClosed = true; };

    const start = vm.runInNewContext(readFileSync(service, 'utf8') + '\nrun;', {
        module: { exports: {} },
        console: { info() {}, warn(line, detail) { warnings.push([line, detail]); } },
        process,
        setInterval: timer,
        clearInterval: cancel,
        setTimeout: timer,
        clearTimeout: cancel,
        require(id) {
            if (id === 'fs') return { chmod, chown, unlink: (_, done) => done(Object.assign(new Error('absent'), { code: 'ENOENT' })) };
            if (id === 'net') return { createServer(callback) { connect = callback; return server; } };
            if (id === './config') return Object.assign({}, config, {
                load: async () => config.defaults(),
                registryUid: async () => {
                    if (!registeredUid) throw Object.assign(new Error('Not installed'), { code: 'ENOENT' });
                    return registeredUid;
                },
                installedApps: async () => {
                    catalogScans++;
                    return registeredUid ? [{ id: config.APP_ID, title: 'PP DATA', state: 1, applet: 20003, offset: 0,
                        iconSource: { uid: registeredUid, paths: [], firmware: '' } }] : [];
                },
                save: async (_, value) => { settings.push(value.count); },
            });
            if (id === './settings-recovery') return { recoverDisplaySettings: async (uid) => {
                recoveredFor.push(uid);
                return { status: 'found', settings: preferences };
            } };
            if (id === './navigation') return () => ({ close() {} });
            if (id === './climate') return (changed) => {
                reportHeat = changed;
                return { start() {}, close() {} };
            };
            if (id === './m-mode-transport') return () => ({
                start() { modeStarted = true; },
                request() { return false; },
                close() { modeClosed = true; },
            });
            if (id === './oe-icons') return {
                scan: (_, closing, keys, found) => new Promise((resolve) => scans.push({ keys: Array.from(keys), found, resolve })),
                makeIcons: (planes) => Object.assign({}, planes),
                dropIcons: (icons) => released.push(...Object.values(icons)),
            };
            if (id === './strip') return {
                APP: 'pp-data-overlays',
                startStrip: () => ({
                    setAppIcons(pictures) { if (pictures[0]) showArtwork(pictures[0]); },
                    setHeatIcons(icons) { heatTextures.push(Object.assign({}, icons)); },
                    dropImage() {},
                    replace(count, slots, climate) { drawn.push(count); heatFrames.push(JSON.parse(JSON.stringify(climate))); },
                    close() { stripClosed = true; },
                }),
            };
            if (id === '/var/opt/mgu-render/current/mgu_render_client.js') {
                rendererAttempts++;
                if (!rendererAvailable) throw Object.assign(new Error('Missing renderer client'), { code: 'MODULE_NOT_FOUND' });
                return { RenderClient: class {} };
            }
            return load(id);
        },
    }, { filename: service });
    await start();
    await tick();
    assert.equal(modeStarted, true);

    const replies = [];
    const client = Object.assign(new EventEmitter(), {
        setEncoding() {},
        write(line) { replies.push(JSON.parse(line)); },
        destroy() { this.destroyed = true; this.emit('close'); },
    });
    try {
        assert.equal(catalogScans, 1);
        assert.equal(filesystem.length, 2);
        registeredUid = 12227;
        const ownerPoll = Array.from(timers.values()).at(-1);
        ownerPoll.callback();
        await tick();
        assert.equal(catalogScans, 2);
        assert.deepEqual(filesystem, [
            ['listen', '/run/pp-data-overlays/ctl.sock'],
            ['chmod', '/run/pp-data-overlays/ctl.sock', 0o600],
            ['chown', '/run/pp-data-overlays/ctl.sock', 12227, 0],
        ]);
        assert.equal(rendererAttempts, 1);
        assert.equal(warnings.filter(([message]) => message.includes('renderer')).length, 1);
        connect(client);
        assert.ok(!client.destroyed);
        assert.equal(replies[0].state.render, 'unavailable');
        assert.equal(replies[0].state.count, 1);
        assert.equal(replies[0].state.slots.length, 4);
        assert.equal(replies[0].state.slots[0].previewId, config.APP_ID);

        client.emit('data', '{"op":"recover-display-settings","uid":13000}\n');
        await tick();
        assert.deepEqual(recoveredFor, [], 'the client cannot supply an alternate UID');
        client.emit('data', '{"op":"recover-display-settings"}\n');
        await tick();
        assert.deepEqual(recoveredFor, [registeredUid]);
        assert.deepEqual(replies.at(-1), { settingsRecovery: { status: 'found', settings: preferences } });
        assert.deepEqual(settings, [], 'recovery does not issue a companion write');

        client.emit('data', '{"op":"count","count":2}\n');
        await tick();
        assert.deepEqual(settings, [2]);
        assert.equal(replies.at(-1).state.count, 2);
        assert.equal(replies.at(-1).state.render, 'unavailable');
        assert.deepEqual(drawn, []);

        // The first timer is the renderer retry. The second is the UID reconciliation timer.
        const [retryId, retry] = Array.from(timers.entries())[0];
        assert.equal(retry.delay, 5000);
        rendererAvailable = true;
        timers.delete(retryId);
        retry.callback();
        assert.equal(rendererAttempts, 2);
        assert.deepEqual(drawn, [2]);
        assert.equal(replies.at(-1).state.render, 'connecting');
        const picture = await artworkReady;
        assert.equal(picture.w, 84);

        assert.equal(scans.length, 0, 'an unequipped vehicle needs no firmware search');
        reportHeat(heat);
        reportHeat(heat);
        assert.deepEqual(scans.map((scan) => scan.keys), [[driver, passenger]], 'discovery is single-flight');
        scans[0].found(driver, 'driver glyph');
        assert.deepEqual(heatFrames.at(-1)[driver], heat[driver], 'the first seat draws while the scan is still running');
        assert.equal(heatFrames.at(-1)[passenger], null);
        scans[0].resolve();
        await tick();
        reportHeat({ [driver]: heat[driver] });
        reportHeat(heat);
        assert.equal(scans.length, 1, 'state updates respect the discovery backoff');
        reportHeat(Object.assign({ [wheel]: { level: 0, max: 1 } }, heat));
        assert.deepEqual(scans[1].keys, [wheel], 'a newly available heater does not wait on a different missing glyph');
        scans[1].found(wheel, 'wheel glyph');
        scans[1].resolve();
        await tick();
        const [scanId, scanTimer] = Array.from(timers.entries()).find(([, item]) => item.callback !== ownerPoll.callback);
        timers.delete(scanId);
        scanTimer.callback();
        assert.deepEqual(scans[2].keys, [passenger], 'the available seat keeps its artwork while the other retries');
        reportHeat({ [driver]: null, [passenger]: null });
        scans[2].found(passenger, 'passenger glyph');
        scans[2].resolve();
        await tick();
        assert.equal(heatFrames.at(-1)[passenger], null, 'a late icon scan cannot resurrect a lost provider');
        reportHeat(heat);
        assert.deepEqual(heatFrames.at(-1)[passenger], heat[passenger]);
        assert.deepEqual(heatTextures.at(-1), { [driver]: 'driver glyph', [passenger]: 'passenger glyph', [wheel]: 'wheel glyph' });
        assert.equal(timers.size, 1, 'only the app registry timer remains');

        registeredUid = 12232;
        Array.from(timers.values())[0].callback();
        await tick();
        assert.equal(client.destroyed, true);
        assert.deepEqual(filesystem.at(-1), ['chown', '/run/pp-data-overlays/ctl.sock', 12232, 0]);
    } finally {
        process.emit('SIGTERM');
    }
    assert.equal(timers.size, 0);
    assert.equal(client.destroyed, true);
    assert.equal(stripClosed, true);
    assert.equal(serverClosed, true);
    assert.equal(modeClosed, true);
    assert.deepEqual(released, ['driver glyph', 'wheel glyph', 'passenger glyph']);
});
