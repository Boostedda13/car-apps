'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

class Renderer extends EventEmitter {
    constructor(connected) {
        super();
        this.connected = connected;
        this.ready = false;
        this.waiting = false;
        this.claims = [];
        this.frames = 0;
    }

    connect() {}
    handshake(fingers = false) {
        this.connected = this.ready = true;
        this.emit('ready', { w: 2880, h: 960 }, { touch: true, fingers });
    }
    fingers(on) { this.fingerEvents = on; }
    close() { this.closed = true; }
    place(placement) { this.placement = placement; }
    claim(rects) { this.claims = rects; }
    show(visible) { this.visible = visible; }
    frame() { this.waiting = true; this.frames++; }
    ack() { this.waiting = false; this.emit('tick'); }
    tap() { this.emit('touch', 'down', 10, 20); this.emit('touch', 'up', 10, 20); }
}

function fixture(connected = true, count = 1) {
    const filename = path.resolve(__dirname, '../tools/pp-data-overlays/strip.js');
    const clients = [];
    const states = [];
    const taps = [];
    const module = { exports: {} };
    let now = 0;
    let tick;
    vm.runInNewContext(readFileSync(filename, 'utf8'), {
        module, require: createRequire(filename), setTimeout, clearTimeout,
        setInterval(callback) { tick = callback; return callback; },
        clearInterval() { tick = null; },
    }, { filename });
    const strip = module.exports.startStrip(() => {
        const client = new Renderer(connected);
        clients.push(client);
        return client;
    }, (...args) => taps.push(args), (state) => states.push(state), () => now);
    strip.replace(count, Array.from({ length: count }, () => ({ empty: true })));
    return {
        strip, clients, states, taps,
        advance(steps) {
            for (let i = 0; i < steps; i++) { now += 800; tick(); }
        },
        wake() { now += 30000; tick(); },
    };
}

test('an accepted connection that omits READY is retired and cannot deliver stale callbacks', () => {
    const run = fixture();
    const [first] = run.clients;
    try {
        run.advance(19); // Cold-start delay ends before the handshake timeout starts.
        assert.equal(run.clients.length, 1);
        run.advance(8);
        assert.equal(run.clients.length, 2);
        assert.equal(first.closed, true);
        assert.deepEqual(run.states, ['connecting', 'unavailable']);

        first.handshake();
        first.ack();
        first.tap();
        assert.equal(first.placement, undefined);
        assert.deepEqual(run.taps, []);

        const replacement = run.clients[1];
        replacement.handshake();
        assert.equal(replacement.frames, 1);
        replacement.ack();
        first.emit('close');
        replacement.tap();
        assert.deepEqual(run.taps, [[0, false]]);
        assert.equal(run.states.at(-1), 'ready');
    } finally { run.strip.close(); }
    assert.ok(run.clients.every((client) => client.closed && !client.claims.length));
});

test('simultaneous stalls retire only one control per strip tick', () => {
    const run = fixture(true, 2);
    const [first, second] = run.clients;
    try {
        run.advance(27);
        assert.equal(run.clients.length, 3);
        assert.equal(first.closed, true);
        assert.equal(second.closed, undefined);
        run.advance(1);
        assert.equal(run.clients.length, 4);
        assert.equal(second.closed, true);
        run.advance(1);
        assert.equal(run.clients.length, 4);
    } finally { run.strip.close(); }
});

test('a refused connection retains the renderer client and its native reconnect loop', () => {
    const run = fixture(false);
    try {
        run.advance(80);
        assert.equal(run.clients.length, 1);
        assert.equal(run.states.at(-1), 'unavailable');
        run.clients[0].handshake();
        assert.equal(run.clients[0].frames, 1);
        assert.equal(run.states.at(-1), 'ready');
    } finally { run.strip.close(); }
});

test('a missing frame acknowledgement recovers after the wake grace and removes the old claim', () => {
    const run = fixture();
    const [first] = run.clients;
    try {
        first.handshake();
        run.advance(19);
        assert.equal(first.frames, 1);
        assert.equal(first.waiting, true);
        assert.equal(first.claims.length, 1);

        run.wake();
        assert.equal(first.visible, false);
        assert.equal(first.claims.length, 0);
        run.advance(19);
        assert.equal(run.clients.length, 1);
        assert.equal(first.visible, true);
        run.advance(5);
        assert.equal(run.clients.length, 2);
        assert.equal(first.closed, true);
        assert.equal(first.claims.length, 0);

        const replacement = run.clients[1];
        replacement.handshake();
        assert.equal(replacement.frames, 1);
        replacement.ack();
        run.advance(2);
        assert.equal(replacement.frames, 2);
        assert.equal(run.states.at(-1), 'ready');
    } finally { run.strip.close(); }
});

test('a shortcut opens only on its own release and survives a catalog redraw while held', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const run = fixture();
    const [client] = run.clients;
    try {
        client.handshake(true);
        run.advance(19);
        client.ack();
        assert.equal(client.fingerEvents, true);
        run.strip.replace(1, [{ missing: true }], {}, [], ['app A']);
        client.emit('finger', 'down', 1, 10, 20);
        client.emit('touch', 'up', 10, 20); // The same release can also arrive on the legacy wire channel.
        client.emit('finger', 'up', 2, 10, 20);
        assert.deepEqual(run.taps, []);
        run.strip.replace(1, [{ missing: false }], {}, [], ['app A']);
        client.emit('finger', 'up', 1, 10, 20);
        assert.deepEqual(run.taps, [[0, false]]);

        client.emit('finger', 'down', 3, 10, 20);
        t.mock.timers.tick(1000);
        client.emit('finger', 'cancel', 3, 10, 20);
        assert.deepEqual(run.taps, [[0, false]], 'a cancelled hold never saves');

        client.emit('finger', 'down', 4, 10, 20);
        t.mock.timers.tick(1000);
        client.emit('finger', 'up', 4, 10, 20);
        assert.deepEqual(run.taps, [[0, false], [0, true]]);

        client.emit('finger', 'down', 5, 10, 20);
        run.strip.replace(1, [{ missing: false }], {}, [], ['app B']);
        client.emit('finger', 'up', 5, 10, 20);
        assert.deepEqual(run.taps, [[0, false], [0, true]], 'a press never opens a replacement app');
    } finally { run.strip.close(); }
});
