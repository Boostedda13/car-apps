'use strict';

// Linux release gate. Supply a locally built companion archive, a trusted IterioDev
// Overlays source directory, and mgu-render executable(s) with their matching JS client.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const { checkSeatFrame } = require('../../tests/support/check-seat-frame.cjs');
const path = require('node:path');

const seats = ['driver.heat', 'passenger.heat'];
const origins = [864, 2486];
const face = [255, 48, 59];
const unlit = [54, 54, 54];
const stripColor = [1, 4, 8];
// At Off the seat keeps its strip painted this long after a tap or a change of level.
const coverMs = 3200;
const sideWidth = 120;
const frameBytes = sideWidth * sideWidth * 4;
const screenWidth = 2880;
const screenHeight = 960;

function fixturePlanes(iterio) {
    const { decode } = require(path.join(iterio, 'png.js'));
    const planes = {};
    const hashes = [
        '76e2f6784c1f98616c8482dc2eee6a82c6880b5d4afeaf195ee444ceea4c6247',
        '59c2093fef991505304cc4e1b370e09416833b458610bf173047bc87bd18c4ad',
    ];
    for (const [side, key] of seats.entries()) {
        const file = path.join(iterio, 'icons', 'hmi-heat-' + key.split('.')[0] + '.png');
        const glyph = decode(fs.readFileSync(file));
        assert.deepEqual([glyph.w, glyph.h], [84, 84]);
        planes[key] = Buffer.from(glyph.data.filter((_, i) => i % 4 === 3));
        assert.equal(createHash('sha256').update(planes[key]).digest('hex'), hashes[side]);
    }
    return planes;
}

function replay(renderer, wirePath) {
    const output = wirePath + '.rgba';
    const loader = process.env.PP_REPLAY_ELF_LOADER;
    const args = ['--replay', wirePath, '--raw', output, '--out', wirePath + '.pam'];
    execFileSync(loader || renderer, loader ? [renderer, ...args] : args, {
        timeout: 15000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, EGL_PLATFORM: 'surfaceless', LIBGL_ALWAYS_SOFTWARE: '1' },
    });
    return fs.readFileSync(output);
}

// Run the same touch/confirmation path as a parked car. The worker supplies confirmed
// levels, and the file clients use their real encoders with simulated renderer ticks.
async function record(companion, renderer, directory, icons) {
    const { RenderClient } = require(path.join(path.dirname(renderer), 'mgu_render_client.js'));
    const kit = companion('package/renderer/kit/record');
    const requests = [], clients = [], states = [[], []], levels = [0, 0], touched = [-Infinity, -Infinity];
    const revisions = Object.fromEntries(seats.map(key => [key, 1]));
    let now = 0, pulse;
    const worker = new EventEmitter();
    worker.connected = true;
    worker.send = (message, callback) => { requests.push(message); callback(); };
    worker.kill = () => {};
    const climate = companion('tools/pp-data-overlays/climate')(snapshot => strip.replace(0, [], snapshot), () => worker);
    const originalInterval = global.setInterval;
    global.setInterval = (fn, delay, ...args) => {
        if (delay === 800) pulse = fn;
        return originalInterval(fn, delay, ...args);
    };
    const strip = companion('tools/pp-data-overlays/strip').startStrip(() => {
        const side = clients.length;
        const file = path.join(directory, seats[side] + '.wire');
        const client = new RenderClient('pp-data-overlays', console, { file, mode: 'layer', kit });
        const emit = client.emit;
        client.emit = function (name, ...args) {
            if (name === 'ready') return emit.call(this, name, { w: screenWidth, h: screenHeight }, { touch: true });
            return emit.call(this, name, ...args);
        };
        const place = client.place;
        client.place = function (box) {
            assert.deepEqual(box, { x: origins[side], y: 840, w: 120, h: 120, scale: 1 });
            return place.call(this, box);
        };
        const frame = client.frame;
        client.frame = function (recorder) {
            const covered = levels[side] > 0 || now - touched[side] < coverMs;
            states[side].push({ level: levels[side], covered, now });
            return frame.call(this, recorder);
        };
        clients.push(client);
        return client;
    }, key => climate.tap(key), () => {}, () => now, climate.revision);
    global.setInterval = originalInterval;
    function confirm(done) {
        const snapshot = Object.fromEntries(seats.map((key, i) => [key, { level: levels[i], max: 4 }]));
        worker.emit('message', { done, snapshot, revisions: { ...revisions } });
    }
    function acknowledge() {
        for (const client of clients) if (client.waiting) {
            client.waiting = false;
            client.emit('tick');
        }
    }
    function advance(steps) {
        for (let i = 0; i < steps; i++) { now += 800; pulse(); acknowledge(); }
    }
    try {
        strip.setHeatIcons(icons);
        climate.start();
        confirm();
        await new Promise(resolve => setImmediate(resolve));
        advance(20);
        // This stand-in car answers one level at a time, so every level is drawn.
        for (const level of [1, 2, 3, 4, 0]) {
            for (const [side, key] of seats.entries()) {
                const before = requests.length;
                touched[side] = now; // The tap and the car's answer both land in this step.
                clients[side].emit('touch', 'down', 84, 55);
                clients[side].emit('touch', 'up', 84, 55);
                assert.equal(requests.length, before + 1);
                const command = requests.at(-1);
                assert.equal(command.expected.level, levels[side]);
                levels[side] = level;
                revisions[key]++;
                confirm(command.id);
                acknowledge();
            }
            advance(2);
        }
        advance(6);
    } finally {
        strip.close();
        climate.close();
    }
    return seats.map((key, side) => {
        const pixels = replay(renderer, path.join(directory, key + '.wire'));
        assert.ok(states[side].length > 0);
        assert.equal(pixels.length, states[side].length * frameBytes);
        return { states: states[side], pixels };
    });
}

function expectedPlane(alpha, level, covered) {
    const plane = Buffer.alloc(frameBytes);
    const tint = level ? face : [255, 255, 255];
    // The OE glyph starts at (42,13). Its right edge is clipped by the seat surface.
    for (let y = 0; y < 84; y++) for (let x = 0; 42 + x < sideWidth; x++) {
        const a = level ? alpha[y * 84 + x] : Math.floor(alpha[y * 84 + x] * 0.6);
        const p = ((y + 13) * sideWidth + x + 42) * 4;
        for (let c = 0; c < 3; c++) plane[p + c] = Math.round(tint[c] * a / 255);
        plane[p + 3] = a;
    }
    // A painted strip is opaque across all 120 x 8 pixels: lit LEDs, unlit LEDs and the strip between them.
    for (let y = 99; covered && y < 107; y++) for (let x = 0; x < sideWidth; x++) {
        const led = x % 32 < 24 ? Math.floor(x / 32) : 4;
        const color = led < level ? face : led < 4 && level ? unlit : stripColor;
        plane.set([...color, 255], (y * sideWidth + x) * 4);
    }
    return plane;
}

function scene(side, style) {
    const band = Buffer.alloc(136 * 10 * 3);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 136; x++) {
        const i = (y * 136 + x) * 3;
        const shade = (style === 'night' ? 12 : 141) + (x * 11 + y + side * 5) % 19;
        const rgb = style === 'gray' ? [126, 125, 130] : [shade, shade + x % 8, shade + y * 2];
        band.set(rgb, i);
    }
    return band;
}

function composeBand(background, plane) {
    const band = Buffer.from(background);
    for (let y = 0; y < 10; y++) for (let x = 0; x < sideWidth; x++) {
        const pos = ((y + 98) * sideWidth + x) * 4, dst = (y * 136 + x + 8) * 3;
        const a = plane[pos + 3];
        for (let c = 0; c < 3; c++) {
            band[dst + c] = plane[pos + c] + Math.round(background[dst + c] * (255 - a) / 255);
        }
    }
    return band;
}

function verify(frames, planes) {
    let compositions = 0, total = 0, hidden = 0;
    for (const [side, { states, pixels }] of frames.entries()) {
        const name = seats[side].split('.')[0];
        assert.ok(states.find((s, i) => s.level === 0 && i > 0 && states[i - 1].level === 4), 'missing first Off');
        for (const level of [1, 2, 3, 4]) assert.ok(states.filter(s => s.level === level).length >= 2);
        assert.ok(states.some(s => s.level === 0 && s.covered), 'missing covered Off');
        assert.deepEqual(states.slice(-2).map(s => [s.level, s.covered]), [[0, false], [0, false]], 'missing settled Off');
        const backgrounds = ['day', 'night', 'gray'].map(style => scene(side, style));
        for (const [index, { level, covered }] of states.entries()) {
            const actual = pixels.subarray(index * frameBytes, (index + 1) * frameBytes);
            const expected = expectedPlane(planes[seats[side]], level, covered);
            const mismatch = actual.findIndex((value, i) => value !== expected[i]);
            assert.equal(mismatch, -1, name + ' level ' + level + ' differs at seat byte ' + mismatch);
            total++;
            for (const background of backgrounds) {
                checkSeatFrame(name, level, background, composeBand(background, actual), { covered });
                compositions++;
            }
            if (!covered) continue;
            // A full-length red line on the screen under a painted strip must stay out of sight.
            const lined = width => {
                const screen = Buffer.from(backgrounds[0]);
                for (let y = 1; y <= 6; y++) {
                    const start = (y * 136 + 8) * 3;
                    screen.fill(Buffer.from([255, 0, 0]), start, start + width * 3);
                }
                return composeBand(screen, actual);
            };
            checkSeatFrame(name, level, backgrounds[0], lined(120), { covered });
            hidden++;
            // Negative control: the seat owns 120 px. A longer line still shows its tip, and the check reports it.
            assert.throws(() => checkSeatFrame(name, level, backgrounds[0], lined(122), { covered }),
                /shows red outside its lit LEDs/);
        }
    }
    return { compositions, total, hidden };
}

async function main() {
    const [archive, iterio, ...renderers] = process.argv.slice(2).map(value => path.resolve(value));
    if (!archive || !iterio || !renderers.length) {
        throw new Error('Usage: node tools/dev/seat-native-replay.cjs COMPANION.tgz ITERIO_TOOL_DIR MGU_RENDER [MGU_RENDER ...]');
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-seat-native-'));
    try {
        execFileSync('tar', ['-xzf', archive, '-C', directory]);
        const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'component.json')));
        assert.equal(manifest.id, 'pp-data-overlays');
        const companion = name => require(path.join(directory, 'files', name));
        const planes = fixturePlanes(iterio);
        const artwork = companion('tools/pp-data-overlays/oe-icons');
        const icons = artwork.makeIcons(planes);
        try {
            let count = 0, surfaces = 0, lines = 0;
            for (const renderer of renderers) {
                const frames = await record(companion, renderer, directory, icons);
                const { compositions, total, hidden } = verify(frames, planes);
                count += compositions;
                surfaces += total;
                lines += hidden;
            }
            console.log(manifest.id + ' ' + manifest.version + ' matched ' + surfaces + ' complete native seat surfaces and ' +
                count + ' padded day, night and gray screen bands. A full-length red line under ' + lines +
                ' painted strips stayed hidden.');
        } finally { artwork.dropIcons(icons); }
    } finally { fs.rmSync(directory, { force: true, recursive: true }); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
