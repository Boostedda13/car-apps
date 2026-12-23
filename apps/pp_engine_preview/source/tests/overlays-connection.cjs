'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const Overlays = require('../package/data/overlays');

function fixture() {
    const sockets = [];
    const overlays = new Overlays(() => {
        const socket = new EventEmitter();
        socket.requests = [];
        socket.setEncoding = () => {};
        socket.destroy = () => {
            if (socket.destroyed) return;
            socket.destroyed = true;
            socket.emit('close');
        };
        socket.write = (data) => socket.requests.push(JSON.parse(data));
        sockets.push(socket);
        return socket;
    });
    const fail = (code) => sockets.at(-1).emit('error', Object.assign(new Error(code), { code }));
    const deliver = (reply) => sockets.at(-1).emit('data', JSON.stringify(reply) + '\n');
    const ready = (count = 0) => deliver({ state: { count, slots: [{}, {}, {}, {}] } });
    return { overlays, sockets, fail, deliver, ready };
}

test('the open Overlays panel distinguishes access failure and recovers as the companion socket becomes ready', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { overlays, sockets, fail, ready } = fixture();
    try {
        overlays.enter();
        assert.equal(sockets.length, 1);
        fail('EACCES');
        assert.equal(overlays.view().status, 'PP DATA Overlays access denied');
        t.mock.timers.tick(999);
        overlays.resume();
        assert.equal(sockets.length, 1, 'repeat frames must not reconnect during backoff');
        t.mock.timers.tick(1);
        overlays.resume();
        assert.equal(sockets.length, 2);

        fail('ECONNREFUSED');
        assert.equal(overlays.view().status, 'PP DATA Overlays service unavailable');
        t.mock.timers.tick(1999);
        overlays.resume();
        assert.equal(sockets.length, 2);
        t.mock.timers.tick(1);
        overlays.resume();
        assert.equal(sockets.length, 3);
        ready();
        assert.equal(overlays.view().status, '');
        assert.equal(overlays.view().shortcutCount, 0);

        fail('EPERM');
        assert.equal(overlays.view().status, 'PP DATA Overlays access denied');
        t.mock.timers.tick(1000);
        overlays.resume();
        assert.equal(sockets.length, 4, 'a successful handshake resets the reconnect backoff');
    } finally {
        overlays.leave();
    }
});

test('a clock correction after socket loss still allows a retry on the next visible frame', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let now = 10000;
    t.mock.method(Date, 'now', () => now);
    const { overlays, sockets, fail, ready } = fixture();
    try {
        overlays.enter();
        ready();
        fail('ECONNRESET');
        now -= 3_600_000;
        t.mock.timers.tick(1000);
        overlays.resume();
        assert.equal(sockets.length, 2);
        ready(1);
        assert.equal(overlays.view().shortcutCount, 1);
    } finally {
        overlays.leave();
    }
});

test('leaving Overlays cancels reconnects and re-entering starts with a fresh connection', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { overlays, sockets, fail, ready } = fixture();
    try {
        overlays.enter();
        fail('ENOENT');
        assert.equal(overlays.view().status, 'PP DATA Overlays service unavailable');
        overlays.leave();
        assert.equal(sockets[0].destroyed, true);
        t.mock.timers.tick(30000);
        for (let i = 0; i < 30; i++) overlays.resume();
        assert.equal(sockets.length, 1, 'no connection may outlive the foreground settings panel');
        assert.equal(overlays.view().status, '');
        overlays.enter();
        assert.equal(sockets.length, 2);
        ready();
        assert.equal(overlays.view().shortcutCount, 0);
    } finally {
        overlays.leave();
    }
});

test('an unresponsive Overlays service reports its timeout and discards late data from the old socket', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    const { overlays, sockets, ready } = fixture();
    try {
        overlays.enter();
        t.mock.timers.tick(4000);
        assert.equal(overlays.view().status, 'PP DATA Overlays did not respond');
        assert.equal(sockets[0].destroyed, true);
        t.mock.timers.tick(1000);
        overlays.resume();
        assert.equal(sockets.length, 2);

        sockets[0].emit('data', JSON.stringify({ state: { count: 4, slots: [{}, {}, {}, {}] } }) + '\n');
        assert.equal(overlays.view().shortcutCount, undefined);
        ready();
        assert.equal(overlays.view().shortcutCount, 0);
        assert.equal(overlays.view().status, '');
    } finally {
        overlays.leave();
    }
});

test('an error before the Settings handshake can recover on the next connection', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { overlays, sockets, ready } = fixture();
    try {
        overlays.enter();
        sockets[0].emit('data', '{"error":"Overlays is busy"}\n');
        assert.equal(overlays.view().status, 'Overlays is busy');
        assert.equal(sockets[0].destroyed, true);
        t.mock.timers.tick(1000);
        overlays.resume();
        ready();
        assert.equal(overlays.view().status, '');
        assert.equal(overlays.view().shortcutCount, 0);
    } finally {
        overlays.leave();
    }
});

test('an explicit IterioDev seat preference waits for its own reply and is never replayed on reconnect', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { overlays, sockets, deliver } = fixture();
    const state = { count: 0, slots: [{}, {}, {}, {}] };
    const command = 'hide-iterio-seat-buttons';
    try {
        overlays.enter();
        deliver({ state });
        assert.deepEqual(sockets[0].requests, []);
        overlays.action('overlay:' + command);
        assert.deepEqual(sockets[0].requests, [{ op: command }]);
        const notice = 'IterioDev seat buttons hidden';
        deliver({ update: true, state: { ...state, notice } });
        assert.equal(overlays.view().busy, true);
        assert.equal(overlays.view().iterioSeatResult, '');
        t.mock.timers.tick(4000);
        assert.equal(overlays.view().status, 'PP DATA Overlays did not respond');
        assert.equal(sockets[0].destroyed, true);
        t.mock.timers.tick(1000);
        overlays.resume();
        deliver({ state });
        assert.deepEqual(sockets[1].requests, []);
        sockets[0].emit('data', JSON.stringify({ state: { ...state, notice } }) + '\n');
        assert.equal(overlays.view().iterioSeatResult, '');
        overlays.action('overlay:' + command);
        deliver({ state: { ...state, notice } });
        deliver({ update: true, state });
        assert.equal(overlays.view().iterioSeatResult, notice);
        assert.equal(overlays.view().busy, false);
        assert.deepEqual(sockets[1].requests, [{ op: command }]);
    } finally {
        overlays.leave();
    }
});

test('reconnecting during picker loading allows a fresh destination and icon request', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { overlays, sockets, fail, deliver, ready } = fixture();
    const reconnect = () => {
        fail('ECONNRESET');
        assert.equal(overlays.view().panel, 'settings');
        t.mock.timers.tick(1000);
        overlays.resume();
        ready(1);
        assert.equal(overlays.view().shortcutCount, 1);
        assert.equal(overlays.view().busy, false);
    };
    try {
        overlays.enter();
        ready(1);
        overlays.action('overlay:slot:0');
        assert.deepEqual(sockets[0].requests, [{ op: 'targets' }]);
        assert.equal(overlays.view().busy, true);

        reconnect();
        overlays.action('overlay:slot:0');
        assert.deepEqual(sockets[1].requests, [{ op: 'targets' }]);
        deliver({ targets: { bmw: [{ title: 'Home', state: 1, applet: 1 }], apps: [] } });
        assert.equal(overlays.view().items[0].label, 'Home');
        overlays.action('overlay:pick-icon');
        assert.deepEqual(sockets[1].requests[1], { op: 'icons', q: '', page: 0 });
        assert.equal(overlays.view().busy, true);

        reconnect();
        overlays.action('overlay:slot:0');
        assert.deepEqual(sockets[2].requests, [{ op: 'targets' }]);
        deliver({ targets: { bmw: [{ title: 'Climate Menu', state: 2, applet: 1 }], apps: [] } });
        assert.equal(overlays.view().items[0].label, 'Climate Menu');
        overlays.action('overlay:pick-icon');
        assert.deepEqual(sockets[2].requests[1], { op: 'icons', q: '', page: 0 });
        deliver({ icons: { items: [{ id: 'climate', name: 'Climate', mark: 'C' }], pages: 1 } });
        assert.equal(overlays.view().items[0].label, 'Climate');
    } finally {
        overlays.leave();
    }
});

test('shift-light controls use confirmed companion settings and the visible page', () => {
    const { overlays, sockets, deliver, ready } = fixture();
    const settings = { on: false, hud: true, start: 4500, flash: 6500 };
    const state = { count: 1, slots: [{}, {}, {}, {}], shift: { settings, own: false, renderer: 'connected', layer: 'waiting' } };
    try {
        overlays.enter();
        ready(1);
        overlays.action('overlay:shift:on:toggle');
        assert.equal(overlays.view().shift.hasSettings, false);
        assert.deepEqual(sockets[0].requests, [], 'older companion has no editable shift-light settings');
        deliver({ update: true, state });
        assert.equal(overlays.view().shift.layer, 'waiting');
        assert.equal(overlays.view().shift.renderer, 'connected');
        for (const [key, choice, value] of [['on', 'toggle', true], ['hud', 'toggle', false], ['start', '+', 4600], ['flash', '-', 6400]]) {
            overlays.action(`overlay:shift:${key}:${choice}`);
            assert.deepEqual(sockets[0].requests.shift(), { op: 'shift', key, value });
            assert.notEqual(overlays.view().shift.settings[key], value, 'the request alone does not apply a value');
            overlays.action(`overlay:shift:${key}:${choice}`);
            assert.deepEqual(sockets[0].requests, [], 'pending writes cannot overlap');
            settings[key] = value;
            deliver({ state });
            assert.equal(overlays.view().shift.settings[key], value);
        }
        state.shift.own = true;
        settings.start = settings.flash - 500;
        deliver({ update: true, state });
        assert.equal(overlays.view().shift.controls.start.canPlus, false);
        overlays.action('overlay:shift:hud:toggle');
        overlays.action('overlay:shift:start:+');
        assert.deepEqual(sockets[0].requests, []);
        overlays.action('overlay:slot:0');
        assert.deepEqual(sockets[0].requests.shift(), { op: 'targets' });
        deliver({ targets: {} });
        overlays.action('overlay:shift:on:toggle');
        assert.deepEqual(sockets[0].requests, [], 'picker never submits settings from the overview');
    } finally {
        overlays.leave();
    }
});

test('shift RPM drafts save once and expire on settings or socket changes', () => {
    const { overlays, sockets, deliver, fail } = fixture();
    const settings = { on: true, hud: true, start: 6000, flash: 6500 };
    const state = { count: 0, slots: [{}, {}, {}, {}], shift: { settings, renderer: 'connected' } };
    const begin = () => overlays.startShiftEdit('overlay:shift:flash');
    try {
        overlays.enter();
        deliver({ state });
        let edit = begin();
        assert.ok(overlays.rotateShiftEdit(edit, -2));
        assert.deepEqual(overlays.view().shift.settings, { ...settings, start: 5800, flash: 6300 });
        state.shift.layer = 'shown';
        deliver({ update: true, state });
        assert.equal(overlays.view().shift.editing, 'flash', 'status-only updates preserve the draft');
        assert.ok(overlays.rotateShiftEdit(edit, 2));
        assert.deepEqual(overlays.view().shift.settings, settings);
        overlays.finishShiftEdit(edit, true);
        assert.deepEqual(sockets[0].requests, [], 'returning to the saved value does not write');
        edit = begin();
        overlays.rotateShiftEdit(edit, 1);
        overlays.finishShiftEdit(edit, false);
        assert.deepEqual(overlays.view().shift.settings, settings);
        edit = begin();
        overlays.rotateShiftEdit(edit, 1);
        overlays.finishShiftEdit(edit, true);
        assert.deepEqual(sockets[0].requests.shift(), { op: 'shift', key: 'flash', value: 6600 });
        deliver({ state });
        edit = begin();
        overlays.rotateShiftEdit(edit, 1);
        settings.start = 5900;
        deliver({ update: true, state });
        assert.equal(overlays.view().shift.editing, null);
        overlays.finishShiftEdit(edit, true);
        assert.deepEqual(sockets[0].requests, []);
        edit = begin();
        overlays.rotateShiftEdit(edit, 1);
        state.shift.own = true;
        deliver({ update: true, state });
        overlays.finishShiftEdit(edit, true);
        assert.deepEqual(sockets[0].requests, [], 'a change of factory ownership invalidates the draft');
        edit = begin();
        overlays.rotateShiftEdit(edit, 1);
        fail('ECONNRESET');
        overlays.action('overlay:retry');
        deliver({ state });
        assert.equal(overlays.rotateShiftEdit(edit, 1), false);
        overlays.finishShiftEdit(edit, true);
        assert.deepEqual(sockets[1].requests, []);
    } finally {
        overlays.leave();
    }
});

test('the rendered companion status and retry target follow only the current socket', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { ContentGrid } = require('../package/renderer/pages');
    const { translator } = require('../package/data/language');
    const { overlays, sockets, fail, ready } = fixture();
    const grid = new ContentGrid(1);
    const draw = t.mock.method(grid.recording, 'text');
    const states = ['Connecting to PP DATA Overlays', 'PP DATA Overlays access denied',
        'PP DATA Overlays service unavailable', 'PP DATA Overlays connected'];
    function verify(state, retry) {
        for (const language of ['en', 'es']) {
            const translate = translator(language);
            draw.mock.resetCalls();
            grid.update({ page: 'settings', pages: [], language, content: { overlays: overlays.view() } });
            const labels = draw.mock.calls.map((call) => call.arguments[0]);
            const messages = states.map(translate);
            assert.deepEqual(labels.filter((label) => messages.includes(label)), [translate(state)]);
            assert.equal(grid.targets.some(({ id }) => id === 'overlay:retry'), retry);
        }
    }
    t.after(() => overlays.leave());
    overlays.enter();
    verify(states[0], false);
    fail('EACCES');
    verify(states[1], true);
    t.mock.timers.tick(1000);
    overlays.resume();
    ready();
    verify(states[3], false);
    sockets[0].emit('data', '{"error":"Overlays is busy"}\n');
    verify(states[3], false);
    fail('ECONNREFUSED');
    verify(states[2], true);
});
