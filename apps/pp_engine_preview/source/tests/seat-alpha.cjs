'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { Canvas } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { startStrip } = require('../tools/pp-data-overlays/strip');
const { assertSeatSurface } = require('./support/seat-surface.cjs');

class SeatSurface extends EventEmitter {
    refuse = true;
    frames = [];
    connect() { this.ready = true; this.emit('ready', { w: 2880, h: 960 }, { touch: true }); }
    place(box) { this.box = box; }
    claim() {}
    show() {}
    close() {}
    frame(record) {
        if (this.refuse) return false;
        this.waiting = true;
        this.frames.push(play(record.words(), new Canvas(record.w, record.h)));
    }
    ack() { assert.ok(this.waiting); this.waiting = false; this.emit('tick'); }
    tap() { this.emit('touch', 'down', 84, 55); this.emit('touch', 'up', 84, 55); }
}

for (const [key, origin] of [['driver.heat', 864], ['passenger.heat', 2486]]) {
    test(key + ' has exactly its glyph on first, settled and released frames', t => {
        const alpha = Buffer.alloc(SIZE * SIZE);
        for (let i = 0; i < alpha.length; i++) alpha[i] = (i * 37) % 256;
        const icons = makeIcons({ [key]: alpha });
        const surface = new SeatSurface();
        const taps = [];
        let now = 0;
        const strip = startStrip(() => surface, (side) => { taps.push(side); }, () => {}, () => now);
        t.after(() => { strip.close(); dropIcons(icons); });
        strip.setHeatIcons(icons);
        const confirm = level => strip.replace(0, [], { [key]: { level, max: 4 } });
        const check = level => assertSeatSurface(surface.frames.at(-1), icons[key][level > 0 ? 1 : 0], 'level ' + level);

        now = 16000;
        confirm(0);
        surface.tap();
        assert.deepEqual(taps, [], 'a refused submission must not enable input');
        surface.refuse = false;
        confirm(0);
        assert.deepEqual(surface.box, { x: origin, y: 840, w: 120, h: 120, scale: 1 });
        check(0);
        surface.ack();
        surface.emit('state', { onScreen: false });
        surface.tap();
        assert.deepEqual(taps, [], 'queued touches must not operate an offscreen seat');
        surface.emit('state', { onScreen: true });

        let previous = 0;
        for (const [index, level] of [1, 2, 3, 4, 0].entries()) {
            surface.tap();
            assert.equal(taps.length, index + 1);
            now += 1600;
            confirm(previous); // The keepalive still occupies the renderer.
            check(previous);
            const count = surface.frames.length;
            confirm(level);
            assert.equal(surface.frames.length, count);
            surface.ack();
            assert.equal(surface.frames.length, count + 1);
            check(level);
            surface.ack();
            previous = level;
        }
        now += 1600;
        confirm(0);
        check(0);
    });
}
