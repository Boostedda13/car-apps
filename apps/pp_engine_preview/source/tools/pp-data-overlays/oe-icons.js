'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { promisify } = require('util');
const { makeImage, dropImage } = require('../../package/renderer/kit/record');
const { OVERLAY_COLORS } = require('../../package/renderer/theme');

const THEME = '/mnt/dataro/data/hmi8/bmw/id8/assetDB';
const SIZE = 84;
const PIXELS = SIZE * SIZE;
// SHA-256 of the uncompressed alpha planes for the three OE glyphs used by the reference.
const EXPECTED = {
    'driver.heat': '76e2f6784c1f98616c8482dc2eee6a82c6880b5d4afeaf195ee444ceea4c6247',
    'passenger.heat': '59c2093fef991505304cc4e1b370e09416833b458610bf173047bc87bd18c4ad',
    'driver.wheel': '3bc5667931cacba6b41261ae19692526286fccbf2ad475a177a770954d9bc5cd',
};
const readDir = promisify(fs.readdir);
const stat = promisify(fs.lstat);
const read = promisify(fs.readFile);
const markers = Buffer.from([0, 1, 2, 3]);
const clue = /heat|clima|seat|wheel|lenkrad|sitz/i;

function inflateBlock(input, length) {
    const out = Buffer.alloc(length);
    let source = 0;
    let dest = 0;
    function extend(count) {
        if (count !== 15) return count;
        let next;
        do {
            if (source >= input.length) throw new Error('Truncated texture size');
            next = input[source++];
            count += next;
        } while (next === 255);
        return count;
    }
    while (source < input.length) {
        const flags = input[source++];
        const literals = extend(flags >>> 4);
        if (source + literals > input.length || dest + literals > out.length) throw new Error('Invalid texture literals');
        input.copy(out, dest, source, source + literals);
        source += literals;
        dest += literals;
        if (source === input.length) break;
        if (source + 2 > input.length) throw new Error('Truncated texture offset');
        const offset = input.readUInt16LE(source);
        source += 2;
        const span = extend(flags & 15) + 4;
        if (!offset || offset > dest || dest + span > out.length) throw new Error('Invalid texture span');
        for (let i = 0; i < span; i++, dest++) out[dest] = out[dest - offset];
    }
    if (dest !== out.length) throw new Error('Invalid texture length');
    return out;
}

function inspect(data) {
    const planes = [];
    let at = -1;
    while ((at = data.indexOf(markers, at + 1)) >= 0) {
        if (at < 12 || at + 40 > data.length || data.readUInt32LE(at - 12) !== SIZE ||
            data.readUInt32LE(at - 8) !== SIZE) continue;
        const bytes = data.readUInt32LE(at + 28);
        const channels = bytes / PIXELS;
        const count = data.readUInt32LE(at + 32);
        const offset = data.readUInt32LE(at + 36) + 49;
        if (![1, 2, 4].includes(channels) || !count || offset + count > data.length) continue;
        try {
            const pixels = inflateBlock(data.slice(offset, offset + count), bytes);
            const alpha = Buffer.alloc(PIXELS);
            for (let y = 0; y < SIZE; y++) {
                const row = SIZE - y - 1;
                for (let x = 0; x < SIZE; x++) alpha[y * SIZE + x] = pixels[(row * SIZE + x + 1) * channels - 1];
            }
            planes.push(alpha);
        } catch (e) {
            // Keep looking for a valid texture descriptor in this resource.
        }
        if (planes.length === 4) break;
    }
    return planes;
}

async function scan(root = THEME, closing = () => false) {
    const locations = [
        path.join(root, 'icons/class_default'),
        path.join(root, 'icons'),
        path.join(root, 'climate'),
        root,
    ];
    const rest = new Set(Object.keys(EXPECTED));
    const matches = {};
    const seen = new Set();
    const hashed = new Map(Object.keys(EXPECTED).map((key) => [EXPECTED[key], key]));
    let budget = 4500;
    async function check(candidate) {
        try {
            const info = await stat(candidate);
            if (!info.isFile() || info.size > 65536 || info.size < 90 || closing()) return;
            const data = await read(candidate);
            for (const alpha of inspect(data)) {
                const key = hashed.get(createHash('sha256').update(alpha).digest('hex'));
                if (!rest.delete(key)) continue;
                matches[key] = alpha;
            }
        } catch (error) {
            // Optional firmware layouts differ. The corresponding stock controls remain available.
        }
    }
    async function enumerate(dir, depth) {
        if (budget <= 0 || closing() || !rest.size || seen.has(dir)) return;
        seen.add(dir);
        budget--;
        const names = await readDir(dir).catch(() => []);
        names.sort((a, b) => Number(clue.test(b)) - Number(clue.test(a)) || a.localeCompare(b));
        if (names.includes('wbitmaps.res')) {
            await check(path.join(dir, 'wbitmaps.res'));
            return;
        }
        if (depth <= 0) return;
        const folders = names.filter((name) => /^[A-Za-z0-9_.-]{1,112}$/.test(name) && name !== '.' && name !== '..');
        for (let i = 0; i < folders.length && budget > 0 && !closing() && rest.size; i += 8) {
            const batch = folders.slice(i, i + 8);
            const directories = await Promise.all(batch.map(async (name) => {
                const child = path.join(dir, name);
                const info = await stat(child).catch(() => null);
                return info && info.isDirectory() ? child : null;
            }));
            for (const child of directories) if (child) await enumerate(child, depth - 1);
        }
    }
    for (const dir of locations) {
        await enumerate(dir, dir === root ? 3 : dir.endsWith('class_default') ? 1 : 2);
        if (!rest.size || budget <= 0 || closing()) break;
    }
    return matches;
}

function monoIcon(alpha, color) {
    const rgba = Buffer.alloc(4 * PIXELS);
    for (let i = 0; i < PIXELS; i++) {
        rgba[4 * i] = color[0];
        rgba[4 * i + 1] = color[1];
        rgba[4 * i + 2] = color[2];
        rgba[4 * i + 3] = alpha[i] * color[3];
    }
    return makeImage(SIZE, SIZE, rgba);
}

function makeIcons(planes) {
    const hot = Buffer.from(OVERLAY_COLORS.strip.heat.slice(1), 'hex');
    return Object.keys(planes).reduce((items, key) => {
        items[key] = [monoIcon(planes[key], [255, 255, 255, 0.6]), monoIcon(planes[key], [hot[0], hot[1], hot[2], 1])];
        return items;
    }, {});
}

function dropIcons(items) {
    Object.keys(items).forEach((key) => items[key].forEach(dropImage));
}

module.exports = { SIZE, inspect, scan, makeIcons, dropIcons, monoIcon };
