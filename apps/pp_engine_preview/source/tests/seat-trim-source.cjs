'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { captureSeatTrim } = require('../tools/pp-data-overlays/seat-trim-source');

const seats = ['driver.heat', 'passenger.heat'];
const lefts = [864, 2486];
const { makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const offGlyphs = makeIcons(Object.fromEntries(seats.map((key, side) => {
    const alpha = Buffer.alloc(84 * 84);
    for (let y = 13; y < 72; y++) {
        const x = 22 + ((y + side * 15) % 40);
        alpha.fill(255, 84 * y + x, 84 * y + x + 3);
        alpha.fill(255, 84 * y + 79, 84 * y + 84); // this part lies outside the visible seat surface
    }
    return [key, alpha];
})));
test.after(() => dropIcons(offGlyphs));

async function ramDir(t) {
    const dir = await fs.promises.mkdtemp('/dev/shm/pp-trim-test-');
    t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
    return dir;
}

function bitmap(channels, topDown, change) {
    const width = 2880, height = 960;
    const bytes = 54 + width * height * channels;
    const bmp = Buffer.alloc(bytes);
    bmp.write('BM');
    bmp.writeUInt32LE(bytes, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(width, 18);
    bmp.writeInt32LE(topDown ? -height : height, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(channels * 8, 28);
    bmp.writeUInt32LE(bytes - 54, 34);
    const patches = {};
    for (const [side, key] of seats.entries()) {
        const glyph = offGlyphs[key][0].data;
        for (let y = 0; y < 84; y++) {
            for (let x = 0; x < 78; x++) {
                const p = 54 + ((topDown ? 853 + y : height - 1 - 853 - y) * width + lefts[side] + 42 + x) * channels;
                bmp.fill(glyph[(y * 84 + x) * 4 + 3], p, p + 3);
            }
        }
        const patch = patches[key] = Buffer.alloc(120 * 6 * 4);
        for (let y = 938; y <= 947; y++) {
            for (let x = 0; x < 120; x++) {
                // Pattern differs per side and in both axes, including slanted texture.
                const shade = 25 + 30 * side + (x % 13) * 3 + y - 938;
                let rgb = [shade, shade + 6, shade + 18];
                if (change) rgb = change(side, x, y, rgb);
                const p = 54 + ((topDown ? y : height - 1 - y) * width + x + lefts[side]) * channels;
                bmp[p] = rgb[2];
                bmp[p + 1] = rgb[1];
                bmp[p + 2] = rgb[0];
                if (channels === 4) bmp[p + 3] = 0; // native BI_RGB ignores the placeholder alpha
                if (y >= 939 && y <= 944) patch.set([...rgb, 255], ((y - 939) * 120 + x) * 4);
            }
        }
    }
    return { bmp, patches };
}

for (const [channels, topDown] of [[4, false], [3, true]]) {
    test('off-seat capture crops each exact ROI from ' + (channels * 8) + '-bit native BMP', async t => {
        const dir = await ramDir(t);
        const { bmp, patches } = bitmap(channels, topDown);
        const reads = [];
        const read = fs.read;
        t.mock.method(fs, 'read', function (fd, buffer, offset, size, position, done) {
            reads.push([size, position]);
            return read(fd, buffer, offset, size, position, done);
        });
        let write;
        const samples = await captureSeatTrim(seats, () => true, offGlyphs, async file => {
            assert.equal((await fs.promises.stat(file)).mode & 0o777, 0o622);
            assert.equal((await fs.promises.stat(path.dirname(file))).mode & 0o777, 0o711);
            // Matching the native API, the Wayland request completes before the saved frame is available.
            const output = await fs.promises.open(file, 'w');
            await output.write(bmp.subarray(0, 54));
            write = new Promise(resolve => setTimeout(resolve, 80)).then(async () => {
                try { await output.writeFile(bmp.subarray(54)); } finally { await output.close(); }
            });
        }, dir);
        await write;
        assert.deepEqual(samples, patches);
        const pixelReads = reads.filter(([size, pos]) => pos >= 54 && size === 120 * channels);
        assert.equal(pixelReads.length, 20);
        for (const [size, pos] of pixelReads) {
            const pixel = (pos - 54) / channels;
            assert.ok(lefts.includes(pixel % 2880));
            const row = Math.floor(pixel / 2880);
            const y = topDown ? row : 959 - row;
            assert.ok(y >= 938 && y <= 947);
            assert.equal(size, 120 * channels);
        }
        assert.deepEqual(await fs.promises.readdir(dir), []);
    });
}

test('capture rejects an entire pair when one seat still shows colored or shaded indicator ink', async t => {
    const dir = await ramDir(t);
    for (const color of [[255, 48, 59], [1, 4, 8], [80, 86, 94], [0, 0, 0]]) {
        const { bmp } = bitmap(4, false, (side, x, y, rgb) =>
            side === 1 && y >= 939 && y <= 944 && x >= 70 && x < 94 ? color : rgb);
        await assert.rejects(captureSeatTrim(seats, () => true, offGlyphs, file => fs.promises.writeFile(file, bmp), dir), /obscured/);
        assert.deepEqual(await fs.promises.readdir(dir), []);
    }
});

test('seat trim capture invalidation, request errors and invalid headers release all RAM staging', async t => {
    const dir = await ramDir(t);
    let valid = true, latePath;
    await assert.rejects(captureSeatTrim(seats, () => valid, offGlyphs, file => {
        latePath = file;
        valid = false;
    }, dir), /cancelled/);
    await assert.rejects(fs.promises.writeFile(latePath, 'late writer'), { code: 'ENOENT' });
    await assert.rejects(captureSeatTrim(seats, () => true, offGlyphs, () => Promise.reject(new Error('no compositor')), dir),
        /no compositor/);
    await assert.rejects(captureSeatTrim(seats, () => true, offGlyphs, file => fs.promises.writeFile(file, Buffer.alloc(54)), dir),
        /Unsupported/);
    assert.deepEqual(await fs.promises.readdir(dir), []);
});

test('both off-seat glyphs must be present on the right rows, including on a dark trim panel', async t => {
    const dir = await ramDir(t);
    const capture = bmp => captureSeatTrim(seats, () => true, offGlyphs, file => fs.promises.writeFile(file, bmp), dir);
    for (const color of [0, 255]) {
        const { bmp } = bitmap(4, false);
        bmp.fill(color, 54);
        await assert.rejects(capture(bmp), /glyph is not visible/);
    }
    const normal = bitmap(4, false, () => [0, 0, 0]);
    assert.deepEqual(await capture(normal.bmp), normal.patches);
    normal.bmp.writeInt32LE(-960, 22); // right bytes, upside-down interpretation
    await assert.rejects(capture(normal.bmp), /glyph is not visible/);
    const onlyDriver = bitmap(4, true);
    for (let y = 853; y <= 936; y++) {
        const pos = 54 + (2880 * y + lefts[1]) * 4;
        onlyDriver.bmp.fill(0, pos, pos + 120 * 4);
    }
    await assert.rejects(capture(onlyDriver.bmp), /glyph is not visible/);
    assert.deepEqual(await fs.promises.readdir(dir), []);
});

test('blue woven trim remains eligible as the glyphs confirm the visible seat positions', async t => {
    const dir = await ramDir(t);
    const { bmp, patches } = bitmap(4, false, (side, x, y) => [
        36 + ((Math.floor(x / 7) + 959 - y) % 10),
        43 + ((Math.floor(x / 5) + 959 - y) % 11),
        60 + ((Math.floor(x / 9) + 959 - y) % 17),
    ]);
    assert.deepEqual(await captureSeatTrim(seats, () => true, offGlyphs, file => fs.promises.writeFile(file, bmp), dir), patches);
});
