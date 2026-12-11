'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Canvas } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');
const createClimate = require('../tools/pp-data-overlays/climate');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { startStrip } = require('../tools/pp-data-overlays/strip');
const trimStore = require('../tools/pp-data-overlays/seat-trim-store');
const { checkSeatFrame } = require('./support/check-seat-frame.cjs');

class Renderer extends EventEmitter {
    frames = [];

    connect() {
        this.ready = true;
        this.emit('ready', { w: 2880, h: 960 }, { touch: true });
    }
    place(value) { this.placement = value; }
    show() {}
    claim() {}
    close() {}
    frame(record) {
        this.waiting = true;
        this.frames.push(play(record.words(), new Canvas(record.w, record.h)));
    }
    ack() {
        assert.equal(this.waiting, true);
        this.waiting = false;
        this.emit('tick');
    }
}

function trimPattern(side, daylight) {
    const pixels = new Canvas(120, 120);
    // Both axes vary through the gap. A single matte color, one sampled row, a
    // misplaced texture or a driver/passenger mix-up cannot match these pixels.
    const base = daylight ? 94 : 19;
    const offset = side === 'driver' ? 3 : 17;
    for (let y = 0; y < pixels.h; y++) {
        for (let x = 0; x < pixels.w; x++) {
            const i = (y * pixels.w + x) * 4;
            const shade = base + (x * 3 + y + offset) % 23;
            pixels.d.set([shade, shade + (x + offset) % 13, shade + y % 17, 255], i);
        }
    }
    return pixels;
}

function competingIndicator(trim, segmented) {
    const layer = new Canvas(120, 120).blit(trim, 0, 0);
    if (segmented) {
        // Measured geometry of the independent Iterio 3/3 indicator: two
        // six-pixel gaps inside the PP second and third LED footprints.
        layer.fillRect(0, 99, 120, 6, '#010408');
        for (const x of [0, 42, 84]) layer.fillRect(x, 99, 36, 6, '#ff3031');
    } else {
        layer.fillRect(0, 99, 120, 6, '#ff0000');
    }
    return layer;
}

test('a cold companion with saved trim draws the first hot frame and reoffered seat without a bridge', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pp-seat-restart-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'seats');
    const sides = ['driver', 'passenger'];
    const trims = sides.map(side => trimPattern(side, false));
    const keys = sides.map(side => side + '.heat');
    const patches = Object.fromEntries(keys.map((key, i) => [key, Buffer.from(trims[i].d.subarray(99 * 120 * 4, 105 * 120 * 4))]));
    await trimStore.save(file, patches);
    const saved = await trimStore.load(file);
    let now = 0;
    const clients = [];
    const strip = startStrip(() => {
        const client = new Renderer();
        clients.push(client);
        return client;
    }, () => {}, () => {}, () => now);
    const icons = makeIcons(Object.fromEntries(keys.map(key => [key, Buffer.alloc(SIZE * SIZE, 255)])));
    t.after(() => { strip.close(); dropIcons(icons); });
    strip.setHeatIcons(icons);
    for (const key of keys) strip.setSeatTrim(key, saved[key]);
    now = 16000;
    const levels = [3, 4];
    const snapshot = Object.fromEntries(keys.map((key, i) => [key, { level: levels[i], max: 4 }]));
    function firstHotFrame(client, index) {
        assert.equal(client.frames.length, 1);
        const screen = competingIndicator(trims[index], false).blit(client.frames[0], 0, 0);
        checkSeatFrame(sides[index], levels[index], trims[index].d, screen.d);
        client.ack();
    }
    strip.replace(0, [], snapshot);
    firstHotFrame(clients[0], 0);
    firstHotFrame(clients[1], 1);
    strip.replace(0, [], { [keys[1]]: snapshot[keys[1]] });
    strip.replace(0, [], snapshot);
    assert.equal(clients.length, 3, 'a returning driver seat gets a new renderer surface');
    firstHotFrame(clients[2], 0);
});

for (const side of ['driver', 'passenger']) {
    for (const daylight of [true, false]) {
        test(side + ' ' + (daylight ? 'day' : 'night') + ' trim survives both bridges on taps three, four and Off', (t) => {
            t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
            const key = side + '.heat';
            const requests = [];
            const worker = Object.assign(new EventEmitter(), { connected: true, kill() {} });
            worker.send = (request, done) => { requests.push(request); done(); };
            const climate = createClimate(snapshot => strip.replace(0, [], snapshot), () => worker);
            const renderer = new Renderer();
            const strip = startStrip(() => renderer, pressed => climate.tap(pressed), () => {}, Date.now, climate.revision);
            const icons = makeIcons({ [key]: Buffer.alloc(SIZE * SIZE, 255) });
            t.after(() => { climate.close(); strip.close(); dropIcons(icons); });
            const clean = trimPattern(side, daylight);
            const sample = Buffer.from(clean.d.subarray(99 * 120 * 4, 105 * 120 * 4));
            const underlays = [competingIndicator(clean, false), competingIndicator(clean, true)];

            function advance(steps) {
                for (let i = 0; i < steps; i++) t.mock.timers.tick(800);
            }
            let revision = 0;
            function confirm(level, id) {
                worker.emit('message', { done: id, snapshot: { [key]: { level, max: 4 } }, revisions: { [key]: ++revision } });
            }
            function check(level, backgrounds) {
                const frame = renderer.frames.at(-1);
                for (const background of backgrounds) {
                    const final = new Canvas(120, 120).blit(background, 0, 0).blit(frame, 0, 0);
                    checkSeatFrame(side, level, clean.d, final.d);
                }
            }
            function checkTransparent() {
                const frame = renderer.frames.at(-1);
                for (let i = 98 * 120 * 4 + 3; i < 108 * 120 * 4; i += 4) {
                    assert.equal(frame.d[i], 0, 'an idle indicator must release the original trim');
                }
            }

            advance(20);
            climate.start();
            strip.setHeatIcons(icons);
            confirm(0);
            strip.setSeatTrim(key, sample);
            renderer.ack();
            if (renderer.waiting) renderer.ack();
            check(0, [clean]);
            checkTransparent();
            for (const [index, next] of [1, 2, 3, 4, 0].entries()) {
                advance(2); // Hold the last known-state keepalive in flight across confirmation.
                const before = renderer.frames.length;
                renderer.emit('touch', 'down', 84, 55);
                renderer.emit('touch', 'up', 84, 55);
                assert.equal(requests.length, index + 1);
                assert.equal(requests[index].expected.level, index);
                confirm(next, requests[index].id);
                assert.equal(renderer.frames.length, before);
                renderer.ack();
                assert.equal(renderer.frames.length, before + 1);
                check(next, next >= 3 || next === 0 ? underlays : [clean]);
                renderer.ack();
                if (next === 3 || next === 4) {
                    advance(2);
                    assert.equal(renderer.frames.length, before + 2, 'a settled level must be presented again');
                    check(next, underlays);
                    renderer.ack();
                }
            }
            // Both other painters have caught up. The bounded Off repair gives
            // back the same native trim with no opaque inactive track.
            for (let i = 1; i <= 6; i++) {
                advance(1);
                if (i === 2) check(0, underlays); // The trailing independent light can outlast one keepalive.
                if (renderer.waiting) renderer.ack();
            }
            check(0, [clean]);
            checkTransparent();
        });
    }
}
