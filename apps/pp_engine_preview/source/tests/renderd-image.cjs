'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { makeImage, dropImage, Recorder } = require('../package/renderer/kit/record');
const { RenderClient } = require('../package/renderer/kit/renderd');

test('the app uploads one word-aligned premultiplied IMAGE per picture on a connection', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-renderd-image-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'session.bin');
    const client = new RenderClient('pp_engine_preview', console, { file });
    // Non-zero colors under zero alpha and partial alpha exercise the exact integer rounding.
    const pixels = Buffer.from([25, 202, 91, 0, 127, 128, 255, 1, 17, 64, 189, 127, 51, 102, 153, 255]);
    const image = makeImage(2, 2, pixels);
    const recording = new Recorder(2, 2).image(image, 0, 0, 2, 2);
    try {
        client.connect();
        client.place({ x: 0, y: 0, w: 2, h: 2, scale: 1 });
        client.frame(recording);
        client.frame(recording);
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
    assert.deepEqual([0, 4, 8, 12, 16].map((offset) => upload.readUInt32LE(offset)), [10, 28, image.imageId, 2, 2]);
    assert.deepEqual([...upload.subarray(20)], [0, 0, 0, 0, 0, 1, 1, 1, 8, 32, 94, 127, 51, 102, 153, 255]);
});
