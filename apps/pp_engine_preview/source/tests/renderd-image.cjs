'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { makeImage, dropImage, Recorder } = require('../package/renderer/kit/record');
const { RenderClient } = require('../package/renderer/kit/renderd');

test('a shift picture uploads once in one image-sized buffer with premultiplied pixels', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-renderd-image-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'session.bin');
    const client = new RenderClient('pp_engine_preview', console, { file });
    // Non-zero colors under zero alpha and partial alpha exercise the exact integer rounding.
    const sample = Buffer.from([25, 202, 91, 0, 127, 128, 255, 1, 17, 64, 189, 127, 51, 102, 153, 255]);
    const side = 384;
    const pixels = Buffer.alloc(side * side * 4, sample);
    const image = makeImage(side, side, pixels);
    const recording = new Recorder(side, side).image(image, 0, 0, side, side);
    try {
        client.connect();
        client.place({ x: 0, y: 0, w: side, h: side, scale: 1 });
        // Count distinct backing buffers. Buffer.from can wrap existing storage and concat can call an allocator.
        const allocators = ['alloc', 'allocUnsafe', 'allocUnsafeSlow', 'from', 'concat'].map(name => t.mock.method(Buffer, name));
        client.frame(recording);
        client.frame(recording);
        const fullBuffers = new Set();
        for (const allocator of allocators) {
            allocator.mock.restore();
            for (const { result, arguments: [source] } of allocator.mock.calls) {
                if (result.length >= pixels.length && result.buffer !== source) fullBuffers.add(result.buffer);
            }
        }
        assert.ok(fullBuffers.size <= 1, 'a separate full-size premultiply or framing buffer doubles transient memory');
    } finally {
        client.close();
        dropImage(image);
    }

    const messages = fs.readFileSync(file);
    const uploads = [];
    for (let start = 0; start < messages.length;) {
        const type = messages.readUInt32LE(start);
        const length = messages.readUInt32LE(start + 4);
        assert.equal(length % 4, 0);
        const end = start + 8 + length;
        assert.ok(end <= messages.length);
        if (type === 10) uploads.push(messages.subarray(start, end));
        start = end;
    }
    assert.equal(uploads.length, 1);
    const upload = uploads[0];
    assert.deepEqual([0, 4, 8, 12, 16].map((offset) => upload.readUInt32LE(offset)),
        [10, pixels.length + 12, image.imageId, side, side]);
    const expected = Buffer.from([0, 0, 0, 0, 0, 1, 1, 1, 8, 32, 94, 127, 51, 102, 153, 255]);
    assert(upload.subarray(20).equals(Buffer.alloc(pixels.length, expected)));
});
