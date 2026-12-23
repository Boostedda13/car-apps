'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { deflateRawSync } = require('node:zlib');
const Faults = require('../package/data/faults');
const { ContentGrid } = require('../package/renderer/pages');
const { SIZE } = require('../package/renderer/theme');

const ITERIO = 'iteriodev_dtcscan';
const KIT = 'dtc_scanner';

function write(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.isBuffer(data) ? data : JSON.stringify(data));
}

function pack(files) {
    const header = Buffer.alloc(12);
    header.write('MGUPACK1');
    const index = { files: {}, split: {} };
    let offset = 0;
    const parts = Object.entries(files).map(([key, value]) => {
        const bytes = deflateRawSync(JSON.stringify(value));
        index.files[key] = [offset, bytes.length];
        offset += bytes.length;
        return bytes;
    });
    const directory = deflateRawSync(JSON.stringify(index));
    header.writeUInt32LE(directory.length, 8);
    return Buffer.concat([header, directory, ...parts]);
}

function car(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-installed-catalog-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const data = path.join(root, 'oap_12205', 'data');
    fs.mkdirSync(data, { recursive: true });
    const registry = (id) => path.join(root, 'oap_12201', 'data', 'apps', id + '.json');
    const source = (uid) => path.join(root, 'oap_' + uid, 'source');
    function install(id, uid, files) {
        write(registry(id), { appId: id, userId: uid });
        write(path.join(source(uid), 'package.json'), { name: id });
        for (const [file, value] of Object.entries(files)) write(path.join(source(uid), file), value);
    }
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) {
            check();
            const record = (n) => [0xab, 0xcd, n, 8];
            return new Map([[0x18, [0x59, 2, 0xff, ...record(1), ...record(2)]],
                [0x40, [0x59, 2, 0xff, ...record(1), ...record(2), ...record(3), ...record(4)]],
                [0x29, [0x59, 2, 0xff, ...record(1)]]]);
        },
        async identifyFaultUnits(check) {
            check();
            return new Map([[0x18, [0x62, 0xf1, 0x50, 0x00, 0xab, 0xcd]],
                [0x40, [0x62, 0xf1, 0x50, 0x00, 0xab, 0xcd]]]);
        },
    }, data, () => null);
    function view(address) {
        faults.action('fault-unit:' + address);
        return faults.view(Date.now(), null, null).faults;
    }
    return { registry, source, data, install, faults, view };
}

test('a fresh scan uses the registered scanners, their ECU-specific texts and the owner’s overrides', async (t) => {
    const { install, data, faults, view } = car(t);
    install(ITERIO, 12206, {
        'sgbd_index.json': { '40 00ABCD': 'Body', '18 00ABCD': 'Gearbox' },
        'unit_names.json': { Body: 'Body ECU', Gearbox: 'Transmission ECU' },
        'texts/Body.json': { ABCD01: 'Body variant text', ABCD02: 'No description', ABCD03: 'Body scan text', ABCD04: 'not available' },
        'texts/Gearbox.json': { ABCD01: 'Transmission variant text', ABCD02: 'Error' },
        'dtc_texts.json': { '40:ABCD01': 'Corrected body text' },
    });
    install(KIT, 12207, {
        'javascript/dtc_db.pack': pack({
            'sgbd_index.json': { '40 00ABCD': 'BodyAlt' },
            'tables/variant/bodyalt.json': { ABCD02: 'Second scanner variant text' },
            'tables/addr/40.json': { ABCD02: 'Less specific body text', ABCD04: 'Second scanner address text' },
            'tables/addr/18.json': { ABCD02: 'Transmission address text' },
            'tables/codes.json': { ABCD01: 'Unscoped code text' },
        }),
    });
    write(path.join(data, 'fault-texts.json'), { codes: { '40:ABCD03': 'Owner body text' } });
    await faults.start();
    assert.equal(view(0x40).heading, 'Body ECU · 0x40 · 00ABCD');
    assert.deepEqual(view(0x40).codes.map((c) => c.meaning), [
        'Corrected body text', 'Second scanner variant text', 'Owner body text', 'Second scanner address text',
    ]);
    assert.deepEqual(view(0x18).codes.map((c) => c.meaning), ['Transmission variant text', 'Transmission address text']);
    assert.equal(view(0x29).codes[0].meaning, 'Description unavailable');
});

test('owner and scanner labels keep the reported side, qualifiers and polarity on the screen', async (t) => {
    const { install, data, faults, view } = car(t);
    const definitions = [
        '0xABCD01 Right front sensor: signal wire: short to ground or open circuit',
        'The left lamp controller has reported that its output is not shorted to power.',
        'The right lamp does not report an open circuit.',
        'At 12:30 the left and right inputs no longer agreed.',
    ];
    install(ITERIO, 12206, { 'dtc_texts.json': {
        '40:ABCD01': definitions[0], '40:ABCD02': definitions[1], '40:ABCD03': definitions[2],
    } });
    write(path.join(data, 'fault-texts.json'), { codes: { '40:ABCD04': definitions[3] } });
    await faults.start();
    const grid = new ContentGrid(1);
    const calls = t.mock.method(grid.recording, 'text');
    const paint = (address) => {
        const rows = view(address).codes;
        calls.mock.resetCalls();
        grid.update({ page: 'faults', pages: [['faults', 'Fault codes']], language: 'en', content: faults.update(Date.now()) });
        const shown = [];
        for (const { arguments: [text, , , size] } of calls.mock.calls) {
            if (size === SIZE.faultCode) shown.push({ code: text, parts: [] });
            if (size === SIZE.description && shown.length) shown[shown.length - 1].parts.push(text);
        }
        assert.deepEqual(shown.map((entry) => entry.code), rows.map((entry) => entry.code));
        return shown.map((entry) => entry.parts.join(' '));
    };
    assert.deepEqual(view(0x40).codes.map((row) => row.meaning), definitions);
    assert.deepEqual(paint(0x40), [
        'Right front sensor, signal wire - short to ground or open circuit',
        'left lamp controller - its output is not shorted to power',
        definitions[2], definitions[3],
    ]);
    assert.deepEqual(paint(0x29), ['Stability control - confirmed fault']);
    const verbose = 'Parking assistance ' + 'additional diagnostic channel '.repeat(12) +
        'left rear: signal not shorted to ground';
    write(path.join(data, 'fault-texts.json'), { codes: { '40:ABCD04': verbose } });
    await faults.start();
    assert.equal(view(0x40).codes[3].meaning, verbose);
    assert.match(paint(0x40)[3], /^Parking assistance .*….*left rear - signal not shorted to ground$/);
    const passive = 'An open circuit was detected in the left front parking sensor.';
    write(path.join(data, 'fault-texts.json'), { codes: { '40:ABCD04': passive } });
    await faults.start();
    assert.equal(paint(0x40)[3], passive);
});

test('an absent or stale registration cannot take another app’s descriptions and the next scan sees a corrected installation', async (t) => {
    const { install, registry, source, faults, view } = car(t);
    const files = { 'sgbd_index.json': { '40 00ABCD': 'Body' }, 'texts/Body.json': { ABCD01: 'Current body text' } };
    install(ITERIO, 12206, files);
    install(KIT, 12207, { 'javascript/dtc_db.pack': Buffer.from('truncated') });
    fs.unlinkSync(registry(ITERIO));
    for (const entry of [null, { appId: 'unrelated', userId: 12206 }, { appId: ITERIO, userId: '12206' },
        { appId: ITERIO, userId: 12201 }]) {
        if (entry) write(registry(ITERIO), entry);
        await faults.start();
        assert.equal(view(0x40).codes[0].meaning, 'Description unavailable');
    }
    write(registry(ITERIO), { appId: ITERIO, userId: 12206 });
    write(path.join(source(12206), 'package.json'), { name: 'different_app' });
    await faults.start();
    assert.equal(view(0x40).codes[0].meaning, 'Description unavailable');
    write(path.join(source(12206), 'package.json'), { name: ITERIO });
    await faults.start();
    assert.equal(view(0x40).codes[0].meaning, 'Current body text');
    write(path.join(source(12206), 'texts/Body.json'), { ABCD01: 'Error', ABCD02: 'Reserved 6', ABCD03: 'Unused', ABCD04: 'Reserve' });
    await faults.start();
    assert.deepEqual(view(0x40).codes.map((c) => c.meaning), Array(4).fill('Description unavailable'));
    install(ITERIO, 12208, Object.assign({}, files, { 'texts/Body.json': { ABCD01: 'Updated body text' } }));
    await faults.start();
    assert.equal(view(0x40).codes[0].meaning, 'Updated body text');
});
