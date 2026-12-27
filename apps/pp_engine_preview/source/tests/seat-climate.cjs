'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const createClimate = require('../tools/pp-data-overlays/climate');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { TOP, HEIGHT, startStrip } = require('../tools/pp-data-overlays/strip');
const { Canvas } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');

const SEATS = [['driver.heat', 864], ['passenger.heat', 2486]];
const SEAT_WIDTH = 120;
const FACE_STARTS = [0, 32, 64, 96];
const HEAT = [255, 48, 59];
const UNLIT = [54, 54, 54];
const STRIP = [1, 4, 8];
const BEHIND = [16, 247, 147];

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

function screenBehind() {
    const trim = new Canvas(SEAT_WIDTH + 2, HEIGHT).clear('#3a5672');
    trim.fillRect(0, 30, 52, 50, [...BEHIND, 255]);
    // The screen behind the seat surface: a charcoal band with a blue highlight in the rows of the LED strip.
    trim.gradientRect(0, 97, trim.w, 16, [[0, '#131820'], [1, '#353c46']]);
    trim.gradientRect(72, 97, trim.w - 72, 16, [[0, '#273744'], [1, '#476781']]);
    return trim;
}

// max: how many LEDs the seat has. painted: whether the seat's strip is painted. It always is
// while heat is on; at Off it is only while a tap or a change of level settles.
function assertSeatFrame(client, level, background, max = 4, painted = level > 0) {
    const layered = new Canvas(background.w, HEIGHT).blit(background, 0, 0);
    const { canvas } = client;
    layered.blit(canvas, 1, client.placement.y - TOP);
    if (level) {
        assert.deepEqual(rgb(layered, 1, 101), HEAT, 'the original flat red seat block must reach its left edge');
    }
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < SEAT_WIDTH; x++) {
            const glyph = x >= 67 && x < 99 && y >= 36 && y < 76;
            const strip = painted && y >= 99 && y < 107;
            const face = FACE_STARTS.findIndex(left => x >= left && x < left + 24);
            if (!glyph) {
                // Every pixel of a painted strip is the seat's own: a lit LED, an unlit LED or the strip colour.
                const expected = !strip ? rgb(background, x + 1, y)
                    : face !== -1 && face < level ? HEAT
                    : face !== -1 && face < max && level ? UNLIT : STRIP;
                if (!sameColor(layered, x + 1, y, expected)) {
                    assert.deepEqual(rgb(layered, x + 1, y), expected, `level ${level}, composited pixel (${x}, ${y})`);
                }
            }
            // Outside its glyph and its painted strip the surface stays fully clear, whatever the trim colour.
            const expectedAlpha = glyph ? (level ? 255 : 153) : strip ? 255 : 0;
            const alpha = canvas.d[4 * (y * SEAT_WIDTH + x) + 3];
            if (alpha !== expectedAlpha) assert.equal(alpha, expectedAlpha, `level ${level}, PP alpha at (${x}, ${y})`);
        }
    }
    const glyph = rgb(layered, 85, 55);
    if (level) assert.deepEqual(glyph, HEAT);
    else assert.ok(glyph.every((channel, i) => channel > rgb(background, 85, 55)[i]), 'off glyph remains visible');
    const opaqueGlyph = [];
    for (let x = 1; x <= SEAT_WIDTH; x++) {
        if (sameColor(layered, x, 55, glyph)) opaqueGlyph.push(x);
    }
    assert.deepEqual(opaqueGlyph, Array.from({ length: 32 }, (_, index) => index + 68), 'the glyph stays aligned at every level');
    assert.deepEqual(rgb(layered, 0, 55), BEHIND);
    assert.deepEqual(rgb(layered, SEAT_WIDTH + 1, 103), rgb(background, SEAT_WIDTH + 1, 103));
}

test('each confirmed level lights that many 24 px blocks on the seat strip, and a settled Off draws nothing in it', () => {
    const worker = new EventEmitter();
    const requests = [];
    worker.connected = true;
    worker.send = (request, done) => { requests.push(request); done(); };
    worker.kill = () => { worker.connected = false; };
    const clients = [];
    const icons = seatArtwork();
    const trim = screenBehind();
    let now = 0;
    const manager = createClimate((snapshot) => strip.replace(0, [], snapshot), () => worker);
    const strip = startStrip(() => {
        const client = new Renderer();
        clients.push(client);
        return client;
    }, (key) => manager.tap(key), () => {}, () => now);

    let revision = 0;
    function confirm(snapshot, id) {
        ++revision;
        worker.emit('message', { snapshot, revisions: Object.fromEntries(SEATS.map(([key]) => [key, revision])) });
        if (id !== undefined) worker.emit('message', { done: id });
    }

    const status = Object.fromEntries(SEATS.map(([key]) => [key, { level: 4, max: 4 }]));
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
            assertSeatFrame(client, 4, trim);
            client.touch(60, 12);
            client.touch(60, 107);
            assert.equal(requests.length, 0, 'a touch outside the claimed area is not taken');

            for (const max of [4, 1, 2, 3]) {
                if (max < 4) {
                    status[key] = { level: 0, max };
                    confirm(status);
                    // The Off before is still settling: only the plain strip shows.
                    assertSeatFrame(client, 0, trim, max, true);
                }
                const cycle = [[0, max], [max, 0]];
                if (max === 4) cycle.unshift([4, 0]); // Turn off the initial full-heat state.
                for (let level = 1; level < max; level++) cycle.push([level, 0]);
                for (const [from, level] of cycle) {
                    if (status[key].level !== from) {
                        status[key] = { level: from, max }; // Chosen in BMW's climate menu.
                        confirm(status);
                        assertSeatFrame(client, from, trim, max, true);
                    }
                    const previous = status[key];
                    client.touch(84, 55);
                    assert.equal(requests.length, 1);
                    const [request] = requests;
                    assert.equal(request.key, key);
                    assert.deepEqual(request.expected, previous);
                    assert.deepEqual(manager.state()[key], previous);
                    client.touch(84, 55);
                    assert.equal(requests.length, 1, 'a pending tap cannot submit a second write');
                    // The strip is painted from the moment the request leaves, even at Off.
                    assertSeatFrame(client, previous.level, trim, max, true);
                    requests.shift();

                    status[key] = { level, max };
                    confirm(status, request.id);
                    assert.deepEqual(manager.state()[key], status[key]);
                    assertSeatFrame(client, level, trim, max, true);
                    assert.deepEqual(client.placement, placement);
                    assert.deepEqual(client.claims, claims);
                    assert.equal(clients.length, SEATS.length, 'heat confirmation updates the original renderer');
                }
            }
            // Four seconds after the last Off the strip is clear again. Both seats together stay
            // inside the ten seconds the strip tolerates between its own timer ticks.
            now += 4000;
            strip.replace(0, [], manager.state());
            assertSeatFrame(client, 0, trim, 3, false);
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

test('a seat press at three or four cannot cross a provider revision with identical LEDs', (t) => {
    const worker = Object.assign(new EventEmitter(), { connected: true, kill() {} });
    const requests = [];
    worker.send = (request, done) => { requests.push(request); done(); };
    const clients = [];
    let now = 0;
    const manager = createClimate(snapshot => strip.replace(0, [], snapshot), () => worker);
    const strip = startStrip(() => {
        const client = new Renderer();
        clients.push(client);
        return client;
    }, key => manager.tap(key), () => {}, () => now, manager.revision);
    const icons = seatArtwork();
    t.after(() => { manager.close(); strip.close(); dropIcons(icons); });
    manager.start();
    strip.setHeatIcons(icons);
    now = 16000;
    const snapshot = Object.fromEntries(SEATS.map(([key]) => [key, { level: 3, max: 4 }]));
    const revisions = Object.fromEntries(SEATS.map(([key]) => [key, 1]));
    const report = done => worker.emit('message', { snapshot, revisions: { ...revisions }, done });
    const trim = screenBehind();
    report();
    for (const [index, [key]] of SEATS.entries()) {
        const client = clients[index];
        const [otherSeat] = SEATS[1 - index];
        for (const level of [3, 4]) {
            const start = requests.length;
            client.emit('touch', 'down', 84, 55);
            ++revisions[key]; // Same level from the new provider.
            report();
            client.emit('touch', 'up', 84, 55);
            assert.equal(requests.length, start, 'a release from the previous provider must be discarded');
            assertSeatFrame(client, level, trim);

            client.emit('touch', 'down', 84, 55);
            ++revisions[otherSeat];
            report();
            report(); // Duplicate notification from the current provider.
            client.emit('touch', 'up', 84, 55);
            assert.equal(requests.length, start + 1, 'a fresh press survives updates unrelated to its revision');
            const request = requests[start];
            assert.deepEqual(request.expected, { level, max: 4 });
            assert.equal(request.key, key);
            assert.equal(request.revision, revisions[key]);
            assertSeatFrame(client, level, trim);

            const next = level === 4 ? 0 : 4;
            snapshot[key] = { level: next, max: 4 };
            ++revisions[key];
            report(request.id);
            assertSeatFrame(client, next, trim, 4, true);
        }
    }
});

for (const [label, gap, first] of [
    ['an IPC heartbeat delivered before the wake watchdog', 60000, 'message'],
    ['a touch delivered before the wake watchdog', 60000, 'tap'],
    ['a backwards clock adjustment before a touch', -20000, 'tap'],
]) {
    test('climate discards pre-wake state after ' + label, (t) => {
        t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
        const workers = [];
        const manager = createClimate(() => {}, (masterZones) => {
            const child = Object.assign(new EventEmitter(), { masterZones, connected: true, kills: [], requests: [],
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
        assert.deepEqual(old.masterZones, []);
        old.emit('message', { snapshot, revisions: { [key]: 35 }, masterZones: [1] });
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
        assert.deepEqual(replacement.masterZones, [1], 'only the known native provider ownership crosses the wake');
        assert.equal(manager.state()[key], null);
        assert.equal(manager.tap(key), false);
        replacement.emit('message', { snapshot });
        assert.equal(manager.tap(key), false, 'a report without a revision cannot authorize a write');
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

test('the manager says which seat has a heat request with the car, until the car answers or seven seconds pass', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    const worker = Object.assign(new EventEmitter(), { connected: true, requests: [], kill() {},
        send(request, done) { this.requests.push(request); done(); } });
    const manager = createClimate(() => {}, () => worker);
    t.after(() => manager.close());
    manager.start();
    const driver = 'driver.heat', passenger = 'passenger.heat';
    const snapshot = { [driver]: { level: 0, max: 4 }, [passenger]: { level: 0, max: 4 } };
    worker.emit('message', { snapshot, revisions: { [driver]: 1, [passenger]: 1 } });
    assert.deepEqual([manager.pending(driver), manager.pending(passenger)], [false, false]);

    assert.equal(manager.tap(driver), true);
    assert.deepEqual([manager.pending(driver), manager.pending(passenger)], [true, false], 'only the seat that asked is waiting');
    assert.equal(manager.tap(passenger), false, 'one request at a time for the whole car');
    assert.deepEqual([manager.pending(driver), manager.pending(passenger)], [true, false]);
    worker.emit('message', { done: worker.requests[0].id });
    assert.equal(manager.pending(driver), false, 'the car has answered');

    assert.equal(manager.tap(passenger), true);
    for (let elapsed = 0; elapsed < 6400; elapsed += 800) {
        t.mock.timers.tick(800);
        worker.emit('message', { pulse: true }); // The worker is alive. Only the car is silent.
    }
    t.mock.timers.tick(500);
    assert.equal(manager.pending(passenger), true, '6.9 s after the tap');
    t.mock.timers.tick(100);
    assert.equal(manager.pending(passenger), false, 'an unanswered request is given up after seven seconds');
});
