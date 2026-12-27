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

function trimPattern(side, base) {
    const pixels = new Canvas(120, 120);
    // Both axes vary through the gap. A single matte color, one sampled row, a
    // misplaced texture or a driver/passenger mix-up cannot match these pixels.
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

test('first hot frame and a reoffered seat paint their whole strip over any trim and a red line', t => {
    const sides = ['driver', 'passenger'];
    const keys = sides.map(side => side + '.heat');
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
    now = 16000;
    const levels = [2, 4];
    const snapshot = Object.fromEntries(keys.map((key, i) => [key, { level: levels[i], max: 4 }]));
    function firstHotFrame(client, index) {
        assert.equal(client.frames.length, 1);
        for (const base of [20, 152]) {
            const trim = trimPattern(sides[index], base);
            const screen = new Canvas(120, 120).blit(trim, 0, 0)
                .fillRect(0, 99, 120, 6, '#ff3031').blit(client.frames[0], 0, 0);
            checkSeatFrame(sides[index], levels[index], trim.d, screen.d);
        }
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
    test(side + ' follows full heat, Off and every menu level across live trim changes with a frame in flight', t => {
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
        const backgrounds = [new Canvas(120, 120).clear('#808084'), trimPattern(side, 19), trimPattern(side, 175)];

        function advance(steps) {
            for (let i = 0; i < steps; i++) t.mock.timers.tick(800);
        }
        let revision = 0;
        function confirm(level, id) {
            worker.emit('message', { done: id, snapshot: { [key]: { level, max: 4 } }, revisions: { [key]: ++revision } });
        }
        // While the strip is painted, a full-length red line sits on the screen underneath it.
        function check(level, covered = level > 0) {
            const frame = renderer.frames.at(-1);
            for (const background of backgrounds) {
                const final = new Canvas(120, 120).blit(background, 0, 0);
                if (covered) final.fillRect(0, 99, 120, 6, '#ff3031');
                checkSeatFrame(side, level, background.d, final.blit(frame, 0, 0).d, { covered });
            }
        }
        function checkTransparent() {
            const frame = renderer.frames.at(-1);
            for (let i = 98 * 120 * 4 + 3; i < 108 * 120 * 4; i += 4) {
                assert.equal(frame.d[i], 0, 'a settled Off draws nothing in the strip');
            }
        }

        advance(20);
        climate.start();
        strip.setHeatIcons(icons);
        confirm(0);
        renderer.ack();
        if (renderer.waiting) renderer.ack();
        check(0);
        checkTransparent();
        // One tap for full heat, one for Off. Levels between come from BMW's climate menu.
        let level = 0;
        for (const [next, tapped] of [[4, true], [0, true], [1, false], [0, true], [2, false], [0, true], [3, false], [0, true]]) {
            advance(2); // Hold the last known-state keepalive in flight across confirmation.
            const before = renderer.frames.length;
            let id;
            if (tapped) {
                const sent = requests.length;
                renderer.emit('touch', 'down', 84, 55);
                renderer.emit('touch', 'up', 84, 55);
                assert.equal(requests.length, sent + 1);
                assert.equal(requests[sent].expected.level, level);
                id = requests[sent].id;
            }
            confirm(next, id);
            level = next;
            assert.equal(renderer.frames.length, before);
            renderer.ack();
            assert.equal(renderer.frames.length, before + 1);
            check(next, true); // Off leaves the plain strip up while it settles.
            renderer.ack();
            advance(2);
            assert.equal(renderer.frames.length, before + 2, 'a settled level must be presented again');
            check(next, true);
            renderer.ack();
        }
        advance(2); // 3.2 s after the Off report.
        check(0, false);
        checkTransparent();
    });
}

test('both outer edges of the seat are checked for a red tip or dark overhang', () => {
    for (const side of ['driver', 'passenger']) {
        const trim = new Canvas(136, 10).clear('#777780');
        const correct = new Canvas(136, 10).blit(trim, 0, 0).fillRect(8, 1, 120, 8, '#010408');
        correct.fillRect(8, 1, 24, 8, '#ff303b').fillRect(40, 1, 24, 8, '#ff303b');
        correct.fillRect(72, 1, 24, 8, '#363636').fillRect(104, 1, 24, 8, '#363636');
        checkSeatFrame(side, 2, trim.d, correct.d);
        for (const [x, ink, fault] of [
            [7, '#070709', /level two changed the screen beside the strip/],
            [128, '#ff303b', /level two shows red outside its lit LEDs/],
        ]) {
            const spill = new Canvas(136, 10).blit(correct, 0, 0).fillRect(x, 4, 1, 1, ink);
            assert.throws(() => checkSeatFrame(side, 2, trim.d, spill.d), fault);
        }
        // Two lit LEDs followed by one dark line where the two unlit LEDs belong.
        const stripe = new Canvas(136, 10).blit(correct, 0, 0).fillRect(72, 1, 56, 8, '#010408');
        assert.throws(() => checkSeatFrame(side, 2, trim.d, stripe.d), /level two changed an unlit LED/);
    }
});
