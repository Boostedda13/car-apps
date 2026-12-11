'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const open = promisify(fs.open);
const close = promisify(fs.close);
const stat = promisify(fs.fstat);
const read = promisify(fs.read);
const write = promisify(fs.writeFile);
const sync = promisify(fs.fsync);
const rename = promisify(fs.rename);
const unlink = promisify(fs.unlink);
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;

const seats = ['driver.heat', 'passenger.heat'];
const header = Buffer.from('PP seat samples v1 | 2880x960 | RGBA 120x6 | 864,939 2486,939\n');
const patchSize = 120 * 6 * 4;
const dataSize = header.length + seats.length * patchSize;
const recordSize = dataSize + 32;
let writeNumber = 0;

function opaque(sample) {
    if (!Buffer.isBuffer(sample) || sample.length !== patchSize) return false;
    for (let i = 3; i < sample.length; i += 4) {
        if (sample[i] !== 255) return false;
    }
    return true;
}

function checksum(data) {
    return crypto.createHash('sha256').update(data).digest();
}

async function load(file) {
    let fd;
    try { fd = await open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); }
    catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ELOOP') return null;
        throw error;
    }
    try {
        const info = await stat(fd);
        if (!info.isFile() || info.size !== recordSize || info.uid !== process.geteuid() || (info.mode & 0o077)) return null;
        const bytes = Buffer.alloc(recordSize);
        let offset = 0;
        while (offset < bytes.length) {
            const part = await read(fd, bytes, offset, bytes.length - offset, offset);
            if (!part.bytesRead) return null;
            offset += part.bytesRead;
        }
        if (!header.equals(bytes.slice(0, header.length)) ||
            !checksum(bytes.slice(0, dataSize)).equals(bytes.slice(dataSize))) return null;
        const samples = {};
        for (let i = 0; i < seats.length; ++i) {
            const start = header.length + i * patchSize;
            const sample = bytes.slice(start, start + patchSize);
            if (!opaque(sample)) return null;
            samples[seats[i]] = sample;
        }
        return samples;
    } finally { await close(fd); }
}

async function save(file, samples) {
    if (!samples || Object.keys(samples).length !== seats.length ||
        !seats.every(seat => Object.prototype.hasOwnProperty.call(samples, seat) && opaque(samples[seat]))) {
        throw new Error('Expected both 120 x 6 opaque seat samples');
    }
    // Copy before awaiting IO. The two sides must come from the same accepted calibration.
    const data = Buffer.concat([header, samples[seats[0]], samples[seats[1]]]);
    const bytes = Buffer.concat([data, checksum(data)]);
    const temporary = file + '.new-' + process.pid + '-' + Date.now() + '-' + ++writeNumber;
    const fd = await open(temporary, 'wx', 0o600);
    try {
        try {
            await write(fd, bytes);
            await sync(fd);
        } finally { await close(fd); }
        await rename(temporary, file);
    } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
    }
    // Persist the directory entry as well as the bytes for a subsequent ignition cycle.
    const directory = await open(path.dirname(file), O_RDONLY | O_DIRECTORY);
    try { await sync(directory); } finally { await close(directory); }
}

module.exports = { load, save };
