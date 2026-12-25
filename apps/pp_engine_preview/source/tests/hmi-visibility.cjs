'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync, writeFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { EngineDashboard } = require('../package/renderer/dashboard');
const { CODE_LIST, ContentGrid, SCREEN } = require('../package/renderer/pages');
const { RenderClient } = require('../package/renderer/kit/renderd');
const { Recorder } = require('../package/renderer/kit/record');
const Overlays = require('../package/data/overlays');

async function fixture(withDial, tasu) {
    // The real app waits for a trusted preference file or completed recovery
    // before allowing diagnostics. Keep each test independent of installed data.
    const dir = mkdtempSync(path.join(tmpdir(), 'pp-rhmi-'));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, 'pp-settings.json'), '{}');
    let app;
    let frameShows = 0;
    let notifyDial;
    const transitions = [];
    const screen = new EventEmitter();
    screen.updateResources = async () => {};
    const editor = new EventEmitter();
    editor.updateResources = async () => {};
    const save = Object.assign(new EventEmitter(), { getId: () => 1002 });
    const rhmi = new EventEmitter();
    const native = { ENGINE: screen, DIAL_EDITOR: withDial && editor, DIAL_SAVE: withDial && save };
    if (tasu) {
        const layout = require('../package/rhmiData/uiDescriptions/ID8/uiDescription.json').containers[1].components;
        for (const [id, component] of Object.entries(layout)) {
            if (component.name.startsWith('TAB_')) native[component.name] = Object.assign(new EventEmitter(), { getId: () => Number(id) });
        }
    }
    rhmi.getByName = (name) => native[name];
    rhmi.openState = async (name) => { transitions.push(['open', name]); };
    rhmi.closeState = async (name) => { transitions.push(['close', name]); };
    const timers = new Map();
    const show = function (visible) { this.visible = visible; if (visible) frameShows++; };

    class OnlineApp extends EventEmitter {
        constructor() {
            super();
            this.rhmiApplication = rhmi;
            this.appDescription = { application: { entryPoints: [{}] } };
            app = this;
        }
        start() { return Promise.resolve(); }
        async initialized() {}
        getEntryPoints() { return []; }
    }
    class Dashboard extends EngineDashboard {
        sendFrame() {}
        show() {
            if (!this.client) this.client = { ready: true, visible: false, show, close() {} };
            if (!this.client.visible) this.client.show(true);
        }
    }

    const filename = path.resolve(__dirname, '../src/main.js');
    const load = createRequire(filename);
    vm.runInNewContext(readFileSync(filename, 'utf8'), {
        __dirname: path.resolve(__dirname, '../package/javascript'),
        console,
        setTimeout(callback, delay) { const id = Symbol(); timers.set(id, { callback, delay }); return id; },
        clearTimeout(id) { timers.delete(id); },
        require(id) {
            if (id === 'oap-sdk/src/core/OnlineApp.js') return OnlineApp;
            if (id === 'oap-sdk/src/someip/someipBuilders') return { buildAndInitTypedProxy: async (name) =>
                tasu && name === 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu' ? tasu : ({
                statusRotaryEncoderState: {
                    subscribe: async (listener) => { notifyDial = listener; },
                    getValue: async () => ({ frontRotaryEncoderOperation: 0 }),
                },
            }) };
            if (id.endsWith('/data/features.js')) {
                const { Features } = load(id);
                return { Features: class extends Features {
                    constructor(connect, _, ...args) { super(connect, dir, ...args); }
                } };
            }
            if (id.endsWith('/renderer/dashboard.js')) return { EngineDashboard: tasu ? EngineDashboard : Dashboard };
            return load(id);
        },
    }, { filename });
    if (!tasu) app.telemetry = { show() {}, hide() {} };
    await app.setup();
    await new Promise(setImmediate);
    const rotate = (knob) => notifyDial({ frontRotaryEncoderOperation: knob });
    return { app, screen, editor, save, rotate, transitions, timers, shown: () => frameShows };
}

// Hold real Features/Faults operations at discovery or read so the RHMI/renderer
// lifecycle can change independently of the vehicle's reply timing.
async function faultFixture(t) {
    const setup = await fixture(false);
    const { app, timers } = setup;
    const directory = mkdtempSync(path.join(tmpdir(), 'pp-fault-entry-'));
    app.features.faults.dataDirectory = directory;
    app.features.faults.historyFile = path.join(directory, 'scan.json');
    const scans = t.mock.method(app.features.faults, 'start');
    const paints = t.mock.method(app, 'paint');
    app.telemetry.faultBlockReason = () => ({ text: 'Vehicle is moving', tone: 'warning' });
    const diagnostics = app.features.diagnostics;
    diagnostics.tick = () => {};
    const requests = [];
    for (const method of ['identifyFaultUnits', 'scanFaults']) {
        diagnostics[method] = (preflight, report) => {
            preflight();
            return new Promise((resolve) => requests.push({ method, report, resolve }));
        };
    }
    const frames = [];
    app.dashboard.content = new ContentGrid(1);
    app.dashboard.sendFrame = function () {
        if (this.frame.page === 'faults') {
            this.content.update(this.frame);
            this.rendered = this.content;
        }
        frames.push(this.frame);
    };
    const pulse = () => app.paint({}, Date.now());
    function flushRepaint() {
        const paints = Array.from(timers).filter(([, timer]) => timer.delay === 50);
        assert.equal(paints.length, 1, 'module changes share one scheduled frame');
        const [[id, timer]] = paints;
        timers.delete(id);
        timer.callback();
    }
    t.after(() => {
        app.features.faults.cancel();
        app.dashboard.hide();
        rmSync(directory, { recursive: true, force: true });
    });
    return { ...setup, requests, frames, scans, paints, pulse, flushRepaint };
}

test('RHMI Settings → Engine and a short foreground interruption both reread the physical DME map', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
    let slot = 0, receive;
    const requests = [];
    const tasu = {
        sendTasuResponse: { subscribe(callback) { receive = callback; } },
        sendTasuRequest({ targetAddress, serviceID, udsData }) {
            const bytes = Array.from(udsData);
            const header = Array(9).fill(0);
            header[6] = targetAddress;
            let reply;
            if (serviceID === 0x22 && bytes.length === 2 && bytes[0] === 0xf1 && bytes[1] === 0x01) {
                requests.push('software');
                reply = [0x62, 0xf1, 0x01, ...Array(17).fill(0), 8, 0, 0, 0x5d, 0x55, 1, 0, 0];
            } else if (serviceID === 0x23) {
                assert.deepEqual(bytes, [0x24, 0xb0, 0, 0x60, 0xfd, 0, 1]);
                requests.push('slot ' + slot);
                reply = [0x63, slot];
            } else {
                reply = serviceID === 0x01 ? [0x41, bytes[0], 0] : [0x7f, serviceID, 0x31];
            }
            receive({ errorCode: 'NO_ERROR', udsResponse: header.concat(reply) });
            return 'REQUEST_PENDING';
        },
    };
    t.mock.method(RenderClient.prototype, 'connect', function () {
        this.version = 3;
        this.ready = true;
        this.emit('ready', SCREEN);
    });
    const { app, screen } = await fixture(false, tasu);
    app.features.display.mhdStrip = true;
    const reads = t.mock.method(app.features.diagnostics, 'readMhdMap');
    const frames = [];
    const text = t.mock.method(Recorder.prototype, 'text');
    t.mock.method(RenderClient.prototype, 'frame', () => {
        const frame = app.dashboard.frame;
        const mhd = frame.engine && frame.engine.mhd;
        frames.push({ page: frame.page, state: mhd && mhd.status.state, reads: reads.mock.callCount(),
            selected: mhd && mhd.groups[0].controls.filter((c) => c.active).map((c) => c.label) });
        return true;
    });
    t.after(() => {
        screen.emit('visible', { visible: false });
        app.dashboard.hide();
        app.telemetry.hide();
    });
    function pressTab(name) {
        const sourceId = app.rhmiApplication.getByName('TAB_' + name).getId();
        app.rhmiApplication.emit('userEvent', { eventType: 'FOCUS', sourceId, parameterMap: { 0: '1' } });
        app.rhmiApplication.emit('userEvent', { eventType: 'ACTION', sourceId });
    }
    async function waitForRead(map) {
        for (let i = 0; i < 40; i++) {
            await new Promise(setImmediate);
            t.mock.timers.tick(50);
            const frame = frames.at(-1);
            if (frame && frame.page === 'engine' && frame.state === 'read') {
                assert.deepEqual(frame.selected, [String(map)]);
                assert(text.mock.calls.some(({ arguments: [message] }) => message === 'Map ' + map + ' read from DME'));
                return;
            }
        }
        assert.fail('DME map ' + map + ' did not reach the Engine renderer');
    }
    screen.emit('visible', { visible: true });
    await waitForRead(1);
    pressTab('SETTINGS');
    assert.equal(frames.at(-1).page, 'settings');
    slot = 2;
    const first = frames.length;
    pressTab('ENGINE');
    const returning = frames.slice(first).find((frame) => frame.page === 'engine');
    assert.deepEqual(returning, { page: 'engine', state: 'checking', reads: 2, selected: [] },
        'the first Engine frame after Settings queues a fresh read and drops the previous highlight');
    await waitForRead(3);
    screen.emit('focus', { focus: false });
    slot = 3;
    t.mock.timers.tick(50);
    assert(app.focusTimer, 'the 300 ms focus grace period is still active');
    assert.equal(reads.mock.callCount(), 2);
    const reentry = frames.length;
    screen.emit('focus', { focus: true });
    await waitForRead(4);
    assert.deepEqual(frames.slice(reentry).find((frame) => frame.page === 'engine'),
        { page: 'engine', state: 'checking', reads: 3, selected: [] });
    assert.deepEqual(requests, ['software', 'slot 0', 'software', 'slot 2', 'software', 'slot 3']);
});

test('Fault Codes waits for the visible ready dashboard, publishes reply bursts and scans once per visit', async (t) => {
    const { app, screen, timers, requests, frames, scans, pulse, flushRepaint } = await faultFixture(t);
    app.features.select('faults');
    await pulse();
    assert.equal(requests.length, 0, 'a stale telemetry callback while the RHMI screen is closed cannot start a scan');
    screen.emit('visible', { visible: true });
    const client = app.dashboard.client;
    client.ready = false;
    await pulse();
    client.ready = true;
    client.visible = false;
    await pulse();
    assert.equal(requests.length, 0, 'both renderer readiness and visibility are required');
    client.visible = true;
    await pulse();
    await pulse();
    assert.deepEqual(requests.map((request) => request.method), ['identifyFaultUnits']);

    const snapshot = () => frames.at(-1).content.faults;
    const [discovery] = requests;
    const beforeBurst = frames.length;
    discovery.report(0x12, Buffer.from('62f150000111', 'hex'));
    discovery.report(0x18, Buffer.from('62f150000222', 'hex'));
    discovery.report(0x40, Buffer.from('62f150000333', 'hex'));
    assert.equal(frames.length, beforeBurst);
    flushRepaint();
    assert.equal(frames.length, beforeBurst + 1);
    assert.deepEqual(snapshot().units.map((unit) => [unit.address, unit.status]),
        [[0x12, 'Detected'], [0x18, 'Detected'], [0x40, 'Detected']]);
    discovery.resolve(new Map());
    await new Promise(setImmediate);
    const read = requests[1];
    assert.equal(read.method, 'scanFaults');
    read.report(0x12, Buffer.from('7f1978', 'hex'));
    read.report(0x18, Buffer.from('5902ff', 'hex'));
    flushRepaint();
    assert.deepEqual(snapshot().units.map((unit) => unit.status), ['Response pending', 'No codes reported', 'Reading...']);
    read.resolve(new Map());
    await scans.mock.calls[0].result;
    flushRepaint();
    assert.deepEqual(snapshot().units.map((unit) => unit.status), ['No fault response', 'No codes reported', 'No fault response']);
    await pulse();
    await pulse();
    assert.equal(requests.length, 2, 'completion and repeated telemetry cannot issue another read this visit');
    assert.equal(timers.size, 0);
});

test('manual Scan takes precedence and tab changes or visibility loss retire replies and queued paints', async (t) => {
    const { app, screen, timers, requests, frames, scans, paints, pulse, flushRepaint } = await faultFixture(t);
    screen.emit('visible', { visible: true });
    await pulse();
    const act = (id) => app.dashboard.onAction(id, false);
    assert.equal(act('page:faults'), true);
    assert.equal(act('scan'), true, 'manual scan before the first telemetry callback');
    await pulse();
    const first = requests[0];
    assert.equal(requests.length, 1);
    first.report(0x12, Buffer.from('62f150000111', 'hex'));
    first.resolve(new Map());
    await new Promise(setImmediate);
    requests[1].report(0x12, Buffer.from('5902ff', 'hex'));
    requests[1].resolve(new Map());
    await scans.mock.calls[0].result;
    flushRepaint();
    await pulse();
    assert.equal(requests.length, 2, 'a completed manual scan fulfills this visit’s automatic check');
    act('scan');
    requests[2].resolve(new Map());
    await new Promise(setImmediate);
    const retiredRead = requests[3];
    retiredRead.report(0x12, Buffer.from('5902ff12b3042300010050000101500001025000010350', 'hex'));
    act('toggle-entries');
    assert.equal(frames.at(-1).content.faults.showAllEntries, true);
    const firstWindow = frames.at(-1).content.faults;
    assert.deepEqual(firstWindow.codes.map((row) => row.code), ['12B304', '000100', '000101', '000102']);
    const move = 'fault-scroll:' + firstWindow.codeContext + ':0.5';
    const x = CODE_LIST.x + CODE_LIST.w / 2;
    const y = CODE_LIST.y + CODE_LIST.step * 2;
    app.dashboard.touch('down', x, y);
    app.dashboard.touch('move', x, y - CODE_LIST.step / 2);
    app.dashboard.touch('up', x, y - CODE_LIST.step / 2);
    assert.equal(frames.at(-1).content.faults.codeOffset, 0.5, 'a swipe across the right panel repaints the real app');
    assert.deepEqual(frames.at(-1).content.faults.codes.map((row) => row.code), ['12B304', '000100', '000101', '000102', '000103']);
    act('page:fuel');
    const afterExit = paints.mock.callCount();
    flushRepaint();
    retiredRead.report(0xe9, Buffer.from('5902ff', 'hex'));
    retiredRead.resolve(new Map());
    await new Promise(setImmediate);
    assert.equal(paints.mock.callCount(), afterExit, 'the pending fault repaint cannot update another tab');
    assert.equal(timers.size, 0);

    assert.equal(act('page:faults'), true);
    let readyAt = Date.now() + 5000;
    Object.defineProperty(app.features.diagnostics, 'faultScanReadyAt', { get: () => readyAt });
    await pulse();
    assert.equal(requests.length, 4, 'wait for the canceled wire request to settle');
    assert.equal(frames.at(-1).content.faults.showAllEntries, false, 'a new visit opens on pending and confirmed faults');
    assert.deepEqual(frames.at(-1).content.faults.codes, [], 'an active-only record cannot leak from the previous view');
    assert.equal(frames.at(-1).content.faults.codeOffset, 0, 'a new visit starts at the top even while waiting for the wire');
    act(move);
    assert.equal(frames.at(-1).content.faults.codeOffset, 0, 'late touch events cannot move the new visit');
    readyAt = 0;
    await pulse();
    const reentered = requests[4];
    assert.deepEqual(requests.map((request) => request.method),
        ['identifyFaultUnits', 'scanFaults', 'identifyFaultUnits', 'scanFaults', 'identifyFaultUnits']);
    assert.deepEqual(frames.at(-1).content.faults.units.map((unit) => [unit.address, unit.status]), [[0x12, 'Detecting...']]);
    reentered.report(0x40, Buffer.from('62f150000333', 'hex'));
    app.emit('changeVisibility', { visible: false });
    const afterHome = paints.mock.callCount();
    flushRepaint();
    reentered.report(0x42, Buffer.from('62f150000444', 'hex'));
    reentered.resolve(new Map());
    await new Promise(setImmediate);
    assert.equal(paints.mock.callCount(), afterHome, 'the queued redraw cannot paint over Home');
    assert.equal(timers.size, 0, 'retired responses cannot schedule a hidden frame');
    app.emit('changeVisibility', { visible: true });
    await pulse();
    assert.equal(requests.length, 6);
    assert.deepEqual(frames.at(-1).content.faults.units.map((unit) => unit.address), [0x12, 0x40]);
});

test('factory Home and Climate Menu can leave PP DATA while harmless outside touches keep it open', async () => {
    const { app, screen, timers, shown } = await fixture(false);
    screen.emit('visible', { visible: true });
    const dashboard = app.dashboard;
    const forwardedTouch = (client) => {
        client.visible = false;
        dashboard.rendererClosed(client, true);
    };
    const homeClient = dashboard.client;
    forwardedTouch(homeClient);
    assert.equal(homeClient.visible, true, 'the cached dashboard is restored on the same event turn');
    assert.equal(shown(), 2);
    assert.equal(timers.size, 0);

    app.emit('changeVisibility', { visible: false });
    assert.equal(dashboard.client, null);
    forwardedTouch(homeClient);
    assert.equal(shown(), 2, 'a delayed renderer event cannot re-open the app over Home');

    app.emit('changeVisibility', { visible: true });
    const climateClient = dashboard.client;
    screen.emit('focus', { focus: false });
    forwardedTouch(climateClient);
    assert.equal(climateClient.visible, false, 'the app yields when Climate Menu takes focus');
    assert.deepEqual(Array.from(timers.values(), ({ delay }) => delay), [300]);
    Array.from(timers.values())[0].callback();
    assert.equal(dashboard.client, null);
    screen.emit('focus', { focus: true });
    assert.equal(dashboard.client.visible, true);
    assert.equal(shown(), 4);
});

test('native Back cancels the edit, and a second press confirms and returns to Settings', async () => {
    const { app, screen, editor, save, rotate, transitions, timers } = await fixture(true);
    app.paint = (...latest) => { app.latest = latest; };
    const features = app.features;
    let writes = 0;
    features.saveSettings = () => writes++;
    features.select('settings');
    screen.emit('visible', { visible: true });
    app.latest = [{}];

    const enterEditor = async () => {
        app.openDialEdit('rpm');
        await new Promise(setImmediate);
        screen.emit('focus', { focus: false });
        editor.emit('visible', { visible: true });
        editor.emit('focus', { focus: true });
        assert.equal(app.dialPhase, 'active');
        assert.equal(timers.size, 0);
    };
    try {
        await enterEditor();
        rotate(4);
        assert.equal(features.dialEdit.display.scales.rpm, 8004);
        editor.emit('focus', { focus: false });
        const [timer, wait] = Array.from(timers.entries())[0];
        timers.delete(timer);
        wait.callback();
        assert.equal(app.dashboard.client, null, 'a factory menu can cover a numeric editor');
        rotate(6);
        assert.equal(features.dialEdit.display.scales.rpm, 8004, 'detents over the factory menu cannot change the draft');
        editor.emit('focus', { focus: true });
        app.latest = [{}];
        assert.equal(app.dashboard.client.visible, true);
        editor.emit('visible', { visible: false });
        screen.emit('focus', { focus: true });
        assert.equal(features.dialEdit, null);
        assert.equal(features.display.scales.rpm, 8000);
        assert.equal(writes, 0);
        assert.equal(app.dashboard.client.visible, true);

        await enterEditor();
        rotate(3);
        save.emit('action');
        await new Promise(setImmediate);
        assert.equal(features.display.scales.rpm, 7997);
        assert.equal(writes, 1);
        assert.equal(features.page, 'settings');
        assert.deepEqual(transitions, [['open', 'DIAL_EDITOR'], ['open', 'DIAL_EDITOR'], ['close', 'DIAL_EDITOR']]);
    } finally {
        app.dashboard.hide();
    }
});

test('the foreground PP DATA render loop reconnects Overlays after a transient socket failure', async (t) => {
    const { app, screen } = await fixture(false);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sockets = [];
    const overlays = new Overlays(() => {
        const socket = Object.assign(new EventEmitter(), { setEncoding() {}, write() {}, destroy() { this.destroyed = true; } });
        sockets.push(socket);
        return socket;
    });
    app.features.overlays = overlays;
    app.features.select('settings');
    screen.emit('visible', { visible: true });
    try {
        overlays.enter();
        sockets[0].emit('error', { code: 'EACCES' });
        await app.paint({}, Date.now());
        assert.equal(sockets.length, 1);

        t.mock.timers.tick(1000);
        await app.paint({}, Date.now());
        assert.equal(sockets.length, 2, 'an ordinary foreground update retries the failed connection');
        sockets[1].emit('data', '{"state":{"count":0,"slots":[{},{},{},{}]}}\n');
        assert.equal(overlays.view().shortcutCount, 0);

        app.emit('changeVisibility', { visible: false });
        await app.paint({}, Date.now());
        assert.equal(sockets.length, 2, 'a delayed telemetry update cannot reopen the background socket');
        assert.equal(sockets[1].destroyed, true);
    } finally {
        overlays.leave();
        app.dashboard.hide();
    }
});

test('live Engine art follows actual RPM in either direction and clears on focus or visibility loss', async (t) => {
    const { app, screen } = await fixture(false);
    let now = 10000;
    let since = null;
    let rpm = null;
    let frame;
    app.features.display.shiftPointEncouragement = true;
    app.features.display.shiftStartRpm = 5600;
    app.features.display.shiftOptimalRpm = 7400;
    app.features.display.thresholds.rpm = { alarm: 6800 };
    app.features.diagnostics.tick = () => {};
    app.telemetry = {
        show() {},
        hide() { since = rpm = null; },
        shiftPreviewState(enabled) {
            if (!enabled) { this.hide(); return null; }
            if (since === null) since = now;
            return { at: now, since, rpm, stationary: false };
        },
    };
    app.dashboard.update = (view) => { frame = view.engine.shiftEncouragement; return true; };
    const paint = async (ms = 100) => { now += ms; await app.paint({ rpm: 28900, speed: 640, stage: 'D' }, now); };
    t.after(() => app.dashboard.hide());
    screen.emit('visible', { visible: true });

    for (const [target, event, key] of [
        [screen, 'focus', 'focus'], [screen, 'visible', 'visible'], [app, 'changeVisibility', 'visible'],
    ]) {
        await paint();
        assert.equal(frame, undefined, 'on return, the cached gauge alone cannot select an image');
        for (const [sample, expected] of [[5599.75, undefined], [5600, 0], [7000, 5],
            [7400, 7], [7900, 7], [6400, 3], [5599, undefined], [6599.75, 3]]) {
            rpm = sample;
            await paint();
            assert.equal(frame && frame.frame, expected);
        }
        target.emit(event, { [key]: false });
        await paint(100);
        assert.equal(frame, undefined, 'even an in-flight paint during focus grace cannot restore a frame');
        target.emit(event, { [key]: true });
    }
    await paint(100);
    assert.equal(frame, undefined);
    rpm = 7400;
    await paint();
    assert.equal(frame.frame, 7, 'the first fresh reading selects the current RPM band immediately');
    app.dashboard.client.ready = false;
    await paint();
    assert.equal(frame, undefined);
});

test('Simulate alone collects foreground Engine speed, clears on focus loss, and restarts with fresh zero speed', async (t) => {
    const { app, screen } = await fixture(false);
    let now = 10000;
    let since = null;
    let stationary = null;
    let view;
    const gates = [];
    app.features.diagnostics.tick = () => {};
    app.features.display.thresholds.rpm = { alarm: 5800 };
    app.telemetry = {
        show() {},
        hide() { since = stationary = null; },
        shiftPreviewState(enabled) {
            gates.push(!!enabled);
            if (!enabled) { this.hide(); return null; }
            if (since === null) since = now;
            return { since, at: now, stationary, rpm: 800 };
        },
    };
    app.dashboard.update = (frame) => { view = frame; return true; };
    t.after(() => app.dashboard.hide());
    const paint = async (ms) => { now += ms; await app.paint({ rpm: 3200, speed: 0, stage: 'N' }, now); };
    const act = (id) => app.dashboard.onAction(id);
    screen.emit('visible', { visible: true });
    await paint(0);
    assert.equal(gates.length, 0);
    act('page:settings');
    act('settings:simulate');
    assert.equal(app.features.display.shiftPointEncouragement, false);
    assert.equal(app.features.simulate, true);
    assert.equal(gates.length, 0, 'Settings can arm Simulate without opening an Engine visit');
    act('page:engine');
    await paint(100);
    assert.equal(gates.at(-1), true);
    assert.equal(view.engine.simulationStatus, 'Waiting for vehicle speed');
    stationary = true;
    await paint(100);
    assert.equal(view.engine.shiftEncouragement.frame, 0);
    assert.equal(view.engine.rpm, '800 rpm');
    await paint(1500);
    assert.equal(view.engine.shiftEncouragement.frame, 3);
    screen.emit('focus', { focus: false });
    assert.equal(gates.at(-1), false, 'focus loss clears evidence during the native grace period');
    await paint(100);
    assert.equal(view.engine.shiftEncouragement, undefined);
    screen.emit('focus', { focus: true });
    await paint(100);
    assert.equal(view.engine.simulationStatus, 'Waiting for vehicle speed');
    stationary = false;
    await paint(100);
    assert.equal(view.engine.simulationStatus, 'Simulation paused while moving');
    stationary = true;
    await paint(100);
    assert.equal(view.engine.shiftEncouragement.frame, 0);
    app.dashboard.client.ready = false;
    await paint(100);
    assert.equal(gates.at(-1), false);
    assert.equal(view.engine.shiftEncouragement, undefined);
});

test('native Engine text retains live RPM and explains a missing graphics renderer only for active Simulate', async (t) => {
    const { app, screen } = await fixture(false);
    app.features.diagnostics.tick = () => {};
    app.telemetry.shiftPreviewState = () => null;
    screen.emit('visible', { visible: true });
    app.dashboard.update = () => false;
    app.dashboard.client.ready = false;
    t.after(() => app.dashboard.hide());
    const shown = {};
    for (const key of ['rpm', 'speed']) {
        app.fields[key] = { component: { async setValue(_index, _property, text) { shown[key] = text; } } };
    }
    const paint = () => app.paint({ rpm: 3200, speed: 0 }, 10000);
    await paint();
    assert.equal(shown.rpm, 'Engine speed  800 rpm');
    app.features.select('settings');
    app.features.action('settings:simulate');
    app.features.select('engine');
    await paint();
    assert.equal(shown.rpm, 'Engine speed  800 rpm  |  Simulation needs the graphics renderer');
    assert.equal(shown.speed, 'Speed  0 km/h');
    app.features.display.language = 'es';
    await paint();
    assert.match(shown.rpm, /800 rpm  \|  La simulación requiere el renderizador gráfico$/);
    screen.emit('focus', { focus: false });
    await paint();
    assert.doesNotMatch(shown.rpm, /renderizador/);
    screen.emit('focus', { focus: true });
    app.features.select('settings');
    await paint();
    assert.doesNotMatch(shown.rpm, /renderizador/);
    app.features.action('settings:simulate');
    app.features.select('engine');
    await paint();
    assert.doesNotMatch(shown.rpm, /renderizador/);
    assert.match(shown.rpm, /800 rpm$/);
});

test('RHMI forwards the selected widget across tabs and releases on BMW Home',async () => {
    const {app,screen} = await fixture(false);
    const messages=[];
    app.widget = {target:()=> 'ppfuel', update:(data,permission)=>messages.push({data,permission})};
    screen.emit('visible',{visible:true});
    app.features.diagnostics.tick=()=>{};
    for (const page of ['engine','fuel','transmission','settings','details']) {
        app.features.select(page);
        await app.paint({},Date.now());
        assert.equal(messages.at(-1).data.fuel,true,page);
        assert.equal(messages.at(-1).permission,true);
    }
    app.features.select('settings');
    app.features.diagnostics.setEnabled(false);
    await app.paint({},Date.now());
    assert.equal(messages.at(-1).permission,null);
    app.features.display.diagnosticsEnabled=false;
    await app.paint({},Date.now());
    assert.equal(messages.at(-1).permission,false);
    app.emit('changeVisibility',{visible:false});
    assert.equal(messages.at(-1).data,null);
});
