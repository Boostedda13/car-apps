'use strict';

const fs = require('fs');
const { promisify } = require('util');
const { createInflate } = require('zlib');
const { Canvas } = require('../../package/renderer/kit/canvas');
const { makeImage, dropImage } = require('../../package/renderer/kit/record');
const { inspect, monoIcon } = require('./oe-icons');

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const MAX_FILE = 384 * 1024;
const MAX_DIMENSION = 512;
const TEXTURE_SIZE = 84;
const DEFAULT_FIRMWARE_ICONS = '/mnt/dataro/data/hmi8/bmw/id8/assetDB/icons/class_default';
const PP_DATA_ICON = Object.freeze({ bundled: 'PP.png' });
const PP_DATA_ICON_PATH = ['rhmiData', 'variantGroups', 'Common', 'images', PP_DATA_ICON.bundled];
const OPEN_DIRECTORY = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const OPEN_FILE = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;
const open = promisify(fs.open);
const close = promisify(fs.close);
const stat = promisify(fs.fstat);
const read = promisify(fs.read);
const segment = (value) => typeof value === 'string' && /^[a-z0-9_.-]{1,128}$/i.test(value) && value !== '.' && value !== '..';

function iconSource(app, uid) {
    const icon = app.entryPoints.find((item) => item && typeof item.icon === 'string');
    const reference = icon ? icon.icon : '';
    const names = [];
    if (segment(reference) && /\.png$/i.test(reference)) {
        names.push(['rhmiData', 'resources', reference]);
        const variants = Array.isArray(app.variantGroups) ? app.variantGroups.slice(0, 12) : [];
        for (const group of variants) {
            if (!group || typeof group.resourcesPath !== 'string') continue;
            if (Array.isArray(group.hmi) && !group.hmi.includes('ID8')) continue;
            const dir = group.resourcesPath.replace(/^\.\//, '').split('/');
            if (dir.length > 6 || !dir.every(segment)) continue;
            names.push(['rhmiData', ...dir, reference]);
        }
        names.push(['rhmiData', 'variantGroups', 'Common', 'images', reference], ['rhmiData', reference], ['source', reference]);
    }
    names.push(['source', 'icon.png']);
    const paths = names.filter((value, i) => names.findIndex((other) => other.join('/') === value.join('/')) === i);
    return {
        uid, paths,
        firmware: /^gid:(icon_[a-z0-9_]{1,80})$/i.test(reference) ? reference.slice(4) : '',
        revision: typeof app.version === 'string' ? app.version.slice(0, 40) : '',
    };
}

async function readResource(root, parts) {
    if (!parts.length || !parts.every(segment)) return null;
    let directory = await open(root, OPEN_DIRECTORY);
    try {
        for (const name of parts.slice(0, -1)) {
            const parent = directory;
            directory = await open('/proc/self/fd/' + parent + '/' + name, OPEN_DIRECTORY);
            await close(parent);
        }
        const fd = await open('/proc/self/fd/' + directory + '/' + parts[parts.length - 1], OPEN_FILE);
        try {
            const info = await stat(fd);
            if (!info.isFile() || info.size < 33 || info.size > MAX_FILE) return null;
            const data = Buffer.alloc(info.size);
            let offset = 0;
            while (offset < data.length) {
                const part = await read(fd, data, offset, data.length - offset, offset);
                if (!part.bytesRead) return null;
                offset += part.bytesRead;
            }
            return data;
        } finally { await close(fd); }
    } finally { await close(directory); }
}

function inflate(data, length) {
    return new Promise((resolve, reject) => {
        const stream = createInflate();
        const result = Buffer.alloc(length);
        let offset = 0;
        stream.on('error', reject);
        stream.on('data', (chunk) => {
            if (offset + chunk.length > length) {
                stream.destroy(new Error('PNG data exceeds its dimensions'));
                return;
            }
            chunk.copy(result, offset);
            offset += chunk.length;
        });
        stream.on('end', () => offset === length ? resolve(result) : reject(new Error('PNG data is truncated')));
        stream.end(data);
    });
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

function paeth(a, b, c) {
    const da = Math.abs(b - c);
    const db = Math.abs(a - c);
    const dc = Math.abs(a + b - 2 * c);
    if (da <= db && da <= dc) return a;
    return db <= dc ? b : c;
}

async function decodePNG(png) {
    if (!png || png.length < 33 || !png.slice(0, 8).equals(PNG) || png.readUInt32BE(8) !== 13 ||
        png.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20), depth = png[24], type = png[25];
    const channels = CHANNELS[type];
    if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION ||
        !channels || !DEPTHS[type].includes(depth) || png[26] || png[27] || png[28] > 1) return null;
    let palette, transparency, ended;
    const chunks = [];
    for (let pos = 8; pos + 12 <= png.length;) {
        const len = png.readUInt32BE(pos);
        const start = pos + 8, end = start + len;
        if (end + 4 > png.length) return null;
        const name = png.toString('ascii', pos + 4, start);
        if (name === 'IDAT') chunks.push(png.slice(start, end));
        if (name === 'PLTE') palette = png.slice(start, end);
        if (name === 'tRNS') transparency = png.slice(start, end);
        if (name === 'IEND') { ended = len === 0; break; }
        pos = end + 4;
    }
    if (!ended || !chunks.length || (type === 3 && (!palette || !palette.length || palette.length % 3 || palette.length > 768))) return null;
    const passes = (png[28] ? ADAM7 : [[0, 0, 1, 1]]).map(([x, y, dx, dy]) => {
        const w = Math.ceil((width - x) / dx), h = Math.ceil((height - y) / dy);
        return { x, y, dx, dy, w, h, stride: Math.ceil(w * depth * channels / 8) };
    }).filter((pass) => pass.w > 0 && pass.h > 0);
    const raw = await inflate(Buffer.concat(chunks), passes.reduce((n, pass) => n + (pass.stride + 1) * pass.h, 0));
    const rgba = Buffer.alloc(width * height * 4);
    const bpp = Math.ceil(depth * channels / 8);
    const max = (1 << depth) - 1;
    const component = (value) => Math.round(value * 255 / max);
    const transparent = transparency && type === 0 && transparency.length === 2 ? transparency.readUInt16BE(0) : -1;
    let pos = 0;
    for (const pass of passes) {
        let prev = Buffer.alloc(pass.stride);
        for (let y = 0; y < pass.h; y++) {
            const filter = raw[pos++];
            if (filter > 4) return null;
            const row = raw.slice(pos, pos + pass.stride);
            pos += pass.stride;
            if (filter) {
                for (let i = 0; i < row.length; i++) {
                    const a = i < bpp ? 0 : row[i - bpp], b = prev[i], c = i < bpp ? 0 : prev[i - bpp];
                    row[i] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
                }
            }
            const sample = (i) => depth === 8 ? row[i] : depth === 16 ? row.readUInt16BE(i * 2) :
                (row[(i * depth) >> 3] >> (8 - depth - ((i * depth) & 7))) & max;
            for (let x = 0; x < pass.w; x++) {
                const to = ((pass.y + y * pass.dy) * width + pass.x + x * pass.dx) * 4;
                const i = x * channels;
                const r = sample(i);
                if (type === 3) {
                    if (3 * r + 2 >= palette.length) return null;
                    rgba[to] = palette[3 * r];
                    rgba[to + 1] = palette[3 * r + 1];
                    rgba[to + 2] = palette[3 * r + 2];
                    rgba[to + 3] = transparency && r < transparency.length ? transparency[r] : 255;
                } else if (type === 0 || type === 4) {
                    rgba[to] = rgba[to + 1] = rgba[to + 2] = component(r);
                    rgba[to + 3] = type === 4 ? component(sample(i + 1)) : r === transparent ? 0 : 255;
                } else {
                    const g = sample(i + 1), b = sample(i + 2);
                    rgba[to] = component(r);
                    rgba[to + 1] = component(g);
                    rgba[to + 2] = component(b);
                    const clear = transparency && transparency.length === 6 &&
                        r === transparency.readUInt16BE(0) && g === transparency.readUInt16BE(2) && b === transparency.readUInt16BE(4);
                    rgba[to + 3] = type === 6 ? component(sample(i + 3)) : clear ? 0 : 255;
                }
            }
            prev = row;
        }
    }
    const scale = Math.min(1, TEXTURE_SIZE / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    if (scale === 1) return makeImage(w, h, rgba);
    const canvas = new Canvas(w, h);
    canvas.image({ w: width, h: height, data: rgba }, 0, 0, w, h, 0);
    return makeImage(w, h, canvas.d);
}

async function loadIcon(source, appRoot, firmwareRoot = DEFAULT_FIRMWARE_ICONS) {
    if (source === PP_DATA_ICON) {
        const data = await readResource(__dirname + '/../../package', PP_DATA_ICON_PATH).catch(() => null);
        return decodePNG(data);
    }
    if (!Number.isInteger(source.uid) || source.uid < 12202 || source.uid >= 65534) return null;
    if (/^icon_[a-z0-9_]{1,80}$/i.test(source.firmware)) {
        const data = await readResource(firmwareRoot, [source.firmware, 'wbitmaps.res']).catch(() => null);
        const alpha = data && inspect(data)[0];
        if (alpha) return monoIcon(alpha, [255, 255, 255, 1]);
    }
    const root = appRoot + '/oap_' + source.uid;
    for (const parts of source.paths) {
        try {
            const picture = await decodePNG(await readResource(root, parts));
            if (picture) return picture;
        } catch (error) {
            // Try the next app-owned asset. Missing or invalid art gets the app glyph.
        }
    }
    return null;
}

// Four visible slots, one load in flight. A result that lost its slot is released immediately.
function createAppIcons(load, changed, release = dropImage) {
    let keys = [];
    let desired = new Map();
    const pictures = new Map();
    let loading = false;
    let closed = false;

    const current = () => keys.map((key) => pictures.get(key) || null);

    async function fill() {
        if (loading) return;
        loading = true;
        try {
            while (!closed) {
                const next = [...desired].find(([key]) => !pictures.has(key));
                if (!next) break;
                const [key, source] = next;
                const picture = await Promise.resolve().then(() => load(source)).catch(() => null);
                if (closed || !desired.has(key)) {
                    if (picture) release(picture);
                    continue;
                }
                pictures.set(key, picture);
                if (picture) changed(current());
            }
        } finally { loading = false; }
    }

    return {
        replace(sources) {
            if (closed) return [];
            const next = sources.slice(0, 4).map((source) => source ? JSON.stringify(source) : null);
            if (next.length === keys.length && next.every((key, i) => key === keys[i])) return current();
            desired = new Map();
            next.forEach((key, i) => { if (key) desired.set(key, sources[i]); });
            keys = next;
            for (const [key, picture] of pictures) {
                if (desired.has(key)) continue;
                pictures.delete(key);
                if (picture) release(picture);
            }
            fill();
            return current();
        },
        close() {
            closed = true;
            desired.clear();
            for (const picture of pictures.values()) if (picture) release(picture);
            pictures.clear();
        },
    };
}

module.exports = { PP_DATA_ICON, iconSource, loadIcon, createAppIcons };
