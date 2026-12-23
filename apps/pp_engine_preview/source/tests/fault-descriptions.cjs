'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { deflateRawSync } = require('node:zlib');
const Faults = require('../package/data/faults');

function fixture(t, replies, identities) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-fault-descriptions-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const requests = [];
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) { check(); requests.push('scan'); return replies; },
        async identifyFaultUnits(check) { check(); requests.push('identify'); return identities; },
    }, directory, () => null);
    function write(file, data) {
        const destination = path.join(directory, file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, data);
        return destination;
    }
    function all(address) {
        faults.action('fault-unit:' + address);
        return faults.view(Date.now(), null, null).faults;
    }
    return { faults, requests, write, all };
}

function dtcs(...codes) {
    const bytes = codes.flatMap((code) => [(code >> 16) & 0xFF, (code >> 8) & 0xFF, code & 0xFF, 0x08]);
    return Buffer.from([0x59, 0x02, 0xFF, ...bytes]);
}

function pack(files, split) {
    let offset = 0;
    const index = { files: {}, split };
    const sections = Object.entries(files).map(([name, value]) => {
        const section = deflateRawSync(JSON.stringify(value));
        index.files[name] = [offset, section.length];
        offset += section.length;
        return section;
    });
    const directory = deflateRawSync(JSON.stringify(index));
    const header = Buffer.alloc(12);
    header.write('MGUPACK1');
    header.writeUInt32LE(directory.length, 8);
    return Buffer.concat([header, directory, ...sections]);
}

test('Known body controller descriptions attach to the full code without an SGBD reply', async (t) => {
    const { faults, requests, all } = fixture(t, new Map([
        [0x40, dtcs(0x80411B, 0x8044FC, 0xEF1234)], [0x21, dtcs(0x8044FC, 0xD16DEC)],
    ]), new Map([[0x40, Uint8Array.from([0x62, 0xF1, 0x51, 0x12, 0x34, 0x56])]]));
    await faults.start();
    assert.deepEqual(requests, ['scan', 'identify']);
    assert.equal(all(0x40).heading, 'Body controller · 0x40');
    assert.deepEqual(all(0x40).codes.map((entry) => entry.code), ['80411B', '8044FC', 'EF1234']);
    assert.match(all(0x40).codes[0].meaning, /antenna circuit/);
    assert.match(all(0x40).codes[1].meaning, /LIN bus 2/);
    assert.equal(all(0x40).codes[2].meaning, 'Description unavailable');
    assert.equal(all(0x21).codes[0].meaning, 'Description unavailable');
    assert.match(all(0x21).codes[1].meaning, /front radar/);
});

test('each manual scan resolves a colliding transfer-case DTC against the identity from that scan', async (t) => {
    const identities = new Map();
    const { faults, all } = fixture(t, new Map([[0x19, dtcs(0x440105)]]), identities);
    identities.set(0x19, Buffer.from('62f1500f1480', 'hex'));
    await faults.start();
    assert.match(all(0x19).codes[0].meaning, /calibration fault/);

    identities.set(0x19, Buffer.from('62f1500f29e0', 'hex'));
    await faults.start();
    assert.match(all(0x19).codes[0].meaning, /internal monitor/);

    identities.clear();
    await faults.start();
    assert.equal(all(0x19).codes[0].meaning, 'Description unavailable');
});

test('Private scoped folder tables prefer exact identity and the owner can override or import a text export', async (t) => {
    const { faults, requests, write, all } = fixture(t, new Map([
        [0x40, dtcs(0x123401, 0x123402, 0x123403, 0x123404)], [0x12, dtcs(0x123402, 0x123411, 0x123412)],
    ]), new Map([[0x40, Uint8Array.from([0x62, 0xF1, 0x50, 0x00, 0xAB, 0xCD])]]));
    write('fault-texts.json', JSON.stringify({ modules: { '0x40:0xabcd': { name: 'Owner ECU', codes: { '0x123401': 'Owner revision text' } } },
        codes: { '0x40:0x123402': 'Owner address text' } }));
    write('fault-texts.txt', '123412 -> Unscoped text\n/// DME [0x12] – Engine ///\n123402 -> Owner DME résumé\n/// UNKNOWN ///\n123412 -> Wrong ECU text');
    write('fault-texts/sgbd_index.json', JSON.stringify({ '40 00abcd': 'BDC_G11' }));
    write('fault-texts/tables/variant/bdc_g11.json', JSON.stringify({ '123402': 'Not the override', '123403': 'Exact DTC variant' }));
    write('fault-texts/texts/BDC_G11.json', JSON.stringify({ '123404': 'Legacy variant description' }));
    write('fault-texts/dtc_texts.json', JSON.stringify({ '40:123403': 'Generic address DTC' }));
    write('fault-texts/code_texts.json', JSON.stringify({ '123411': { '12': 'Address-specific meaning' }, '123412': 'Unscoped global text' }));
    await faults.start();
    assert.deepEqual(requests, ['scan', 'identify']);
    assert.equal(all(0x40).heading, 'Owner ECU · 0x40 · 00ABCD');
    assert.deepEqual(all(0x40).codes.map((entry) => entry.meaning), ['Owner revision text', 'Owner address text', 'Exact DTC variant', 'Legacy variant description']);
    assert.deepEqual(all(0x12).codes.map((entry) => entry.meaning), ['Owner DME resume', 'Address-specific meaning', 'Description unavailable']);
});

test('Private packed tables load only relevant sections and leave unknown or oversized descriptions unavailable', async (t) => {
    const { faults, requests, write, all } = fixture(t, new Map([
        [0x40, dtcs(0x123401, 0x123401)], [0x61, dtcs(0x123401, 0xAABBCC)],
    ]), new Map([[0x40, Buffer.from([0x62, 0xF1, 0x50, 0x00, 0xAB, 0xCD])]]));
    write('fault-texts.pack', pack({
        'sgbd_index.json': { '40 00ABCD': 'BDC_G11' },
        'unit_names.json': { BDC_G11: 'Packed module name' },
        'tables/variant/bdc_g11.json#12': { '123401': 'Scoped variant description' },
        'tables/addr/40.json#12': { '123401': 'Address-wide meaning' },
        'tables/addr/61.json#12': { '123401': 'Same code, different unit' },
        'tables/addr/61.json#AA': { AABBCC: 'A'.repeat(400 * 1024) },
        'tables/codes.json#AA': { AABBCC: 'Description from a different unit' },
    }, { 'tables/variant/bdc_g11.json': true, 'tables/addr/40.json': true, 'tables/addr/61.json': true, 'tables/codes.json': true }));
    write('fault-texts/sgbd_index.json', JSON.stringify({ '61 00EEFF': 'ATM' }));
    write('fault-texts/tables/addr/61.json', JSON.stringify({ '123401': 'Description unavailable' }));
    await faults.start();
    assert.deepEqual(requests, ['scan', 'identify']);
    assert.equal(all(0x40).heading, 'Packed module name · 0x40 · 00ABCD');
    assert.deepEqual(all(0x40).codes.map((entry) => entry.meaning), ['Scoped variant description', 'Scoped variant description']);
    assert.deepEqual(all(0x61).codes.map((entry) => entry.meaning), ['Same code, different unit', 'Description unavailable']);
    write('fault-texts.pack', 'Bad pack');
    await faults.start();
    assert.equal(all(0x40).codes[0].meaning, 'Description unavailable');
    assert.equal(all(0x61).codes[0].meaning, 'Description unavailable');
});

test('A catalog in the app serves the right ECU without a scanner and preserves owner overrides', async (t) => {
    const code = 0x123401;
    const identity = Buffer.from('62f15000abcd', 'hex');
    const { faults, write, all } = fixture(t,
        new Map([[0x40, dtcs(code, 0x123402)], [0x61, dtcs(code)], [0x19, dtcs(code)]]),
        new Map([[0x40, identity], [0x61, identity]]));
    const packaged = write('test-resource.pack', pack({
        'pp_catalog.json': { schema: 1, precedence: 'addressOverridesFirst' },
        'sgbd_index.json': { '40 00ABCD': 'Body', '61 00ABCD': 'Telematics' },
        'texts/Body.json': { '123401': 'Body variant text', '123402': 'Second body fault' },
        'texts/Telematics.json': { '123401': 'Telematics variant text' },
        'dtc_texts.json': { '40:123401': 'Corrected body fault' },
    }, {}));
    const resource = path.resolve(__dirname, '../package/data/fault-catalog.pack');
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, flags) => open(file === resource ? packaged : file, flags));
    await faults.start();
    assert.deepEqual(all(0x40).codes.map((row) => row.meaning), ['Corrected body fault', 'Second body fault']);
    assert.equal(all(0x61).codes[0].meaning, 'Telematics variant text');
    assert.equal(all(0x19).codes[0].meaning, 'Description unavailable');

    write('fault-texts.json', JSON.stringify({ codes: { '40:123401': 'Owner body fault' } }));
    await faults.start();
    assert.deepEqual(all(0x40).codes.map((row) => row.meaning), ['Owner body fault', 'Second body fault']);
    fs.writeFileSync(packaged, 'bad pack');
    await faults.start();
    assert.deepEqual(all(0x40).codes.map((row) => row.meaning), ['Owner body fault', 'Description unavailable']);
});

test('Leaving Fault Codes during private catalog inflation retires the scan and closes its file', async (t) => {
    const { faults, write, all } = fixture(t, new Map([[0x40, dtcs(0x123401)]]),
        new Map([[0x40, Buffer.from([0x62, 0xF1, 0x50, 0x00, 0xAB, 0xCD])]]));
    write('fault-texts.pack', pack({ 'tables/addr/40.json': { '123401': 'Private result' } }, {}));
    const open = fs.openSync, close = fs.closeSync;
    let retired = false;
    const files = new Set();
    t.mock.method(fs, 'openSync', (file, flags) => {
        const fd = open(file, flags);
        if (file.endsWith('/fault-texts.pack')) {
            files.add(fd);
            if (!retired) {
                retired = true;
                faults.cancel();
            }
        }
        return fd;
    });
    t.mock.method(fs, 'closeSync', (fd) => { files.delete(fd); return close(fd); });
    await faults.start();
    assert.ok(retired);
    assert.equal(files.size, 0);
    assert.equal(faults.result, null);
    assert.equal(all(0x40).codes.length, 0);
    await faults.start();
    assert.equal(files.size, 0);
    assert.equal(all(0x40).codes[0].meaning, 'Private result');
});

test('Imported names and meanings are bounded before rendering', async (t) => {
    const { faults, write, all } = fixture(t, new Map([[0x40, dtcs(0x123401)]]),
        new Map([[0x40, Buffer.from([0x62, 0xF1, 0x50, 0x00, 0xAB, 0xCD])]]));
    write('fault-texts.json', JSON.stringify({ modules: { '40:00ABCD': {
        name: 'A'.repeat(5000), codes: { '123401': 'B'.repeat(5000) },
    } } }));
    await faults.start();
    assert.equal(all(0x40).units[0].name.length, 120);
    assert.equal(all(0x40).codes[0].meaning.length, 700);
});
