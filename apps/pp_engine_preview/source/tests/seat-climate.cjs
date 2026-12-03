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
const HEAT = [...Buffer.from(OVERLAY_COLORS.strip.heat.slice(1), 'hex')];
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
        this.canvas = play(record.words(), new Canvas(record.w, record.h));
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

function bars(canvas, y) {
    const lengths = [];
    let width = 0;
    for (let x = 1; x <= SEAT_WIDTH + 1; x++) {
        if (sameColor(canvas, x, y, HEAT)) width++;
        else if (width) { lengths.push(width); width = 0; }
    }
    return lengths;
}

function assertSeatFrame(client, level) {
    const clean = new Canvas(SEAT_WIDTH + 2, HEIGHT).clear('#070707');
    // The neighboring factory controls must stay readable outside the button.
    clean.fillRect(0, 0, 1, HEIGHT, [...NATIVE, 255]);
    clean.fillRect(SEAT_WIDTH + 1, 0, 1, HEIGHT, [...NATIVE, 255]);
    const layered = new Canvas(clean.w, clean.h);
    layered.blit(clean, 0, 0);
    // Simulate shifted firmware art and a full native bar at maximum heat.
    layered.fillRect(16, 24, 32, 40, [...NATIVE, 255]);
    if (level === 4) {
        layered.fillRect(1, 106, SEAT_WIDTH, 6, [...NATIVE, 255]);
    }
    layered.blit(client.canvas, 1, client.placement.y - TOP);
    clean.blit(client.canvas, 1, client.placement.y - TOP);
    assert.equal(Buffer.compare(Buffer.from(layered.d), Buffer.from(clean.d)), 0,
        'the mask hides shifted firmware art without blending it into the overlay');
    assert.equal(client.imageCount, 1);
    const glyph = rgb(layered, 85, 55);
    if (level) assert.deepEqual(glyph, HEAT);
    else assert.ok(Math.min(...glyph) >= 150 && Math.max(...glyph) - Math.min(...glyph) <= 4, 'neutral off icon');
    const opaqueGlyph = [];
    for (let x = 1; x <= SEAT_WIDTH; x++) {
        if (sameColor(layered, x, 55, glyph)) opaqueGlyph.push(x);
    }
    assert.deepEqual(opaqueGlyph, Array.from({ length: 32 }, (_, index) => index + 68), 'the glyph stays aligned at every level');
    const stripes = bars(layered, 102);
    assert.equal(stripes.length, level);
    assert.ok(stripes.every((width) => width >= 20), 'heat segments retain readable width');
    assert.deepEqual(rgb(layered, 0, 55), NATIVE);
    assert.deepEqual(rgb(layered, SEAT_WIDTH + 1, 103), NATIVE);
}

test('confirmed seat presses retain one surface, one glyph and full-width separated heat bars', () => {
    const worker = new EventEmitter();
    const requests = [];
    worker.connected = true;
    worker.send = (request, done) => { requests.push(request); done(); };
    worker.kill = () => { worker.connected = false; };
    const clients = [];
    const icons = seatArtwork();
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
            assertSeatFrame(client, 0);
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
                assertSeatFrame(client, previousLevel);
                client.touch(84, 55);
                assert.equal(requests.length, 1, 'a pending tap cannot submit a second write');
                requests.shift();

                status[key] = { level, max: 4 };
                confirm(status, request.id);
                assert.equal(manager.state()[key].level, level);
                assertSeatFrame(client, level);
                assert.deepEqual(client.placement, placement);
                assert.deepEqual(client.claims, claims);
                assert.equal(clients.length, SEATS.length, 'heat confirmation updates the original renderer');
            }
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
