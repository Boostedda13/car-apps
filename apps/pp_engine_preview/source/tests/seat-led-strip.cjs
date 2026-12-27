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

// Keeps every surface the strip submits. The newest one is what the display shows, while the surface is shown.
class Display extends EventEmitter {
    frames = [];
    shown = false;
    closed = false;
    connect() { this.ready = true; this.emit('ready', { w: 2880, h: 960 }, { touch: true }); }
    place(box) { this.box = box; }
    claim() {}
    show(visible) { this.shown = visible; }
    close() { this.closed = true; this.shown = false; }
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
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    const key = side + '.heat';
    const worker = Object.assign(new EventEmitter(), { connected: true, kill() {} });
    const requests = [];
    worker.send = (request, done) => { requests.push(request); done(); };
    const display = new Display();
    const climate = createClimate(snapshot => strip.replace(0, [], snapshot), () => worker);
    const strip = startStrip(() => display, pressed => climate.tap(pressed), () => {}, Date.now, climate.revision, climate.pending);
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
            // A second tool drawing in the same spot: one full-length red line under the seat.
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
        // The car finishes the request without changing the level.
        refuse(id) { worker.emit('message', { done: id }); },
        pending: () => climate.pending(key),
        // Every surface submitted since the last look shows the previous view or this one, and the newest shows this one.
        see(when, level, covered, line) {
            const view = { level, covered, line };
            display.settle();
            assert.ok(display.shown && !display.closed, when + ': the seat surface is hidden, so nothing of it is on the screen');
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
    test(side + ' seat lights every LED on one tap and none on the next while a red line is held underneath', t => {
        const car = parkedCar(t, side);
        const { display, requests } = car;
        car.report(0);
        car.see('Off before any tap', 0, false, false);
        assert.deepEqual(display.box, { x: origin, y: 840, w: 120, h: 120, scale: 1 });

        for (const level of [1, 2, 3]) {
            car.report(level); // Chosen in BMW's climate menu.
            car.see('level ' + level + ' from the climate menu', level, true, true);
            display.tap();
            assert.equal(requests.length, level, 'the tap at level ' + level + ' reaches the car');
            assert.deepEqual(requests.at(-1).expected, { level, max: 4 });
            car.see('tap at level ' + level + ' before the car answers', level, true, true);
            car.report(0, requests.at(-1).id);
            car.see('level ' + level + ' turned off', 0, true, true);
        }

        display.tap();
        assert.deepEqual(requests.at(-1).expected, { level: 0, max: 4 });
        // A second tool's line can be there as soon as the seat is touched.
        car.see('tap for full heat before the car answers', 0, true, true);
        car.report(4, requests.at(-1).id);
        car.see('full heat confirmed', 4, true, true);
        car.wait(1600);
        car.see('full heat settled', 4, true, true);

        display.tap();
        assert.equal(requests.length, 5);
        assert.deepEqual(requests.at(-1).expected, { level: 4, max: 4 });
        car.see('tap for Off before the car answers', 4, true, true);
        car.report(0, requests.at(-1).id);
        car.see('Off confirmed', 0, true, true);
        car.wait(2400); // The line under the seat is still there.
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
    for (const level of [1, 2]) {
        car.report(level);
        car.see(level + ' of three', level, true, true);
    }
    car.report(0);
    car.see('Off from the climate menu', 0, true, true);
    car.display.tap();
    car.see('tap for full heat before the car answers', 0, true, true);
    car.report(3, car.requests.at(-1).id);
    car.see('three of three', 3, true, true);
    car.display.tap();
    assert.deepEqual(car.requests.at(-1).expected, { level: 3, max: 3 });
    car.see('tap for Off before the car answers', 3, true, true);
    car.report(0, car.requests.at(-1).id);
    car.see('Off confirmed', 0, true, true);
});

test('a tap the car never answers keeps the strip painted until the request is given up', t => {
    const car = parkedCar(t, 'passenger');
    car.report(0);
    car.see('Off', 0, false, false);
    car.display.tap();
    assert.equal(car.requests.length, 1);
    car.see('tap sent', 0, true, true);
    car.wait(2400);
    car.see('still waiting for the car', 0, true, true);
    car.wait(2400);
    assert.equal(car.pending(), true);
    car.see('4.8 s and the request is still open', 0, true, true);
    car.wait(2400);
    assert.equal(car.pending(), false, 'the manager gives a request seven seconds');
    assert.equal(car.display.closed, true, 'a seat whose state is unknown is taken off the screen');
    assert.throws(() => car.see('after the time limit', 0, false, false), /the seat surface is hidden/);
});

test('a tap the car answers late stays painted until the answer is drawn', t => {
    const car = parkedCar(t, 'driver');
    car.report(0);
    car.see('Off', 0, false, false);
    car.display.tap();
    car.see('tap sent', 0, true, true);
    car.wait(4800); // Slow car: the first LED arrives after the three-second hold.
    car.see('4.8 s after the tap', 0, true, true);
    car.report(1, car.requests.at(-1).id);
    car.see('one LED at last', 1, true, true);
});

test('a tap the car refuses lets the strip go after the hold', t => {
    const car = parkedCar(t, 'driver');
    car.report(0);
    car.see('Off', 0, false, false);
    car.display.tap();
    car.see('tap sent', 0, true, true);
    car.refuse(car.requests.at(-1).id);
    assert.equal(car.pending(), false);
    car.wait(2400);
    car.see('2.4 s after the tap', 0, true, true);
    car.wait(1600);
    car.see('nothing came of the tap', 0, false, false);
});

test('a seat hidden for a wake is not counted as drawn', t => {
    const car = parkedCar(t, 'driver');
    car.report(2);
    car.see('two', 2, true, true);
    t.mock.timers.tick(60000); // The head unit slept. Every surface is hidden while it starts again.
    assert.equal(car.display.shown, false);
    assert.throws(() => car.see('during the wake', 2, true, true), /the seat surface is hidden/);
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

test('the strip stays painted for at least 3.2 s after the Off report', t => {
    const car = parkedCar(t, 'driver');
    car.report(2);
    car.see('two', 2, true, true);
    car.report(0);
    car.see('Off reported', 0, true, true);
    t.mock.timers.tick(700); // The 800 ms timer now looks 1.5, 2.3, 3.1 and 3.9 s after the report.
    car.wait(2400);
    car.see('3.1 s after the Off report', 0, true, true);
    car.wait(800);
    car.see('3.9 s after the Off report', 0, false, false);
});

test('after the hold a settled Off draws nothing, so a line that is still underneath would show', t => {
    const car = parkedCar(t, 'driver');
    car.report(1);
    car.see('one', 1, true, true);
    car.report(0);
    car.see('Off reported', 0, true, true);
    car.wait(2400);
    car.see('held', 0, true, true);
    car.wait(2400);
    // This is the limit of the hold. Nothing else may draw in the seat's strip at settled Off.
    assert.throws(() => car.see('a line outlasting the hold', 0, false, true), /Off has a continuous red line at screen row 939/);
});
