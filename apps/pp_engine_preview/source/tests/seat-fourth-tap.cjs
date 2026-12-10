'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { Canvas } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');
const createClimate = require('../tools/pp-data-overlays/climate');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { startStrip } = require('../tools/pp-data-overlays/strip');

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

const red = '#ff303b';
const redPixel = [255, 48, 59, 255];
const faces = [0, 32, 64, 96];

function assertFourBlocks(frame, background) {
    const visible = new Canvas(120, 120).blit(background, 0, 0).blit(frame, 0, 0);
    for (let y = 98; y <= 107; y++) {
        const indicatorRow = y >= 99 && y <= 106;
        let redCount = 0;
        for (let x = 0; x < 120; x++) {
            const i = 4 * (y * 120 + x);
            const face = indicatorRow && faces.some(left => x >= left && x < left + 24);
            const raw = frame.d.subarray(i, i + 4);
            if (redPixel.every((value, channel) => raw[channel] === value)) redCount++;
            if (face) {
                assert.deepEqual([...raw], redPixel, `the first four-bar frame must have a flat red face at (${x}, ${y})`);
            } else {
                assert.equal(raw[3], 0, `the first four-bar frame must be transparent at (${x}, ${y})`);
            }
            const expected = face ? redPixel : background.d.subarray(i, i + 4);
            assert.deepEqual([...visible.d.subarray(i, i + 4)], [...expected], `composited seat pixel (${x}, ${y})`);
        }
        assert.equal(redCount, indicatorRow ? 96 : 0, `red pixels contributed by PP in row ${y}`);
    }
}

for (const [side, origin] of [['driver', 864], ['passenger', 2486]]) {
    test(side + ' fourth tap draws four red LED blocks and leaves the three gaps transparent', (t) => {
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
        const confirm = (level, id) => worker.emit('message', {
            snapshot: { [key]: { level, max: 4 } }, revisions: { [key]: level + 1 }, done: id,
        });

        climate.start();
        strip.setHeatIcons(icons);
        now = 16000;
        confirm(0);
        assert.deepEqual(client.placement, { x: origin, y: 840, w: 120, h: 120, scale: 1 });
        let beforeConfirmation;
        for (let level = 1; level <= 4; level++) {
            client.emit('touch', 'down', 84, 55);
            client.emit('touch', 'up', 84, 55);
            assert.equal(requests.length, level);
            const request = requests[level - 1];
            assert.equal(request.key, key);
            assert.deepEqual(request.expected, { level: level - 1, max: 4 });
            beforeConfirmation = client.frames.length;
            confirm(level, request.id);
            assert.ok(client.frames.length > beforeConfirmation, 'confirmation must present the new level');
        }

        const firstFour = client.frames[beforeConfirmation];
        const clean = new Canvas(120, 120).gradientRect(0, 0, 120, 120, [[0, '#1c3150'], [1, '#405568']]);
        clean.gradientRect(65, 90, 55, 20, [[0, '#354258'], [1, '#435a79']]);
        assertFourBlocks(firstFour, clean);
        const accent = new Canvas(120, 120).blit(clean, 0, 0).fillRect(0, 99, 120, 6, red);
        assertFourBlocks(firstFour, accent);
    });
}
