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

test('the foreground PP DATA render loop reconnects Overlays after a transient socket failure', async () => {
    const { app, screen } = await fixture(false);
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
        overlays.retryAt = Date.now() + 60000;
        await app.paint({}, Date.now());
        assert.equal(sockets.length, 1);

        overlays.retryAt = 0;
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

test('the Engine sweep clears on focus or visibility loss and re-enters at the first frame', async (t) => {
    const { app, screen } = await fixture(false);
    let now = 10000;
    let since = null;
    let fresh = false;
    let frame;
    app.features.display.shiftPointEncouragement = true;
    app.features.diagnostics.tick = () => {};
    app.telemetry = {
        show() {},
        hide() { since = null; fresh = false; },
        shiftPreviewState(enabled) {
            if (!enabled) { this.hide(); return null; }
            if (since === null) since = now;
            return { at: now, since, stopped: fresh, park: fresh ? true : null };
        },
    };
    app.dashboard.update = (view) => { frame = view.engine.shiftEncouragement; return true; };
    const paint = async (ms) => { now += ms; await app.paint({ rpm: 0, speed: 0 }, now); };
    t.after(() => app.dashboard.hide());
    screen.emit('visible', { visible: true });

    for (const [target, event, key] of [
        [screen, 'focus', 'focus'], [screen, 'visible', 'visible'], [app, 'changeVisibility', 'visible'],
    ]) {
        await paint(100);
        assert.equal(frame, undefined);
        fresh = true;
        await paint(100);
        assert.equal(frame.frame, 0);
        await paint(1500);
        assert.equal(frame.frame, 3);
        target.emit(event, { [key]: false });
        await paint(100);
        assert.equal(frame, undefined, 'even an in-flight paint during focus grace cannot restore a frame');
        target.emit(event, { [key]: true });
    }
    await paint(100);
    assert.equal(frame, undefined);
    fresh = true;
    await paint(100);
    assert.equal(frame.frame, 0);
});
