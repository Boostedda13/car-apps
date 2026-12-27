'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { Canvas } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');
const createClimate = require('../tools/pp-data-overlays/climate');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { startStrip } = require('../tools/pp-data-overlays/strip');
const { assertSeatSurface } = require('./support/seat-surface.cjs');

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
    const strip = startStrip(() => display, pressed => climate.tap(pressed), () => {}, Date.now, climate.revision);
    const icons = makeIcons({ [key]: Buffer.alloc(SIZE * SIZE, 255) });
    t.after(() => { climate.close(); strip.close(); dropIcons(icons); });
    let revision = 0;
    let checked = 0;
    let before = null;
    function wait(ms) {
        for (let elapsed = 0; elapsed < ms; elapsed += 800) {
            t.mock.timers.tick(800);
            worker.emit('message', { pulse: true });
        }
    }
    const matches = (surface, level) => assertSeatSurface(surface, icons[key][level > 0 ? 1 : 0], 'level ' + level);
    wait(16000); // The strip stays hidden while the head unit starts.
    climate.start();
    strip.setHeatIcons(icons);
    return {
        display, requests,
        wait,
        report(level, id) {
            worker.emit('message', { done: id, snapshot: { [key]: { level, max } }, revisions: { [key]: ++revision } });
        },
        // Every surface submitted since the last look shows the previous level or this one, and the newest shows this one.
        see(when, level) {
            display.settle();
            assert.ok(display.shown && !display.closed, when + ': the seat surface is hidden, so nothing of it is on the screen');
            assert.ok(display.frames.length > 0, when + ': the seat has been drawn');
            for (; checked < display.frames.length; checked++) {
                const newest = checked === display.frames.length - 1;
                try { matches(display.frames[checked], level); } catch (error) {
                    let stale = false;
                    if (!newest && before !== null) try { matches(display.frames[checked], before); stale = true; } catch (ignored) { /* report the first error */ }
                    if (!stale) { error.message = when + ': ' + error.message; throw error; }
                }
            }
            checked = display.frames.length - 1; // Look at the newest surface again next time.
            before = level;
        },
    };
}

for (const [side, origin] of [['driver', 864], ['passenger', 2486]]) {
    test(side + ' seat turns red on one tap and white on the next', t => {
        const car = parkedCar(t, side);
        const { display, requests } = car;
        car.report(0);
        car.see('Off before any tap', 0);
        assert.deepEqual(display.box, { x: origin, y: 840, w: 120, h: 120, scale: 1 });

        for (const level of [1, 2, 3]) {
            car.report(level); // Chosen in BMW's climate menu.
            car.see('level ' + level + ' from the climate menu', level);
            display.tap();
            assert.equal(requests.length, level, 'the tap at level ' + level + ' reaches the car');
            assert.deepEqual(requests.at(-1).expected, { level, max: 4 });
            car.see('tap at level ' + level + ' before the car answers', level);
            car.report(0, requests.at(-1).id);
            car.see('level ' + level + ' turned off', 0);
        }

        display.tap();
        assert.deepEqual(requests.at(-1).expected, { level: 0, max: 4 });
        car.see('tap for full heat before the car answers', 0);
        car.report(4, requests.at(-1).id);
        car.see('full heat confirmed', 4);
        car.wait(1600);
        car.see('full heat settled', 4);

        display.tap();
        assert.equal(requests.length, 5);
        assert.deepEqual(requests.at(-1).expected, { level: 4, max: 4 });
        car.see('tap for Off before the car answers', 4);
        car.report(0, requests.at(-1).id);
        car.see('Off confirmed', 0);
        car.wait(2400);
        car.see('Off settled', 0);
    });
}

test('a seat with three heat levels is red at every one of them', t => {
    const car = parkedCar(t, 'driver', 3);
    for (const level of [0, 1, 2, 3, 0]) {
        car.report(level);
        car.see(level + ' of three', level);
    }
});

test('a tap the car never answers leaves the seat white, and the seat goes away when the request is given up', t => {
    const car = parkedCar(t, 'passenger');
    car.report(0);
    car.see('Off', 0);
    car.display.tap();
    assert.equal(car.requests.length, 1);
    for (const waited of ['2.4 s', '4.8 s']) {
        car.wait(2400);
        car.see(waited + ' and the car has not answered', 0);
    }
    car.wait(2400); // The manager gives a request seven seconds.
    assert.equal(car.display.closed, true, 'a seat whose state is unknown is taken off the screen');
    assert.throws(() => car.see('after the time limit', 0), /the seat surface is hidden/);
});

test('a seat hidden for a wake is not counted as drawn', t => {
    const car = parkedCar(t, 'driver');
    car.report(2);
    car.see('two', 2);
    t.mock.timers.tick(60000); // The head unit slept. Every surface is hidden while it starts again.
    assert.equal(car.display.shown, false);
    assert.throws(() => car.see('during the wake', 2), /the seat surface is hidden/);
});
