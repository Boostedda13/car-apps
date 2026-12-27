'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const createMModeTransport = require('../tools/pp-data-overlays/m-mode-transport');
const { defaults } = require('../tools/pp-data-overlays/config');
const { createController } = require('../tools/pp-data-overlays/service');

class Worker extends EventEmitter {
    constructor() {
        super();
        this.connected = true;
        this.messages = [];
        this.kills = 0;
    }
    send(message, callback) { this.messages.push(message); callback(); }
    disconnect() { this.connected = false; this.emit('disconnect'); }
    kill() { this.kills++; }
    closed() { this.emit('exit'); }
}

test('M Mode IPC permits one ROAD or SPORT request and ignores stale replies', async () => {
    const worker = new Worker();
    const events = [];
    const transport = createMModeTransport((event) => events.push(event), () => {}, () => worker);
    transport.start();
    try {
        assert.equal(transport.request('track'), false);
        const request = transport.request('sport');
        assert.deepEqual(worker.messages, [{ id: 1, mode: 'sport', revision: 0 }]);
        assert.equal(transport.request('road'), false);
        worker.emit('message', { id: 2, ok: true });
        assert.equal(transport.request('road'), false);
        worker.emit('message', { event: { type: 'mode', mode: 'sport' }, revision: 9 });
        worker.emit('message', { id: 1, ok: true });
        assert.equal(await request, true);
        assert.deepEqual(events, [{ type: 'mode', mode: 'sport' }]);
        const stopping = transport.request('road');
        assert.deepEqual(worker.messages.at(-1), { id: 2, mode: 'road', revision: 9 });
        transport.close();
        await assert.rejects(stopping, /monitoring stopped/);
        assert.equal(worker.connected, false);
        assert.equal(worker.kills, 0, 'normal stop gives the worker time to finish its release');
    } finally { transport.close(); worker.closed(); }
});

test('a lost worker says whether the head unit slept', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 10000 });
    const workers = [], losses = [];
    const transport = createMModeTransport(() => {}, (slept) => losses.push(slept === true),
        () => { const worker = new Worker(); workers.push(worker); return worker; });
    t.after(() => transport.close());
    const hear = () => workers.at(-1).emit('message', { event: { type: 'availability', ready: true } });
    transport.start();
    hear();
    t.mock.timers.tick(14000); // silent worker while this process keeps running
    assert.deepEqual(losses, [false]);
    workers.at(-1).closed();
    assert.equal(workers.length, 2);
    hear();
    t.mock.timers.setTime(Date.now() + 8 * 3600 * 1000);
    hear(); // a queued message from before the sleep
    assert.deepEqual(losses, [false, true]);
});

test('a real M Mode worker stopped after sleep is replaced', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
    const { fork } = require('node:child_process');
    const { setTimeout: delay } = require('node:timers/promises');
    const children = [];
    let ready = 0;
    const transport = createMModeTransport(() => ready++, () => {}, () => {
        const child = fork(require('node:path').join(__dirname, 'support/ipc-child.cjs'));
        children.push(child);
        return child;
    });
    t.after(() => transport.close());
    transport.start();
    for (let i = 0; i < 200 && !ready; i++) await delay(25);
    assert.ok(ready, 'the first worker never answered');
    t.mock.timers.setTime(40000);
    for (let i = 0; i < 80 && children.length < 2; i++) await delay(25);
    assert.equal(children.length, 2);
    assert.equal(children[0].connected, false);
});

test('a retired M Mode worker cannot publish events or overlap its replacement', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const workers = [];
    const events = [];
    let losses = 0;
    const transport = createMModeTransport((event) => events.push(event), () => losses++, () => {
        const worker = new Worker();
        workers.push(worker);
        return worker;
    });
    transport.start();
    try {
        const [first] = workers;
        const inflight = transport.request('road');
        first.disconnect();
        await assert.rejects(inflight, /disconnected/);
        t.mock.timers.tick(5000);
        assert.equal(workers.length, 1);
        assert.equal(first.kills, 1);
        assert.equal(losses, 1);
        first.closed();
        t.mock.timers.tick(5000);
        assert.equal(workers.length, 2);
        const second = workers[1];
        first.emit('message', { event: { type: 'mode', mode: 'sport' } });
        second.emit('message', { event: { type: 'mode', mode: 'road' } });
        assert.deepEqual(events, [{ type: 'mode', mode: 'road' }]);
    } finally {
        transport.close();
        workers.at(-1).closed();
    }
});

test('a queued M selection cannot revive an expired worker before the watchdog runs', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 20000 });
    for (const time of [33001, 10000]) {
        t.mock.timers.setTime(20000);
        const worker = new Worker();
        let losses = 0;
        const events = [];
        const transport = createMModeTransport((event) => events.push(event), () => losses++, () => worker);
        transport.start();
        try {
            t.mock.timers.setTime(time);
            worker.emit('message', { event: { type: 'setup', active: 1, split: true }, revision: 5 });
            assert.deepEqual(events, []);
            assert.equal(losses, 1);
            assert.equal(transport.request('sport'), false);
            assert.deepEqual(worker.messages, []);
        } finally { transport.close(); worker.closed(); }
    }
});

test('a saved link works without the app after the previous trip’s observer exits', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    const children = [];
    const events = [];
    const transport = createMModeTransport((event) => { events.push(event); controller.mModeEvent(event); },
        () => controller.mModeDisconnected(), () => {
        const child = new Worker();
        children.push(child);
        return child;
    });
    const saved = defaults();
    saved.mMode = { enabled: true, m1: 'road', m2: 'sport', off: 'road', bootSport: false };
    const controller = createController(saved, async () => {}, async () => [], {}, () => {}, Date.now,
        undefined, transport.request);
    controller.start();
    transport.start();
    try {
        const first = children[0];
        first.emit('message', { event: { type: 'availability', ready: true }, revision: 4 });
        t.mock.timers.setTime(10000 + 8 * 60 * 60 * 1000);
        first.emit('message', { event: { type: 'setup', active: 1, split: true }, revision: 5 });
        assert.equal(children.length, 1);
        first.closed();
        assert.equal(children.length, 2, 'do not leave a five-second gap for real presses after wake');
        assert.deepEqual(events, [{ type: 'availability', ready: true }]);
        const second = children[1];
        let revision = 0;
        const fresh = (event) => second.emit('message', { event, revision: ++revision });
        fresh({ type: 'availability', ready: false, reason: 'vehicle-condition' });
        assert.equal(controller.view().mMode.reason, 'vehicle-condition');
        assert.deepEqual(controller.view().mMode.settings, saved.mMode);
        fresh({ type: 'availability', ready: true });
        fresh({ type: 'vehicle', awake: true });
        fresh({ type: 'mode', mode: 'road' });
        fresh({ type: 'setup', active: 0, split: true });
        fresh({ type: 'setup', active: 2, split: true });
        t.mock.timers.tick(300);
        assert.deepEqual(second.messages, [{ id: 1, mode: 'sport', revision: 6 }]);
        second.emit('message', { id: 1, ok: true });
        await Promise.resolve();
        fresh({ type: 'mode', mode: 'sport' });
        assert.equal(controller.view().mMode.status, 'ready');
        second.disconnect();
        second.closed();
        assert.equal(children.length, 2, 'ordinary discovery failures still back off');
        t.mock.timers.tick(5000);
        assert.equal(children.length, 3);
    } finally { controller.close(); transport.close(); children.at(-1).closed(); }
});

test('M Mode edits persist alongside normal shortcut settings and never send a mode by themselves', async () => {
    let stored;
    const requests = [];
    const initial = defaults();
    delete initial.mMode; // Old companion settings only store shortcuts.
    const controller = createController(initial, async (state) => { stored = state; }, async () => [], {}, () => {},
        Date.now, undefined, (mode) => { requests.push(mode); return true; });
    try {
        assert.equal(controller.view().mMode.settings.enabled, false);
        assert.ok((await controller.command({ op: 'm-mode', key: 'm1', value: 'invalid' })).error);
        await controller.command({ op: 'm-mode', key: 'm1', value: 'road' });
        await controller.command({ op: 'm-mode', key: 'enabled', value: true });
        await controller.command({ op: 'count', count: 2 });
        await controller.command({ op: 'reset' });
        assert.equal(stored.count, 2);
        assert.equal(stored.slots[0].target.applet, 23);
        assert.deepEqual(stored.mMode, { enabled: true, m1: 'road', m2: 'sport', off: 'road', bootSport: false });
        assert.deepEqual(controller.view().mMode.settings, stored.mMode);
        assert.deepEqual(requests, []);
    } finally { controller.close(); }
});

test('an M Mode edit does not cancel a shortcut waiting for an app to register', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const opens = [];
    let started = false;
    const controller = createController(defaults(), async () => {},
        async () => [{ id: 'pp_engine_preview', applet: 20003 }], {
            async open(route) { opens.push(route); if (!started) throw Error('cold app'); },
            async start() { started = true; },
            async current() { return opens.at(-1); },
        }, () => {});
    try {
        const opening = controller.gesture(0, false);
        await new Promise(setImmediate);
        assert.equal(started, true);
        const result = await controller.command({ op: 'm-mode', key: 'off', value: 'sport' });
        assert.equal(result.state.mMode.settings.off, 'sport');
        t.mock.timers.tick(2000);
        await opening;
        assert.equal(controller.view().navigation, 'ready');
        assert.deepEqual(opens.at(-1), { state: 1, applet: 20003 });
    } finally { controller.close(); }
});

test('M1 reaches the mode worker and the companion waits for factory confirmation', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const worker = new Worker();
    const transport = createMModeTransport((data) => controller.mModeEvent(data),
        () => controller.mModeDisconnected(), () => worker);
    const controller = createController(defaults(), async () => {}, async () => [], {}, () => {},
        Date.now, undefined, transport.request);
    let revision = 0;
    const event = (data) => worker.emit('message', { event: data, revision: ++revision });
    transport.start();
    controller.start();
    try {
        await controller.command({ op: 'm-mode', key: 'enabled', value: true });
        await controller.command({ op: 'm-mode', key: 'm2', value: 'track' });
        event({ type: 'availability', ready: true });
        event({ type: 'vehicle', awake: true });
        event({ type: 'mode', mode: 'road' });
        event({ type: 'setup', active: 0, split: true });
        event({ type: 'setup', active: 1, split: true });
        t.mock.timers.tick(300);
        assert.deepEqual(worker.messages, [{ id: 1, mode: 'sport', revision: 5 }]);
        worker.emit('message', { id: 1, ok: true });
        await Promise.resolve();
        assert.equal(controller.view().mMode.status, 'requested');
        assert.equal(controller.view().mMode.mode, 'road');
        event({ type: 'mode', mode: 'sport' });
        assert.equal(controller.view().mMode.status, 'ready');
        event({ type: 'setup', active: 2, split: true });
        t.mock.timers.tick(300);
        assert.equal(controller.view().mMode.status, 'use-factory-track');
        assert.deepEqual(worker.messages, [{ id: 1, mode: 'sport', revision: 5 }]);
    } finally { controller.close(); transport.close(); worker.closed(); }
});
