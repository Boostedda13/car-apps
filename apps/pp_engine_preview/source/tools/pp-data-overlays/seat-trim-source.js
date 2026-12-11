'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { requestCenterBitmap } = require('./seat-trim-wayland');

const readFile = promisify(fs.readFile);
const open = promisify(fs.open);
const close = promisify(fs.close);
const fstat = promisify(fs.fstat);
const unlink = promisify(fs.unlink);
const rmdir = promisify(fs.rmdir);
const WIDTH = 2880, HEIGHT = 960, FACE_WIDTH = 120;
const SEAT_X = { 'driver.heat': 864, 'passenger.heat': 2486 };
const FIRST_ROW = 938, ROWS = 10; // one above the LEDs through one below
const RUNTIME = '/run/pp-data-overlays';

function checkState(stillValid) {
    if (!stillValid()) throw new Error('Seat trim capture was cancelled');
}

async function checkRamDirectory(dir) {
    // Node 8 has no statfs. Require the most specific mount for the actual directory to be RAM-backed.
    const real = await promisify(fs.realpath)(dir);
    const lines = (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n');
    let longest = -1, type = '';
    for (const line of lines) {
        const parts = line.split(' - ');
        const mount = parts[0].split(' ')[4].replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
        if ((mount === '/' || real === mount || real.startsWith(mount + '/')) && mount.length > longest) {
            longest = mount.length;
            type = parts[1].split(' ')[0];
        }
    }
    if (type !== 'tmpfs' && type !== 'ramfs') throw new Error('Seat trim capture needs RAM-backed runtime storage');
}

function readAt(fd, bytes, position) {
    const buf = Buffer.alloc(bytes);
    return new Promise((resolve, reject) => {
        fs.read(fd, buf, 0, bytes, position, (error, count) => {
            if (error) reject(error);
            else if (count !== bytes) reject(new Error('Incomplete seat trim image'));
            else resolve(buf);
        });
    });
}

function parseHeader(bmp) {
    const bits = bmp.readUInt16LE(28);
    const height = bmp.readInt32LE(22);
    const channels = bits / 8;
    const bytes = 54 + WIDTH * HEIGHT * channels; // rows of 2880 BGR or BGRA pixels are already aligned
    if (bmp.readUInt16LE(0) !== 0x4d42 || bmp.readUInt32LE(10) !== 54 || bmp.readUInt32LE(14) !== 40 ||
        bmp.readInt32LE(18) !== WIDTH || Math.abs(height) !== HEIGHT || bmp.readUInt16LE(26) !== 1 ||
        (bits !== 24 && bits !== 32) || bmp.readUInt32LE(30) !== 0 || bmp.readUInt32LE(2) !== bytes ||
        (bmp.readUInt32LE(34) !== 0 && bmp.readUInt32LE(34) !== bytes - 54)) {
        throw new Error('Unsupported seat trim image');
    }
    return { channels, height, bytes };
}

function extract(rows, channels) {
    const rgba = Buffer.alloc(FACE_WIDTH * 6 * 4);
    for (let y = 0; y < 6; y++) {
        const row = rows[y + 1];
        let redRun = 0, lineRun = 0;
        for (let x = 0; x < FACE_WIDTH; x++) {
            const i = x * channels;
            const red = row[i + 2], green = row[i + 1], blue = row[i];
            redRun = red >= 120 && red - green >= 65 && red - blue >= 65 ? redRun + 1 : 0;
            // A dark/gray backing can outlive the heat report. Look for extended, nearly flat ink
            // outside the range of the same column of trim just above and below all eight LED rows.
            let outside = false, sameInk = x > 0;
            for (let c = 0; c < 3; c++) {
                const above = rows[0][i + c], below = rows[ROWS - 1][i + c], value = row[i + c];
                if (value < Math.min(above, below) - 3 || value > Math.max(above, below) + 3) outside = true;
                if (x && value !== row[i + c - channels]) sameInk = false;
            }
            const neutral = Math.max(red, green, blue) - Math.min(red, green, blue) <= 20;
            lineRun = outside && neutral ? (sameInk ? lineRun + 1 : 1) : 0;
            if (redRun >= 6 || lineRun >= 8) throw new Error('Seat trim is obscured');
            const out = (y * FACE_WIDTH + x) * 4;
            rgba[out] = red;
            rgba[out + 1] = green;
            rgba[out + 2] = blue;
            rgba[out + 3] = 255;
        }
    }
    return rgba;
}

function pixelPosition(shape, x, y) {
    const sourceY = shape.height > 0 ? HEIGHT - 1 - y : y;
    return 54 + (sourceY * WIDTH + x) * shape.channels;
}

// At most one short scan per seven glyph rows. Require the white ink and its adjacent
// clear space to match the spatial pattern of the firmware glyph actually drawn by PP.
async function verifyOffGlyph(fd, shape, left, glyph) {
    const alpha = (x, y) => glyph.data[(84 * y + x) * 4 + 3];
    const glyphX = 42, visibleWidth = FACE_WIDTH - glyphX;
    let seen = 0, matches = 0, nextRow = 0;
    for (let y = 0; y < glyph.h; y++) {
        if (y < nextRow) continue;
        for (let index = 0; index < visibleWidth; index++) {
            const x = seen % 2 ? visibleWidth - 1 - index : index;
            const ink = alpha(x, y);
            if (ink < 145) continue; // fully opaque firmware texels have 153 alpha at PP's off tint
            const clear = [x - 5, x + 5, x - 8, x + 8].find(pos => pos >= 0 && pos < visibleWidth && alpha(pos, y) <= 2);
            if (clear === undefined) continue;
            const start = Math.min(x, clear), size = Math.abs(x - clear) + 1;
            const row = await readAt(fd, size * shape.channels, pixelPosition(shape, left + glyphX + start, 853 + y));
            const foreground = (x - start) * shape.channels, background = (clear - start) * shape.channels;
            let light = true, contrast = 0;
            for (let c = 0; c < 3; c++) {
                if (row[foreground + c] < ink - 3) light = false;
                contrast += row[foreground + c] - row[background + c];
            }
            if (light && contrast >= 36) matches++;
            seen++;
            nextRow = y + 7;
            break;
        }
    }
    if (seen < 4 || matches * 4 < seen * 3) throw new Error('Off seat glyph is not visible on the center display');
}

async function readSeat(fd, shape, x, glyph) {
    await verifyOffGlyph(fd, shape, x, glyph);
    const rows = [];
    for (let y = FIRST_ROW; y < FIRST_ROW + ROWS; y++) {
        rows.push(await readAt(fd, FACE_WIDTH * shape.channels, pixelPosition(shape, x, y)));
    }
    return extract(rows, shape.channels);
}

async function remove(file) {
    try { await unlink(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}

let capturing = false;
async function captureSeatTrim(keys, stillValid, heatIcons, request = requestCenterBitmap, runtime = RUNTIME) {
    if (!Array.isArray(keys) || !keys.length || keys.length > 2 ||
        !keys.every(key => Object.prototype.hasOwnProperty.call(SEAT_X, key)) || new Set(keys).size !== keys.length) {
        throw new Error('Unknown seat trim region');
    }
    for (const key of keys) {
        const glyph = heatIcons && heatIcons[key] && heatIcons[key][0];
        if (!glyph || glyph.w !== 84 || glyph.h !== 84 || !glyph.data || glyph.data.length !== 84 * 84 * 4) {
            throw new Error('Off seat glyph unavailable');
        }
    }
    checkState(stillValid);
    if (capturing) throw new Error('Seat trim capture is already running');
    const dir = path.join(runtime, 'seat-' + crypto.randomBytes(16).toString('hex'));
    const file = path.join(dir, 'frame.bmp');
    let created = false, fd;
    capturing = true;
    try {
        await checkRamDirectory(runtime);
        await promisify(fs.mkdir)(dir, 0o700);
        created = true;
        fd = await open(file, 'wx+', 0o600);
        // Winston may run as a separate UID. It opens this precreated file with fopen("w").
        // Others cannot list either runtime directory or read the file; only our service owns the directory.
        await promisify(fs.fchmod)(fd, 0o622);
        await promisify(fs.chmod)(dir, 0o711);
        checkState(stillValid);
        await request(file, stillValid);
        let shape, removedName = false;
        // In GENIVI 1.11 the request returns before Winston services its frame listener and writes the BMP.
        for (let attempt = 0; attempt < 60; attempt++) {
            checkState(stillValid);
            const { size } = await fstat(fd);
            if (size > 54 + WIDTH * HEIGHT * 4) throw new Error('Oversized seat trim image');
            if (size > 0 && !removedName) {
                await remove(file);
                removedName = true;
            }
            if (!shape && size >= 54) shape = parseHeader(await readAt(fd, 54, 0));
            if (shape && size === shape.bytes) {
                const samples = {};
                for (const key of keys) samples[key] = await readSeat(fd, shape, SEAT_X[key], heatIcons[key][0]);
                checkState(stillValid);
                return samples;
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('Timed out reading seat trim');
    } finally {
        try {
            if (created) {
                // Removing the parent also prevents a late compositor callback recreating the image.
                try {
                    await remove(file);
                    try { await rmdir(dir); }
                    catch (err) {
                        if (err.code !== 'ENOTEMPTY') throw err;
                        await remove(file);
                        await rmdir(dir);
                    }
                } finally { if (fd !== undefined) await close(fd); }
            }
        } finally { capturing = false; }
    }
}

module.exports = { captureSeatTrim };
