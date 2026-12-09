'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { EngineDashboard } = require('../package/renderer/dashboard');
const Overlays = require('../package/data/overlays');

async function fixture(withDial) {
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
    rhmi.getByName = (name) => ({ ENGINE: screen, DIAL_EDITOR: withDial && editor, DIAL_SAVE: withDial && save })[name];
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
            if (id === 'oap-sdk/src/someip/someipBuilders') return { buildAndInitTypedProxy: async () => ({
                statusRotaryEncoderState: {
                    subscribe: async (listener) => { notifyDial = listener; },
                    getValue: async () => ({ frontRotaryEncoderOperation: 0 }),
                },
            }) };
            if (id.endsWith('/renderer/dashboard.js')) return { EngineDashboard: Dashboard };
            return load(id);
        },
    }, { filename });
    app.telemetry = { show() {}, hide() {} };
    await app.setup();
    await new Promise(setImmediate);
    const rotate = (knob) => notifyDial({ frontRotaryEncoderOperation: knob });
    return { app, screen, editor, save, rotate, transitions, timers, shown: () => frameShows };
}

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
        for (const [sample, expected] of [[5599.75, undefined], [5600, 0], [7000, 7],
            [7400, 9], [7900, 9], [6400, 4], [5599, undefined], [6599.75, 4]]) {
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
    assert.equal(frame.frame, 9, 'the first fresh reading selects the current RPM band immediately');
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
