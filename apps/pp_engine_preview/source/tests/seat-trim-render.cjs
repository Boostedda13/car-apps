'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { Canvas } = require('../package/renderer/kit/canvas');
const { imageById, play } = require('../package/renderer/kit/record');
const { makeIcons, dropIcons, SIZE } = require('../tools/pp-data-overlays/oe-icons');
const { startStrip } = require('../tools/pp-data-overlays/strip');

class Client extends EventEmitter {
    connect() { this.ready = true; this.emit('ready', { w: 2880, h: 960 }, { touch: true }); }
    place() {}
    claim() {}
    show() {}
    close() {}
    dropImage(image) { this.released.push(image.imageId); }
    released = [];
    frames = [];
    frame(record) {
        this.waiting = true;
        this.frames.push({
            pixels: play(record.words(), new Canvas(120, 120)),
            pictures: [...record.images].map(id => imageById.get(id)),
        });
    }
    ack() { this.waiting = false; this.emit('tick'); }
}

const side = 'driver.heat';
function pattern(seed) {
    const bytes = Buffer.alloc(120 * 6 * 4);
    for (let y = 0; y < 6; y++) for (let x = 0; x < 120; x++) {
        bytes.set([seed, x + 10, y + 10, 255], (y * 120 + x) * 4);
    }
    return bytes;
}

test('a changed or withdrawn trim sample repaints after an in-flight frame and releases its textures', t => {
    const registrySize = imageById.size;
    const icons = makeIcons({ [side]: Buffer.alloc(SIZE * SIZE, 255) });
    let now = 0;
    const client = new Client();
    const strip = startStrip(() => client, () => {}, () => {}, () => now);
    t.after(() => { strip.close(); dropIcons(icons); assert.equal(imageById.size, registrySize); });
    strip.setHeatIcons(icons);
    const first = pattern(54), replacement = pattern(38);
    assert.equal(strip.setSeatTrim(side, first), true);
    now = 16000;
    strip.replace(0, [], { [side]: { level: 4, max: 4 } });
    const firstFrame = client.frames[0];
    const gapImages = firstFrame.pictures.filter(pic => pic.h === 6);
    assert.deepEqual(gapImages.map(image => [image.w, image.h]), [[8, 6], [8, 6], [8, 6]]);
    assert.deepEqual(gapImages.map(image => [...image.data.subarray(0, 4)]),
        [[54, 34, 10, 255], [54, 66, 10, 255], [54, 98, 10, 255]]);
    assert.equal(strip.canSampleSeatTrim(side), false);
    assert.equal(strip.setSeatTrim(side, Buffer.from(first)), true);
    const invalid = Buffer.from(replacement);
    invalid[3] = 0;
    assert.equal(strip.setSeatTrim(side, invalid), false);
    assert.equal(strip.setSeatTrim('driver.wheel', replacement), false);
    assert.equal(strip.setSeatTrim(side, replacement), true);
    replacement.fill(0); // The provider can release its input immediately.
    assert.equal(client.frames.length, 1);
    assert.equal(client.released.length, 0, 'no GPU image is dropped ahead of the outstanding draw');
    client.ack();
    assert.equal(client.frames.length, 2);
    for (const pic of gapImages) {
        assert.ok(client.released.includes(pic.imageId));
        assert.equal(imageById.has(pic.imageId), false);
    }
    const nextGap = client.frames[1].pictures.find(pic => pic.h === 6);
    assert.deepEqual([...nextGap.data.subarray(0, 4)], [38, 34, 10, 255]);
    assert.equal(strip.setSeatTrim(side, null), true);
    client.ack();
    const bare = client.frames[2];
    assert.equal(bare.pictures.filter(pic => pic.h === 6).length, 0);
    assert.equal(bare.pixels.d[4 * (99 * 120 + 24) + 3], 0);
});

test('the Off transition starts its cleanup window at submission and retires it after a clean frame', t => {
    let now = 0;
    const client = new Client();
    const strip = startStrip(() => client, () => {}, () => {}, () => now);
    const icons = makeIcons({ [side]: Buffer.alloc(SIZE * SIZE, 255) });
    t.after(() => { strip.close(); dropIcons(icons); });
    strip.setHeatIcons(icons);
    strip.setSeatTrim(side, pattern(64));
    const level = value => strip.replace(0, [], { [side]: { level: value, max: 4 } });
    assert.equal(strip.canSampleSeatTrim(side), false, 'a missing seat has no clean Off frame');
    level(0);
    assert.equal(strip.canSampleSeatTrim(side), false, 'the startup-hidden surface cannot be sampled');
    const draw = client.frame;
    client.frame = () => false; // Native client rejects the submit before it acquires the placement.
    now = 16000;
    level(0);
    assert.equal(strip.canSampleSeatTrim(side), false);
    client.frame = draw;
    level(0);
    assert.equal(client.frames[0].pictures.length, 1, 'starting at Off draws just its glyph');
    assert.equal(strip.canSampleSeatTrim(side), false, 'an unacknowledged Off cannot qualify');
    client.ack();
    assert.equal(strip.canSampleSeatTrim(side), true);
    client.emit('state', { onScreen: false });
    assert.equal(strip.canSampleSeatTrim(side), false);
    client.emit('state', { onScreen: true });
    assert.equal(strip.canSampleSeatTrim(side), true);
    level(4);
    level(0); // Off arrives before four is acknowledged.
    now += 3500;
    client.ack();
    const firstOff = client.frames.at(-1);
    assert.equal(firstOff.pictures.filter(pic => pic.h === 6).length, 7);
    assert.ok(firstOff.pictures.every(pic => pic.w <= SIZE));
    assert.equal(strip.canSampleSeatTrim(side), false);
    client.ack();
    now += 3200;
    level(0);
    assert.equal(client.frames.at(-1).pictures.length, 1, 'a settled Off frame contains no restoration images');
    assert.equal(strip.canSampleSeatTrim(side), false, 'the previous frame could still be on screen');
    client.ack();
    assert.equal(strip.canSampleSeatTrim(side), true);
    now += 30000; // A queued capture request can run before the wake watchdog ticks.
    assert.equal(strip.canSampleSeatTrim(side), false);
    client.emit('close');
    assert.equal(strip.canSampleSeatTrim(side), false);
    strip.close();
    assert.equal(strip.canSampleSeatTrim(side), false);
});
