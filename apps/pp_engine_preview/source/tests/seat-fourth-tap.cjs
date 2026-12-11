'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { Canvas } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');
const createClimate = require('../tools/pp-data-overlays/climate');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { startStrip } = require('../tools/pp-data-overlays/strip');
const { checkSeatFrame } = require('./support/check-seat-frame.cjs');

class SeatRenderer extends EventEmitter {
    frames = [];
    connect() {
        this.ready = true;
        this.emit('ready', { w: 2880, h: 960 }, { touch: true });
    }
    place(placement) { this.placement = placement; }
    claim() {}
    show() {}
    close() {}
    frame(record) { this.frames.push(play(record.words(), new Canvas(record.w, record.h))); }
}

const redPixel = Buffer.from([255, 48, 59]);
const stripPixel = Buffer.from([1, 4, 8]);
const faces = [0, 32, 64, 96];

for (const [side, origin] of [['driver', 864], ['passenger', 2486]]) {
    test(side + ' first confirmed fourth and fifth frames show four separate LEDs and then no LED over a red line underneath', (t) => {
        const key = side + '.heat';
        const worker = Object.assign(new EventEmitter(), { connected: true, kill() {} });
        const requests = [];
        worker.send = (request, done) => { requests.push(request); done(); };
        const client = new SeatRenderer();
        const icons = makeIcons({ [key]: Buffer.alloc(SIZE * SIZE, 255) });
        let now = 0;
        const climate = createClimate(snapshot => strip.replace(0, [], snapshot), () => worker);
        const strip = startStrip(() => client, control => climate.tap(control), () => {}, () => now);
        t.after(() => { climate.close(); strip.close(); dropIcons(icons); });
        let revision = 0;
        const confirm = (level, id) => worker.emit('message', {
            snapshot: { [key]: { level, max: 4 } }, revisions: { [key]: ++revision }, done: id,
        });

        climate.start();
        strip.setHeatIcons(icons);
        now = 16000;
        confirm(0);
        assert.deepEqual(client.placement, { x: origin, y: 840, w: 120, h: 120, scale: 1 });
        const firstFrames = [];
        for (const [index, level] of [1, 2, 3, 4, 0].entries()) {
            client.emit('touch', 'down', 84, 55);
            client.emit('touch', 'up', 84, 55);
            assert.equal(requests.length, index + 1);
            const request = requests[index];
            assert.equal(request.key, key);
            assert.deepEqual(request.expected, { level: index, max: 4 });
            assert.equal(request.revision, revision);
            const beforeConfirmation = client.frames.length;
            confirm(level, request.id);
            assert.ok(client.frames.length > beforeConfirmation, 'confirmation must present the new level');
            firstFrames[level] = client.frames[beforeConfirmation];
        }

        const clean = new Canvas(120, 120).gradientRect(0, 0, 120, 120, [[0, '#1c3150'], [1, '#405568']]);
        clean.gradientRect(65, 90, 55, 20, [[0, '#354258'], [1, '#435a79']]);
        // The screen under the seat holds a full-length red line while these frames are shown.
        const composed = level => new Canvas(120, 120).blit(clean, 0, 0)
            .fillRect(0, 99, 120, 6, '#ff3031').blit(firstFrames[level], 0, 0);
        checkSeatFrame(side, 4, clean.d, composed(4).d);
        checkSeatFrame(side, 0, clean.d, composed(0).d, { covered: true });

        // Inject defective final pixels so the negative controls stay meaningful
        // whatever the painter does to keep the line out of sight.
        const bridged = composed(4);
        for (const x of [24, 56, 88]) bridged.fillRect(x, 99, 8, 6, '#ff0000');
        assert.throws(() => checkSeatFrame(side, 4, clean.d, bridged.d), /full heat has a continuous red line/);
        const overLeds = composed(4).fillRect(0, 99, 120, 6, '#ff0000');
        assert.throws(() => checkSeatFrame(side, 4, clean.d, overLeds.d), /full heat has a continuous red line/);
        const flash = composed(0).fillRect(0, 99, 120, 1, '#ff0000');
        assert.throws(() => checkSeatFrame(side, 0, clean.d, flash.d, { covered: true }), /covered Off has a continuous red line/);
        const oneGap = composed(4).fillRect(56, 99, 8, 6, '#ff3031');
        assert.throws(() => checkSeatFrame(side, 4, clean.d, oneGap.d), /full heat shows red outside its lit LEDs at screen \(\d+, 939\)/);

        // A gap that shows the screen again is as wrong as a red one: the strip must stay painted.
        const seeThrough = composed(4);
        for (let y = 99; y < 107; y++) {
            for (let x = 24; x < 32; x++) seeThrough.d.set(clean.d.subarray((y * 120 + x) * 4, (y * 120 + x) * 4 + 4), (y * 120 + x) * 4);
        }
        assert.throws(() => checkSeatFrame(side, 4, clean.d, seeThrough.d), /full heat changed the strip between the LEDs/);
        const gray = composed(0).fillRect(119, 107, 1, 1, '#666666');
        assert.throws(() => checkSeatFrame(side, 0, clean.d, gray.d, { covered: true }), /covered Off changed the screen beside the strip/);
        // A plain strip must not stay once Off has settled.
        const clear = new Canvas(120, 120).blit(clean, 0, 0);
        checkSeatFrame(side, 0, clean.d, clear.d);
        assert.throws(() => checkSeatFrame(side, 0, clean.d, composed(0).d), /Off changed the clear strip/);
        assert.throws(() => checkSeatFrame(side, 4, clean.d, firstFrames[4].d), /opaque pixels from the final composition/);
    });
}

test('native panel RGB, seat RGBA and cropped RGB refer to the same screen pixels for each seat', () => {
    const width = 2880;
    const reference = Buffer.alloc(width * 960 * 3, 31);
    const full = Buffer.from(reference);
    for (const [side, left, shade] of [['driver', 864, 38], ['passenger', 2486, 57]]) {
        const off = new Canvas(120, 120).clear([shade, shade, shade, 255]);
        const band = Buffer.alloc(120 * 10 * 3, shade);
        for (let y = 938; y <= 947; y++) {
            const start = 3 * (width * y + left);
            reference.fill(shade, start, start + 120 * 3);
            full.fill(shade, start, start + 120 * 3);
            if (y === 938 || y === 947) continue;
            full.fill(stripPixel, start, start + 120 * 3);
            for (const x of faces) {
                full.fill(redPixel, start + 3 * x, start + 3 * (x + 24));
            }
        }
        checkSeatFrame(side, 4, band, full);
        checkSeatFrame(side, 0, reference, off.d);
    }
    assert.throws(() => checkSeatFrame('driver', 4, reference, full.subarray(1)), /requires packed RGB or RGBA/);
});
