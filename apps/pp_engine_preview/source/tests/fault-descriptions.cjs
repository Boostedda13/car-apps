'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { deflateRawSync } = require('node:zlib');
const Faults = require('../package/data/faults');
const { translator } = require('../package/data/language');
const { ReadOnlyDiag, check } = require('../package/data/kit/readonly-diag');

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
    assert.match(all(0x21).codes[1].meaning, /Front radar - driver assistance message missing/);
});

test('A truncated reply retains each complete DTC and never invents missing code or status bytes', async (t) => {
    const { faults, all } = fixture(t, new Map([
        [0x12, Buffer.concat([dtcs(0x1D2404), Buffer.from('1D2402', 'hex')])],
        [0x40, Buffer.concat([dtcs(0x8044FC), Buffer.from('80', 'hex')])],
        [0x78, Buffer.concat([dtcs(), Buffer.from('CAFE', 'hex')])],
        [0xE9, Buffer.concat([dtcs(), Buffer.from('123456', 'hex')])],
    ]), new Map());
    await faults.start();
    assert.equal(faults.result.count, 4);
    assert.equal(faults.result.incomplete, 4);
    const engine = all(0x12);
    assert.equal(engine.codes.length, 2);
    const missingStatus = engine.codes.find((row) => row.code === '1D2402');
    assert.equal(missingStatus.meaning, 'Thermostat circuit - short to ground');
    assert.equal(missingStatus.status, null);
    assert.equal(missingStatus.flag, '--');
    assert.deepEqual(all(0x40).codes.map((row) => row.code), ['8044FC']);
    assert.equal(all(0xE9).codes[0].context, 'ECU 0xE9 - status unavailable');
    assert(!faults.result.units.some((unit) => unit.address === 0x78));
});

test('Agreed variant text fills in a missing identity without overriding an unfamiliar reported identity', async (t) => {
    const identities = new Map();
    const { faults, write, all } = fixture(t, new Map([[0x40, dtcs(0xEF1212)], [0x18, dtcs(0xEF1212)]]), identities);
    write('fault-texts.pack', pack({ 'tables/unidentified/40.json': { EF1212: 'Owner catalog component - signal missing' } }, {}));
    await faults.start();
    assert.equal(all(0x40).codes[0].meaning, 'Owner catalog component - signal missing');
    assert.equal(all(0x18).codes[0].meaning, 'Description unavailable');
    identities.set(0x40, Buffer.from('62f150ffeedd', 'hex'));
    await faults.start();
    assert.equal(all(0x40).codes[0].meaning, 'Description unavailable');
});

test('Unmapped faults report the actual ECU and supported UDS status without assigning a component failure', async (t) => {
    function reply(mask, statuses) {
        return Buffer.from([0x59, 0x02, mask, ...statuses.flatMap((status, i) => [0xEF, 0xFF, i, status])]);
    }
    const { faults, all } = fixture(t, new Map([
        [0x40, reply(0xFF, [0x01, 0x80, 0x04, 0x08, 0x02, 0x20, 0x10, 0x40, 0x00])],
        [0xE9, reply(0x08, [0x08, 0x01])],
    ]), new Map());
    await faults.start();
    const rows = [];
    let page = all(0x40);
    for (;;) {
        rows.push(...page.codes);
        if (!page.codeNext) break;
        faults.action('next');
        page = faults.view(Date.now(), null, null).faults;
    }
    assert(rows.every((row) => row.meaning === 'Description unavailable'));
    assert.deepEqual(rows.map((row) => row.context), [
        'Body controller - active fault', 'Body controller - warning lamp requested',
        'Body controller - pending fault', 'Body controller - confirmed fault',
        'Body controller - failed this cycle', 'Body controller - failed since clearing',
        'Body controller - test incomplete since clearing', 'Body controller - test incomplete this cycle',
        'Body controller - no supported status flags',
    ]);
    assert.deepEqual(all(0xE9).codes.map((row) => row.context), [
        'ECU 0xE9 - confirmed fault', 'ECU 0xE9 - no supported status flags',
    ]);
    assert.deepEqual(rows.map((row) => row.label), [
        'ACTIVE', 'WARNING LAMP', 'PENDING', 'STORED', 'CYCLE FAIL', 'HISTORY', 'INCOMPLETE', 'INCOMPLETE', 'NO FLAGS',
    ]);
    assert.deepEqual(rows.map((row) => row.status), [0x01, 0x80, 0x04, 0x08, 0x02, 0x20, 0x10, 0x40, 0x00]);
    assert.equal(translator('es')(rows[3].context), 'Módulo de carrocería - falla confirmada');
});

test('manual scan collects every supported status and all unique DTCs in repeated ECU replies', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let receive, requestCount = 0;
    const statuses = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];
    const signals = {
        async proxy() { return {}; },
        async on(proxy, event, handle) { receive = handle; },
        async onAvailable(proxy, handle) { handle(true); },
        async call(proxy, event, request) {
            requestCount++;
            assert.equal(event, 'sendTasuRequest');
            assert.equal(request.targetAddress, 0xDF);
            assert.equal(request.serviceID, 0x19);
            assert.deepEqual(Array.from(request.udsData), [0x02, 0xFF]);
            const header = Array(9).fill(0);
            header[6] = 0x40;
            const matching = statuses.filter((status) => status & request.udsData[1]);
            receive({ udsResponse: header.concat([0x59, 0x02, 0xFF], matching.flatMap((status) => [0xAB, 0x01, status, status])) });
            receive({ udsResponse: header.concat([0x7F, 0x19, 0x22]) });
            header[6] = 0x18;
            for (const bytes of [
                '590201 EF010101 EF010201 EF010301',  // initially all three report active
                '590208 EF010209 EF010401 EF0105',    // changed status, unsupported bit, truncated status
                '590208 EF010209 EF010401 EF0105',    // repeated frame
                '590220 EF010520 EF0106',             // status supplied for a previously truncated DTC
                '590220 EF0101',                      // statusless repeat cannot overwrite known 0x01
                '5902FF BB', '5902FF BBAA',           // neither fragment identifies a code
                '5902FF', '7F1931',                   // late empty report or refusal cannot erase records
            ]) {
                receive({ udsResponse: header.concat(Array.from(Buffer.from(bytes.replace(/ /g, ''), 'hex'))) });
            }
            return 'REQUEST_PENDING';
        },
    };
    const link = await new ReadOnlyDiag(signals, { info() {}, warn() {}, error() {} }).init();
    const replies = link.scanFaults(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(4100);
    const result = await replies;
    assert.equal(requestCount, 1);
    assert.deepEqual(Array.from(result.get(0x40).dtcs.values(), (record) => record.status), statuses);
    const { faults, all } = fixture(t, result, new Map());
    await faults.start();
    assert.equal(faults.result.read, 2);
    assert.equal(faults.result.incomplete, 1);
    assert.equal(faults.result.count, 14);
    const page = all(0x18);
    faults.action('next');
    const rows = page.codes.concat(faults.view(Date.now(), null, null).faults.codes);
    assert.deepEqual(rows.map(({ code, label, flag }) => [code, label, flag]), [
        ['EF0101', 'ACTIVE', '0x01'], ['EF0103', 'ACTIVE', '0x01'], ['EF0102', 'STORED', '0x09'],
        ['EF0104', 'NO FLAGS', '0x01'], ['EF0105', 'HISTORY', '0x20'], ['EF0106', 'STATUS UNKNOWN', '--'],
    ]);
    assert.throws(() => check(0xDF, 0x19, [0x02, 0x0C], true), /read-only/);
    assert.throws(() => check(0xDF, 0x14, [0xFF, 0xFF, 0xFF], true), /read-only/);
});

test('an empty module reply and an incomplete scan are distinct on the results screen', async (t) => {
    const replies = new Map([[0x40, Buffer.from('5902ff', 'hex')]]);
    const { faults } = fixture(t, replies, new Map());
    await faults.start();
    assert.equal(faults.view(Date.now(), null, null).faults.message, 'No codes reported by the responding modules');
    replies.set(0x61, Buffer.from('7f1931', 'hex'));
    await faults.start();
    assert.equal(faults.view(Date.now(), null, null).faults.message, 'Scan incomplete. No codes in complete replies.');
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

test('unlisted faults get the reporting unit family only at unambiguous addresses', async (t) => {
    const families = [
        [0x08, 'Radar'], [0x0D, 'Tailgate'], [0x1D, 'Fuel tank'], [0x28, 'Radar'],
        [0x2C, 'Parking assistance'], [0x43, 'Headlight control'], [0x44, 'Headlight control'],
        [0x45, 'Driver monitoring camera'], [0x5E, 'Gear selector'], [0x67, 'iDrive controller'],
        [0x6D, 'Seat control'],
    ];
    const ambiguous = [0x20, 0x23, 0x2A, 0x38, 0x39];
    const addresses = families.map(([address]) => address).concat(ambiguous);
    const replies = new Map(addresses.map((address) => [address, dtcs(0xEF1234)]));
    const identities = new Map();
    const { faults, write, all } = fixture(t, replies, identities);
    await faults.start();
    for (const [address, name] of families) assert.equal(all(address).codes[0].context, name + ' - confirmed fault');
    for (const address of ambiguous) {
        assert.equal(all(address).codes[0].context, 'ECU 0x' + address.toString(16).toUpperCase() + ' - confirmed fault');
    }

    // An exact identity supplied by the owner takes priority over a family or an ambiguous address.
    identities.set(0x38, Buffer.from('62f15000abcd', 'hex'));
    write('fault-texts.json', JSON.stringify({ modules: { '38:00ABCD': { name: 'Owner suspension controller' } } }));
    await faults.start();
    assert.equal(all(0x38).codes[0].context, 'Owner suspension controller - confirmed fault');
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
    assert.deepEqual(all(0x40).codes.map((entry) => entry.meaning), ['Scoped variant description']);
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
