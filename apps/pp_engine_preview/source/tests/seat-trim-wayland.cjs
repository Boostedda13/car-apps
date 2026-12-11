'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { requestCenterBitmap } = require('../tools/pp-data-overlays/seat-trim-wayland');

const screenObject = 0xff000002;
const bitmap = '/proc/123/fd/12';

// GENIVI 1.11 carries a wl_output object ID in the first uint of the screen
// event and a separate, server-allocated ivi_controller_screen in the second.
function wire(id, opcode, ...args) {
    const chunks = args.map(arg => {
        if (typeof arg === 'number') {
            const data = Buffer.alloc(4);
            data.writeUInt32LE(arg);
            return data;
        }
        const value = Buffer.from(arg + '\0');
        const data = Buffer.alloc(4 + Math.ceil(value.length / 4) * 4);
        data.writeUInt32LE(value.length);
        value.copy(data, 4);
        return data;
    });
    const head = Buffer.alloc(8);
    head.writeUInt32LE(id);
    head.writeUInt16LE(opcode, 4);
    head.writeUInt16LE(8 + chunks.reduce((n, arg) => n + arg.length, 0), 6);
    return Buffer.concat([head, ...chunks]);
}

async function* requests(socket) {
    let buffer = Buffer.alloc(0);
    for await (const chunk of socket) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 8) {
            const size = buffer.readUInt16LE(6);
            assert.ok(size >= 8 && size % 4 === 0);
            if (size > buffer.length) break;
            yield buffer.subarray(0, size);
            buffer = buffer.subarray(size);
        }
    }
    assert.equal(buffer.length, 0, 'partial client request on disconnect');
}

async function controller(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-ivi-'));
    const address = path.join(dir, 'wayland');
    const server = net.createServer();
    const listening = once(server, 'listening');
    server.listen(address);
    await listening;
    const connection = once(server, 'connection');
    let allowed = true;
    const outcome = requestCenterBitmap(bitmap, () => allowed, address).then(() => null, error => error);
    const [socket] = await connection;
    t.after(async () => {
        socket.destroy();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(dir, { recursive: true, force: true });
    });
    const messages = requests(socket);
    async function expect(...args) {
        assert.deepEqual((await messages.next()).value, wire(...args));
    }
    await expect(1, 1, 2); // wl_display.get_registry
    await expect(1, 0, 3); // wl_display.sync
    return { socket, messages, expect, outcome, cancel() { allowed = false; } };
}

async function bind(peer) {
    const registry = Buffer.concat([
        wire(2, 0, 37, 'ivi_controller', 1),
        wire(2, 0, 23, 'wl_output', 3),
        wire(2, 0, 41, 'wl_output', 3),
        wire(3, 0, 4000),
    ]);
    // Split both a header and a string across socket writes.
    peer.socket.write(registry.subarray(0, 3));
    await new Promise(setImmediate);
    peer.socket.write(registry.subarray(3, 21));
    await new Promise(setImmediate);
    peer.socket.write(registry.subarray(21));
    await peer.expect(2, 0, 23, 'wl_output', 1, 4);
    await peer.expect(2, 0, 37, 'ivi_controller', 1, 5);
    await peer.expect(1, 0, 6);
}

test('binds the center output before GENIVI, dumps its announced screen once and waits for dispatch', async t => {
    const peer = await controller(t);
    await bind(peer);
    peer.socket.write(Buffer.concat([
        wire(1, 1, 3),                   // delete_id for the completed callback
        wire(4, 1, 2, 1920, 720, 60000), // preferred mode without CURRENT
        wire(4, 1, 3, 2880, 960, 60000),
        wire(5, 0, 4, screenObject),
        wire(5, 0, 0, 0xff000007),       // a numeric screen number is not our wl_output
        wire(5, 0, 23, 0xff000008),      // neither is its registry global name
        wire(6, 0, 4010),
    ]));
    await peer.expect(screenObject, 3, bitmap);
    await peer.expect(1, 0, 7);
    let completed = false;
    peer.outcome.then(() => { completed = true; });
    await new Promise(setImmediate);
    assert.equal(completed, false);
    peer.socket.write(wire(7, 0, 4011));
    assert.equal(await peer.outcome, null);
    assert.equal((await peer.messages.next()).done, true, 'no visibility, input or second capture requests');
});

for (const [label, outputID, width, valid] of [
    ['screen number instead of bound output', 0, 2880, true],
    ['different display mode', 4, 1920, true],
    ['seat state changed during discovery', 4, 2880, false],
]) {
    test('skips the capture when ' + label, async t => {
        const peer = await controller(t);
        await bind(peer);
        if (!valid) peer.cancel();
        peer.socket.write(Buffer.concat([
            wire(4, 1, 1, width, 960, 60000), wire(5, 0, outputID, screenObject), wire(6, 0, 1),
        ]));
        assert.match((await peer.outcome).message, valid ? /Unsupported center display/ : /display changed/);
        assert.equal((await peer.messages.next()).done, true, 'no screenshot request');
    });
}

test('an error from the display rejects calibration', async t => {
    const peer = await controller(t);
    await bind(peer);
    peer.socket.write(wire(5, 3, 5, 2, 1, 'screen unavailable'));
    assert.match((await peer.outcome).message, /rejected the capture/);
    assert.equal((await peer.messages.next()).done, true);
});
