'use strict';

// Run the trusted IterioDev Overlays service in its vehicle demo mode with a local
// control socket. Record its real frame image IDs in place of the GPU transport.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { hideIterioSeatButtons } = require('../pp-data-overlays/iterio-seats');

const seatKeys = ['driver.heat', 'passenger.heat'];
const visible = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const withoutSeats = [1, 2, 3, 4, 5, 6, 8];

async function verify(folder) {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'component.json')));
    assert.equal(manifest.id, 'iteriodev-overlays');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-seat-owner-'));
    let child, exited;
    try {
        for (const file of ['overlays.js', 'png.js', 'seats.js', 'hmiicons.js', 'shiftlights.js', 'icons']) {
            fs.cpSync(path.join(folder, file), path.join(dir, file), { recursive: true });
        }
        fs.writeFileSync(path.join(dir, 'hmictl'), '#!/bin/sh\nwhile read -r line; do echo error; done\n', { mode: 0o700 });
        const socketPath = path.join(dir, 'control.sock');
        const slots = path.join(dir, 'slots.json'), frames = path.join(dir, 'frames');
        const renderer = path.join(dir, 'renderer.cjs');
        fs.writeFileSync(renderer, `
            const fs = require('node:fs');
            class RenderClient extends require('node:events') {
                mode() {} place() {} pixmap() {} show() {} claim() {} pixels() {} close() {}
                connect() { this.emit('ready'); }
                frameWords(words) { fs.writeFileSync(process.env.FRAMES, JSON.stringify(Array.from(words))); }
            }
            module.exports = { RenderClient, imageOp: id => Uint32Array.of(id) };
        `);
        const show = { 'driver.wheel': 'on', 'driver.cool': 'on', 'driver.heat': 'on',
            'passenger.cool': 'on', 'passenger.heat': 'on' };
        fs.writeFileSync(slots, JSON.stringify({ settings: { shortcuts: true, seats: true, wheel: true, show } }));
        child = spawn(process.execPath, [path.join(dir, 'overlays.js')], {
            stdio: 'ignore',
            env: { ...process.env, OVERLAYS_DATA: slots, OVERLAYS_CTL: socketPath, OVERLAYS_OAP: path.join(dir, 'apps'),
                OVERLAYS_SEAT_DEMO: '1', MGU_RENDER_CLIENT: renderer, CLUSTER_RENDER_CLIENT: renderer, FRAMES: frames },
        });
        exited = once(child, 'exit');
        async function waitForFrame(ids) {
            for (let i = 0; i < 100; i++) {
                assert.equal(child.exitCode, null, 'IterioDev service exited early');
                if (fs.existsSync(socketPath) && fs.existsSync(frames) &&
                    fs.readFileSync(frames, 'utf8') === JSON.stringify(ids)) return;
                await delay(25);
            }
            assert.fail('IterioDev did not submit frame image IDs ' + ids);
        }
        await waitForFrame(visible);
        assert.deepEqual(await hideIterioSeatButtons(seatKeys, { socketPath }), { present: true, changed: seatKeys });
        await waitForFrame(withoutSeats);
        assert.deepEqual(JSON.parse(fs.readFileSync(slots)).settings.show,
            { ...show, 'driver.heat': 'off', 'passenger.heat': 'off' });
        assert.deepEqual(await hideIterioSeatButtons(seatKeys, { socketPath }), { present: true, changed: [] });
        console.log('IterioDev Overlays ' + manifest.version +
            ' removed both heat buttons from its frame and kept the other seven images.');
    } finally {
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        try { if (exited) await exited; }
        finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
}

if (process.argv.length !== 3) {
    console.error('Usage: node tools/dev/seat-composition.cjs ITERIO_TOOL_DIR');
    process.exitCode = 2;
} else {
    verify(path.resolve(process.argv[2])).catch(error => { console.error(error); process.exitCode = 1; });
}
