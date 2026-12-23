'use strict';

// Offline release gate. The reference comes from a separately obtained scanner installation.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scanner = 'iteriodev_dtcscan';
const missing = /^(?:no description(?: available)?|description unavailable|no (?:text|meaning|definition)|not available|n\/?a|unknown(?: (?:fault|error|code))?|error|unused|reserve(?:d)?(?:\s+[0-9]+)?|undefined|[-. /]+)$/i;
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function expectedText(raw) {
    assert.equal(typeof raw, 'string');
    if (!raw.trim() || missing.test(raw.trim())) return '';
    // The ID8 value atlas has printable ASCII glyphs and PP DATA bounds imported text to 700 characters.
    return raw.slice(0, 700).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[\u2010-\u2015]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
        .replace(/[^\x20-\x7e]/g, ' ').replace(/ +/g, ' ').trim();
}

function installFixture(root, reference, mode, catalogPack) {
    const registry = path.join(root, 'oap_12201/data/apps');
    const source = path.join(root, 'oap_12277/source');
    const ppData = path.join(root, 'oap_12255/data');
    fs.mkdirSync(ppData, { recursive: true });
    if (mode === 'private-pack') fs.copyFileSync(catalogPack, path.join(ppData, 'fault-texts.pack'));
    if (mode !== 'scanner') return ppData;
    for (const folder of [registry, source]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(registry, scanner + '.json'), JSON.stringify({ appId: scanner, userId: 12277 }));
    for (const file of ['package.json', 'dtc_texts.json', 'sgbd_index.json', 'unit_names.json', 'texts']) {
        fs.cpSync(path.join(reference, file), path.join(source, file), { recursive: true });
    }
    return ppData;
}

function* referenceUnits(reference, identities, overrides) {
    for (const [identity, variant] of Object.entries(identities)) {
        const [address, index] = identity.split(' ');
        assert.match(identity, /^[0-9A-F]{2} [0-9A-F]{6}$/);
        assert.match(variant, /^[A-Za-z0-9_-]+$/);
        const table = json(path.join(reference, 'texts', variant + '.json'));
        // The reference scanner takes its address-specific overrides before its variant lookup.
        yield { address, index, variant, table: { ...table, ...overrides.get(address) } };
    }
    // These are also expected to work when a unit never answers the identification request.
    for (const [address, table] of overrides) yield { address, index: '', variant: 'unidentified', table };
}

function faultReply(codes) {
    const bytes = Buffer.alloc(3 + 4 * codes.length);
    bytes.set([0x59, 0x02, 0xff]);
    codes.forEach((code, i) => {
        assert.match(code, /^[0-9A-F]{6}$/);
        bytes.writeUIntBE(parseInt(code, 16), 3 + 4 * i, 3);
        bytes[6 + 4 * i] = 0x08;
    });
    return bytes;
}

async function checkUnit(Faults, ppData, unit, picture, report) {
    const address = parseInt(unit.address, 16);
    const codes = Object.keys(unit.table);
    if (!codes.length) return;
    const id = Buffer.from('62f150' + unit.index, 'hex');
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) { check(); return new Map([[address, faultReply(codes)]]); },
        async identifyFaultUnits(check) { check(); return unit.index ? new Map([[address, id]]) : new Map(); },
    }, ppData, () => null);
    await faults.start();
    faults.action('fault-unit:' + address);
    const seen = new Set();
    for (;;) {
        const content = faults.update(Date.now());
        const { faults: view } = content;
        assert.equal(view.units[0]?.address, address, 'scan did not show ' + unit.variant);
        if (unit.index) assert(view.heading.endsWith(unit.index), 'missing ECU identity ' + unit.index);
        const lines = picture(content);
        assert.equal(lines.length, view.codes.length, 'each code needs its own rendered description');
        for (const [pos, row] of view.codes.entries()) {
            assert(Object.hasOwn(unit.table, row.code) && !seen.has(row.code), 'unexpected code ' + row.code);
            seen.add(row.code);
            const key = [unit.address, unit.index || '--', unit.variant, row.code].join('/');
            const expected = expectedText(unit.table[row.code]);
            assert.equal(lines[pos].code, row.code, 'wrong DTC label rendered for ' + key);
            const drawn = lines[pos].meaning.join(' ');
            report.rows++;
            if (!expected) report.gaps.push(key);
            // Long labels may end in an ellipsis on their second line. The view retains the full meaning.
            const meaning = row.meaning || '';
            const matches = drawn === meaning ||
                (drawn.endsWith('…') && drawn.length > 1 && meaning.startsWith(drawn.slice(0, -1)));
            if (!matches || !drawn) report.drawFailures++;
            else if (meaning === 'Description unavailable') {
                report.unavailable++;
                if (!expected) continue;
            } else if (expected !== meaning) report.different++;
            else { report.exact++; continue; }
            if (report.examples.length < 10) report.examples.push(key);
        }
        if (!view.codeNext) break;
        assert(view.codes.length > 0);
        faults.action('next');
    }
    assert.equal(seen.size, codes.length, 'not every DTC appeared in the page sequence for ' + unit.variant);
}

async function verify(reference, runtime, mode, catalogPack) {
    const manifest = json(path.join(reference, 'package.json'));
    assert.equal(manifest.name, scanner);
    const verifyAvailable = mode === 'private-pack' || mode === 'bundled';
    if (verifyAvailable) assert.equal(manifest.version, '1.2.2', 'data-only acceptance requires the pinned 1.2.2 reference');
    const bundledPack = path.join(runtime, 'package/data/fault-catalog.pack');
    if (mode === 'bundled') {
        assert(fs.statSync(bundledPack).isFile(), 'packaged PP DATA runtime must contain its catalog');
    } else if (mode === 'private-pack' || mode === 'standalone') {
        assert(!fs.existsSync(bundledPack), 'use a pack-free runtime to isolate this installation layout');
    }
    const identities = json(path.join(reference, 'sgbd_index.json'));
    const variants = new Set(Object.values(identities));
    // Catch variants present on disk which no longer have any address+index in the reference mapping.
    assert.deepEqual(new Set(fs.readdirSync(path.join(reference, 'texts')).map((file) => file.replace(/\.json$/, ''))), variants);
    if (manifest.version === '1.2.2') {
        // Pin all definition files from this release. A reduced or edited oracle cannot certify coverage.
        const names = ['dtc_texts.json', 'sgbd_index.json', 'unit_names.json', ...[...variants].map((v) => 'texts/' + v + '.json')];
        const digest = createHash('sha256');
        for (const name of names.sort()) digest.update(name).update('\0').update(fs.readFileSync(path.join(reference, name))).update('\0');
        assert.equal(digest.digest('hex'), 'be9ce75f184906ba2ab392308ebced7780d9456714d16ee48cc5b4d17e7d72c6',
            'reference catalog differs from the complete published 1.2.2 tables');
    }
    const overrides = new Map();
    const records = json(path.join(reference, 'dtc_texts.json'));
    for (const [key, text] of Object.entries(records)) {
        assert.match(key, /^[0-9A-F]{2}:[0-9A-F]{6}$/);
        const [addr, code] = key.split(':');
        if (!overrides.has(addr)) overrides.set(addr, {});
        overrides.get(addr)[code] = text;
    }
    assert(variants.size && Object.keys(records).length, 'empty scanner catalog');
    const Faults = require(path.join(runtime, 'package/data/faults'));
    const { ContentGrid } = require(path.join(runtime, 'package/renderer/pages'));
    const { FONT, SIZE } = require(path.join(runtime, 'package/renderer/theme'));
    const grid = new ContentGrid(1);
    // Observe the text calls made by the real renderer with its own font widths, line wrap, and clipping.
    let lines;
    grid.recording.text = (label, x, y, size, tint, options) => {
        if (size === SIZE.faultCode) lines.push({ code: label, meaning: [] });
        else if (size === SIZE.description && options && options.font === FONT.value && lines.length) lines.at(-1).meaning.push(label);
    };
    function picture(content) {
        lines = [];
        grid.update({ page: 'faults', pages: [['faults', 'Fault codes']], content, language: 'en' });
        return lines;
    }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-fault-catalog-'));
    const report = { rows: 0, exact: 0, unavailable: 0, different: 0, drawFailures: 0, examples: [], gaps: [] };
    try {
        const ppData = installFixture(root, reference, mode, catalogPack);
        if (mode !== 'scanner') assert.deepEqual(fs.readdirSync(root), ['oap_12255'], 'unexpected peer installation');
        for (const unit of referenceUnits(reference, identities, overrides)) await checkUnit(Faults, ppData, unit, picture, report);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
    const addresses = new Set(Object.keys(identities).map((key) => key.slice(0, 2)).concat([...overrides.keys()]));
    console.log('Reference ' + scanner + '@' + manifest.version + ', ' + variants.size + ' variants, ' +
        Object.keys(identities).length + ' identities, ' + addresses.size + ' addresses, ' + Object.keys(records).length + ' address overrides.');
    const label = { standalone: 'Standalone PP DATA', scanner: 'PP DATA with installed reference scanner',
        'private-pack': 'PP DATA with private catalog only', bundled: 'PP DATA with packaged catalog only' }[mode];
    console.log(label + ': ' +
        report.exact + ' exact rendered definitions, ' + report.different + ' other non-placeholder descriptions, ' +
        report.unavailable + ' unavailable, ' + report.drawFailures + ' renderer mismatches, ' + report.rows + ' total rows.');
    console.log(report.gaps.length + ' reference rows have no usable definition.');
    if (report.examples.length) console.error('First mismatches (address/index/variant/code):\n' + report.examples.join('\n'));
    if (report.gaps.length) console.error('No verified reference definition (address/index/variant/code):\n' + report.gaps.join('\n'));
    if (verifyAvailable) {
        assert.equal(report.rows, 357900, 'wrong number of pinned reference rows');
        assert.equal(report.gaps.length, 52, 'wrong number of unsupported reference rows');
        assert.equal(report.drawFailures, 0, 'rendered result does not match its view');
        assert.equal(report.different, 0, 'incorrect description or invented meaning for an unsupported row');
        assert.equal(report.unavailable, 52, 'defined fault did not show its description');
        assert.equal(report.exact, 357848, 'missing verified reference definition');
        return;
    }
    if (report.exact !== report.rows || report.gaps.length) throw new Error('Fault catalog coverage is incomplete. Release blocked.');
}

const args = process.argv.slice(2);
const option = args[0] && args[0].startsWith('--') ? args.shift() : '';
const mode = { '': 'scanner', '--standalone': 'standalone', '--catalog-pack': 'private-pack', '--bundled': 'bundled' }[option];
const catalogPack = mode === 'private-pack' ? args.shift() : null;
const [reference, runtime] = args;
if (!mode || !reference || args.length > 2 || args.some((value) => value.startsWith('--')) ||
    (mode === 'private-pack' && (!catalogPack || catalogPack.startsWith('--')))) {
    console.error('Usage: node tools/dev/verify-fault-catalog.cjs [--standalone | --catalog-pack <file> | --bundled] <IterioDev scanner package directory> [PP DATA app root]');
    process.exitCode = 2;
} else {
    verify(path.resolve(reference), runtime ? path.resolve(runtime) : path.resolve(__dirname, '../..'), mode, catalogPack).catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
