'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Canvas } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');
const { OVERLAY_COLORS } = require('../package/renderer/theme');
const createClimate = require('../tools/pp-data-overlays/climate');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');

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
    frame(record) { this.waiting = true; this.frames++; this.words = record.words().slice(); }
    ack() { this.waiting = false; this.emit('tick'); }
    tap() { this.emit('touch', 'down', 10, 20); this.emit('touch', 'up', 10, 20); }
}

function fixture(connected = true, count = 1, onGesture) {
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
    }, (...args) => {
        taps.push(args);
        if (onGesture) onGesture(...args);
    }, (state) => states.push(state), () => now);
    strip.replace(count, Array.from({ length: count }, () => ({ empty: true })));
    return {
        strip, clients, states, taps,
        advance(steps) {
            for (let i = 0; i < steps; i++) { now += 800; tick(); }
        },
        wake() { now += 30000; tick(); },
        rewind() { now -= 30000; tick(); },
        pause(ms) { now += ms; },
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

test('a backwards clock correction restores a seat after the normal wake grace', () => {
    const run = fixture(true, 0);
    try {
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        seat.ack();
        seat.emit('touch', 'down', 84, 55);
        run.rewind();
        assert.equal(seat.visible, false);
        run.advance(19);
        seat.emit('touch', 'up', 84, 55);
        assert.deepEqual(run.taps, []);
        assert.equal(seat.visible, true);
        seat.ack();
        seat.tap();
        assert.deepEqual(run.taps, [['driver.heat', false]]);
    } finally { run.strip.close(); }
});

test('a seat release buffered across suspend cannot operate the seat before the wake timer runs', () => {
    const run = fixture(true, 0);
    try {
        run.strip.replace(0, [], { 'passenger.heat': { level: 1, max: 4 } });
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        seat.ack();
        seat.emit('touch', 'down', 84, 55);
        run.pause(60000);
        seat.emit('touch', 'up', 84, 55);
        assert.deepEqual(run.taps, []);
        assert.equal(seat.visible, false);
        assert.equal(seat.claims.length, 0);
        run.advance(19);
        seat.ack();
        seat.tap();
        assert.deepEqual(run.taps, [['passenger.heat', false]]);
    } finally { run.strip.close(); }
});

test('fast taps on two seat sockets can finish out of order without consuming a renderer frame', () => {
    const run = fixture(true, 0);
    const left = 'driver.heat', right = 'passenger.heat';
    const status = { [left]: { level: 4, max: 4 }, [right]: { level: 1, max: 4 } };
    const alpha = Buffer.alloc(SIZE * SIZE);
    const icons = makeIcons({ [left]: alpha, [right]: alpha });
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(0, [], status);
        const [driver, passenger] = run.clients;
        driver.handshake();
        passenger.handshake();
        run.advance(19);
        driver.ack();
        passenger.ack();
        // Events are ordered per renderer socket. The passenger's press can arrive before the driver's release.
        driver.emit('touch', 'down', 84, 55);
        passenger.tap();
        driver.emit('touch', 'up', 84, 55);
        assert.deepEqual(run.taps, [[right, false], [left, false]]);
        assert.equal(driver.frames, 1);
        assert.equal(passenger.frames, 1);

        run.strip.replace(0, [], { ...status, [left]: { level: 0, max: 4 } });
        assert.equal(driver.frames, 2, 'the confirmed transition to Off takes the available frame immediately');
        driver.tap();
        run.strip.replace(0, [], { ...status, [left]: { level: 1, max: 4 } });
        run.strip.replace(0, [], { ...status, [left]: { level: 2, max: 4 } });
        assert.equal(driver.frames, 2);
        driver.ack();
        assert.equal(driver.frames, 3, 'intermediate reports coalesce while waiting for the renderer');
        const canvas = play(driver.words, new Canvas(120, 120));
        const row = canvas.d.subarray(99 * 120 * 4, 100 * 120 * 4);
        const colors = [15, 45, 75, 105].map((x) => '#' + Buffer.from(row.subarray(x * 4, x * 4 + 3)).toString('hex'));
        const { heat, heatTrack } = OVERLAY_COLORS.strip;
        assert.deepEqual(colors, [heat, heat, heatTrack, heatTrack].map((color) => color.toLowerCase()));
        assert.equal(passenger.frames, 1);
    } finally { run.strip.close(); dropIcons(icons); }
});

test('seat LED frames survive rapid taps and delayed renderer acknowledgements over a late factory accent', () => {
    const key = 'driver.heat';
    const requests = [];
    const worker = new EventEmitter();
    worker.connected = true;
    worker.send = (message, done) => { requests.push(message); done(); };
    worker.kill = () => { worker.connected = false; };
    const manager = createClimate((snapshot) => run.strip.replace(0, [], snapshot), () => worker);
    const run = fixture(true, 0, (key) => manager.tap(key));
    const icons = makeIcons({ [key]: Buffer.alloc(SIZE * SIZE, 255) });
    // These are factory HMI surfaces, supplied only to the test compositor. The overlay receives no trim image.
    const trim = new Canvas(122, 120).clear('#293848');
    trim.gradientRect(0, 96, 122, 15, [[0, '#1d314a'], [1, '#3c5369']]);
    trim.gradientRect(69, 96, 53, 15, [[0, '#243953'], [1, '#4d6179']]);
    const red = '#ff303b', gray = '#363636';
    const accent = new Canvas(122, 120).blit(trim, 0, 0).fillRect(1, 99, 120, 6, red);
    let revision = 0;
    function confirm(level) {
        worker.emit('message', { snapshot: { [key]: { level, max: 4 } }, revisions: { [key]: ++revision } });
    }
    function present(seat) {
        assert.ok(seat.waiting, 'a submitted frame is ready for the compositor');
        const pixels = play(seat.words, new Canvas(120, 120));
        seat.ack(); // May submit the next frame; the compositor still shows these saved pixels.
        return pixels;
    }
    function composite(pixels, background) {
        return new Canvas(122, 120).blit(background, 0, 0).blit(pixels, 1, 0);
    }
    function check(actual, level, phase) {
        const expected = new Canvas(122, 120).blit(trim, 0, 0);
        if (level > 0) {
            for (const [i, x] of [0, 32, 64, 96].entries()) {
                expected.fillRect(x + 1, 99, 24, 8, i < level ? red : gray);
            }
        }
        for (let y = 98; y <= 107; y++) {
            for (let x = 0; x < 122; x++) {
                const i = 4 * (y * actual.w + x);
                const pixel = actual.d.subarray(i, i + 4);
                const target = expected.d.subarray(i, i + 4);
                if (!pixel.every((channel, j) => channel === target[j])) {
                    assert.deepEqual([...pixel], [...target], phase + ' at seat pixel (' + (x - 1) + ', ' + y + ')');
                }
            }
        }
    }
    try {
        manager.start();
        run.strip.setHeatIcons(icons);
        confirm(4);
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        const beforeTap = composite(present(seat), accent);
        seat.tap(); seat.tap();
        assert.deepEqual(requests.map((request) => request.expected.level), [4]);
        run.advance(2); // Submit a duplicate four-level frame and delay its acknowledgement.
        confirm(0);
        worker.emit('message', { done: requests[0].id, success: true });
        seat.tap();
        assert.equal(requests.length, 1, 'the old frame still shows four');
        const queuedFour = composite(present(seat), accent);
        seat.tap();
        assert.equal(requests.length, 1, 'the zero frame is submitted but has not been presented');
        const off = present(seat);
        const firstOff = composite(off, accent);
        const settledOff = composite(off, trim);

        seat.tap(); seat.tap();
        assert.deepEqual(requests.map((request) => request.expected.level), [4, 0]);
        run.advance(2); // This time the native HMI draws its red accent before the level-one report.
        const beforeConfirmation = composite(off, accent);
        confirm(1);
        worker.emit('message', { done: requests[1].id, success: true });
        const queuedOff = composite(present(seat), accent);
        const firstOn = composite(present(seat), accent);

        // Give the symptom its own assertion independent of bar dimensions or gap styling.
        const firstRow = 4 * (102 * firstOff.w + 1);
        let redPixels = 0;
        for (let i = firstRow; i < firstRow + 4 * 120; i += 4) {
            if (firstOff.d[i] === 255 && firstOff.d[i + 1] === 48 && firstOff.d[i + 2] === 59) redPixels++;
        }
        assert.notEqual(redPixels, 120, 'the first visible Off frame must not flash a continuous 120 px red line');
        check(firstOff, 0, 'the first visible Off frame must restore factory trim');
        check(settledOff, 0, 'the settled Off frame must preserve factory trim');
        check(beforeConfirmation, 0, 'the early native On accent must leave Off trim visible until confirmation');
        check(queuedOff, 0, 'the outstanding Off frame must preserve factory trim');
        check(firstOn, 1, 'the first confirmed On frame must have one hot block and three unlit blocks with factory trim in the gaps');
        check(beforeTap, 4, 'full heat must have four flat blocks with factory trim in the gaps');
        check(queuedFour, 4, 'the queued full-heat frame must preserve the four distinct blocks');
    } finally { manager.close(); run.strip.close(); dropIcons(icons); }
});

test('a seat tap requires its own confirmed level to be on screen from press to release', () => {
    const run = fixture(true, 0);
    const left = 'driver.heat', right = 'passenger.heat';
    const levels = (level) => run.strip.replace(0, [], {
        [left]: { level, max: 4 }, [right]: { level: 0, max: 4 },
    });
    try {
        levels(2);
        const [driver, passenger] = run.clients;
        driver.handshake();
        passenger.handshake();
        run.advance(19);
        driver.tap();
        assert.deepEqual(run.taps, [], 'the first level has yet to be drawn');
        driver.ack();
        passenger.ack();
        run.advance(2); // The duplicate keepalive for level 2 has not been acknowledged.
        driver.tap();
        assert.deepEqual(run.taps, [[left, false]], 'the existing confirmed frame is still visible');
        driver.emit('touch', 'down', 84, 55);
        passenger.emit('touch', 'down', 84, 55);
        levels(3);
        driver.emit('touch', 'up', 84, 55);
        passenger.emit('touch', 'up', 84, 55);
        driver.tap();
        assert.deepEqual(run.taps, [[left, false], [right, false]], 'only the changed seat loses its press');
        driver.ack(); // This ACK was for level 2. Level 3 is now on its way.
        driver.tap();
        assert.equal(run.taps.length, 2);
        driver.ack();
        driver.tap();
        assert.deepEqual(run.taps, [[left, false], [right, false], [left, false]]);
    } finally { run.strip.close(); }
});

test('a release after the renderer takes a control off screen cannot finish the old press', () => {
    const run = fixture();
    const [client] = run.clients;
    try {
        client.handshake(true);
        run.advance(19);
        client.emit('finger', 'down', 1, 10, 20);
        client.emit('state', { onScreen: false });
        client.emit('state', { onScreen: true });
        client.emit('finger', 'up', 1, 10, 20);
        assert.deepEqual(run.taps, []);
        client.emit('finger', 'down', 2, 10, 20);
        client.emit('finger', 'up', 2, 10, 20);
        assert.deepEqual(run.taps, [[0, false]]);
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
