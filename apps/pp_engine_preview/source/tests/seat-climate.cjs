'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const createClimate = require('../tools/pp-data-overlays/climate');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { TOP, HEIGHT, startStrip } = require('../tools/pp-data-overlays/strip');
const { Canvas } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');
const { OVERLAY_COLORS } = require('../package/renderer/theme');

const SEATS = [['driver.heat', 864], ['passenger.heat', 2486]];
const SEAT_WIDTH = 120;
const SEGMENTS = {
    1: [[0, 120]],
    2: [[0, 56], [64, 120]],
    3: [[0, 35], [43, 77], [85, 120]],
    4: [[0, 24], [32, 56], [64, 88], [96, 120]],
};
const HEAT = [...Buffer.from(OVERLAY_COLORS.strip.heat.slice(1), 'hex')];
const TRACK = [...Buffer.from(OVERLAY_COLORS.strip.heatTrack.slice(1), 'hex')];
const NATIVE = [16, 247, 147];

class Renderer extends EventEmitter {
    connect() {
        this.ready = true;
        this.emit('ready', { w: 2880, h: 960 }, { touch: true });
    }
    close() { this.closed = true; }
    place(placement) { this.placement = placement; }
    claim(claims) { this.claims = claims; }
    show(visible) { this.visible = visible; }
    frame(record) {
        if (!this.canvas) this.canvas = new Canvas(record.w, record.h);
        play(record.words(), this.canvas);
        this.imageCount = (record.imageAt || []).length;
    }
    touch(x, y) {
        this.emit('touch', 'down', x, y);
        this.emit('touch', 'up', x, y);
    }
}

function seatArtwork() {
    const alpha = Buffer.alloc(SIZE * SIZE);
    for (let y = 23; y < 63; y++) alpha.fill(255, y * SIZE + 25, y * SIZE + 57);
    return makeIcons(Object.fromEntries(SEATS.map(([key]) => [key, alpha])));
}

function rgb(canvas, x, y) {
    const at = 4 * (y * canvas.w + x);
    return Array.from(canvas.d.slice(at, at + 3));
}

function sameColor(canvas, x, y, [r, g, b]) {
    const at = 4 * (y * canvas.w + x);
    return canvas.d[at] === r && canvas.d[at + 1] === g && canvas.d[at + 2] === b;
}

function factoryTrim() {
    const trim = new Canvas(SEAT_WIDTH + 2, HEIGHT).clear('#3a5672');
    trim.fillRect(0, 30, 52, 50, [...NATIVE, 255]);
    // Model a charcoal footer with a blue highlight on part of the underlying HMI.
    trim.gradientRect(0, 97, trim.w, 16, [[0, '#131820'], [1, '#353c46']]);
    trim.gradientRect(72, 97, trim.w - 72, 16, [[0, '#273744'], [1, '#476781']]);
    const withAccent = new Canvas(trim.w, trim.h).blit(trim, 0, 0);
    withAccent.fillRect(1, 99, SEAT_WIDTH, 6, [...HEAT, 255]);
    return { trim, withAccent };
}

function assertSeatFrame(client, level, background, max = 4) {
    const segments = SEGMENTS[max];
    const layered = new Canvas(background.w, HEIGHT).blit(background, 0, 0);
    const { canvas } = client;
    layered.blit(canvas, 1, client.placement.y - TOP);
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < SEAT_WIDTH; x++) {
            const glyph = x >= 67 && x < 99 && y >= 36 && y < 76;
            const segment = level > 0 && y >= 99 && y < 107 ? segments.findIndex(([left, right]) => x >= left && x < right) : -1;
            const coveredAccent = level > 0 && y >= 99 && y < 105 && segment === -1;
            const expectedAlpha = segment >= 0 || coveredAccent ? 255 : glyph ? level ? 255 : 153 : 0;
            const alpha = canvas.d[4 * (y * SEAT_WIDTH + x) + 3];
            if (alpha !== expectedAlpha) {
                assert.equal(alpha, expectedAlpha, `level ${level}, seat pixel (${x}, ${y})`);
            }
            if (!glyph) {
                const expectedColor = segment >= 0 ? (segment < level ? HEAT : TRACK) :
                    coveredAccent ? [1, 4, 8] : rgb(background, x + 1, y);
                if (!sameColor(layered, x + 1, y, expectedColor)) {
                    assert.deepEqual(rgb(layered, x + 1, y), expectedColor, `level ${level}, composited pixel (${x}, ${y})`);
                }
            }
        }
    }
    assert.equal(client.imageCount, 1);
    const glyph = rgb(layered, 85, 55);
    if (level) assert.deepEqual(glyph, HEAT);
    else assert.ok(glyph.every((channel, i) => channel > rgb(background, 85, 55)[i]), 'off glyph remains visible');
    const opaqueGlyph = [];
    for (let x = 1; x <= SEAT_WIDTH; x++) {
        if (sameColor(layered, x, 55, glyph)) opaqueGlyph.push(x);
    }
    assert.deepEqual(opaqueGlyph, Array.from({ length: 32 }, (_, index) => index + 68), 'the glyph stays aligned at every level');
    assert.deepEqual(rgb(layered, 0, 55), NATIVE);
    assert.deepEqual(rgb(layered, SEAT_WIDTH + 1, 103), rgb(background, SEAT_WIDTH + 1, 103));
}

test('rapid taps on either seat preserve factory trim at Off and mask the native line between active bars', () => {
    const worker = new EventEmitter();
    const requests = [];
    worker.connected = true;
    worker.send = (request, done) => { requests.push(request); done(); };
    worker.kill = () => { worker.connected = false; };
    const clients = [];
    const icons = seatArtwork();
    const { trim, withAccent } = factoryTrim();
    let now = 0;
    const manager = createClimate((snapshot) => strip.replace(0, [], snapshot), () => worker);
    const strip = startStrip(() => {
        const client = new Renderer();
        clients.push(client);
        return client;
    }, (key) => manager.tap(key), () => {}, () => now);

    function confirm(snapshot, id) {
        worker.emit('message', { snapshot });
        if (id !== undefined) worker.emit('message', { done: id });
    }

    const status = Object.fromEntries(SEATS.map(([key]) => [key, { level: 0, max: 4 }]));
    try {
        manager.start();
        strip.setHeatIcons(icons);
        now = 16000;
        confirm(status);
        assert.equal(clients.length, SEATS.length);

        for (const [index, [key, x]] of SEATS.entries()) {
            const client = clients[index];
            const placement = { x, y: TOP, w: SEAT_WIDTH, h: HEIGHT, scale: 1 };
            const claims = [{ x: 0, y: 13, w: SEAT_WIDTH, h: HEIGHT - 26 }];
            assert.deepEqual(client.placement, placement);
            assert.deepEqual(client.claims, claims);
            assertSeatFrame(client, 0, trim);
            client.touch(60, 12);
            client.touch(60, 107);
            assert.equal(requests.length, 0, 'surface margins leave factory touch routing alone');

            for (const level of [1, 2, 3, 4, 0]) {
                const previousLevel = status[key].level;
                client.touch(84, 55);
                assert.equal(requests.length, 1);
                const [request] = requests;
                assert.equal(request.key, key);
                assert.equal(manager.state()[key].level, previousLevel);
                client.touch(84, 55);
                assert.equal(requests.length, 1, 'a pending tap cannot submit a second write');
                // The native line can arrive before the first confirmation or linger after the last.
                assertSeatFrame(client, previousLevel, withAccent);
                requests.shift();

                status[key] = { level, max: 4 };
                confirm(status, request.id);
                assert.equal(manager.state()[key].level, level);
                assertSeatFrame(client, level, withAccent);
                if (!level) assertSeatFrame(client, 0, trim);
                assert.deepEqual(client.placement, placement);
                assert.deepEqual(client.claims, claims);
                assert.equal(clients.length, SEATS.length, 'heat confirmation updates the original renderer');
            }

            for (const max of [1, 2, 3]) {
                confirm({ ...status, [key]: { level: max, max } });
                assertSeatFrame(client, max, withAccent, max);
            }
            confirm(status);
            assertSeatFrame(client, 0, trim);
        }

        const retired = clients[0];
        confirm({ ...status, 'driver.heat': null });
        assert.ok(retired.closed && !retired.visible && !retired.claims.length);
        retired.touch(84, 55);
        assert.equal(requests.length, 0, 'a retired renderer cannot submit seat commands');
        confirm(status);
        assert.equal(clients.length, SEATS.length + 1);
        assert.equal(clients.filter((client) => client.visible).length, SEATS.length);
    } finally {
        manager.close();
        strip.close();
        dropIcons(icons);
    }
    assert.ok(clients.every((client) => client.closed && !client.visible && !client.claims.length));
});

for (const [label, gap, first] of [
    ['an IPC heartbeat delivered before the wake watchdog', 60000, 'message'],
    ['a touch delivered before the wake watchdog', 60000, 'tap'],
    ['a backwards clock adjustment before a touch', -20000, 'tap'],
]) {
    test('climate discards pre-wake state after ' + label, (t) => {
        t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
        const workers = [];
        const manager = createClimate(() => {}, () => {
            const child = Object.assign(new EventEmitter(), { connected: true, kills: [], requests: [],
                kill(signal) { this.kills.push(signal); },
                send(request, done) { this.requests.push(request); done(); } });
            workers.push(child);
            return child;
        });
        t.after(() => manager.close());
        manager.start();
        const key = 'driver.heat';
        const known = { level: 2, max: 4 };
        const snapshot = { [key]: known };
        const old = workers[0];
        old.emit('message', { snapshot, revisions: { [key]: 35 } });
        t.mock.timers.setTime(Date.now() + gap);
        if (first === 'message') old.emit('message', { pulse: true });
        assert.equal(manager.tap(key), false);
        old.emit('message', { snapshot });
        assert.equal(manager.state()[key], null);
        assert.deepEqual(old.kills, ['SIGKILL']);
        assert.deepEqual(old.requests, []);
        old.emit('close');
        t.mock.timers.tick(5000);
        assert.equal(workers.length, 2);
        const replacement = workers[1];
        assert.equal(manager.tap(key), false);
        replacement.emit('message', { snapshot, revisions: { [key]: 1 } });
        replacement.emit('message', { snapshot, revisions: { [key]: 2 } });
        assert.equal(manager.tap(key), true);
        assert.deepEqual(replacement.requests, [{ key, id: 1, expected: known, at: Date.now(), revision: 2 }]);
    });
}

test('climate retries a failed worker launch and cancels retry on shutdown', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const worker = Object.assign(new EventEmitter(), { connected: true, kill() {} });
    let launches = 0;
    const manager = createClimate(() => {}, () => {
        if (++launches === 1) throw new Error('temporarily unavailable');
        return worker;
    });
    t.after(() => manager.close());
    manager.start();
    assert.equal(manager.state()['driver.heat'], null);
    t.mock.timers.tick(5000);
    assert.equal(launches, 2);
    worker.emit('message', { snapshot: { 'driver.heat': { level: 3, max: 4 } } });
    assert.deepEqual(manager.state()['driver.heat'], { level: 3, max: 4 });
    worker.emit('close');
    manager.close();
    t.mock.timers.tick(5000);
    assert.equal(launches, 2);
});
