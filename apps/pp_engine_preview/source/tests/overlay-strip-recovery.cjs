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
const createClimate = require('../tools/pp-data-overlays/climate');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { assertSeatSurface } = require('./support/seat-surface.cjs');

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

function fixture(connected = true, count = 1, onGesture = () => {}, onSeatShown) {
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
        onGesture(...args);
    }, (state) => states.push(state), () => now, undefined, onSeatShown);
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
        assertSeatSurface(play(driver.words, new Canvas(120, 120)), icons[left][1], 'level two');
        assert.equal(passenger.frames, 1);
    } finally { run.strip.close(); dropIcons(icons); }
});

test('the seat symbol follows only confirmed heat through rapid taps and delayed renderer acknowledgements', () => {
    const key = 'driver.heat';
    const requests = [];
    const worker = new EventEmitter();
    worker.connected = true;
    worker.send = (message, done) => { requests.push(message); done(); };
    worker.kill = () => { worker.connected = false; };
    const manager = createClimate((snapshot) => run.strip.replace(0, [], snapshot), () => worker);
    const run = fixture(true, 0, (key) => manager.tap(key));
    const icons = makeIcons({ [key]: Buffer.alloc(SIZE * SIZE, 255) });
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
    const check = (frame, level, phase) => assertSeatSurface(frame, icons[key][level ? 1 : 0], phase);
    try {
        manager.start();
        run.strip.setHeatIcons(icons);
        confirm(4);
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        check(present(seat), 4, 'Full heat before the tap');
        seat.emit('touch', 'down', 10, 20);
        run.advance(1);
        assert.equal(requests.length, 0, 'holding the seat leaves the confirmed heat level on screen');
        assert.equal(seat.frames, 1, 'holding the seat does not draw press artwork');
        seat.emit('touch', 'up', 10, 20);
        seat.tap();
        assert.deepEqual(requests.map((request) => request.expected.level), [4]);
        run.advance(2); // Submit a duplicate four-level frame and delay its acknowledgement.
        confirm(0);
        worker.emit('message', { done: requests[0].id, success: true });
        seat.tap();
        assert.equal(requests.length, 1, 'the old frame still shows four');
        check(present(seat), 4, 'Queued full-heat frame');
        seat.tap();
        assert.equal(requests.length, 1, 'the zero frame is submitted but has not been presented');
        const off = present(seat);
        check(off, 0, 'First confirmed Off frame');

        seat.tap(); seat.tap();
        assert.deepEqual(requests.map((request) => request.expected.level), [4, 0]);
        run.advance(2);
        check(off, 0, 'Off while awaiting the next heat confirmation');
        confirm(1);
        worker.emit('message', { done: requests[1].id, success: true });
        check(present(seat), 0, 'Queued Off frame');
        check(present(seat), 1, 'First confirmed level-one frame');
    } finally { manager.close(); run.strip.close(); dropIcons(icons); }
});

test('a seat tap changes nothing on the screen until the car confirms', () => {
    const run = fixture(true, 0);
    const icons = makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE, 255) });
    const shows = (client, level, label) => assertSeatSurface(play(client.words, new Canvas(120, 120)), icons['driver.heat'][level ? 1 : 0], label);
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        seat.ack();
        const frames = seat.frames;
        seat.tap();
        assert.deepEqual(run.taps, [['driver.heat', false]]);
        assert.equal(seat.frames, frames, 'the tap submits no frame');
        run.strip.replace(0, [], { 'driver.heat': { level: 4, max: 4 } });
        shows(seat, 4, 'confirmed full heat');
        seat.ack();
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        shows(seat, 0, 'the first Off frame');
    } finally { run.strip.close(); dropIcons(icons); }
});

test('the steering wheel button shrinks while pressed and a tap paints nothing more', () => {
    const run = fixture(true, 0);
    const icons = makeIcons({ 'driver.wheel': Buffer.alloc(SIZE * SIZE, 255) });
    const alphaAt = (client, x, y) => play(client.words, new Canvas(120, 94)).d[(y * 120 + x) * 4 + 3];
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(0, [], { 'driver.wheel': { level: 0, max: 1 } });
        const [wheel] = run.clients;
        wheel.handshake();
        run.advance(19);
        wheel.ack();
        assert.equal(alphaAt(wheel, 37, 42), 153, 'the Off glyph is 84 px wide at rest, at 60 % opacity');
        wheel.emit('touch', 'down', 60, 40);
        assert.equal(alphaAt(wheel, 37, 42), 0, 'a pressed wheel button draws the 78 px glyph');
        wheel.ack();
        wheel.emit('touch', 'up', 60, 40);
        assert.deepEqual(run.taps, [['driver.wheel', false]]);
        assert.equal(alphaAt(wheel, 37, 42), 153, 'the release restores it');
        wheel.ack();
        const frames = wheel.frames;
        run.advance(1);
        assert.equal(wheel.frames, frames, 'waiting for the car draws nothing new');
        for (let y = 85; y < 94; y++) {
            for (let x = 0; x < 120; x++) assert.equal(alphaAt(wheel, x, y), 0, 'an Off wheel has nothing under its glyph at (' + x + ', ' + y + ')');
        }
    } finally { run.strip.close(); dropIcons(icons); }
});

test('the strip says which seat buttons are on the screen and tells when one appears', () => {
    const appeared = [];
    const counted = [];
    const run = fixture(true, 1, undefined, (key) => { appeared.push(key); counted.push(run.strip.shown(key)); });
    const icons = makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE), 'driver.wheel': Buffer.alloc(SIZE * SIZE) });
    const heat = { 'driver.heat': { level: 0, max: 4 }, 'driver.wheel': { level: 0, max: 1 } };
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(1, [{ empty: true }], heat);
        const [shortcut, wheel, seat] = run.clients;
        assert.deepEqual([shortcut.placement, run.clients.length], [undefined, 3]);
        for (const client of run.clients) client.handshake();
        assert.deepEqual([wheel.placement.x, seat.placement.x], [20, 864]);
        assert.equal(run.states.at(-1), 'ready');
        assert.equal(run.strip.shown('driver.heat'), false, 'every surface stays hidden while the head unit starts');
        assert.deepEqual([run.strip.shown('driver.wheel'), run.strip.shown(0)], [false, false]);
        assert.deepEqual(appeared, []);
        run.advance(19);
        assert.equal(seat.visible, true);
        assert.equal(run.strip.shown('driver.heat'), true);
        assert.deepEqual([run.strip.shown('driver.wheel'), run.strip.shown(0)], [true, true], 'the wheel and a shortcut count as shown too');
        assert.deepEqual(appeared, ['driver.heat'], 'told once, and only for a seat');
        assert.deepEqual(counted, [true], 'the seat already counts as shown when its appearance is told');
        assert.equal(run.strip.shown('passenger.heat'), false, 'a seat this strip does not draw');

        run.wake();
        assert.equal(run.strip.shown('driver.heat'), false, 'hidden again while the head unit wakes');
        run.advance(19);
        assert.equal(run.strip.shown('driver.heat'), true);
        assert.deepEqual(appeared, ['driver.heat', 'driver.heat'], 'told again when the seat returns');

        shortcut.emit('closed'); // The renderer closes another surface of this strip.
        assert.equal(run.states.at(-1), 'restart-needed');
        assert.equal(seat.visible, true);
        assert.equal(run.strip.shown('driver.heat'), true, 'the seat is still on the screen');

        seat.emit('closed');
        assert.equal(run.strip.shown('driver.heat'), false, 'a seat surface the renderer closed is off the screen');

        run.strip.replace(1, [{ empty: true }], { 'driver.wheel': heat['driver.wheel'] });
        assert.equal(run.strip.shown('driver.heat'), false, 'a seat the car no longer offers');
        assert.equal(appeared.length, 2);
    } finally { run.strip.close(); dropIcons(icons); }
    assert.equal(run.strip.shown('driver.wheel'), false, 'nothing is on the screen once the strip is closed');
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
