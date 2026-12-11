'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const net = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const test = require('node:test');
const vm = require('node:vm');
const { readJson } = require('../tools/pp-data-overlays/config');
const trimStore = require('../tools/pp-data-overlays/seat-trim-store');
const service = path.resolve(__dirname, '../tools/pp-data-overlays/service.js');
const load = createRequire(service);

function serviceEntry(globals) {
    return vm.runInNewContext(readFileSync(service, 'utf8') + '\nrun;', globals, { filename: service });
}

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

    const start = serviceEntry({
        module: { exports: {} },
        console: { info() {}, warn(line, detail) { warnings.push([line, detail]); } },
        process,
        setInterval: timer,
        clearInterval: cancel,
        setTimeout: timer,
        clearTimeout: cancel,
        require(id) {
            if (id === './seat-trim-store') return { load: async () => null };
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
    });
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

const seats = ['driver.heat', 'passenger.heat'];
const off = Object.fromEntries(seats.map(key => [key, { level: 0, max: 4 }]));
const trim = Object.fromEntries(seats.map((key, side) => {
    const bytes = Buffer.alloc(120 * 6 * 4, side ? 19 : 26);
    for (let i = 3; i < bytes.length; i += 4) bytes[i] = 255;
    return [key, bytes];
}));

// Boot the companion's real command loop on a private Unix socket with real trim persistence.
// Replace the car, renderer and display read with controllable boundaries.
async function seatCompanion(folder, options = {}) {
    const endpoint = path.join(folder, 'ctl.sock');
    const file = path.join(folder, 'seat-background.bin');
    const events = [];
    const applied = [];
    const proc = new EventEmitter();
    const revisions = Object.fromEntries(seats.map(key => [key, 1]));
    const config = load('./config');
    const succeeded = (...args) => args.pop()();
    let report, server;
    const dependencies = {
        net: { createServer(handler) {
            server = net.createServer(handler);
            const listen = server.listen.bind(server);
            server.listen = (_, ready) => listen(endpoint, ready);
            return server;
        } },
        fs: { chmod: succeeded, chown: succeeded, unlink: (_, callback) => require('node:fs').unlink(endpoint, callback) },
        './config': { ...config, load: async () => config.defaults(), registryUid: async () => 12227, installedApps: async () => [] },
        './navigation': () => ({ close() {} }),
        './m-mode-transport': () => ({ start() {}, close() {}, request() {} }),
        './app-icons': { createAppIcons: () => ({ replace() { return []; }, close() {} }) },
        './oe-icons': {
            scan: async (_, closing, keys, found) => { for (const key of keys) found(key, key); },
            makeIcons: glyphs => glyphs, dropIcons() {},
        },
        './climate': changed => { report = changed; return { start() {}, close() {}, revision: key => revisions[key] }; },
        '/var/opt/mgu-render/current/mgu_render_client.js': { RenderClient: class {} },
        './strip': { startStrip: () => ({
            setHeatIcons() {}, setAppIcons() {}, replace() {}, close() {},
            canSampleSeatTrim: () => options.settled !== false,
            setSeatTrim(key, sample) { applied.push([key, Buffer.from(sample)]); },
        }) },
        './iterio-seats': { hideIterioSeatButtons: async (keys, gate) => {
            events.push('iterio');
            assert.deepEqual(Array.from(keys), seats);
            assert(seats.every(key => gate.isReady(key)));
            if (options.iterioError) throw new Error('Iterio unavailable');
            if (options.waitForIterio) await options.waitForIterio();
            return options.iterio || { present: false, changed: [] };
        } },
        './seat-trim-source': { captureSeatTrim: async (keys, valid, glyphs) => {
            events.push('capture');
            assert.deepEqual(Array.from(keys), seats);
            assert.deepEqual(seats.map(key => glyphs[key]), seats, 'both loaded seat glyphs verify the captured scene');
            assert(valid());
            return options.capture ? options.capture(valid) : trim;
        } },
        './seat-trim-store': {
            load: () => trimStore.load(file),
            async save(_, samples) {
                events.push('save');
                if (options.diskError) throw new Error('Read-only storage');
                await trimStore.save(file, samples);
            },
        },
    };
    const start = serviceEntry({ process: proc, module: { exports: {} }, console,
        setTimeout, clearTimeout, setInterval, clearInterval, require: id => dependencies[id] || load(id) });
    await start();
    async function openClient() {
        const socket = net.createConnection(endpoint);
        const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
        async function reply() {
            for (;;) {
                const { value, done } = await lines.next();
                if (done) throw new Error('Companion closed its control socket');
                const msg = JSON.parse(value);
                if (!msg.update) return msg;
            }
        }
        assert.ok((await reply()).state);
        return (op = { op: 'seat-trim' }) => {
            socket.write(JSON.stringify(op) + '\n');
            return reply();
        };
    }
    const command = await openClient();
    return { applied, command, events, openClient, report, revisions, file, async stop() {
        const ended = new Promise(resolve => server.once('close', resolve));
        proc.emit('SIGTERM');
        await ended;
    } };
}

test('explicit seat setup applies both backgrounds immediately and restores them on the next start', { timeout: 10000 }, async t => {
    const folder = mkdtempSync(path.join(tmpdir(), 'pp-seat-command-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    let companion = await seatCompanion(folder);
    try {
        assert.deepEqual(companion.events, []);
        assert.deepEqual(companion.applied, []);
        const waiting = { error: 'Turn both seat heaters off and wait for the icons to settle' };
        assert.deepEqual(await companion.command(), waiting, 'unknown providers');
        for (const heated of seats) {
            companion.report({ ...off, [heated]: { level: 4, max: 4 } });
            assert.deepEqual(await companion.command(), waiting, heated);
        }
        companion.report(off);
        assert.deepEqual(await companion.command({ op: 'seat-trim', file: '/somewhere' }), { error: 'Unexpected seat setup arguments' });
        assert.deepEqual(companion.events, [], 'startup, state updates and invalid requests never read the display');
        assert.equal((await companion.command()).state.notice, 'Seat LED background saved');
        assert.deepEqual(companion.events, ['iterio', 'capture', 'save']);
        assert.deepEqual(companion.applied, Object.entries(trim));
        assert.deepEqual(await trimStore.load(companion.file), trim);
    } finally { await companion.stop(); }
    companion = await seatCompanion(folder);
    try {
        assert.deepEqual(companion.applied, Object.entries(trim));
        assert.deepEqual(companion.events, [], 'ignition replay never requires a new capture or Iterio write');
    } finally { await companion.stop(); }
});

test('seat setup rejects overlapping requests and invalidates capture when either provider changes', { timeout: 10000 }, async t => {
    const folder = mkdtempSync(path.join(tmpdir(), 'pp-seat-changes-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const options = { settled: false };
    const companion = await seatCompanion(folder, options);
    try {
        const other = await companion.openClient();
        companion.report(off);
        assert.deepEqual(await companion.command(), { error: 'Turn both seat heaters off and wait for the icons to settle' });
        assert.deepEqual(companion.events, []);
        options.settled = true;
        for (const change of [
            () => { companion.report({ ...off, [seats[0]]: null }); companion.report(off); },
            () => { companion.report({ ...off, [seats[1]]: { level: 1, max: 4 } }); companion.report(off); },
            () => { companion.revisions[seats[1]]++; },
        ]) {
            let finish;
            let started;
            const reading = new Promise(resolve => { started = resolve; });
            options.capture = valid => new Promise(resolve => {
                finish = () => { assert.equal(valid(), false); resolve(trim); };
                started();
            });
            const result = companion.command();
            await reading;
            assert.deepEqual(await other(), { error: 'Seat LED setup is busy' });
            change();
            finish();
            assert.deepEqual(await result, { error: 'Seat display changed. Try setup again' });
        }
        assert.deepEqual(companion.events, ['iterio', 'capture', 'iterio', 'capture', 'iterio', 'capture']);
        assert.deepEqual(companion.applied, []);
        assert.equal(await trimStore.load(companion.file), null);
    } finally { await companion.stop(); }
});

test('seat setup reports external button changes and preserves the accepted trim on later failures', { timeout: 10000 }, async t => {
    const folder = mkdtempSync(path.join(tmpdir(), 'pp-seat-outcomes-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const options = { iterio: { present: true, changed: seats } };
    const companion = await seatCompanion(folder, options);
    try {
        companion.report(off);
        let begin, confirmed;
        const checking = new Promise(resolve => { begin = resolve; });
        options.waitForIterio = () => new Promise(resolve => { confirmed = resolve; begin(); });
        const saved = companion.command();
        await checking;
        await new Promise(setImmediate);
        assert.deepEqual(companion.events, ['iterio'], 'an outstanding Iterio write may still be drawing over the trim');
        confirmed();
        assert.equal((await saved).state.notice, 'Seat LED background saved');
        delete options.waitForIterio;
        options.capture = async () => { throw Object.assign(new Error('Obscured trim'), { code: 'SEAT_CAPTURE_OBSCURED' }); };
        assert.deepEqual(await companion.command(), { error: 'Seat background is still obscured', seatNote: 'Iterio seat buttons hidden' });
        options.iterio = { present: true, changed: [] };
        assert.deepEqual(await companion.command(), { error: 'Seat background is still obscured' });
        options.iterioError = true;
        assert.deepEqual(await companion.command(), {
            error: 'Seat background is still obscured', seatNote: 'Check the seat buttons in IterioDev Overlays',
        });
        delete options.capture;
        assert.equal((await companion.command()).state.notice, 'Seat background saved. Turn off the seat buttons in IterioDev Overlays');
        assert.deepEqual(companion.applied, [...Object.entries(trim), ...Object.entries(trim)]);
        options.diskError = true;
        options.capture = async () => ({ [seats[0]]: trim[seats[1]], [seats[1]]: trim[seats[0]] });
        assert.deepEqual(await companion.command(), { error: 'Could not save the seat background', seatNote: 'Check the seat buttons in IterioDev Overlays' });
        assert.deepEqual(companion.applied, [...Object.entries(trim), ...Object.entries(trim)]);
        assert.deepEqual(await trimStore.load(companion.file), trim);
    } finally { await companion.stop(); }
});

test('seat setup reports the failing acquisition stage on the app socket and keeps the last good sample', async t => {
    const folder = mkdtempSync(path.join(tmpdir(), 'pp-seat-acquisition-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const options = {};
    const companion = await seatCompanion(folder, options);
    try {
        companion.report(off);
        assert.equal((await companion.command()).state.notice, 'Seat LED background saved');
        for (const [code, label] of [
            ['SEAT_CAPTURE_IDENTITY', 'BMW screen capture account is unavailable'],
            ['SEAT_CAPTURE_TOOL_MISSING', 'BMW screen grabber is missing'],
            ['SEAT_CAPTURE_UNAVAILABLE', 'Center display capture is unavailable'],
            ['SEAT_CAPTURE_TIMEOUT', 'Center display capture timed out'],
            ['SEAT_CAPTURE_LAYOUT', 'Center display layout is unsupported'],
            ['SEAT_CAPTURE_ICONS', 'Could not identify the climate bar on the center display'],
            ['SEAT_CAPTURE_OBSCURED', 'Seat background is still obscured'],
            ['SEAT_CAPTURE_STORAGE', 'Temporary display storage is unavailable'],
            ['SEAT_CAPTURE_CHANGED', 'Seat display changed. Try setup again'],
            [undefined, 'Could not read the center display'],
        ]) {
            options.capture = async () => { throw Object.assign(new Error('internal acquisition detail'), { code }); };
            assert.deepEqual(await companion.command(), { error: label });
        }
        assert.deepEqual(companion.applied, Object.entries(trim));
        assert.deepEqual(await trimStore.load(companion.file), trim);
    } finally { await companion.stop(); }
});
