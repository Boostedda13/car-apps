'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { requestSeatFrame } = require('./seat-trim-grabber');

const readFile = promisify(fs.readFile);
const open = promisify(fs.open);
const close = promisify(fs.close);
const fstat = promisify(fs.fstat);
const lstat = promisify(fs.lstat);
const mkdir = promisify(fs.mkdir);
const rmdir = promisify(fs.rmdir);
const unlink = promisify(fs.unlink);
const CHANNELS = 4; // packed top-down BGRA from Winston's rgb,file pipeline
const WIDTH = 2880, HEIGHT = 960, FACE_WIDTH = 120;
const SEAT_X = { 'driver.heat': 864, 'passenger.heat': 2486 };
const FIRST_ROW = 938, ROWS = 10; // one above the LEDs through one below
const RUNTIME = '/run/pp-data-overlays';

function captureError(code, message) {
    return Object.assign(new Error(message), { code });
}

function checkState(stillValid) {
    if (!stillValid()) throw captureError('SEAT_CAPTURE_CHANGED', 'Seat trim capture was cancelled');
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
    if (type !== 'tmpfs' && type !== 'ramfs') throw captureError('SEAT_CAPTURE_STORAGE', 'Seat trim capture needs RAM-backed runtime storage');
}

function readAt(fd, bytes, position) {
    const buf = Buffer.alloc(bytes);
    return new Promise((resolve, reject) => {
        fs.read(fd, buf, 0, bytes, position, (error, count) => {
            if (error) reject(error);
            else if (count !== bytes) reject(captureError('SEAT_CAPTURE_LAYOUT', 'Incomplete seat trim image'));
            else resolve(buf);
        });
    });
}

function extract(rows) {
    const rgba = Buffer.alloc(FACE_WIDTH * 6 * 4);
    for (let y = 0; y < 6; y++) {
        const row = rows[y + 1];
        let redRun = 0, lineRun = 0;
        for (let x = 0; x < FACE_WIDTH; x++) {
            const i = x * CHANNELS;
            const red = row[i + 2], green = row[i + 1], blue = row[i];
            redRun = red >= 120 && red - green >= 65 && red - blue >= 65 ? redRun + 1 : 0;
            // A dark/gray backing can outlive the heat report. Look for extended, nearly flat ink
            // outside the range of the same column of trim just above and below all eight LED rows.
            let outside = false, sameInk = x > 0;
            for (let c = 0; c < 3; c++) {
                const above = rows[0][i + c], below = rows[ROWS - 1][i + c], value = row[i + c];
                if (value < Math.min(above, below) - 3 || value > Math.max(above, below) + 3) outside = true;
                if (x && value !== row[i + c - CHANNELS]) sameInk = false;
            }
            const neutral = Math.max(red, green, blue) - Math.min(red, green, blue) <= 20;
            lineRun = outside && neutral ? (sameInk ? lineRun + 1 : 1) : 0;
            if (redRun >= 6 || lineRun >= 8) throw captureError('SEAT_CAPTURE_OBSCURED', 'Seat trim is obscured');
            const out = (y * FACE_WIDTH + x) * 4;
            rgba[out] = red;
            rgba[out + 1] = green;
            rgba[out + 2] = blue;
            rgba[out + 3] = 255;
        }
    }
    return rgba;
}

function pixelPosition(x, y) {
    return (y * WIDTH + x) * CHANNELS;
}

// At most one short scan per seven glyph rows. Require the white ink and its adjacent
// clear space to match the spatial pattern of the firmware glyph actually drawn by PP.
async function offGlyphVisible(fd, left, glyph) {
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
            const row = await readAt(fd, size * CHANNELS, pixelPosition(left + glyphX + start, 853 + y));
            const foreground = (x - start) * CHANNELS, background = (clear - start) * CHANNELS;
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
    return seen >= 4 && matches * 4 >= seen * 3;
}

// The factory temperature rails span 365..843 and 1987..2465 on the ID8 footer.
// A stock screenshot can contain these rails while PP's separately presented layer is absent.
// Check narrow windows at the four ends: blue inside each left end, red inside each right end.
function railEnd(bytes, left) {
    function colorAt(pixel) {
        const i = pixel * CHANNELS, b = bytes[i], g = bytes[i + 1], r = bytes[i + 2];
        const primary = left ? b : r;
        return primary >= 80 && primary >= g + 16 && primary >= (left ? r : b) + 52;
    }
    const outside = left ? 0 : 72;
    const inner = left ? [24, 68] : [4, 48];
    if (!inner.some(x => colorAt(x) || colorAt(x + 1))) return 'clear';
    if (!colorAt(outside) && !colorAt(outside + 1) && inner.every(x => colorAt(x) && colorAt(x + 1))) return 'end';
    return 'colored';
}

async function factoryRailsVisible(fd, stillValid) {
    const windows = [365 - 8, 843 - 64, 1987 - 8, 2465 - 64];
    const firstY = 910, lastY = 959, guard = 10;
    const rows = [];
    for (let y = firstY; y <= lastY; y++) {
        checkState(stillValid);
        const ends = await Promise.all(windows.map(x => readAt(fd, 74 * CHANNELS, pixelPosition(x, y))));
        const states = ends.map((data, i) => railEnd(data, i % 2 === 0));
        rows.push({ both: states.every(state => state === 'end'), clear: states.every(state => state === 'clear') });
    }
    // Both rails must form a thin band on common scan lines with clear trim above and below.
    for (let i = guard; i < rows.length - guard; i++) {
        if (rows[i].both && rows[i + 1].both && rows[i - guard].clear && rows[i + guard].clear) return true;
    }
    return false;
}

async function readSeat(fd, x) {
    const rows = [];
    for (let y = FIRST_ROW; y < FIRST_ROW + ROWS; y++) {
        rows.push(await readAt(fd, FACE_WIDTH * CHANNELS, pixelPosition(x, y)));
    }
    return extract(rows);
}

let capturing = false;
async function captureSeatTrim(keys, stillValid, heatIcons, request = requestSeatFrame, runtime = RUNTIME) {
    if (!Array.isArray(keys) || !keys.length || keys.length > 2 ||
        !keys.every(key => Object.prototype.hasOwnProperty.call(SEAT_X, key)) || new Set(keys).size !== keys.length) {
        throw captureError('SEAT_CAPTURE_LAYOUT', 'Unknown seat trim region');
    }
    for (const key of keys) {
        const glyph = heatIcons && heatIcons[key] && heatIcons[key][0];
        if (!glyph || glyph.w !== 84 || glyph.h !== 84 || !glyph.data || glyph.data.length !== 84 * 84 * 4) {
            throw captureError('SEAT_CAPTURE_ICONS', 'Off seat glyph unavailable');
        }
    }
    checkState(stillValid);
    if (capturing) throw captureError('SEAT_CAPTURE_CHANGED', 'Seat trim capture is already running');
    const dir = path.join(runtime, 'seat-' + crypto.randomBytes(16).toString('hex'));
    const file = path.join(dir, 'frame.bgra');
    let fd, created = false, linked = false;
    capturing = true;
    try {
        await checkRamDirectory(runtime);
        await mkdir(dir, 0o700);
        created = true;
        fd = await open(file, 'wx+', 0o600);
        linked = true;
        checkState(stillValid);
        await request(file, fd, stillValid);
        checkState(stillValid);
        const captured = await fstat(fd);
        const named = await lstat(file);
        if (!named.isFile() || named.ino !== captured.ino || named.dev !== captured.dev || captured.nlink !== 1) {
            throw captureError('SEAT_CAPTURE_STORAGE', 'Seat capture file changed');
        }
        // Winston uses an ordinary file. Once its one-shot process has exited the
        // reader needs only its own fd, so discard the name before inspecting any pixels.
        await unlink(file);
        linked = false;
        if (captured.size !== WIDTH * HEIGHT * CHANNELS) {
            throw captureError('SEAT_CAPTURE_LAYOUT', 'Unexpected center display frame size');
        }
        const witnesses = await Promise.all(keys.map(key => offGlyphVisible(fd, SEAT_X[key], heatIcons[key][0])));
        if (!witnesses.every(Boolean) && !await factoryRailsVisible(fd, stillValid)) {
            throw captureError('SEAT_CAPTURE_ICONS', 'Center display climate bar is not visible');
        }
        const samples = {};
        for (const key of keys) samples[key] = await readSeat(fd, SEAT_X[key]);
        checkState(stillValid);
        return samples;
    } catch (error) {
        // The grabber and validation checks each report a specific failure. Other I/O is our local RAM file.
        if (error.code && !String(error.code).startsWith('SEAT_CAPTURE_')) {
            throw captureError('SEAT_CAPTURE_STORAGE', 'Could not read seat trim in local memory');
        }
        throw error;
    } finally {
        try {
            try {
                if (linked) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
            } finally {
                try { if (fd !== undefined) await close(fd); }
                finally { if (created) await rmdir(dir); }
            }
        } catch (error) {
            throw captureError('SEAT_CAPTURE_STORAGE', 'Could not release the local seat capture');
        } finally { capturing = false; }
    }
}

module.exports = { captureSeatTrim };
