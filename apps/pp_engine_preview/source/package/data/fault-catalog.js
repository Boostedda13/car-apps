'use strict';

const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const MEANINGS = require('./fault-meanings');
const PUBLIC_CODES = require('./fault-public-codes.json');
const BULLETIN_LABELS = require('./fault-bulletin-labels.json');
const VARIANT_MEANINGS = require('./fault-variant-meanings');
const { openPack } = require('./fault-pack');

// Read optional descriptions only after a scan with faults. The cache lasts for that scan alone.
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const VARIANT = /^[A-Za-z0-9_-]{1,64}$/;
const open = promisify(fs.open);
const close = promisify(fs.close);
const fstat = promisify(fs.fstat);
const read = promisify(fs.read);

async function readText(file, limit = MAX_IMPORT_BYTES, installed = false) {
    let fd;
    try {
        fd = await open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (installed ? fs.constants.O_NOFOLLOW : 0));
        const info = await fstat(fd);
        if (!info.isFile() || info.size > limit) return '';
        const data = Buffer.alloc(info.size);
        for (let offset = 0; offset < data.length;) {
            const { bytesRead: length } = await read(fd, data, offset, data.length - offset, offset);
            if (!length) return '';
            offset += length;
        }
        return data.toString('utf8').replace(/^\uFEFF/, '');
    } catch (error) { /* Missing or unreadable catalogs are optional. */ }
    finally {
        if (fd !== undefined) {
            try { await close(fd); } catch (error) { /* Optional catalog storage may have gone away. */ }
        }
    }
    return '';
}

async function readJson(file, limit, installed) {
    try {
        const data = JSON.parse(await readText(file, limit, installed));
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
    return bounded.normalize('NFD').replace(/[\u0300-\u036F]/g, '').replace(/[\u2010-\u2015]/g, '-')
        .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[^\x20-\x7E]/g, ' ')
        .replace(/ +/g, ' ').trim();
}

function descriptionText(text) {
    const description = displayText(text);
    if (/^(?:no description|description unavailable)\b/i.test(description) ||
        /^(?:unknown fault location|unbekannter fehlerort|reserve\s*-\s*reserve|reserve_vorhalt|reserve dtc)[. ]*$/i.test(description) ||
        /^(?:not available|n\/a|unknown|error|reserve(?:d)?(?: \d+)?|unused)[. ]*$/i.test(description)) return '';
    return description;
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

// Resolve only the two supported installed package IDs. All reads use PP DATA's normal OAP UID.
async function installedSource(oapRoot, id) {
    const entry = await readJson(path.join(oapRoot, 'oap_12201', 'data', 'apps', id + '.json'), 65536, true);
    const uid = own(entry, 'userId');
    if (!Number.isInteger(uid) || uid < 12202 || uid >= 65534 ||
        (own(entry, 'appId') !== undefined && entry.appId !== id)) return null;
    const source = path.join(oapRoot, 'oap_' + uid, 'source');
    const pkg = await readJson(path.join(source, 'package.json'), 65536, true);
    return own(pkg, 'name') === id ? source : null;
}

const identityKey = (key) => addressKey(key.trim().replace(/\s+/, ':'));
const dtcKey = (key) => hexKey(key, 6);

async function openTables(folder, packed, iterio = false) {
    const cache = new Map();
    async function table(relative, keyType) {
        if (!folder) return null;
        if (!cache.has(relative)) {
            // Keep at most the current unit's loose tables in memory during the scan.
            if (cache.size >= 6) cache.delete(cache.keys().next().value);
            cache.set(relative, normalized(await readJson(path.join(folder, relative),
                iterio ? 1024 * 1024 : MAX_IMPORT_BYTES, iterio), keyType));
        }
        return cache.get(relative);
    }

    async function metadata(relative, keys) {
        const fromPack = packed && await packed.json(relative);
        const loose = folder && await readJson(path.join(folder, relative), iterio ? 65536 : MAX_IMPORT_BYTES, iterio);
        return Object.assign(normalized(fromPack, keys), normalized(loose, keys));
    }

    async function meaning(relative, key, keyType, pick = descriptionText) {
        return pick(own(await table(relative, keyType), key)) || (packed ? pick(await packed.get(relative, key)) : '');
    }

    const index = await metadata('sgbd_index.json', identityKey);
    const names = await metadata('unit_names.json', (key) => key);
    const profile = packed && await packed.json('pp_catalog.json');
    const correctionsFirst = profile && profile.schema === 1 && profile.precedence === 'addressOverridesFirst';

    function forUnit(addressHex, indexHex) {
        const candidate = indexHex && index[addressHex + ':' + indexHex];
        const variant = typeof candidate === 'string' && VARIANT.test(candidate) ? candidate : '';
        const name = displayText(own(names, variant), 120);

        async function describe(code) {
            const key = addressHex + ':' + code;
            // Iterio's maintained address/code exceptions take precedence over its variant text.
            if (iterio) return await meaning('dtc_texts.json', key, addressKey) ||
                (variant && await meaning('texts/' + variant + '.json', code, dtcKey));
            if (correctionsFirst) {
                const correction = await meaning('dtc_texts.json', key, addressKey);
                if (correction) return correction;
            }
            if (variant) {
                const text = await meaning('tables/variant/' + variant.toLowerCase() + '.json', code, dtcKey) ||
                    await meaning('texts/' + variant + '.json', code, dtcKey);
                if (text) return text;
            }
            return (!correctionsFirst && await meaning('dtc_texts.json', key, addressKey)) ||
                await meaning('tables/addr/' + addressHex + '.json', code, dtcKey) ||
                (!indexHex && packed && descriptionText(await packed.get('tables/unidentified/' + addressHex + '.json', code))) ||
                meaning('code_texts.json', code, dtcKey, (row) => descriptionText(own(row, addressHex)));
        }
        return { name, describe };
    }
    return { forUnit };
}

async function openCatalog(dataDirectory) {
    const folder = path.join(dataDirectory, 'fault-texts');
    // In production data lives in <oap root>/oap_<PP UID>/data beside this app's source.
    const home = path.dirname(dataDirectory);
    const oapRoot = path.basename(dataDirectory) === 'data' && /^oap_\d+$/.test(path.basename(home)) ?
        path.dirname(home) : '/var/opt/public/oap';
    const [overrides, exportText, iterio, appKit] = await Promise.all([
        readJson(path.join(dataDirectory, 'fault-texts.json')),
        readText(path.join(dataDirectory, 'fault-texts.txt')),
        installedSource(oapRoot, 'iteriodev_dtcscan'), installedSource(oapRoot, 'dtc_scanner'),
    ]);
    const manualCodes = normalized(own(overrides, 'codes') || overrides, addressKey);
    const modules = normalized(own(overrides, 'modules'), addressKey);
    const carExport = readExport(exportText);
    const ownerPack = await openPack(folder + '.pack');
    const bundledPack = await openPack(path.join(__dirname, 'fault-catalog.pack'));
    const scannerPack = appKit && await openPack(path.join(appKit, 'javascript', 'dtc_db.pack'), true);
    function closeCatalog() {
        if (ownerPack) ownerPack.close();
        if (bundledPack) bundledPack.close();
        if (scannerPack) scannerPack.close();
    }
    let sources;
    try {
        sources = (await Promise.all([
            openTables(folder, ownerPack),
            bundledPack && openTables(null, bundledPack),
            iterio && openTables(iterio, null, true),
            { forUnit(address, index) {
                const codes = own(VARIANT_MEANINGS, address + ':' + index);
                return { describe: (code) => own(codes, code) };
            } },
            scannerPack && openTables(null, scannerPack),
        ])).filter(Boolean);
    } catch (error) {
        closeCatalog();
        throw error;
    }
    function forUnit(address, indexHex) {
        const addressHex = hexKey(address.toString(16), 2);
        const module = indexHex ? modules[addressHex + ':' + indexHex] : null;
        const moduleCodes = normalized(own(module, 'codes'), dtcKey);
        const catalogs = sources.map((source) => source.forUnit(addressHex, indexHex));
        const named = catalogs.find((catalog) => catalog.name);
        const name = displayText(own(module, 'name'), 120) || (named && named.name) || '';
        async function describe(code) {
            const codeKey = dtcKey(code);
            const key = addressHex + ':' + codeKey;
            const override = descriptionText(moduleCodes[codeKey]) || descriptionText(manualCodes[key]) || descriptionText(carExport[key]);
            if (override) return override;
            for (const catalog of catalogs) {
                const text = await catalog.describe(codeKey);
                if (text) return text;
            }
            return own(MEANINGS[address], codeKey) || own(PUBLIC_CODES, key) ||
                own(BULLETIN_LABELS, key) || 'Description unavailable';
        }
        return { name, describe };
    }
    return { forUnit, close: closeCatalog };
}

module.exports = { openCatalog };
