'use strict';

// Linux release gate. Supply a locally built companion archive, a trusted IterioDev
// Overlays source directory, and mgu-render executable(s) with their matching JS client.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const seats = ['driver.heat', 'passenger.heat'];
const origins = [864, 2486];
const face = [255, 48, 59];
const sideWidth = 120;
const frameBytes = sideWidth * sideWidth * 4;
const screenWidth = 2880;
const screenHeight = 960;

function fixtureIcons(companion, iterio) {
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
    return companion('tools/pp-data-overlays/oe-icons').makeIcons(planes);
}

// Distinct, nonuniform B, G and R values expose channel reversal, incorrect orientation,
// and using the driver's sample for the passenger or vice versa.
function trimPixel(side, x, y, light) {
    const shade = light + side * 19 + (3 * x + 5 * y) % 23;
    return [shade, shade + (x % 7) + 12, shade + (y % 11) + 31];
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
async function record(companion, renderer, directory, icons, samples) {
    const { RenderClient } = require(path.join(path.dirname(renderer), 'mgu_render_client.js'));
    const kit = companion('package/renderer/kit/record');
    const requests = [], clients = [], states = [[], []], levels = [0, 0];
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
        const frame = client.frame;
        client.frame = function (recorder) {
            states[side].push({ level: levels[side], now });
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
        if (samples) for (const key of seats) assert.equal(strip.setSeatTrim(key, samples[key]), true);
        strip.setHeatIcons(icons);
        climate.start();
        confirm();
        await new Promise(resolve => setImmediate(resolve));
        advance(20);
        assert.ok(seats.every(key => strip.canSampleSeatTrim(key)));
        if (samples) {
            for (const level of [1, 2, 3, 4, 0]) {
                for (const [side, key] of seats.entries()) {
                    const before = requests.length;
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
        }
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

function rawOffScreen(off, light) {
    const output = Buffer.alloc(screenWidth * screenHeight * 4);
    for (const [side, { pixels }] of off.entries()) {
        const offFrame = pixels.subarray(-frameBytes);
        for (let y = 0; y < 120; y++) {
            for (let x = 0; x < 120; x++) {
                const i = (y * 120 + x) * 4;
                const p = ((840 + y) * screenWidth + origins[side] + x) * 4;
                const background = trimPixel(side, x, y, light);
                // mgu-render --raw exports premultiplied RGBA. The device capture is BGRX.
                for (let c = 0; c < 3; c++) {
                    output[p + 2 - c] = offFrame[i + c] + Math.round(background[c] * (255 - offFrame[i + 3]) / 255);
                }
                output[p + 3] = 255;
            }
        }
    }
    return output;
}

function verify(frames, light) {
    let comparisons = 0;
    for (const [side, { states, pixels }] of frames.entries()) {
        const firstOff = states.findIndex((s, i) => s.level === 0 && i > 0 && states[i - 1].level === 4);
        assert.ok(firstOff > 0);
        for (const level of [1, 2, 3, 4]) assert.ok(states.filter(s => s.level === level).length >= 2);
        for (const [i, state] of states.entries()) {
            const late = i >= firstOff && state.now - states[firstOff].now < 3200;
            const drawing = state.level > 0 || late;
            for (const style of ['solid', 'segmented']) {
                for (let y = 98; y <= 107; y++) {
                    for (let x = 0; x < 120; x++) {
                        const p = i * frameBytes + (y * 120 + x) * 4;
                        const alpha = pixels[p + 3];
                        assert.ok(alpha === 0 || alpha === 255);
                        const trim = trimPixel(side, x, y, light);
                        let under = trim;
                        if (drawing && y >= 99 && y < 105) {
                            under = style === 'solid' || x % 42 < 36 ? [255, 0, 0] : [1, 4, 8];
                        }
                        const actual = alpha ? [...pixels.subarray(p, p + 3)] : under;
                        const lit = y >= 99 && y < 107 && x % 32 < 24 && Math.floor(x / 32) < state.level;
                        assert.deepEqual(actual, lit ? face : trim, seats[side] + ' level ' + state.level +
                            ', ' + style + ' underlay, frame ' + i + ', at ' + x + ',' + y);
                        if (!drawing) assert.equal(alpha, 0);
                    }
                }
                comparisons++;
            }
        }
    }
    return comparisons;
}

async function main() {
    const [archive, iterio, ...renderers] = process.argv.slice(2).map(value => path.resolve(value));
    if (!archive || !iterio || !renderers.length) {
        throw new Error('Usage: node tools/dev/seat-native-replay.cjs COMPANION.tgz ITERIO_TOOL_DIR MGU_RENDER [MGU_RENDER ...]');
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-seat-native-'));
    const ram = fs.mkdtempSync('/dev/shm/pp-seat-screen-');
    const raw = path.join(ram, 'off-screen.bgra');
    try {
        execFileSync('tar', ['-xzf', archive, '-C', directory]);
        const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'component.json')));
        assert.equal(manifest.id, 'pp-data-overlays');
        const companion = name => require(path.join(directory, 'files', name));
        const icons = fixtureIcons(companion, iterio);
        const { captureSeatTrim } = companion('tools/pp-data-overlays/seat-trim-source');
        const { requestSeatFrame, startGrabber } = companion('tools/pp-data-overlays/seat-trim-grabber');
        const store = companion('tools/pp-data-overlays/seat-trim-store');
        const grabber = path.join(directory, 'screen_grabber');
        const staging = path.join(ram, 'service');
        fs.mkdirSync(staging, { mode: 0o700 });
        // The proprietary utility is the device boundary. Exercise the release adapter's
        // argument order, regular-file sink, child exit and raw byte validation.
        fs.writeFileSync(grabber, '#!/bin/sh\n' +
            '[ "$#" = 4 ] && [ "$1" = "--screen=center" ] && [ "$2" = "--num-frames=1" ] && ' +
            '[ "$3" = "--pipeline=rgb,file" ] && [ -f "$4" ] || exit 3\n' +
            'cat "' + raw + '" > "$4"\n', { mode: 0o700 });
        let comparisons = 0;
        for (const renderer of renderers) {
            const off = await record(companion, renderer, directory, icons, null);
            for (const light of [21, 77]) {
                fs.writeFileSync(raw, rawOffScreen(off, light), { mode: 0o600 });
                const samples = await captureSeatTrim(seats, () => true, icons,
                    (filename, fd, valid) => requestSeatFrame(filename, fd, valid, file => startGrabber(file, grabber, true)), staging);
                assert.deepEqual(fs.readdirSync(staging), []);
                const saved = path.join(directory, 'seat-background.bin');
                await store.save(saved, samples);
                const restored = await store.load(saved);
                const frames = await record(companion, renderer, directory, icons, restored);
                comparisons += verify(frames, light);
            }
        }
        companion('tools/pp-data-overlays/oe-icons').dropIcons(icons);
        console.log(manifest.id + ' ' + manifest.version + ': ' + comparisons +
            ' native composed-image comparisons passed after raw capture, persistence and reload.');
    } finally {
        fs.rmSync(directory, { force: true, recursive: true });
        fs.rmSync(ram, { force: true, recursive: true });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
