'use strict';

const fs = require('fs');
const path = require('path');
const MEANINGS = require('./fault-meanings');
const { openPack } = require('./fault-pack');

// Read optional descriptions only after a scan with faults. The cache lasts for that scan alone.
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const VARIANT = /^[A-Za-z0-9_-]{1,64}$/;

function readText(file) {
    let fd;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const info = fs.fstatSync(fd);
        if (!info.isFile() || info.size > MAX_IMPORT_BYTES) return '';
        const data = Buffer.alloc(info.size);
        for (let offset = 0; offset < data.length;) {
            const length = fs.readSync(fd, data, offset, data.length - offset, offset);
            if (!length) return '';
            offset += length;
        }
        return data.toString('utf8').replace(/^\uFEFF/, '');
    } catch (error) { /* A private catalog is optional. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    return '';
}

function readJson(file) {
    try {
        const data = JSON.parse(readText(file));
        return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    }
    catch (error) { return null; }
}

function own(object, key) {
    return object && typeof object === 'object' && !Array.isArray(object) && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}

function hexKey(value, width) {
    const text = String(value).trim().replace(/^0x/i, '');
    if (!/^[0-9a-f]+$/i.test(text) || text.length > width) return '';
    return text.toUpperCase().padStart(width, '0');
}

function displayText(text, limit = 700) {
    if (typeof text !== 'string') return '';
    const bounded = text.slice(0, limit).trim();
    if (/^(?:no description|description unavailable)\b/i.test(bounded)) return '';
    return bounded.normalize('NFD').replace(/[\u0300-\u036F]/g, '').replace(/[\u2010-\u2015]/g, '-')
        .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[^\x20-\x7E]/g, ' ')
        .replace(/ +/g, ' ').trim();
}

function addressKey(key) {
    const [address, code, extra] = key.split(':');
    if (code === undefined || extra !== undefined) return '';
    const normalizedAddress = hexKey(address, 2), normalizedCode = hexKey(code, 6);
    return normalizedAddress && normalizedCode ? normalizedAddress + ':' + normalizedCode : '';
}

function normalized(data, normalizeKey) {
    const result = Object.create(null);
    for (const key of Object.keys(data || {})) {
        const normalizedKey = normalizeKey(key);
        if (normalizedKey) result[normalizedKey] = data[key];
    }
    return result;
}

// Text-only fault export: retain the module address for each code and ignore unscoped lines.
function readExport(text) {
    const descriptions = Object.create(null);
    let address = '';
    for (const line of text.split(/\r?\n/)) {
        if (/^\s*\/\/\//.test(line)) {
            const unit = line.match(/^\s*\/\/\/.*?\[(?:0x)?([0-9A-F]{1,2})\]/i);
            address = unit ? hexKey(unit[1], 2) : '';
            continue;
        }
        const fault = address && line.match(/^\s*(?:0x)?([0-9A-F]{6})\s*->\s*(.+?)\s*$/i);
        if (fault) descriptions[address + ':' + fault[1].toUpperCase()] = fault[2];
    }
    return descriptions;
}

async function openCatalog(dataDirectory) {
    const folder = path.join(dataDirectory, 'fault-texts');
    const overrides = readJson(path.join(dataDirectory, 'fault-texts.json'));
    const manualCodes = normalized(own(overrides, 'codes') || overrides, addressKey);
    const modules = normalized(own(overrides, 'modules'), addressKey);
    const carExport = readExport(readText(path.join(dataDirectory, 'fault-texts.txt')));
    const packed = await openPack(folder + '.pack');
    const indexFile = 'sgbd_index.json', namesFile = 'unit_names.json';
    let index, names;
    try {
        const identityKey = (key) => addressKey(key.trim().replace(/\s+/, ':'));
        index = Object.assign(normalized(packed && await packed.json(indexFile), identityKey),
            normalized(readJson(path.join(folder, indexFile)), identityKey));
        names = Object.assign(Object.create(null), packed && await packed.json(namesFile), readJson(path.join(folder, namesFile)));
    } catch (error) {
        if (packed) packed.close();
        throw error;
    }
    const cache = new Map();

    function table(relative, keyType) {
        if (!cache.has(relative)) {
            // Keep the current unit's tables without retaining every unit's loose catalog in RAM.
            if (cache.size >= 6) cache.delete(cache.keys().next().value);
            cache.set(relative, normalized(readJson(path.join(folder, relative)), keyType));
        }
        return cache.get(relative);
    }

    async function meaning(relative, key, keyType, pick = displayText) {
        return pick(table(relative, keyType)[key]) || (packed ? pick(await packed.get(relative, key)) : '');
    }

    const dtcKey = (key) => hexKey(key, 6);
    async function variantText(variant, code) {
        return await meaning('tables/variant/' + variant.toLowerCase() + '.json', code, dtcKey) ||
            meaning('texts/' + variant + '.json', code, dtcKey);
    }

    function forUnit(address, indexHex) {
        const addressHex = hexKey(address.toString(16), 2);
        const identity = addressHex + ':' + indexHex;
        const module = indexHex ? modules[identity] : null;
        const candidate = indexHex ? index[identity] : null;
        const variant = typeof candidate === 'string' && VARIANT.test(candidate) ? candidate : '';
        const moduleCodes = normalized(own(module, 'codes'), dtcKey);
        const name = displayText(own(module, 'name'), 120) || displayText(own(names, variant), 120);

        async function describe(code) {
            const codeKey = dtcKey(code);
            const key = addressHex + ':' + codeKey;
            return displayText(moduleCodes[codeKey]) || displayText(manualCodes[key]) || displayText(carExport[key]) ||
                (variant && await variantText(variant, codeKey)) ||
                await meaning('dtc_texts.json', key, addressKey) ||
                await meaning('tables/addr/' + addressHex + '.json', codeKey, dtcKey) ||
                await meaning('code_texts.json', codeKey, dtcKey, (row) => displayText(own(row, addressHex))) ||
                own(MEANINGS[address], codeKey) || 'Description unavailable';
        }

        return { name, describe };
    }

    return { forUnit, close() { if (packed) packed.close(); } };
}

module.exports = { openCatalog };
