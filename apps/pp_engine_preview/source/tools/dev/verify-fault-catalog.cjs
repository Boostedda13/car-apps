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
const BUILT_IN_MIN_ROWS = 3624;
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

// Status is independent of the definition. Exercise both failure indications and
// monitor-only records in every catalog mode, including monitors that also failed.
const STATUS_CASES = [
    [0x50, 'INCOMPLETE', 'incompleteTests'], [0x23, 'ACTIVE', 'otherCodes'],
    [0x08, 'STORED', 'count'], [0x40, 'INCOMPLETE', 'incompleteTests'],
    [0x04, 'PENDING', 'count'], [0x20, 'HISTORY', 'otherCodes'], [0x10, 'INCOMPLETE', 'incompleteTests'],
    [0x02, 'CYCLE FAIL', 'otherCodes'], [0x80, 'WARNING LAMP', 'otherCodes'], [0x00, 'NO FLAGS', 'otherCodes'],
    [0x58, 'STORED', 'count'], [0x0d, 'ACTIVE', 'count'], [0x27, 'ACTIVE', 'count'],
];

function faultReply(codes, statuses) {
    const bytes = Buffer.alloc(3 + 4 * codes.length);
    bytes.set([0x59, 0x02, 0xff]);
    codes.forEach((code, i) => {
        assert.match(code, /^[0-9A-F]{6}$/);
        bytes.writeUIntBE(parseInt(code, 16), 3 + 4 * i, 3);
        bytes[6 + 4 * i] = statuses.get(code)[0];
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

function checkShortRow(report, unit, row, drawn, expected, key) {
    const label = report.short.lookup(unit, row.code);
    if (label) {
        assert(expected, 'unexpected diagnosis for undefined reference row ' + key);
        assert.match(label, /^.+ - .+$/, 'not a concise component and condition for ' + key);
        assert(!/ - (?:active|confirmed|stored|pending|historical|unknown) fault$/i.test(label),
            'generic fault status counted as a code-specific meaning for ' + key);
        assert.equal(row.meaning, label, 'missing or wrong scoped label for ' + key);
        assert.equal(drawn, label, 'verified short label missing or clipped for ' + key);
        report.short.known++;
        report.short.addresses.add(unit.address);
        report.short.codes.add(row.code);
        return;
    }
    assert.equal(row.meaning, 'Description unavailable', 'unverified fault diagnosis for ' + key);
    assert.equal(drawn, 'Description unavailable', 'status masquerades as a definition for ' + key);
    if (expected) report.short.unavailable++;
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
    if (code === '12B304' && source.toLowerCase() === 'heating lambda sensor2 bank1, activation: open circuit') {
        return drawn === 'Bank 1 rear O2 sensor heater - open circuit';
    }
    if (code === '000100' && source.toLowerCase() === 'newdfc: no valid error code is applied') {
        return drawn === 'Diagnostic entry - no fault assigned';
    }
    if (code === 'B7F901' && ['cid hw error proximity', 'cid hardware error: proximity'].includes(source.toLowerCase())) {
        return drawn === 'Center display - proximity hardware fault';
    }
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

// Stop halfway through a row across the first knob-page boundary. The top and
// bottom rows may be clipped, but every interior row must still draw its own
// DTC, status and complete displayed meaning at the scrolled position.
function checkScroll(faults, picture) {
    const first = faults.update(Date.now());
    const head = picture(first);
    assert.equal(head.length, 4);
    faults.action('next');
    const second = faults.update(Date.now());
    const aligned = head.concat(picture(second));
    faults.action('fault-scroll:' + second.faults.codeContext + ':1.5');
    const moved = faults.update(Date.now());
    assert.equal(moved.faults.codeOffset, 1.5, 'fault viewport snapped to a whole row or page');
    const window = aligned.slice(1, 6).map((line) => line.code);
    assert.deepEqual(moved.faults.codes.map((row) => row.code), window, 'wrong fractional DTC window');
    const visible = picture(moved);
    assert(visible.every((line) => window.includes(line.code)), 'offscreen DTC rendered during scroll');
    const spacing = head[1].y - head[0].y;
    assert(spacing > 0, 'code rows must be vertically separated');
    for (let i = 2; i <= 4; i++) {
        const expected = aligned[i];
        const matches = visible.filter((line) => line.code === expected.code);
        assert.equal(matches.length, 1, 'missing or duplicate interior DTC while scrolling ' + expected.code);
        const [actual] = matches;
        assert(Math.abs(actual.y - (head[0].y + (i - 1.5) * spacing)) <= 1, 'DTC did not move with the viewport');
        assert.deepEqual([actual.flag, actual.badge, actual.meaning], [expected.flag, expected.badge, expected.meaning],
            'incomplete or crossed status/meaning on interior DTC ' + expected.code);
    }
    faults.action('fault-scroll:' + moved.faults.codeContext + ':0');
}

async function checkUnit(Faults, ppData, unit, picture, report) {
    const address = parseInt(unit.address, 16);
    const codes = Object.keys(unit.table);
    if (!codes.length) return;
    const statuses = new Map(codes.map((code, i) => [code, STATUS_CASES[i % STATUS_CASES.length]]));
    const totals = { count: 0, incompleteTests: 0, otherCodes: 0 };
    for (const [, , group] of statuses.values()) totals[group]++;
    const id = Buffer.from('62f150' + unit.index, 'hex');
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) { check(); return new Map([[address, faultReply(codes, statuses)]]); },
        async identifyFaultUnits(check) { check(); return unit.index ? new Map([[address, id]]) : new Map(); },
    }, ppData, () => null);
    await faults.start();
    faults.action('fault-unit:' + address);
    const [summary] = faults.update(Date.now()).faults.units;
    assert.equal(summary.codeCount, codes.length, 'lost diagnostic entries for ' + unit.variant);
    for (const [group, n] of Object.entries(totals)) assert.equal(summary[group], n, 'wrong ' + group + ' for ' + unit.variant);
    const normal = new Set();
    for (;;) {
        const content = faults.update(Date.now());
        assert.equal(content.faults.showAllEntries, false, 'new scans must default to pending/confirmed faults');
        assert.equal(content.faults.codeOffset, normal.size, 'knob navigation skipped or repeated a default fault');
        assert(content.faults.codes.length <= 4, 'aligned knob view exposed offscreen codes');
        const drawn = picture(content);
        for (const [i, row] of content.faults.codes.entries()) {
            const [flag] = statuses.get(row.code);
            assert(flag & 0x0C, 'monitor-only entry leaked into default results for ' + unit.variant);
            assert(!normal.has(row.code), 'duplicated default DTC ' + row.code);
            normal.add(row.code);
            assert.equal(drawn[i].code, row.code);
            assert.equal(drawn[i].badge, flag & 0x08 ? 'CONFIRMED' : 'PENDING');
        }
        if (!content.faults.codeNext) break;
        faults.action('next');
    }
    assert.equal(normal.size, totals.count, 'missing pending or confirmed fault for ' + unit.variant);
    report.defaultRows += normal.size;
    faults.action('toggle-entries');
    if (codes.length >= 6 && !report.scrolled.has(address)) {
        checkScroll(faults, picture);
        report.scrolled.add(address);
    }
    const seen = new Set();
    for (;;) {
        const content = faults.update(Date.now());
        const { faults: view } = content;
        assert.equal(view.codeOffset, seen.size, 'knob navigation skipped or repeated a diagnostic entry');
        assert(view.codes.length <= 4, 'aligned knob view exposed offscreen entries');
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
            const [status, badge] = statuses.get(row.code);
            const flag = '0x' + status.toString(16).toUpperCase().padStart(2, '0');
            assert.equal(lines[pos].flag, flag, 'incorrect raw UDS status rendered for ' + key);
            assert.equal(lines[pos].badge, badge, 'incorrect diagnostic status rendered for ' + key);
            const drawn = lines[pos].meaning.join(' ');
            report.rows++;
            if (!expected) report.gaps.push(key);
            if (report.short) {
                checkShortRow(report, unit, row, drawn, expected, key);
                continue;
            }
            // Long labels may end in an ellipsis on their second line. The view retains the full meaning.
            const meaning = row.meaning || '';
            const literal = drawn === meaning ||
                (drawn.endsWith('…') && drawn.length > 1 && meaning.startsWith(drawn.slice(0, -1)));
            const matches = report.concise && meaning !== 'Description unavailable' ?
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
    const { ContentGrid, CODE_LIST } = require(path.join(runtime, 'package/renderer/pages'));
    const { FONT, SIZE } = require(path.join(runtime, 'package/renderer/theme'));
    assert(CODE_LIST && CODE_LIST.h > 0 && CODE_LIST.step > 0, 'runtime is missing the scrollable fault-code viewport');
    const grid = new ContentGrid(1);
    // Observe the text calls made by the real renderer with its own font widths, line wrap, and clipping.
    let lines;
    grid.recording.text = (label, x, y, size, tint, options) => {
        // The renderer paints fixed module controls and page buttons after the
        // scrolling cards. Their labels and module addresses are not DTC fields.
        if (x < CODE_LIST.x || x > CODE_LIST.x + CODE_LIST.w || y < CODE_LIST.y || y > CODE_LIST.y + CODE_LIST.h) return;
        if (size === SIZE.faultCode) lines.push({ code: label, y, meaning: [] });
        else if (lines.length) {
            const row = lines.at(-1);
            // At a partially clipped edge a field can be visible without its DTC glyphs.
            // It must not be attributed to the preceding interior row.
            if (Math.abs(row.y - y) > CODE_LIST.step / 2) return;
            if (size === SIZE.compact && /^0x[0-9A-F]{2}$/.test(label)) row.flag = label;
            else if (size === SIZE.label) row.badge = label;
            else if (size === SIZE.description && options && options.font === FONT.value) row.meaning.push(label);
        }
    };
    function picture(content) {
        lines = [];
        grid.update({ page: 'faults', pages: [['faults', 'Fault codes']], content, language: 'en' });
        return lines;
    }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-fault-catalog-'));
    const report = { rows: 0, defaultRows: 0, scrolled: new Set(), exact: 0, unavailable: 0, different: 0, drawFailures: 0, examples: [], gaps: [],
        concise: fs.existsSync(path.join(runtime, 'package/renderer/fault-label.js')), reformatted: 0, clipped: 0 };
    if (verifyAvailable || mode === 'short') assert(report.concise, 'release is missing the concise fault label renderer');
    if (mode === 'short') report.short = {
        lookup: shortLabelOracle(), known: 0, unavailable: 0, undefined: 0, addresses: new Set(), codes: new Set(),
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
    assert.equal(report.scrolled.size, addresses.size, 'not every reference address exercised fractional scrolling');
    console.log('Reference ' + scanner + '@' + manifest.version + ', ' + variants.size + ' variants, ' +
        Object.keys(identities).length + ' identities, ' + addresses.size + ' addresses, ' + Object.keys(records).length + ' address overrides.');
    console.log('Default list displayed ' + report.defaultRows + ' pending or confirmed entries from the mixed-status fixture.');
    console.log('Verified fractional fault-code scrolling across the page boundary for ' + report.scrolled.size + ' reporting addresses.');
    if (report.short) {
        const { known, unavailable, undefined: withoutDefinition } = report.short;
        assert.equal(report.rows, REFERENCE_ROWS, 'missing reference rows');
        assert.equal(withoutDefinition, UNDEFINED_ROWS, 'undefined reference rows must remain visible');
        assert(known >= BUILT_IN_MIN_ROWS, 'lost previously documented module/code coverage: ' + known + '/' + BUILT_IN_MIN_ROWS);
        assert(report.short.codes.size >= 238 && report.short.addresses.size >= 28, 'lost documented DTC or module coverage');
        assert.equal(known + unavailable + withoutDefinition, report.rows, 'uncounted rows');
        console.log('Scanner-free rendered rows: ' + known + ' verified code-specific short labels, ' +
            unavailable + ' missing a definition present in the reference, ' + withoutDefinition +
            ' also undefined in the reference, ' + report.rows + ' total.');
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
    if (report.different || report.drawFailures || report.unavailable !== report.gaps.length ||
        report.exact !== report.rows - report.gaps.length) {
        throw new Error('Some usable reference definitions are missing, differ, or did not render.');
    }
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
