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

const frameBytes = 2880 * 960 * 4;

// winston-grabber's rgb,file output on ID8 is one tightly packed, top-down BGRA frame.
function screenFrame(change) {
    const bytes = Buffer.alloc(frameBytes);
    const patches = {};
    for (const [side, key] of seats.entries()) {
        const glyph = offGlyphs[key][0].data;
        for (let y = 0; y < 84; y++) {
            for (let x = 0; x < 78; x++) {
                const pos = ((853 + y) * 2880 + lefts[side] + 42 + x) * 4;
                bytes.fill(glyph[(y * 84 + x) * 4 + 3], pos, pos + 3);
            }
        }
        const patch = patches[key] = Buffer.alloc(120 * 6 * 4);
        for (let y = 938; y <= 947; y++) {
            for (let x = 0; x < 120; x++) {
                const shade = 25 + 30 * side + (x % 13) * 3 + y - 938;
                let rgb = [shade, shade + 6, shade + 18];
                if (change) rgb = change(side, x, y, rgb);
                const pos = (y * 2880 + lefts[side] + x) * 4;
                // Distinct channels in both patches detect any accidental R/B swap. Ignore source alpha.
                bytes.set([rgb[2], rgb[1], rgb[0], 31], pos);
                if (y >= 939 && y <= 944) patch.set([...rgb, 255], ((y - 939) * 120 + x) * 4);
            }
        }
    }
    return { bytes, patches };
}

test('stock raw capture uses a private RAM file, reads only seat rows and returns both exact RGB samples', async t => {
    const dir = await ramDir(t);
    const { bytes, patches } = screenFrame();
    const reads = [];
    const read = fs.read;
    t.mock.method(fs, 'read', function (fd, buffer, offset, size, position, done) {
        assert.equal(fs.existsSync(capturePath), false); // pathname gone before the first pixel read
        reads.push([size, position]);
        return read(fd, buffer, offset, size, position, done);
    });
    let captureFd, capturePath;
    const samples = await captureSeatTrim(seats, () => true, offGlyphs, async (file, fd) => {
        captureFd = fd;
        capturePath = file;
        assert.equal((await fs.promises.stat(path.dirname(file))).mode & 0o777, 0o700);
        assert.equal((await fs.promises.stat(file)).ino, fs.fstatSync(fd).ino);
        assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
        await fs.promises.writeFile(file, bytes);
    }, dir);
    assert.deepEqual(samples, patches);
    const trimReads = reads.filter(([size]) => size === 120 * 4);
    assert.equal(trimReads.length, 20);
    for (const [size, position] of reads) {
        const x = (position / 4) % 2880, y = Math.floor(position / 4 / 2880);
        if (size === 120 * 4) {
            assert.ok(lefts.includes(x) && y >= 938 && y <= 947);
        } else {
            assert.ok(size <= 9 * 4 && lefts.some(left => x >= left + 42 && x + size / 4 <= left + 120));
            assert.ok(y >= 853 && y < 937);
        }
    }
    assert.throws(() => fs.fstatSync(captureFd), { code: 'EBADF' });
    assert.deepEqual(await fs.promises.readdir(dir), []);
});

test('capture rejects the entire pair when a seat still shows red, black or gray indicator ink', async t => {
    const dir = await ramDir(t);
    for (const color of [[255, 48, 59], [1, 4, 8], [80, 86, 94], [0, 0, 0]]) {
        const { bytes } = screenFrame((side, x, y, rgb) =>
            side === 1 && y >= 939 && y <= 944 && x >= 70 && x < 94 ? color : rgb);
        await assert.rejects(captureSeatTrim(seats, () => true, offGlyphs, file => fs.promises.writeFile(file, bytes), dir),
            { code: 'SEAT_CAPTURE_OBSCURED' });
    }
    assert.deepEqual(await fs.promises.readdir(dir), []);
});

test('cancelled, missing, short and oversized captures close the fd and keep distinct failure reasons', async t => {
    const dir = await ramDir(t);
    const capture = (valid, request) => captureSeatTrim(seats, valid, offGlyphs, request, dir);
    let valid = true, captureFd;
    await assert.rejects(capture(() => valid, (file, fd) => {
        captureFd = fd;
        valid = false;
    }), { code: 'SEAT_CAPTURE_CHANGED' });
    assert.throws(() => fs.fstatSync(captureFd), { code: 'EBADF' });
    const missing = Object.assign(new Error('grabber unavailable'), { code: 'SEAT_CAPTURE_UNAVAILABLE' });
    await assert.rejects(capture(() => true, () => Promise.reject(missing)), err => err === missing);
    for (const size of [0, frameBytes - 4, frameBytes + 4]) {
        await assert.rejects(capture(() => true, (file, fd) => fs.ftruncateSync(fd, size)), { code: 'SEAT_CAPTURE_LAYOUT' });
    }
    // A successful helper that replaces the directory entry never supplies the held inode.
    await assert.rejects(capture(() => true, async file => {
        await fs.promises.unlink(file);
        await fs.promises.writeFile(file, Buffer.from('replaced'));
    }), { code: 'SEAT_CAPTURE_STORAGE' });
    await assert.rejects(captureSeatTrim(seats, () => true, offGlyphs, () => assert.fail('requested on missing runtime'),
        path.join(dir, 'missing')), { code: 'SEAT_CAPTURE_STORAGE' });
    assert.deepEqual(await fs.promises.readdir(dir), []);
});

test('real black trim with both visible Off glyphs passes and blank, reversed or single-seat frames fail', async t => {
    const dir = await ramDir(t);
    const capture = bytes => captureSeatTrim(seats, () => true, offGlyphs, file => fs.promises.writeFile(file, bytes), dir);
    for (const value of [0, 255]) {
        await assert.rejects(capture(Buffer.alloc(frameBytes, value)), { code: 'SEAT_CAPTURE_ICONS' });
    }
    const black = screenFrame(() => [0, 0, 0]);
    assert.deepEqual(await capture(black.bytes), black.patches);
    const reversed = Buffer.alloc(frameBytes);
    const stride = 2880 * 4;
    for (let y = 0; y < 960; y++) black.bytes.copy(reversed, (959 - y) * stride, y * stride, (y + 1) * stride);
    await assert.rejects(capture(reversed), { code: 'SEAT_CAPTURE_ICONS' });
    for (let y = 853; y <= 936; y++) {
        const pos = (2880 * y + lefts[1]) * 4;
        black.bytes.fill(0, pos, pos + 120 * 4);
    }
    await assert.rejects(capture(black.bytes), { code: 'SEAT_CAPTURE_ICONS' });
    assert.deepEqual(await fs.promises.readdir(dir), []);
});

test('blue woven trim remains eligible with matching seat glyphs', async t => {
    const dir = await ramDir(t);
    const { bytes, patches } = screenFrame((side, x, y) => [
        36 + ((Math.floor(x / 7) + 959 - y) % 10),
        43 + ((Math.floor(x / 5) + 959 - y) % 11),
        60 + ((Math.floor(x / 9) + 959 - y) % 17),
    ]);
    assert.deepEqual(await captureSeatTrim(seats, () => true, offGlyphs, file => fs.promises.writeFile(file, bytes), dir), patches);
});

function factoryFooter({ rails = [365, 1987], rows = [939, 944], reversed = false, dirty = false } = {}) {
    const result = screenFrame((side, x, y, rgb) =>
        dirty && side === 1 && y >= 939 && y <= 944 && x >= 40 && x < 65 ? [224, 34, 44] : rgb);
    const bytes = result.bytes;
    for (const left of lefts) {
        for (let y = 853; y <= 936; y++) bytes.fill(0, (2880 * y + left) * 4, (2880 * y + left + 120) * 4);
    }
    for (const left of rails) {
        for (let y = rows[0]; y <= rows[1]; y++) {
            for (let x = 0; x < 479; x++) {
                const mix = reversed ? (478 - x) / 478 : x / 478;
                const red = Math.round(15 + 215 * mix), blue = Math.round(230 - 209 * mix);
                bytes.set([blue, 37, red, 255], (2880 * y + left + x) * 4);
            }
        }
    }
    return result;
}

test('the paired factory temperature rails identify clean seat trim when PP glyph layers are omitted', async t => {
    const dir = await ramDir(t);
    const capture = bytes => captureSeatTrim(seats, () => true, offGlyphs, file => fs.promises.writeFile(file, bytes), dir);
    for (const rows of [[939, 944], [933, 938]]) {
        const footer = factoryFooter({ rows });
        assert.deepEqual(await capture(footer.bytes), footer.patches);
    }
    for (const wrong of [
        { rails: [365] }, { rails: [1987] }, { rails: [375, 1997] }, { reversed: true },
        { rows: [910, 959] }, { rows: [70, 75] }, { rows: [939, 939] },
    ]) {
        await assert.rejects(capture(factoryFooter(wrong).bytes), { code: 'SEAT_CAPTURE_ICONS' });
    }
    const split = factoryFooter();
    for (let y = 939; y <= 944; y++) {
        const start = (y * 2880 + 1987) * 4;
        split.bytes.copy(split.bytes, start - 16 * 2880 * 4, start, start + 479 * 4);
        split.bytes.fill(0, start, start + 479 * 4);
    }
    await assert.rejects(capture(split.bytes), { code: 'SEAT_CAPTURE_ICONS' });
    await assert.rejects(capture(factoryFooter({ dirty: true }).bytes), { code: 'SEAT_CAPTURE_OBSCURED' });
    assert.deepEqual(await fs.promises.readdir(dir), []);
});
