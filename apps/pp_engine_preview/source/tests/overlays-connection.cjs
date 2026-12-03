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
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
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

test('leaving Overlays cancels reconnects and re-entering starts with a fresh connection', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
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
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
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

test('reconnecting during picker loading allows a fresh destination and icon request', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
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
