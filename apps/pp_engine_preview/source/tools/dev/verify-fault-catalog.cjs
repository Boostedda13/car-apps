'use strict';

// Offline release gate. The reference comes from a separately obtained scanner installation.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scanner = 'iteriodev_dtcscan';
const missing = /^(?:no description(?: available)?|description unavailable|no (?:text|meaning|definition)|not available|n\/?a|unknown(?: (?:fault|error|code))?|error|unused|reserve(?:d)?(?:\s+[0-9]+)?|undefined|[-. /]+)$/i;
const genericMarker = /^(?:unbekannter Fehlerort|unknown fault location|reserve\s*-\s*reserve|reserve_vorhalt|reserve dtc)[. ]*$/i;
const REFERENCE_ROWS = 357900;
const UNDEFINED_ROWS = 685;
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function expectedText(raw) {
    assert.equal(typeof raw, 'string');
    if (!raw.trim() || missing.test(raw.trim()) || genericMarker.test(raw.trim())) return '';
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

// Compare the staged runtime against the development checkout's reviewed, ECU-scoped
// tables. A generic status sentence or a diagnosis borrowed from a different ECU fails.
function shortLabelOracle() {
    const data = path.resolve(__dirname, '../../package/data');
    const scoped = require(path.join(data, 'fault-meanings'));
    const variants = require(path.join(data, 'fault-variant-meanings'));
    const publicCodes = json(path.join(data, 'fault-public-codes.json'));
    const bulletinCodes = json(path.join(data, 'fault-bulletin-labels.json'));
    return (unit, code) => {
        const key = unit.address + ':' + code;
        return variants[unit.address + ':' + unit.index]?.[code] ||
            scoped[parseInt(unit.address, 16)]?.[code] || publicCodes[key] || bulletinCodes[key];
    };
}

function checkShortRow(report, unit, name, row, drawn, expected, key) {
    const label = report.short.lookup(unit, row.code);
    if (label) {
        assert(expected, 'unexpected diagnosis for undefined reference row ' + key);
        assert.match(label, /^.+ - .+$/, 'not a concise component and condition for ' + key);
        assert(!/ - (?:active|confirmed|stored|pending|historical|unknown) fault$/i.test(label),
            'generic fault status counted as a code-specific meaning for ' + key);
        assert.equal(row.meaning, label, 'missing or wrong scoped label for ' + key);
        assert(!row.context, 'context replaced a verified label for ' + key);
        assert.equal(drawn, label, 'verified short label missing or clipped for ' + key);
        report.short.known++;
        report.short.addresses.add(unit.address);
        report.short.codes.add(row.code);
        return;
    }
    assert.equal(row.meaning, 'Description unavailable', 'unverified fault diagnosis for ' + key);
    // All simulated UDS responses carry confirmedDTC (0x08). This label conveys
    // the reporting unit and status, not the condition represented by its DTC.
    const module = name === 'ECU' ? 'ECU 0x' + unit.address : name;
    const context = module + ' - confirmed fault';
    assert.equal(row.context, context, 'wrong reporting ECU or status for ' + key);
    assert.equal(drawn, context, 'missing or clipped reporting context for ' + key);
    if (expected) report.short.context++;
    else report.short.undefined++;
}

// The production formatter can replace separators, remove a repeated code and
// omit English reporting grammar. Verify the content independently on actual
// draw calls. Left/right, negation, alternatives, numeric limits and their
// operators must remain in order, including through a two-line wrap.
function catalogPresentation(drawn, meaning, code) {
    if (!drawn) return false;
    const ellipsis = drawn.indexOf('…');
    const shown = ellipsis < 0 ? drawn : drawn.slice(0, ellipsis);
    const duplicate = new RegExp('^(?:DTC\\s+)?(?:0x)?' + code + '(?:\\s*[:-]\\s*|\\s+)(?=\\S)', 'i');
    const source = meaning.replace(duplicate, '');
    if (!duplicate.test(source) && duplicate.test(shown)) return false;
    const fields = source.split(/\s*:\s+(?=\S)/);
    if (ellipsis < 0 && fields.length > 1 && fields.every((field) => field.trim()) && !shown.includes(' - ')) return false;
    const words = (text) => text.toLowerCase().match(/[+-]?\d+(?:\.\d+)?|[a-z0-9]+|[<>=+%/]/g) || [];
    const grammar = /^(?:the|that|is|are|has|have|reports|reported|detected|registered|recorded)$/;
    const original = words(source);
    const head = words(shown);
    function matchedPrefix(available, rendered, partial) {
        let pos = 0;
        for (const [n, word] of rendered.entries()) {
            const matches = (token) => token === word || (partial && n === rendered.length - 1 && token.startsWith(word));
            while (pos < available.length && !matches(available[pos]) && grammar.test(available[pos])) pos++;
            if (pos === available.length || !matches(available[pos])) return Infinity;
            pos++;
        }
        return pos;
    }
    const used = matchedPrefix(original, head, ellipsis >= 0);
    if (ellipsis < 0) return used <= original.length && original.slice(used).every((word) => grammar.test(word));
    const after = drawn.slice(ellipsis + 1);
    const tail = words(after).reverse();
    if (tail.length) {
        // The renderer only elides the middle of a topic. The entire condition
        // must still be present after the divider, especially a negated state.
        const divider = after.lastIndexOf(' - ');
        if (divider < 0) return false;
        const sourceDivider = source.lastIndexOf(' - ');
        const condition = sourceDivider >= 0 ? source.slice(sourceDivider + 3) : fields.length > 1 ? fields.at(-1) : '';
        if (condition && words(condition).join(' ') !== words(after.slice(divider + 3)).join(' ')) return false;
    }
    return (head.length || tail.length) && used + matchedPrefix(original.reverse(), tail, false) <= original.length;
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
        if (report.short) assert.equal(view.units[0].name, report.short.moduleNames[address] || 'ECU',
            'incorrect reporting module for ' + unit.variant);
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
            if (report.short) {
                checkShortRow(report, unit, view.units[0].name, row, drawn, expected, key);
                continue;
            }
            // Long labels may end in an ellipsis on their second line. The view retains the full meaning.
            const meaning = row.meaning || '';
            const visible = meaning === 'Description unavailable' && row.context ? row.context : meaning;
            const literal = drawn === visible ||
                (drawn.endsWith('…') && drawn.length > 1 && visible.startsWith(drawn.slice(0, -1)));
            const matches = report.concise && visible === meaning && meaning !== 'Description unavailable' ?
                catalogPresentation(drawn, meaning, row.code) : literal;
            if (drawn.includes('…')) report.clipped++;
            if (matches && !literal) report.reformatted++;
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
    if (verifyAvailable || mode === 'short') assert.equal(manifest.version, '1.2.2', 'acceptance requires the pinned 1.2.2 reference');
    const bundledPack = path.join(runtime, 'package/data/fault-catalog.pack');
    if (mode === 'bundled') {
        assert(fs.statSync(bundledPack).isFile(), 'packaged PP DATA runtime must contain its catalog');
    } else if (mode === 'private-pack' || mode === 'standalone' || mode === 'short') {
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
    const report = { rows: 0, exact: 0, unavailable: 0, different: 0, drawFailures: 0, examples: [], gaps: [],
        concise: fs.existsSync(path.join(runtime, 'package/renderer/fault-label.js')), reformatted: 0, clipped: 0 };
    if (verifyAvailable || mode === 'short') assert(report.concise, 'release is missing the concise fault label renderer');
    if (mode === 'short') report.short = {
        lookup: shortLabelOracle(), known: 0, context: 0, undefined: 0, addresses: new Set(), codes: new Set(),
        moduleNames: require('../../package/data/fault-unit-names'),
    };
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
    if (report.short) {
        const { known, context, undefined: withoutDefinition } = report.short;
        assert.equal(report.rows, REFERENCE_ROWS, 'missing reference rows');
        assert.equal(withoutDefinition, UNDEFINED_ROWS, 'undefined reference rows must show reporting context only');
        assert(known >= 1851, 'lost previously documented module/code coverage');
        assert.equal(known + context + withoutDefinition, report.rows, 'uncounted rows');
        console.log('Scanner-free rendered rows: ' + known + ' verified code-specific short labels, ' +
            context + ' reporting context only where reference has a meaning, ' + withoutDefinition +
            ' reporting context only where reference has no definition, ' + report.rows + ' total.');
        console.log('Code-specific labels appeared for ' + report.short.codes.size + ' distinct DTC numbers on ' +
            report.short.addresses.size + ' of ' + addresses.size + ' reporting addresses.');
        return;
    }
    const label = { standalone: 'Standalone PP DATA', scanner: 'PP DATA with installed reference scanner',
        'private-pack': 'PP DATA with private catalog only', bundled: 'PP DATA with packaged catalog only' }[mode];
    console.log(label + ': ' +
        report.exact + ' exact source definitions with verified display, ' + report.different + ' other non-placeholder descriptions, ' +
        report.unavailable + ' unavailable, ' + report.drawFailures + ' renderer mismatches, ' + report.rows + ' total rows.');
    if (report.concise) console.log(report.reformatted + ' reformatted labels, ' + report.clipped + ' labels clipped to the two-line display.');
    console.log(report.gaps.length + ' reference rows have no usable definition.');
    if (report.examples.length) console.error('First mismatches (address/index/variant/code):\n' + report.examples.join('\n'));
    if (report.gaps.length) console.error('No verified reference definition (address/index/variant/code):\n' + report.gaps.join('\n'));
    if (verifyAvailable) {
        assert.equal(report.rows, REFERENCE_ROWS, 'wrong number of pinned reference rows');
        assert.equal(report.gaps.length, UNDEFINED_ROWS, 'wrong number of unsupported reference rows');
        assert.equal(report.drawFailures, 0, 'rendered result does not match its view');
        assert.equal(report.different, 0, 'incorrect description or invented meaning for an unsupported row');
        assert.equal(report.unavailable, UNDEFINED_ROWS, 'defined fault did not show its description');
        assert.equal(report.exact, REFERENCE_ROWS - UNDEFINED_ROWS, 'missing verified reference definition');
        return;
    }
    if (report.exact !== report.rows || report.gaps.length) throw new Error('Fault catalog coverage is incomplete. Release blocked.');
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const option = args[0] && args[0].startsWith('--') ? args.shift() : '';
    const mode = { '': 'scanner', '--standalone': 'standalone', '--catalog-pack': 'private-pack', '--bundled': 'bundled',
        '--short-labels': 'short' }[option];
    const catalogPack = mode === 'private-pack' ? args.shift() : null;
    const [reference, runtime] = args;
    if (!mode || !reference || args.length > 2 || args.some((value) => value.startsWith('--')) ||
        (mode === 'private-pack' && (!catalogPack || catalogPack.startsWith('--')))) {
        console.error('Usage: node tools/dev/verify-fault-catalog.cjs [--standalone | --catalog-pack <file> | --bundled | --short-labels] <IterioDev scanner package directory> [PP DATA app root]');
        process.exitCode = 2;
    } else {
        verify(path.resolve(reference), runtime ? path.resolve(runtime) : path.resolve(__dirname, '../..'), mode, catalogPack).catch((error) => {
            console.error(error.message);
            process.exitCode = 1;
        });
    }
}

module.exports = { catalogPresentation };
