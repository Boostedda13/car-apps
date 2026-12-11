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

// Keeps every surface the strip submits. The newest one is what the display shows.
class Display extends EventEmitter {
    frames = [];
    connect() { this.ready = true; this.emit('ready', { w: 2880, h: 960 }, { touch: true }); }
    place(box) { this.box = box; }
    claim() {}
    show() {}
    close() {}
    frame(record) {
        this.waiting = true;
        this.frames.push(play(record.words(), new Canvas(record.w, record.h)));
    }
    settle() {
        while (this.waiting) { this.waiting = false; this.emit('tick'); }
    }
    tap() {
        this.emit('touch', 'down', 84, 55);
        this.emit('touch', 'up', 84, 55);
    }
}

// The real strip and climate manager with a car that answers when the test says so.
function parkedCar(t, side, max = 4) {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
    const key = side + '.heat';
    const worker = Object.assign(new EventEmitter(), { connected: true, kill() {} });
    const requests = [];
    worker.send = (request, done) => { requests.push(request); done(); };
    const display = new Display();
    const climate = createClimate(snapshot => strip.replace(0, [], snapshot), () => worker);
    const strip = startStrip(() => display, pressed => climate.tap(pressed), () => {}, Date.now, climate.revision);
    const icons = makeIcons({ [key]: Buffer.alloc(SIZE * SIZE, 255) });
    t.after(() => { climate.close(); strip.close(); dropIcons(icons); });
    const backgrounds = [
        new Canvas(120, 120).clear('#0b1016'),
        new Canvas(120, 120).clear('#9aa3ad'),
        new Canvas(120, 120).gradientRect(0, 0, 120, 120, [[0, '#1c3150'], [1, '#405568']]),
    ];
    let revision = 0;
    let checked = 0;
    let before = null;
    function wait(ms) {
        for (let elapsed = 0; elapsed < ms; elapsed += 800) {
            t.mock.timers.tick(800);
            worker.emit('message', { pulse: true });
        }
    }
    function matches(surface, view) {
        for (const background of backgrounds) {
            const screen = new Canvas(120, 120).blit(background, 0, 0);
            // A second painter in the same spot: one full-length red line under the seat.
            if (view.line) screen.fillRect(0, 99, 120, 6, '#ff3031');
            checkSeatFrame(side, view.level, background.d, screen.blit(surface, 0, 0).d, { max, covered: view.covered });
        }
    }
    wait(16000); // The strip stays hidden while the head unit starts.
    climate.start();
    strip.setHeatIcons(icons);
    return {
        display, requests,
        wait,
        report(level, id) {
            worker.emit('message', { done: id, snapshot: { [key]: { level, max } }, revisions: { [key]: ++revision } });
        },
        // Every surface submitted since the last look shows the previous view or this one, and the newest shows this one.
        see(when, level, covered, line) {
            const view = { level, covered, line };
            display.settle();
            assert.ok(display.frames.length > 0, when + ': the seat has been drawn');
            for (; checked < display.frames.length; checked++) {
                const newest = checked === display.frames.length - 1;
                try { matches(display.frames[checked], view); } catch (error) {
                    let stale = false;
                    if (!newest && before) try { matches(display.frames[checked], before); stale = true; } catch (ignored) { /* report the first error */ }
                    if (!stale) { error.message = when + ': ' + error.message; throw error; }
                }
            }
            checked = display.frames.length - 1; // Look at the newest surface again next time.
            before = view;
        },
        surface() { return display.frames.at(-1); },
    };
}

for (const [side, origin] of [['driver', 864], ['passenger', 2486]]) {
    test(side + ' seat lights one more LED per tap and none after the fifth while a red line is held underneath', t => {
        const car = parkedCar(t, side);
        const { display, requests } = car;
        car.report(0);
        car.see('Off before any tap', 0, false, false);
        assert.deepEqual(display.box, { x: origin, y: 840, w: 120, h: 120, scale: 1 });

        for (const level of [1, 2, 3, 4]) {
            display.tap();
            assert.equal(requests.length, level, 'tap ' + level + ' reaches the car');
            assert.deepEqual(requests.at(-1).expected, { level: level - 1, max: 4 });
            // The other painter can draw its line as soon as the seat is touched.
            car.see('tap ' + level + ' before the car answers', level - 1, true, true);
            car.report(level, requests.at(-1).id);
            car.see('tap ' + level + ' confirmed', level, true, true);
            car.wait(1600);
            car.see('level ' + level + ' settled', level, true, true);
        }

        display.tap();
        assert.equal(requests.length, 5);
        assert.deepEqual(requests.at(-1).expected, { level: 4, max: 4 });
        car.see('fifth tap before the car answers', 4, true, true);
        car.report(0, requests.at(-1).id);
        car.see('fifth tap confirmed', 0, true, true);
        car.wait(2400); // The other painter lets go late.
        car.see('Off with the line still underneath', 0, true, true);
        car.wait(2400);
        car.see('Off settled', 0, false, false);
        const surface = car.surface();
        for (let y = 97; y <= 108; y++) {
            for (let x = 0; x < 120; x++) {
                assert.equal(surface.d[(y * 120 + x) * 4 + 3], 0, 'a settled Off leaves the strip clear at (' + x + ', ' + y + ')');
            }
        }
    });
}

test('a seat with three heat levels has three LEDs and the fourth position stays dark', t => {
    const car = parkedCar(t, 'driver', 3);
    car.report(0);
    car.see('Off', 0, false, false);
    for (const level of [1, 2, 3]) {
        car.display.tap();
        car.see('tap ' + level + ' before the car answers', level - 1, true, true);
        car.report(level, car.requests.at(-1).id);
        car.see(level + ' of three', level, true, true);
    }
    car.display.tap();
    assert.deepEqual(car.requests.at(-1).expected, { level: 3, max: 3 });
    car.see('fourth tap before the car answers', 3, true, true);
    car.report(0, car.requests.at(-1).id);
    car.see('fourth tap switches a three-level seat Off', 0, true, true);
});

test('a tap the car never answers covers the strip and then lets it go', t => {
    const car = parkedCar(t, 'passenger');
    car.report(0);
    car.see('Off', 0, false, false);
    car.display.tap();
    assert.equal(car.requests.length, 1);
    car.see('tap sent', 0, true, true);
    car.wait(2400);
    car.see('still waiting for the car', 0, true, true);
    car.wait(2400);
    car.see('no answer', 0, false, false);
});

test('a tap made while a frame is in flight covers the strip as soon as that frame is acknowledged', t => {
    const car = parkedCar(t, 'driver');
    car.report(0);
    car.see('Off', 0, false, false);
    car.wait(1600); // The repeat of the Off frame is still waiting for the display.
    const submitted = car.display.frames.length;
    car.display.tap();
    assert.equal(car.requests.length, 1);
    assert.equal(car.display.frames.length, submitted, 'one frame at a time');
    car.see('tap sent', 0, true, true); // No timer tick in between: the acknowledgement alone brings the cover.
});

test('heat changed away from the seat button is covered through Off as well', t => {
    const car = parkedCar(t, 'driver');
    car.report(0);
    car.see('Off', 0, false, false);
    car.report(3); // Climate menu, voice or an automatic programme.
    car.see('three from the climate menu', 3, true, true);
    car.wait(4800);
    car.see('three, minutes later', 3, true, true);
    car.report(0);
    car.see('Off from the climate menu', 0, true, true);
    car.wait(2400);
    car.see('Off with the line still underneath', 0, true, true);
    car.wait(2400);
    car.see('Off settled', 0, false, false);
    assert.equal(car.requests.length, 0, 'drawing never sends a heat request');
});
