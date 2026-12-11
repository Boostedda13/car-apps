'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { load, save } = require('../tools/pp-data-overlays/seat-trim-store');

async function fileFor(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-seat-samples-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return path.join(dir, 'seat-trim');
}

function pair(seed) {
    const samples = {};
    for (const [side, delta] of [['driver.heat', 0], ['passenger.heat', 53]]) {
        const sample = Buffer.alloc(120 * 6 * 4);
        for (let i = 0; i < sample.length; i += 4) {
            sample[i] = (seed + delta + (i >> 2)) & 255;
            sample[i + 1] = (seed + (i >> 6)) & 255;
            sample[i + 2] = delta;
            sample[i + 3] = 255;
        }
        samples[side] = sample;
    }
    return samples;
}

test('private calibration survives reopening and concurrent replacements always preserve a complete pair', async t => {
    const file = await fileFor(t);
    assert.equal(await load(file), null);
    const first = pair(11), second = pair(29), third = pair(113);
    await save(file, first);
    const original = await fs.readFile(file);
    const stat = await fs.stat(file);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.ok(stat.size <= 2 * 120 * 6 * 4 + 128, 'store only the samples, format identifier and digest');
    assert.deepEqual(await load(file), first);
    const openOriginal = await fs.open(file, 'r');
    try {
        await Promise.all([save(file, second), save(file, third)]);
        assert.deepEqual(await openOriginal.readFile(), original, 'old file survives atomic replacement for existing readers');
    } finally { await openOriginal.close(); }
    const after = await load(file);
    assert.deepEqual(after, after['driver.heat'].equals(second['driver.heat']) ? second : third);
    assert.deepEqual(await fs.readdir(path.dirname(file)), [path.basename(file)]);
});

test('rejected partial, oversized or translucent samples leave the last accepted calibration intact', async t => {
    const file = await fileFor(t);
    const good = pair(44);
    await save(file, good);
    const translucent = pair(51);
    translucent['passenger.heat'][3] = 1;
    for (const invalid of [null, { 'driver.heat': good['driver.heat'] }, { ...good, capture: 'full screen' },
        { ...good, 'driver.heat': Buffer.alloc(120 * 8 * 4) }, translucent]) {
        await assert.rejects(save(file, invalid), /both 120 x 6 opaque seat samples/);
        assert.deepEqual(await load(file), good);
    }
});

test('malformed, corrupted and non-private files cannot supply a seat background', async t => {
    const file = await fileFor(t);
    await save(file, pair(67));
    const bytes = await fs.readFile(file);
    const badDigest = Buffer.from(bytes);
    badDigest[badDigest.length - 32] ^= 1;
    function rehash(mutate) {
        const record = Buffer.from(bytes);
        mutate(record);
        createHash('sha256').update(record.subarray(0, -32)).digest().copy(record, record.length - 32);
        return record;
    }
    for (const malformed of [badDigest, bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.alloc(1)]),
        rehash(record => { record[0] ^= 1; }), rehash(record => { record[record.length - 33] = 254; })]) {
        await fs.writeFile(file, malformed);
        assert.equal(await load(file), null);
    }
    await fs.writeFile(file, bytes);
    const link = file + '-link';
    await fs.symlink(file, link);
    assert.equal(await load(link), null);
    await fs.chmod(file, 0o644);
    assert.equal(await load(file), null);
});
