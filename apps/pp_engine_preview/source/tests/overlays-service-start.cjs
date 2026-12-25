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
const service = path.resolve(__dirname, '../tools/pp-data-overlays/service.js');
const load = createRequire(service);

function serviceEntry(globals) {
    return vm.runInNewContext(readFileSync(service, 'utf8') + '\nrun;', globals, { filename: service });
}

// The service's process. Its steady clock is the one timers count by: it follows the test's clock,
// taken over or not, and no correction of the car's clock.
function serviceProcess() {
    return Object.assign(new EventEmitter(), { hrtime() {
        const now = Date.now();
        return [Math.floor(now / 1000), now % 1000 * 1000000];
    } });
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
    const process = serviceProcess();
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
                    shown: () => false,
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

test('the Settings socket hides only the two IterioDev seat buttons on an explicit request', { timeout: 10000 }, async t => {
    const folder = mkdtempSync(path.join(tmpdir(), 'pp-seat-buttons-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const ppSocket = path.join(folder, 'pp.sock');
    const iterioSocket = path.join(folder, 'iterio.sock');
    const keys = ['driver.heat', 'passenger.heat'];
    const calls = [];
    const inputs = [];
    const proc = serviceProcess();
    const config = load('./config');
    const succeeded = (...args) => args.pop()();
    const { hideIterioSeatButtons } = load('./iterio-seats');
    let server, reportHeat;
    const dependencies = {
        net: { createServer(handler) {
            server = net.createServer(handler);
            const listen = server.listen.bind(server);
            server.listen = (_, ready) => listen(ppSocket, ready);
            return server;
        } },
        fs: { chmod: succeeded, chown: succeeded, unlink: (_, cb) => require('node:fs').unlink(ppSocket, cb) },
        './config': { ...config, load: async file => { inputs.push(file); return config.defaults(); },
            registryUid: async () => 12227, installedApps: async () => [] },
        './navigation': () => ({ close() {} }),
        './m-mode-transport': () => ({ start() {}, close() {}, request() {} }),
        './app-icons': { createAppIcons: () => ({ replace() { return []; }, close() {} }) },
        './oe-icons': { scan: async (_, closing, offered, found) => { for (const key of offered) found(key, key); },
            makeIcons: glyphs => glyphs, dropIcons() {} },
        './climate': changed => { reportHeat = changed; return { start() {}, close() {} }; },
        '/var/opt/mgu-render/current/mgu_render_client.js': { RenderClient: class {} },
        './strip': { startStrip: () => ({ shown: () => false, setHeatIcons() {}, setAppIcons() {}, replace() {}, close() {} }) },
        './iterio-seats': { hideIterioSeatButtons: (requested, options) => {
            calls.push(Array.from(requested));
            return hideIterioSeatButtons(requested, { ...options, socketPath: iterioSocket });
        } },
    };
    const start = serviceEntry({ process: proc, module: { exports: {} }, console, setTimeout, clearTimeout,
        setInterval, clearInterval, require: id => dependencies[id] || load(id) });
    await start();
    t.after(async () => {
        const ended = new Promise(resolve => server.once('close', resolve));
        proc.emit('SIGTERM');
        await ended;
    });
    const socket = net.createConnection(ppSocket);
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    async function reply() {
        for (;;) {
            const { value, done } = await lines.next();
            assert.equal(done, false);
            const msg = JSON.parse(value);
            if (!msg.update) return msg;
        }
    }
    async function command(extra) {
        socket.write(JSON.stringify({ op: 'hide-iterio-seat-buttons', ...extra }) + '\n');
        return reply();
    }
    assert.ok((await reply()).state);
    reportHeat(Object.fromEntries(keys.map(key => [key, { level: 2, max: 4 }])));
    await new Promise(setImmediate);
    assert.deepEqual(inputs, ['/var/opt/pp-data-overlays/settings.json']);
    assert.deepEqual(calls, [], 'the other tool keeps its seat buttons while this one has none on screen');
    assert.deepEqual(await command({ key: 'driver.wheel' }), { error: 'Unexpected seat button arguments' });
    assert.deepEqual(calls, []);
    assert.equal((await command()).state.notice, 'IterioDev Overlays is not running');
    assert.deepEqual(calls, [keys]);

    const requests = [];
    const snapshot = { slots: [{}, {}, {}, {}], car: { seats: { driver: { heat: true }, passenger: { heat: true } } },
        settings: { seats: true, show: { [keys[0]]: 'on', [keys[1]]: 'auto', 'driver.wheel': 'on' } } };
    let rejectRequest = false;
    const iterio = net.createServer(peer => {
        const respond = () => peer.write(JSON.stringify({ state: snapshot }) + '\n');
        respond();
        createInterface({ input: peer }).on('line', line => {
            const request = JSON.parse(line);
            requests.push(request);
            if (rejectRequest) return peer.end();
            if (request.op === 'set') Object.assign(snapshot.settings.show, request.settings.show);
            respond();
        });
    });
    await new Promise(resolve => iterio.listen(iterioSocket, resolve));
    try {
        assert.equal((await command()).state.notice, 'IterioDev seat buttons hidden');
        assert.equal((await command()).state.notice, 'No active IterioDev seat buttons');
        assert.deepEqual(requests, [{ op: 'get' }, { op: 'set', settings: { show: {
            'driver.heat': 'off', 'passenger.heat': 'off' } } }, { op: 'get' }]);
        assert.equal(snapshot.settings.show['driver.wheel'], 'on');
        rejectRequest = true;
        assert.deepEqual(await command(), { error: 'Could not confirm IterioDev seat button settings' });
    } finally { await new Promise(resolve => iterio.close(resolve)); }
});

test('the service tells the strip whether a seat tap was sent to the car', async () => {
    const config = load('./config');
    const proc = serviceProcess();
    const server = Object.assign(new EventEmitter(), { listen(_, ready) { ready(); }, close() {} });
    const succeeded = (...args) => args.pop()();
    const asked = [], saved = [], permission = [];
    const screens = [];
    let sent = true;
    let open = 'driver.heat';
    let gesture, requestOpen;
    const dependencies = {
        net: { createServer: () => server },
        fs: { chmod: succeeded, chown: succeeded, unlink: (_, done) => done(Object.assign(new Error('absent'), { code: 'ENOENT' })) },
        './widget-client': { startWidget: ({onEnabled}) => ({ offer(){}, close(){}, toggle(){ permission.push(true); onEnabled(true); } }) },
        './config': { ...config, save: async (_, state) => saved.push(state.widget), load: async () => config.defaults(), registryUid: async () => 12227, installedApps: async () => [] },
        './navigation': () => ({ close() {}, current: async () => { screens.push('current screen'); throw new Error('No screen in this test'); } }),
        './m-mode-transport': () => ({ start() {}, close() {}, request() {} }),
        './app-icons': { createAppIcons: () => ({ replace() { return []; }, close() {} }) },
        './oe-icons': { scan: async () => {}, makeIcons: glyphs => glyphs, dropIcons() {} },
        './climate': () => ({ start() {}, close() {}, revision() {}, tap(key) { asked.push(key); return sent; },
            pending: key => key === open }),
        '/var/opt/mgu-render/current/mgu_render_client.js': { RenderClient: class {} },
        './strip': { startStrip: (createClient, onGesture, onStatus, clock, heatRevision, heatPending) => {
            gesture = onGesture;
            requestOpen = heatPending;
            return { shown: () => false, setHeatIcons() {}, setAppIcons() {}, replace() {}, close() {} };
        } },
    };
    const start = serviceEntry({ process: proc, module: { exports: {} }, console: { info() {}, warn() {} }, setTimeout, clearTimeout,
        setInterval, clearInterval, require: id => dependencies[id] || load(id) });
    await start();
    try {
        assert.equal(gesture('widget',false),false);
        await new Promise(resolve=>setImmediate(resolve));
        assert.deepEqual(saved,[]);
        assert.deepEqual(permission,[true]);
        assert.deepEqual(asked,[]);
        assert.deepEqual(screens,[]);
        // The strip paints over a seat's LED strip the moment this answer is true.
        assert.equal(gesture('driver.heat', false), true);
        sent = false; // Another request is still open, or the car is not ready.
        assert.equal(gesture('passenger.heat', false), false);
        assert.deepEqual(asked, ['driver.heat', 'passenger.heat']);

        // The strip stays painted for as long as the manager has that seat's request with the car.
        assert.deepEqual([requestOpen('driver.heat'), requestOpen('passenger.heat')], [true, false]);
        open = '';
        assert.equal(requestOpen('driver.heat'), false);

        // A shortcut is not a heat request. Holding the first shortcut saves the screen now showing.
        sent = true;
        assert.equal(gesture(0, true), false);
        await new Promise(setImmediate);
        assert.deepEqual(screens, ['current screen'], 'a shortcut press reaches the shortcut controller');
        assert.deepEqual(asked, ['driver.heat', 'passenger.heat'], 'a shortcut press asks nothing of the heaters');
    } finally { proc.emit('SIGTERM'); }
});

const SEAT_KEYS = ['driver.heat', 'passenger.heat'];
const PRESS = '{"op":"hide-iterio-seat-buttons"}\n';

async function until(condition, message) {
    const end = process.hrtime.bigint() + 5000000000n;
    while (!condition() && process.hrtime.bigint() < end) await new Promise(setImmediate);
    assert.ok(condition(), message);
}

// Another overlay tool on a socket of its own. It greets with its status and answers get and set as
// the real one does, each line after the given delay. A silent one accepts the connection and says nothing.
async function otherTool(t, settings, delay) {
    const folder = mkdtempSync(path.join(tmpdir(), 'pp-other-tool-'));
    const tool = { socketPath: path.join(folder, 'ctl.sock'), peers: [], sets: [], settings };
    const wait = setTimeout; // The real timer, also where a test takes over the clock afterwards.
    const server = net.createServer(peer => {
        tool.peers.push(peer);
        peer.on('error', () => {});
        if (!settings) return;
        const status = () => wait(() => { if (!peer.destroyed) peer.write(JSON.stringify({ state: { settings } }) + '\n'); }, delay);
        createInterface({ input: peer }).on('line', line => {
            const message = JSON.parse(line);
            if (message.op === 'set') { tool.sets.push(message.settings); Object.assign(settings.show, message.settings.show); }
            status();
        });
        status();
    });
    await new Promise(resolve => server.listen(tool.socketPath, resolve));
    t.after(async () => {
        for (const peer of tool.peers) peer.destroy();
        await new Promise(resolve => server.close(resolve));
        rmSync(folder, { recursive: true, force: true });
    });
    return tool;
}

// The real service with a strip that has on the screen what the test says, and another tool that answers as the test says.
function guardedService(answer) {
    const config = load('./config');
    const proc = serviceProcess();
    const server = Object.assign(new EventEmitter(), { listen(_, ready) { ready(); }, close() {} });
    const succeeded = (...args) => args.pop()();
    const intervals = [];
    const asked = [];
    const notes = [];
    // corrected: by how many milliseconds the car's clock has been set forward (or back) since the start.
    const run = { asked, notes, running: 0, most: 0, onScreen: [], corrected: 0 };
    const dependencies = {
        net: { createServer(handler) { run.connect = handler; return server; } },
        fs: { chmod: succeeded, chown: succeeded, unlink: (_, done) => done(Object.assign(new Error('absent'), { code: 'ENOENT' })) },
        './config': { ...config, load: async () => config.defaults(), registryUid: async () => 12227, installedApps: async () => [] },
        './navigation': () => ({ close() {} }),
        './m-mode-transport': () => ({ start() {}, close() {}, request() {} }),
        './app-icons': { createAppIcons: () => ({ replace() { return []; }, close() {} }) },
        './oe-icons': { scan: async (_, closing, offered, found) => { for (const key of offered) found(key, key); },
            makeIcons: glyphs => glyphs, dropIcons() {} },
        './climate': changed => { run.reportHeat = changed; return { start() {}, close() {}, revision() {}, tap() { return false; } }; },
        '/var/opt/mgu-render/current/mgu_render_client.js': { RenderClient: class {} },
        './strip': { startStrip: (createClient, onGesture, onStatus, clock, heatRevision, heatPending, onSeatShown) => {
            run.stripStatus = onStatus;
            run.show = (...keys) => {
                // As the real strip: one surface after the other appears within a tick, and it tells
                // about a seat that appears, not about the wheel or a shortcut.
                for (const key of keys) {
                    if (run.onScreen.includes(key)) continue;
                    run.onScreen.push(key);
                    if (SEAT_KEYS.includes(key)) onSeatShown(key);
                }
            };
            run.hide = (key) => { run.onScreen = run.onScreen.filter(shown => shown !== key); };
            return { shown: key => run.onScreen.includes(key), setHeatIcons() {}, setAppIcons() {}, replace() {},
                close() { run.onScreen = []; } };
        } },
        './iterio-seats': { hideIterioSeatButtons: async (keys, options) => {
            asked.push(Array.from(keys));
            run.most = Math.max(run.most, ++run.running);
            try {
                // As the real module: a request names heated seats and nothing else.
                if (!keys.length || keys.some(key => !SEAT_KEYS.includes(key))) throw new Error('Seat setup requires supported heated-seat buttons');
                return await answer(Array.from(keys), options);
            } finally { run.running--; }
        } },
    };
    const start = serviceEntry({ process: proc, module: { exports: {} },
        console: { info: (...line) => notes.push('info ' + line.join(' ')), warn: (...line) => notes.push('warn ' + line.join(' ')) },
        setTimeout, clearTimeout, Date: { now: () => Date.now() + run.corrected }, clearInterval() {},
        setInterval(callback, delay) { intervals.push({ callback, delay }); return intervals.length; },
        require: id => dependencies[id] || load(id) });
    run.journal = () => notes.filter(note => note.includes('IterioDev'));
    run.settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
    run.fiveSeconds = async () => {
        for (const { callback, delay } of intervals) if (delay === 5000) callback();
        await run.settle();
    };
    // A connection from the Settings page.
    run.settings = () => {
        const replies = [];
        const client = Object.assign(new EventEmitter(), {
            replies,
            setEncoding() {},
            write(line) { replies.push(JSON.parse(line)); },
            destroy() { this.destroyed = true; this.emit('close'); },
        });
        run.connect(client);
        return client;
    };
    run.stop = () => proc.emit('SIGTERM');
    run.start = start;
    return run;
}

test('the service keeps the other overlay tool off every seat button it has on the screen', async () => {
    const [driver, passenger] = SEAT_KEYS;
    const wheel = 'driver.wheel';
    let result = { present: true, changed: [] };
    const service = guardedService(async () => result);
    await service.start();
    try {
        service.reportHeat({ [driver]: { level: 0, max: 4 }, [wheel]: { level: 0, max: 1 } });
        for (const status of ['connecting', 'ready', 'unavailable', 'unsupported', 'restart-needed', 'ready']) {
            service.stripStatus(status);
            await service.fiveSeconds();
        }
        assert.deepEqual(service.asked, [], 'the other tool keeps its seat buttons until this one has its own on the screen');

        result = { present: true, changed: [driver] };
        service.show(wheel, driver);
        await service.settle();
        assert.deepEqual(service.asked, [[driver]], 'asked at once, for the seat on the screen and never for the steering wheel');
        assert.deepEqual(service.notes.filter(note => note.includes('IterioDev')),
            ['info PP DATA Overlays switched off IterioDev seat buttons: driver.heat']);

        result = { present: true, changed: [] };
        service.show(passenger);
        await service.settle();
        assert.deepEqual(service.asked.at(-1), [driver, passenger], 'a seat that appears later is handled at once');
        const before = service.asked.length;

        // The other tool can be restarted, reset or switched back on at any time.
        await service.fiveSeconds();
        assert.deepEqual(service.asked.slice(before), [[driver, passenger]], 'the check repeats every five seconds');

        service.hide(driver);
        await service.fiveSeconds();
        assert.deepEqual(service.asked.at(-1), [passenger], 'a seat that has left the screen is left to the other tool');

        service.stripStatus('restart-needed'); // The renderer closed another surface. The passenger seat is still shown.
        const closed = service.asked.length;
        await service.fiveSeconds();
        assert.deepEqual(service.asked.slice(closed), [[passenger]], 'the check goes by the seat on the screen, not by the other surfaces');

        service.hide(passenger);
        const idle = service.asked.length;
        await service.fiveSeconds();
        assert.equal(service.asked.length, idle, 'nothing is switched off while this tool has no seat button on the screen');
        assert.equal(service.notes.filter(note => note.includes('IterioDev')).length, 1, 'an unchanged result is not logged again');

        service.show(passenger);
        await service.settle();
        assert.equal(service.asked.length, idle + 1, 'the check resumes with the button');
    } finally { service.stop(); }
    const stopped = service.asked.length;
    service.show(driver);
    await service.fiveSeconds();
    assert.equal(service.asked.length, stopped, 'a stopped service asks nothing');
});

test('a seat that leaves the screen during a check is not switched off in the other tool', async () => {
    const [driver, passenger] = SEAT_KEYS;
    let allowed;
    const service = guardedService(async (keys, options) => {
        allowed = options.isReady;
        return { present: true, changed: [] };
    });
    await service.start();
    try {
        service.reportHeat({ [driver]: { level: 1, max: 4 }, [passenger]: { level: 0, max: 4 } });
        service.show(driver, passenger);
        await service.settle();
        // The other tool is asked for its choices first. Each seat is confirmed again before it is switched off.
        assert.deepEqual([allowed(driver), allowed(passenger)], [true, true]);
        service.hide(passenger);
        assert.deepEqual([allowed(driver), allowed(passenger)], [true, false]);
    } finally { service.stop(); }
    assert.deepEqual([allowed(driver), allowed(passenger)], [false, false], 'a stopping service changes nothing');
});

test('a seat button that appears during a check is handled right after it', async () => {
    const [driver, passenger] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const service = guardedService(async () => {
        await held;
        return { present: true, changed: [] };
    });
    await service.start();
    try {
        service.show(driver);
        await service.settle();
        service.show(passenger);
        await service.settle();
        assert.deepEqual(service.asked, [[driver]], 'one check at a time');
        release();
        await service.settle();
        assert.deepEqual(service.asked, [[driver], [driver, passenger]], 'the new seat does not wait for the five-second check');
    } finally { service.stop(); }
});

test('a failing seat button check is reported once and tried again', async () => {
    const [driver] = SEAT_KEYS;
    let fail = 'Unexpected reply from IterioDev Overlays';
    const service = guardedService(async () => {
        if (fail) throw new Error(fail);
        return { present: false, changed: [] };
    });
    await service.start();
    try {
        service.reportHeat({ [driver]: { level: 2, max: 4 } });
        service.show(driver);
        await service.settle();
        await service.fiveSeconds();
        await service.fiveSeconds();
        assert.equal(service.asked.length, 3, 'the check keeps running after a failure');
        assert.deepEqual(service.notes.filter(note => note.includes('IterioDev')),
            ['warn PP DATA IterioDev seat buttons: Unexpected reply from IterioDev Overlays'], 'the same failure is logged once');
        fail = '';
        await service.fiveSeconds();
        fail = 'Unexpected reply from IterioDev Overlays';
        await service.fiveSeconds();
        assert.equal(service.notes.filter(note => note.includes('Unexpected reply')).length, 2, 'a failure after a good check is news again');
    } finally { service.stop(); }
});

test('the Settings button waits for a running seat button check instead of failing', async () => {
    const [driver, passenger] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const service = guardedService(async () => {
        await held;
        return { present: true, changed: [] };
    });
    await service.start();
    await service.settle();
    try {
        const client = service.settings();
        assert.ok(!client.destroyed);
        service.reportHeat({ [driver]: { level: 1, max: 4 } });
        service.show(driver);
        await service.settle();
        assert.equal(service.asked.length, 1, 'the automatic check is under way');
        client.emit('data', '{"op":"hide-iterio-seat-buttons"}\n');
        await service.settle();
        assert.equal(service.asked.length, 1, 'the request from Settings waits its turn');
        release();
        await service.settle();
        assert.equal(service.most, 1, 'the other tool is never asked twice at once');
        assert.deepEqual(service.asked, [[driver], [driver, passenger]], 'the button asks for both seats, whatever is on the screen');
        assert.equal(client.replies.at(-1).state.notice, 'No active IterioDev seat buttons');
    } finally { service.stop(); }
});

test('a Settings request nobody waits for any more is not sent to the other tool', async () => {
    const [driver] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const service = guardedService(async () => {
        await held;
        return { present: true, changed: [] };
    });
    await service.start();
    await service.settle();
    try {
        const gone = service.settings();
        const stays = service.settings();
        service.show(driver);
        await service.settle();
        gone.emit('data', '{"op":"hide-iterio-seat-buttons"}\n');
        stays.emit('data', '{"op":"hide-iterio-seat-buttons"}\n');
        await service.settle();
        gone.destroy(); // Settings was left while its request waited behind the check.
        service.stop(); // Then the service is stopped with the other request still waiting.
        release();
        await service.settle();
        assert.deepEqual(service.asked, [[driver]], 'neither waiting request opens a connection');
    } finally { service.stop(); }
});

test('seat buttons that appear in the same strip tick are checked in one request', async () => {
    const [driver, passenger] = SEAT_KEYS;
    const service = guardedService(async keys => ({ present: true, changed: keys }));
    await service.start();
    try {
        service.show(driver, passenger);
        await service.settle();
        assert.deepEqual(service.asked, [[driver, passenger]], 'one request names both seats, so the other tool stores its settings once');
        assert.deepEqual(service.journal(), ['info PP DATA Overlays switched off IterioDev seat buttons: driver.heat, passenger.heat']);
    } finally { service.stop(); }
});

test('however often a check is called for while one runs, one more follows it', async () => {
    const [driver, passenger] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const service = guardedService(async () => {
        await held;
        return { present: true, changed: [] };
    });
    await service.start();
    try {
        service.show(driver);
        await service.settle();
        service.show(passenger);
        await service.fiveSeconds();
        await service.fiveSeconds();
        assert.deepEqual(service.asked, [[driver]]);
        release();
        await service.settle();
        assert.deepEqual(service.asked, [[driver], [driver, passenger]], 'the checks called for meanwhile do not queue up in front of a Settings request');
    } finally { service.stop(); }
});

test('a check waiting its turn still covers the seat that stayed when the other one left', async () => {
    const [driver, passenger] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let calls = 0;
    const service = guardedService(async (keys, options) => {
        if (!calls++) await held;
        // As the real module: a button is switched off only for a seat that is still wanted.
        return { present: true, changed: keys.filter(options.isReady) };
    });
    await service.start();
    await service.settle();
    try {
        const client = service.settings();
        client.emit('data', PRESS);
        await service.settle();
        service.show(driver, passenger); // Both seats appear while the request from Settings is with the other tool.
        await service.settle();
        service.hide(passenger);
        release();
        await service.settle();
        assert.deepEqual(service.asked, [[driver, passenger], [driver, passenger]]);
        assert.equal(service.journal().at(-1), 'info PP DATA Overlays switched off IterioDev seat buttons: driver.heat');
    } finally { service.stop(); }
});

test('the journal says once what a check found at the other tool', async () => {
    const [driver] = SEAT_KEYS;
    let result = { present: false, changed: [] };
    const service = guardedService(async () => result);
    await service.start();
    try {
        service.show(driver);
        await service.settle();
        await service.fiveSeconds();
        assert.deepEqual(service.journal(), ['info PP DATA Overlays: IterioDev Overlays is not running']);

        result = { present: true, changed: [] };
        await service.fiveSeconds();
        await service.fiveSeconds();
        assert.deepEqual(service.journal().slice(1), ['info PP DATA Overlays: IterioDev seat buttons are already off']);

        result = { present: true, changed: [driver] }; // Turned on again in that tool's own app.
        await service.fiveSeconds();
        result = { present: true, changed: [] };
        await service.fiveSeconds();
        assert.deepEqual(service.journal().slice(2), ['info PP DATA Overlays switched off IterioDev seat buttons: driver.heat'],
            'off after a switch-off is not news');

        result = { present: false, changed: [] };
        await service.fiveSeconds();
        assert.deepEqual(service.journal().slice(3), ['info PP DATA Overlays: IterioDev Overlays is not running'], 'the tool going away is news');
    } finally { service.stop(); }
});

test('a check whose seat left the screen says nothing about the other tool', async () => {
    const [driver] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const service = guardedService(async (keys, options) => {
        await held;
        // As the real module: a button that is on is left alone once its seat is no longer wanted.
        return { present: true, changed: keys.filter(options.isReady) };
    });
    await service.start();
    try {
        service.show(driver);
        await service.settle();
        service.hide(driver);
        release();
        await service.settle();
        assert.deepEqual(service.journal(), [], 'a button left on is not reported as already off');
    } finally { service.stop(); }
});

test('a check whose seat left the screen while it waited its turn says nothing about the other tool', async () => {
    const [driver] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const service = guardedService(async () => {
        await held;
        return { present: true, changed: [] };
    });
    await service.start();
    await service.settle();
    try {
        service.settings().emit('data', PRESS); // With the other tool, which is running.
        await service.settle();
        service.show(driver);
        await service.settle();
        service.hide(driver);
        release();
        await service.settle();
        assert.equal(service.asked.length, 1, 'the check is not sent');
        assert.deepEqual(service.journal(), [], 'a tool that was not asked is not reported as not running');
    } finally { service.stop(); }
});

test('the check after one whose seat left the screen says what it found', async () => {
    const [driver] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let on = true;
    const service = guardedService(async (keys, options) => {
        await held;
        // As the real module, which asks about a seat only where the other tool's button is on.
        return { present: true, changed: on ? keys.filter(options.isReady) : [] };
    });
    await service.start();
    try {
        service.show(driver);
        await service.settle();
        service.hide(driver);
        release();
        await service.settle();
        assert.deepEqual(service.journal(), []);
        on = false; // Switched off in that tool's own app meanwhile.
        service.show(driver);
        await service.settle();
        assert.deepEqual(service.journal(), ['info PP DATA Overlays: IterioDev seat buttons are already off']);
    } finally { service.stop(); }
});

test('a switch-off from the Settings button is written to the journal too', async () => {
    const [, passenger] = SEAT_KEYS;
    const service = guardedService(async () => ({ present: true, changed: [passenger] })); // The other one was off already.
    await service.start();
    await service.settle();
    try {
        const client = service.settings();
        client.emit('data', PRESS);
        await service.settle();
        assert.equal(client.replies.at(-1).state.notice, 'IterioDev seat buttons hidden');
        assert.deepEqual(service.journal(), ['info PP DATA Overlays switched off IterioDev seat buttons: passenger.heat']);
    } finally { service.stop(); }
});

test('a press on the Settings button that switches nothing off writes nothing to the journal', async () => {
    let result = { present: false, changed: [] };
    const service = guardedService(async () => result);
    await service.start();
    await service.settle();
    try {
        const client = service.settings();
        client.emit('data', PRESS);
        await service.settle();
        assert.equal(client.replies.at(-1).state.notice, 'IterioDev Overlays is not running');
        result = { present: true, changed: [] };
        client.emit('data', PRESS);
        await service.settle();
        assert.equal(client.replies.at(-1).state.notice, 'No active IterioDev seat buttons');
        assert.deepEqual(service.journal(), []);
    } finally { service.stop(); }
});

test('a request to the other tool that fails after the service was stopped writes nothing to the journal', async () => {
    const [driver] = SEAT_KEYS;
    for (const fromSettings of [false, true]) {
        let fail;
        const held = new Promise((resolve, reject) => { fail = reject; });
        const service = guardedService(() => held);
        await service.start();
        await service.settle();
        try {
            if (fromSettings) service.settings().emit('data', PRESS);
            else service.show(driver);
            await service.settle();
            assert.equal(service.asked.length, 1, 'the request is with the other tool');
            service.stop();
            fail(new Error('IterioDev Overlays did not confirm seat setup'));
            await service.settle();
            assert.deepEqual(service.journal(), []);
        } finally { service.stop(); }
    }
});

test('a request from a Settings page that was left is not sent while the service keeps running', async () => {
    const [driver] = SEAT_KEYS;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const service = guardedService(async () => {
        await held;
        return { present: true, changed: [] };
    });
    await service.start();
    await service.settle();
    try {
        const gone = service.settings();
        service.show(driver);
        await service.settle();
        gone.emit('data', PRESS);
        await service.settle();
        gone.destroy(); // Settings was left while its request waited behind the check.
        release();
        await service.settle();
        assert.deepEqual(service.asked, [[driver]]);
    } finally { service.stop(); }
});

test('a Settings request made during a check is answered inside the four seconds the app waits', async t => {
    const [driver] = SEAT_KEYS;
    const tool = await otherTool(t); // Frozen: it accepts the connection and never says anything.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { hideIterioSeatButtons } = load('./iterio-seats');
    const service = guardedService((keys, options) => hideIterioSeatButtons(keys, { ...options, socketPath: tool.socketPath }));
    await service.start();
    await service.settle();
    try {
        const client = service.settings();
        service.show(driver);
        await until(() => tool.peers.length === 1, 'the automatic check reaches the other tool');
        client.emit('data', PRESS); // Pressed just as the check began.
        await service.settle();
        t.mock.timers.tick(1000);
        await until(() => tool.peers.length === 2, 'one second after the press the check has been given up and the request is on its way');
        t.mock.timers.tick(2400);
        await service.settle();
        assert.ok(!client.replies.some(reply => reply.error), 'the request itself keeps its full 2.5 s');
        t.mock.timers.tick(100);
        await until(() => client.replies.some(reply => reply.error), 'the request is answered 3.5 s after the press');
        assert.deepEqual(client.replies.at(-1), { error: 'Could not confirm IterioDev seat button settings' });
        assert.ok(!client.destroyed, 'Settings stays connected');
    } finally { service.stop(); }
});

test('a Settings request behind another one is still answered inside the four seconds the app waits', async t => {
    const tool = await otherTool(t); // Frozen.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { hideIterioSeatButtons } = load('./iterio-seats');
    const service = guardedService((keys, options) => hideIterioSeatButtons(keys, { ...options, socketPath: tool.socketPath }));
    await service.start();
    await service.settle();
    try {
        const first = service.settings();
        first.emit('data', PRESS);
        await until(() => tool.peers.length === 1, 'the first request reaches the other tool');
        t.mock.timers.tick(300);
        first.destroy(); // The Settings page is left with its request under way,
        t.mock.timers.tick(300);
        const second = service.settings(); // opened again, and the button is pressed once more.
        second.emit('data', PRESS);
        await service.settle();
        t.mock.timers.tick(1900);
        await until(() => tool.peers.length === 2, 'the first request has run out and the second is on its way');
        t.mock.timers.tick(1500);
        await service.settle();
        assert.ok(!second.replies.some(reply => reply.error), 'it gets what is left of its 3.5 s');
        t.mock.timers.tick(100);
        await until(() => second.replies.some(reply => reply.error), 'the second press is answered 3.5 s after it was made');
        assert.deepEqual(second.replies.at(-1), { error: 'Could not confirm IterioDev seat button settings' });
        assert.ok(!second.destroyed, 'Settings stays connected');
    } finally { service.stop(); }
});

// Two Settings pages press the button together. The first request is with the other tool until the test lets it go.
async function twoPresses(t) {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const limits = [];
    t.mock.timers.enable({ apis: ['Date'] });
    const service = guardedService(async (keys, options) => {
        limits.push(options.timeoutMs);
        if (limits.length === 1) await held;
        return { present: true, changed: [] };
    });
    await service.start();
    await service.settle();
    const first = service.settings();
    const second = service.settings();
    first.emit('data', PRESS);
    second.emit('data', PRESS);
    await service.settle();
    assert.deepEqual(limits, [2500], 'the second request waits behind the first');
    return { service, second, limits, release };
}

test('a Settings request whose time ran out before its turn is answered without asking the other tool', async t => {
    const { service, second, limits, release } = await twoPresses(t);
    try {
        t.mock.timers.tick(3500); // Nothing is left of its 3.5 s.
        release();
        await service.settle();
        assert.deepEqual(limits, [2500], 'not sent, and not with a limit of nothing either');
        assert.deepEqual(second.replies.at(-1), { error: 'Could not confirm IterioDev seat button settings' });
        assert.deepEqual(service.journal(), ['warn PP DATA IterioDev seat buttons: IterioDev Overlays did not confirm seat setup']);
    } finally { service.stop(); }
});

test('a Settings request whose page was left and whose time ran out is dropped without a word', async t => {
    const { service, second, limits, release } = await twoPresses(t);
    try {
        second.destroy();
        t.mock.timers.tick(3600);
        release();
        await service.settle();
        assert.deepEqual(limits, [2500]);
        assert.deepEqual(service.journal(), [], 'nobody waits for it, so there is no failure to report');
    } finally { service.stop(); }
});

for (const [correction, direction] of [[-2000, 'back'], [5000, 'forward']]) {
    test('a car clock set ' + direction + ' while a Settings request waits its turn leaves it the time it had', async t => {
        const { service, second, limits, release } = await twoPresses(t);
        try {
            t.mock.timers.tick(2400); // The first request ends after 2.4 s.
            service.corrected += correction;
            release();
            await service.settle();
            assert.deepEqual(limits, [2500, 1100], 'the second request gets what is left of its 3.5 s, as timers count them');
            assert.equal(second.replies.at(-1).state.notice, 'No active IterioDev seat buttons');
        } finally { service.stop(); }
    });
}

test('a check that waited behind a Settings request for longer than its own limit still asks the other tool', async t => {
    const [driver] = SEAT_KEYS;
    const { service, limits, release } = await twoPresses(t);
    try {
        service.show(driver);
        await service.settle();
        t.mock.timers.tick(1500);
        release();
        await service.settle();
        assert.deepEqual(service.asked, [SEAT_KEYS, SEAT_KEYS, [driver]]);
        assert.equal(limits[2], 1000, 'a check has no time to answer by. It gets its full second.');
    } finally { service.stop(); }
});

test('the automatic check switches the button off in a tool that takes a moment to answer', async t => {
    const [driver, passenger] = SEAT_KEYS;
    const tool = await otherTool(t, { show: { [driver]: 'auto', [passenger]: 'auto' } }, 100);
    const { hideIterioSeatButtons } = load('./iterio-seats');
    const service = guardedService((keys, options) => hideIterioSeatButtons(keys, { ...options, socketPath: tool.socketPath }));
    await service.start();
    try {
        service.show(driver);
        await until(() => service.journal().length > 0, 'the check has ended');
        assert.deepEqual(service.journal(), ['info PP DATA Overlays switched off IterioDev seat buttons: driver.heat']);
        assert.deepEqual(tool.settings.show, { [driver]: 'off', [passenger]: 'auto' });
    } finally { service.stop(); }
});

test('the journal names the button switched off in the other tool, also when that tool is set to a right-hand drive car', async t => {
    const [driver, passenger] = SEAT_KEYS;
    // That tool then draws its passenger button on the spot of this service's driver seat.
    const tool = await otherTool(t, { side: 'right', show: { [driver]: 'auto', [passenger]: 'auto' } }, 0);
    const { hideIterioSeatButtons } = load('./iterio-seats');
    const service = guardedService((keys, options) => hideIterioSeatButtons(keys, { ...options, socketPath: tool.socketPath }));
    await service.start();
    try {
        service.show(driver);
        await until(() => service.journal().length > 0, 'the check has ended');
        assert.deepEqual(tool.sets, [{ show: { [passenger]: 'off' } }]);
        assert.deepEqual(service.journal(), ['info PP DATA Overlays switched off IterioDev seat buttons: passenger.heat']);
    } finally { service.stop(); }
});

test('Settings shows the renderer status the strip reports', async () => {
    const service = guardedService(async () => ({ present: false, changed: [] }));
    await service.start();
    await service.settle();
    try {
        const client = service.settings();
        assert.equal(client.replies.at(-1).state.render, 'connecting');
        for (const status of ['ready', 'restart-needed', 'unavailable', 'ready']) {
            service.stripStatus(status);
            assert.equal(client.replies.at(-1).state.render, status);
        }
    } finally { service.stop(); }
});

test('Store activation needs both PP DATA and PP FUEL registration confirmations', () => {
    const { activation } = require('../tools/pp-data-overlays/activate');
    const prefix = 'drop-in loaded /var/opt/pp-data-overlays/current/cluster-render.d/';
    const data = prefix + 'ppdata.conf';
    const fuel = prefix + 'ppfuel.conf';
    assert.deepEqual(activation(() => ['header', data, fuel, 'other'].join('\n')), {});
    assert.deepEqual(activation(() => [fuel, data].join('\r\n')), {});
    for (const read of [() => '', () => { throw new Error('missing status'); },
        () => data, () => fuel, () => data + '\n' + fuel.replace('loaded', 'skipped'),
        () => fuel + '\n' + data + '.old', () => data + '\n' + fuel.replace('pp-data-overlays', 'another-tool')]) {
        assert.match(activation(read).reboot, /Restart the head unit.*PP DATA.*PP FUEL/);
    }
});
