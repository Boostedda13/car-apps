'use strict';

const fs = require('fs');
const zlib = require('zlib');

// App Kit's MGUPACK1 format, read from PP DATA's catalog or a verified scanner installation.
const HEADER_BYTES = 12;
const MAX_PART = 48 * 1024;
const MAX_JSON = 320 * 1024;
const MAX_FILE = 16 * 1024 * 1024;

function own(object, key) {
    return object && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}

function readBytes(fd, offset, length) {
    const buffer = Buffer.alloc(length);
    for (let done = 0; done < length;) {
        const count = fs.readSync(fd, buffer, done, length - done, offset + done);
        if (!count) throw new Error('Incomplete fault catalog');
        done += count;
    }
    return buffer;
}

async function readJson(fd, offset, length) {
    const compressed = readBytes(fd, offset, length);
    const buffer = await new Promise((resolve, reject) => {
        const inflater = zlib.createInflateRaw({ chunkSize: 16 * 1024 });
        const chunks = [];
        let decoded = 0;
        inflater.on('data', (chunk) => {
            decoded += chunk.length;
            if (decoded > MAX_JSON) {
                inflater.destroy();
                reject(new Error('Oversized fault catalog section'));
            } else chunks.push(chunk);
        });
        inflater.once('error', reject);
        inflater.once('end', () => resolve(Buffer.concat(chunks, decoded)));
        inflater.end(compressed);
    });
    const json = JSON.parse(buffer.toString('utf8'));
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Invalid fault catalog section');
    return json;
}

async function openPack(file, installed = false) {
    let fd;
    function close() {
        if (fd === undefined) return;
        try { fs.closeSync(fd); }
        catch (error) { /* Failure to close an optional catalog must not erase the scan. */ }
        finally { fd = undefined; }
    }

    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (installed ? fs.constants.O_NOFOLLOW : 0));
        const info = fs.fstatSync(fd);
        const { size } = info;
        if (!info.isFile() || size > MAX_FILE || size < HEADER_BYTES) { close(); return null; }
        const header = readBytes(fd, 0, HEADER_BYTES);
        const length = header.readUInt32LE(8);
        const start = HEADER_BYTES + length;
        if (header.toString('ascii', 0, 8) !== 'MGUPACK1' || length === 0 || length > MAX_PART || start > size) {
            close();
            return null;
        }
        const index = await readJson(fd, HEADER_BYTES, length);
        const parts = new Map();

        async function json(name) {
            if (parts.has(name)) return parts.get(name);
            const entry = own(index.files, name);
            if (!Array.isArray(entry) || entry.length !== 2) return null;
            const [offset, length] = entry;
            if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length <= 0 ||
                length > MAX_PART || start + offset + length > size) return null;
            let data = null;
            try { data = await readJson(fd, start + offset, length); }
            catch (error) { /* A bad optional section does not obscure other sources. */ }
            if (parts.size >= 12) parts.delete(parts.keys().next().value);
            parts.set(name, data);
            return data;
        }

        async function get(name, key) {
            const block = own(index.split, name) ? name + '#' + key.slice(0, 2) : name;
            return own(await json(block), key);
        }

        return { json, get, close };
    } catch (error) {
        close();
        return null;
    }
}

module.exports = { openPack };
