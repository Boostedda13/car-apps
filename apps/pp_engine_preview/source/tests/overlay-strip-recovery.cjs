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
const { checkSeatFrame } = require('./support/check-seat-frame.cjs');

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

function fixture(connected = true, count = 1, onGesture, requestOpen, onSeatShown) {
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
        // The service hands back whether the heat request was sent.
        return onGesture ? onGesture(...args) : undefined;
    }, (state) => states.push(state), () => now, undefined, requestOpen, onSeatShown);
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
        for (const x of [15, 45]) assert.deepEqual([...row.subarray(4 * x, 4 * x + 4)], [255, 48, 59, 255]);
        for (const x of [75, 105]) {
            assert.deepEqual([...row.subarray(4 * x, 4 * x + 4)], [54, 54, 54, 255], 'the two unlit LEDs are painted dark');
        }
        for (const x of [27, 59, 91]) {
            assert.deepEqual([...row.subarray(4 * x, 4 * x + 4)], [1, 4, 8, 255], 'the gaps are painted, never see-through');
        }
        assert.equal(passenger.frames, 1);
    } finally { run.strip.close(); dropIcons(icons); }
});

for (const side of ['driver', 'passenger']) {
    test(side + ' fourth tap keeps four separate LEDs over a red line on the first and settled full-heat frames', (t) => {
        const key = side + '.heat';
        const worker = Object.assign(new EventEmitter(), { connected: true, kill() {} });
        const requests = [];
        worker.send = (message, done) => { requests.push(message); done(); };
        const manager = createClimate(snapshot => run.strip.replace(0, [], snapshot), () => worker);
        const run = fixture(true, 0, key => manager.tap(key));
        const icons = makeIcons({ [key]: Buffer.alloc(SIZE * SIZE, 255) });
        const trim = new Canvas(120, 120).gradientRect(0, 0, 120, 120, [[0, '#202a37'], [1, '#384553']]);
        t.after(() => { manager.close(); run.strip.close(); dropIcons(icons); });
        manager.start();
        run.strip.setHeatIcons(icons);
        function confirm(level, done) {
            worker.emit('message', { snapshot: { [key]: { level, max: 4 } }, revisions: { [key]: level }, done });
        }
        confirm(3);
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        function checkPresented(level, frameNumber) {
            assert.equal(seat.frames, frameNumber);
            const layer = play(seat.words, new Canvas(120, 120));
            const screen = new Canvas(120, 120).blit(trim, 0, 0).fillRect(0, 99, 120, 6, '#ff3031').blit(layer, 0, 0);
            checkSeatFrame(side, level, trim.d, screen.d);
        }
        checkPresented(3, 1);
        const three = seat.words.slice();
        seat.ack();
        seat.emit('touch', 'down', 84, 55);
        assert.equal(seat.frames, 1);
        seat.emit('touch', 'up', 84, 55);
        assert.deepEqual(requests.map(request => request.expected), [{ level: 3, max: 4 }]);
        run.advance(2); // A repeat of level three is in flight when four is confirmed.
        assert.deepEqual(seat.words, three);
        confirm(4, requests[0].id);
        assert.equal(seat.frames, 2);
        assert.deepEqual(seat.words, three);
        seat.ack();
        checkPresented(4, 3);
        seat.ack();
        run.advance(2); // Check the settled level four with no further touch or state change.
        checkPresented(4, 4);
    });
}

test('seat frames light only confirmed LEDs on their own painted strip through rapid taps and delayed renderer acknowledgements', () => {
    const key = 'driver.heat';
    const requests = [];
    const worker = new EventEmitter();
    worker.connected = true;
    worker.send = (message, done) => { requests.push(message); done(); };
    worker.kill = () => { worker.connected = false; };
    const manager = createClimate((snapshot) => run.strip.replace(0, [], snapshot), () => worker);
    const run = fixture(true, 0, (key) => manager.tap(key));
    const icons = makeIcons({ [key]: Buffer.alloc(SIZE * SIZE, 255) });
    // The compositor places each presented frame over the same clean trim.
    const trim = new Canvas(122, 120).clear('#293848');
    trim.gradientRect(0, 96, 122, 15, [[0, '#1d314a'], [1, '#3c5369']]);
    trim.gradientRect(69, 96, 53, 15, [[0, '#243953'], [1, '#4d6179']]);
    const red = '#ff303b';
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
    // painted: the strip is painted while heat is on, and at Off while a tap or the Off report settles.
    function check(frame, level, phase, painted = level > 0) {
        const actual = new Canvas(122, 120).blit(trim, 0, 0);
        if (painted) actual.fillRect(1, 99, 120, 6, '#ff3031'); // A full-length line under the seat.
        actual.blit(frame, 1, 0);
        const expected = new Canvas(122, 120).blit(trim, 0, 0);
        if (painted) expected.fillRect(1, 99, 120, 8, '#010408');
        if (level) {
            [0, 32, 64, 96].forEach((start, i) => expected.fillRect(start + 1, 99, 24, 8, i < level ? red : '#363636'));
        }
        for (let y = 98; y <= 107; y++) {
            for (let x = 0; x < 120; x++) {
                const strip = painted && y >= 99 && y < 107;
                assert.equal(frame.d[4 * (y * frame.w + x) + 3], strip ? 255 : 0,
                    phase + (strip ? ' needs an opaque strip pixel at (' : ' needs a clear pixel at (') + x + ', ' + y + ')');
            }
            const begin = 4 * y * actual.w;
            const end = begin + 4 * actual.w;
            assert.deepEqual(actual.d.subarray(begin, end), expected.d.subarray(begin, end),
                phase + ' must show only the screen, the strip and its LEDs on row ' + y);
        }
    }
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
        check(off, 0, 'First confirmed Off frame', true);

        seat.tap(); seat.tap();
        assert.deepEqual(requests.map((request) => request.expected.level), [4, 0]);
        run.advance(2);
        check(off, 0, 'Off while awaiting the next heat confirmation', true);
        confirm(1);
        worker.emit('message', { done: requests[1].id, success: true });
        check(present(seat), 0, 'Queued Off frame', true);
        check(present(seat), 1, 'First confirmed level-one frame');
    } finally { manager.close(); run.strip.close(); dropIcons(icons); }
});

test('a strip left painted by a tap is not carried across a backwards clock correction', () => {
    const run = fixture(true, 0, () => true); // The heat request was sent.
    const icons = makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE) });
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        seat.ack();
        const stripAlpha = () => play(seat.words, new Canvas(120, 120)).d[(102 * 120 + 60) * 4 + 3];
        assert.equal(stripAlpha(), 0, 'an untouched seat at Off leaves its strip clear');
        seat.tap();
        assert.deepEqual(run.taps, [['driver.heat', false]]);
        assert.equal(stripAlpha(), 255, 'an accepted tap paints the strip at once');
        seat.ack();
        run.rewind(); // The old deadline is now half a minute in the future.
        assert.equal(seat.visible, false);
        run.advance(19);
        assert.equal(seat.visible, true);
        assert.equal(stripAlpha(), 0, 'the seat returns from the wake with a clear strip');
    } finally { run.strip.close(); dropIcons(icons); }
});

for (const [answer, meaning] of [[false, 'is refused'], [undefined, 'gets no answer'], [1, 'gets an answer other than true']]) {
    test('a seat tap that ' + meaning + ' leaves the strip clear', () => {
        const run = fixture(true, 0, () => answer);
        const icons = makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE) });
        try {
            run.strip.setHeatIcons(icons);
            run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
            const [seat] = run.clients;
            seat.handshake();
            run.advance(19);
            seat.ack();
            seat.tap();
            assert.deepEqual(run.taps, [['driver.heat', false]]);
            seat.ack();
            run.advance(1);
            const surface = play(seat.words, new Canvas(120, 120));
            for (let x = 0; x < 120; x++) assert.equal(surface.d[(102 * 120 + x) * 4 + 3], 0, 'no request left, so nothing is painted at column ' + x);
        } finally { run.strip.close(); dropIcons(icons); }
    });
}

test('the steering wheel button shrinks while pressed and an accepted tap paints nothing more', () => {
    let open = false; // The wheel's request is sent on release and stays open.
    const run = fixture(true, 0, () => { open = true; return true; }, () => open);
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
        assert.equal(wheel.frames, frames, 'an open wheel request draws nothing new');
        for (let y = 85; y < 94; y++) {
            for (let x = 0; x < 120; x++) assert.equal(alphaAt(wheel, x, y), 0, 'an Off wheel has nothing under its glyph at (' + x + ', ' + y + ')');
        }
    } finally { run.strip.close(); dropIcons(icons); }
});

test('a seat surface replaced after a silent renderer keeps the strip painted through Off', () => {
    const run = fixture(true, 0);
    const icons = makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE) });
    const stripAlpha = (client) => play(client.words, new Canvas(120, 120)).d[(102 * 120 + 60) * 4 + 3];
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(0, [], { 'driver.heat': { level: 2, max: 4 } });
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        seat.ack();
        run.strip.replace(0, [], { 'driver.heat': { level: 3, max: 4 } });
        assert.equal(seat.waiting, true, 'the renderer never acknowledges this frame');
        run.advance(4);
        run.pause(400);
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } }); // Off is confirmed 400 ms before the replacement.
        run.pause(400);
        run.advance(0);
        assert.equal(run.clients.length, 1);
        run.advance(1);
        assert.equal(run.clients.length, 2, 'four seconds without an acknowledgement replace the surface');
        const replacement = run.clients[1];
        replacement.handshake();
        assert.equal(stripAlpha(replacement), 255, 'the new surface starts with the strip still painted');
        replacement.ack();
        run.advance(3);
        assert.equal(stripAlpha(replacement), 255, '2.8 s after Off');
        replacement.ack();
        run.advance(1);
        assert.equal(stripAlpha(replacement), 0, 'the strip clears once Off has settled');
    } finally { run.strip.close(); dropIcons(icons); }
});

test('a seat surface replaced while its heat request is open starts with the strip painted', () => {
    let open = false;
    const run = fixture(true, 0, () => { open = true; return true; }, () => open);
    const icons = makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE) });
    const stripAlpha = (client) => play(client.words, new Canvas(120, 120)).d[(102 * 120 + 60) * 4 + 3];
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        seat.ack();
        seat.tap(); // Sent to the car. The renderer never acknowledges the frame that follows.
        assert.equal(stripAlpha(seat), 255);
        run.advance(5);
        assert.equal(run.clients.length, 2, 'four seconds without an acknowledgement replace the surface');
        const replacement = run.clients[1];
        replacement.handshake();
        assert.equal(stripAlpha(replacement), 255, 'the car has not answered, so the strip is still painted 4 s after the tap');
        open = false; // The car answers without a change of level.
        replacement.ack();
        run.advance(1);
        assert.equal(stripAlpha(replacement), 0);
    } finally { run.strip.close(); dropIcons(icons); }
});

test('a seat taken away and offered again while its heat request is open returns with the strip painted', () => {
    let open = false;
    const run = fixture(true, 0, () => { open = true; return true; }, () => open);
    const icons = makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE) });
    const stripAlpha = (client) => play(client.words, new Canvas(120, 120)).d[(102 * 120 + 60) * 4 + 3];
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        seat.ack();
        seat.tap(); // Sent to the car, which takes its time.
        assert.equal(stripAlpha(seat), 255);
        seat.ack();
        run.advance(5); // The three-second hold from the tap is over. Only the open request keeps the strip painted.
        assert.equal(stripAlpha(seat), 255);
        seat.ack();
        run.strip.replace(0, [], {}); // The car withdraws the seat for a moment.
        assert.equal(seat.closed, true);
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        assert.equal(run.clients.length, 2, 'the returning seat gets a new surface');
        const again = run.clients[1];
        again.handshake();
        assert.equal(stripAlpha(again), 255, 'the request is still with the car, so the returning seat starts painted');
        open = false; // The car answers without a change of level.
        again.ack();
        run.advance(1);
        assert.equal(stripAlpha(again), 0);
    } finally { run.strip.close(); dropIcons(icons); }
});

test('a seat taken away and offered again after the car answered its tap returns with the strip painted', () => {
    let open = false;
    const run = fixture(true, 0, () => { open = true; return true; }, () => open);
    const icons = makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE) });
    const stripAlpha = (client) => play(client.words, new Canvas(120, 120)).d[(102 * 120 + 60) * 4 + 3];
    try {
        run.strip.setHeatIcons(icons);
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        const [seat] = run.clients;
        seat.handshake();
        run.advance(19);
        seat.ack();
        seat.tap(); // Sent to the car.
        assert.equal(stripAlpha(seat), 255);
        seat.ack();
        run.strip.replace(0, [], {}); // The car withdraws the seat for a moment
        open = false; // and answers the tap meanwhile, without a change of level.
        run.pause(400);
        run.strip.replace(0, [], { 'driver.heat': { level: 0, max: 4 } });
        assert.equal(run.clients.length, 2, 'the returning seat gets a new surface');
        const again = run.clients[1];
        again.handshake();
        assert.equal(stripAlpha(again), 255, 'the hold from the tap belongs to the seat, so the returning seat starts painted');
        again.ack();
        run.advance(3);
        assert.equal(stripAlpha(again), 255, '2.8 s after the tap');
        again.ack();
        run.advance(1);
        assert.equal(stripAlpha(again), 0, 'the strip clears once the hold is over');
    } finally { run.strip.close(); dropIcons(icons); }
});

const SEAT_OFF = { level: 0, max: 4 };
// The middle of a seat surface's strip row: 255 where the plain strip is painted, 0 where it is clear.
const stripPainted = (client) => play(client.words, new Canvas(120, 120)).d[(102 * 120 + 60) * 4 + 3];
const seatIcons = () => makeIcons({ 'driver.heat': Buffer.alloc(SIZE * SIZE), 'passenger.heat': Buffer.alloc(SIZE * SIZE),
    'driver.wheel': Buffer.alloc(SIZE * SIZE) });
// Offers these controls and answers the handshake of every surface made for them.
function offer(run, count, climate) {
    const before = run.clients.length;
    run.strip.replace(count, Array.from({ length: count }, () => ({ empty: true })), climate);
    const made = run.clients.slice(before);
    for (const client of made) client.handshake();
    return made;
}
// A seat at Off on the screen, tapped, with the tap sent to the car.
function tappedSeat(run, key, count = 0) {
    const seat = offer(run, count, { [key]: SEAT_OFF }).at(-1);
    run.advance(19);
    for (const client of run.clients) client.ack();
    seat.tap();
    assert.equal(stripPainted(seat), 255);
    seat.ack();
    return seat;
}

for (const key of ['driver.heat', 'passenger.heat']) {
    test('the hold of ' + key + ' while it is away is not carried across a backwards clock correction', () => {
        const run = fixture(true, 0, () => true);
        const icons = seatIcons();
        try {
            run.strip.setHeatIcons(icons);
            tappedSeat(run, key);
            run.strip.replace(0, [], {}); // The seat is away when the clock is set back.
            run.rewind();
            const [again] = offer(run, 0, { [key]: SEAT_OFF });
            assert.ok(!again.visible, 'hidden while the head unit wakes');
            run.advance(19);
            assert.equal(again.visible, true);
            assert.equal(stripPainted(again), 0, 'a hold timed on the old clock would keep the strip painted for half a minute');
        } finally { run.strip.close(); dropIcons(icons); }
    });
}

test('a clock correction first noticed by a touch discards the hold of a seat that is away', () => {
    const run = fixture(true, 1, () => true);
    const icons = seatIcons();
    try {
        run.strip.setHeatIcons(icons);
        const [shortcut] = run.clients;
        shortcut.handshake();
        tappedSeat(run, 'driver.heat', 1);
        run.strip.replace(1, [{ empty: true }], {}); // The seat is away when the clock is set back,
        run.pause(-30000);
        shortcut.tap(); // and a touch on the shortcut comes before the strip's timer.
        assert.equal(shortcut.visible, false, 'the touch began the wake');
        const [again] = offer(run, 1, { 'driver.heat': SEAT_OFF });
        run.advance(19);
        assert.equal(again.visible, true);
        assert.equal(stripPainted(again), 0);
    } finally { run.strip.close(); dropIcons(icons); }
});

test('a seat that was away across a tick of the strip returns with the strip painted', () => {
    const run = fixture(true, 0, () => true);
    const icons = seatIcons();
    try {
        run.strip.setHeatIcons(icons);
        tappedSeat(run, 'driver.heat');
        run.strip.replace(0, [], {});
        run.advance(1);
        const [again] = offer(run, 0, { 'driver.heat': SEAT_OFF });
        assert.equal(stripPainted(again), 255);
    } finally { run.strip.close(); dropIcons(icons); }
});

test('a seat taken away a second time returns with the strip painted again', () => {
    const run = fixture(true, 0, () => true);
    const icons = seatIcons();
    try {
        run.strip.setHeatIcons(icons);
        tappedSeat(run, 'driver.heat');
        run.strip.replace(0, [], {});
        run.pause(400);
        const [again] = offer(run, 0, { 'driver.heat': SEAT_OFF });
        assert.equal(stripPainted(again), 255);
        again.ack();
        run.advance(5);
        again.ack();
        assert.equal(stripPainted(again), 0, 'the first hold has run out');
        again.tap(); // Tapped again, and withdrawn again.
        again.ack();
        run.strip.replace(0, [], {});
        run.pause(400);
        const [third] = offer(run, 0, { 'driver.heat': SEAT_OFF });
        assert.equal(stripPainted(third), 255);
    } finally { run.strip.close(); dropIcons(icons); }
});

test('an Off report that arrives while the seat surface is hidden still holds the strip of the returning seat', () => {
    const run = fixture(true, 0);
    const icons = seatIcons();
    try {
        run.strip.setHeatIcons(icons);
        const [seat] = offer(run, 0, { 'driver.heat': { level: 1, max: 4 } });
        run.advance(19);
        seat.ack();
        seat.emit('close'); // The renderer drops the surface.
        assert.equal(seat.visible, false);
        run.strip.replace(0, [], { 'driver.heat': SEAT_OFF }); // The heat goes off meanwhile,
        run.strip.replace(0, [], {}); // and the car withdraws the seat for a moment.
        run.pause(400);
        const [again] = offer(run, 0, { 'driver.heat': SEAT_OFF });
        assert.equal(stripPainted(again), 255);
    } finally { run.strip.close(); dropIcons(icons); }
});

for (const [tapped, other] of [['driver.heat', 'passenger.heat'], ['passenger.heat', 'driver.heat']]) {
    test('the hold of ' + tapped + ' stays with that seat while other controls come and go', () => {
        const run = fixture(true, 0, () => true);
        const icons = seatIcons();
        const wheel = { level: 0, max: 1 };
        const all = { 'driver.wheel': wheel, 'driver.heat': SEAT_OFF, 'passenger.heat': SEAT_OFF };
        const seats = (made) => ({ 'driver.heat': made[1], 'passenger.heat': made[2] }); // In screen order after the wheel.
        try {
            run.strip.setHeatIcons(icons);
            const first = offer(run, 0, all);
            run.advance(19);
            for (const client of first) client.ack();
            seats(first)[tapped].tap();
            for (const client of first) client.ack();
            run.strip.replace(0, [], { 'driver.wheel': wheel }); // Both seats are withdrawn in one report.
            run.pause(100);
            offer(run, 1, {}); // The wheel goes too and a shortcut is added.
            run.pause(100);
            const back = offer(run, 1, all);
            assert.equal(back.length, 3, 'the wheel and both seats return on new surfaces');
            assert.equal(stripPainted(seats(back)[tapped]), 255, 'the tapped seat returns painted');
            assert.equal(stripPainted(seats(back)[other]), 0, 'the other seat returns clear');
        } finally { run.strip.close(); dropIcons(icons); }
    });
}

test('the strip says which seat buttons are on the screen and tells when one appears', () => {
    const appeared = [];
    const counted = [];
    const run = fixture(true, 1, undefined, undefined, (key) => { appeared.push(key); counted.push(run.strip.shown(key)); });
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
