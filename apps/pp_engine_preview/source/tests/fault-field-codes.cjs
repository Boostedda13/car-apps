'use strict';

const assert = require('node:assert/strict');
const pack = require('./support/fault-pack.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Faults = require('../package/data/faults');
const { openCatalog } = require('../package/data/fault-catalog');
const { ContentGrid } = require('../package/renderer/pages');
const { PAGES } = require('../package/data/catalog');
const { SIZE } = require('../package/renderer/theme');

// Owner's DME reply. The status byte follows each 24-bit code; it is not a component diagnosis.
const dmeReply = Buffer.from('59 02 FF 12 B3 04 23 00 01 00 50'.replace(/ /g, ''), 'hex');
const verifiedDieselIdentities = ['0F1FE8', '0F1FF0', '0F1FF4', '0F1FF8', '0F2670', '0F2674', '0F2678', '0F267C'];

function renderedLines(t, content, size) {
    const grid = new ContentGrid(1);
    const draw = t.mock.method(grid.recording, 'text');
    grid.update({ page: 'faults', pages: PAGES, language: 'en', content });
    return draw.mock.calls.filter((call) => call.arguments[3] === size).map((call) => call.arguments[0]);
}

function cleanData(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-field-dtc-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = path.join(root, 'oap_12255', 'data');
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

function inspectOtherEntries(t, faults, codeCount) {
    const normal = faults.update(Date.now());
    assert.deepEqual(normal.faults.codes, []);
    assert.deepEqual(renderedLines(t, normal, SIZE.faultCode), []);
    assert.equal(normal.faults.lastScan.count, 0);
    assert.equal(normal.faults.lastScan.codeCount, codeCount);
    assert.equal(normal.faults.controls.find((control) => control.id === 'clear-unit').disabled, true);
    faults.action('toggle-entries');
    const details = faults.update(Date.now());
    faults.action('toggle-entries');
    return details;
}

function descriptionsByCode(t, content) {
    const codes = renderedLines(t, content, SIZE.faultCode);
    const labels = renderedLines(t, content, SIZE.description);
    assert.equal(codes.length, labels.length);
    return Object.fromEntries(codes.map((code, index) => [code, labels[index]]));
}

test('neither field DME flag counts as pending or confirmed and All entries retains both diagnoses', async (t) => {
    const identities = new Map();
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) { check(); return new Map([[0x12, dmeReply]]); },
        async identifyFaultUnits(check) { check(); return identities; },
    }, cleanData(t), () => null);

    for (const [identity, internalMeaning] of [
        [null, 'Description unavailable'],
        ['0F2426', 'Description unavailable'], // gasoline ECU; must not inherit the DDE entry
        ['0F1FE8', 'Diagnostic entry - no fault assigned'],
    ]) {
        identities.clear();
        if (identity) identities.set(0x12, Buffer.from('62F150' + identity, 'hex'));
        await faults.start();
        faults.action('fault-unit:18');
        const content = inspectOtherEntries(t, faults, 2);
        const rows = content.faults.codes;
        assert.deepEqual(Object.fromEntries(rows.map(({ code, flag, label, meaning }) => [code, [flag, label, meaning]])), {
            '12B304': ['0x23', 'ACTIVE', 'Rear O2 sensor heater - open circuit'],
            '000100': ['0x50', 'INCOMPLETE', internalMeaning],
        });
        assert.deepEqual(descriptionsByCode(t, content), {
            '12B304': 'Rear O2 sensor heater - open circuit', '000100': internalMeaning,
        });
    }
});

test('full field definitions stay on the scan record while each variant renders its verified concise label', async (t) => {
    const data = cleanData(t);
    const tables = path.join(data, 'fault-texts');
    fs.mkdirSync(path.join(tables, 'texts'), { recursive: true });
    const heater = 'Heating Lambda sensor2 Bank1, Activation: Open circuit';
    const diagnostic = 'newDFC: no valid error code is applied';
    const write = (file, value) => fs.writeFileSync(path.join(tables, file), JSON.stringify(value));
    write('sgbd_index.json', { '12 0F2426': 'DME8FF_R', '12 0F1FE8': 'D83BX7C0', '12 FE1234': 'OTHER' });
    write('unit_names.json', { DME8FF_R: 'Engine', D83BX7C0: 'Engine', OTHER: 'Engine' });
    write('texts/DME8FF_R.json', { '12B304': heater });
    write('texts/D83BX7C0.json', { '000100': diagnostic });
    write('texts/OTHER.json', {
        '12B304': 'Heating Lambda sensor2 Bank2, Activation: Short circuit',
        '000100': 'Airflow sensor: Signal missing',
    });
    const identities = new Map();
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) { check(); return new Map([[0x12, dmeReply]]); },
        async identifyFaultUnits(check) { check(); return identities; },
    }, data, () => null);
    const shortHeater = 'Rear O2 sensor heater - open circuit';
    const unknown = 'Description unavailable';
    for (const [identity, meanings, labels] of [
        ['', [unknown, shortHeater], [unknown, shortHeater]],
        ['0F2426', [unknown, heater], [unknown, 'Bank 1 rear O2 sensor heater - open circuit']],
        ['0F1FE8', [diagnostic, shortHeater], ['Diagnostic entry - no fault assigned', shortHeater]],
        ['FE1234', ['Airflow sensor: Signal missing', 'Heating Lambda sensor2 Bank2, Activation: Short circuit'],
            ['Airflow sensor - Signal missing', 'Heating Lambda sensor2 Bank2, Activation - Short circuit']],
    ]) {
        identities.clear();
        if (identity) identities.set(0x12, Buffer.from('62F150' + identity, 'hex'));
        await faults.start();
        const content = inspectOtherEntries(t, faults, 2);
        assert.deepEqual(Object.fromEntries(content.faults.codes.map((row) => [row.code, row.meaning])),
            { '000100': meanings[0], '12B304': meanings[1] });
        assert.deepEqual(descriptionsByCode(t, content), { '000100': labels[0], '12B304': labels[1] });
    }
});

test('heater and signal circuit labels stay separate and diesel diagnostic entries require the reporting address and identity', async (t) => {
    const catalog = await openCatalog(cleanData(t));
    t.after(() => catalog.close());
    const engine = catalog.forUnit(0x12, '');
    assert.equal(await engine.describe('12B302'), 'Rear O2 sensor heater - short to ground');
    assert.equal(await engine.describe('12AB04'), 'Rear O2 sensor signal - open circuit');
    assert.equal(await engine.describe('12AC04'), 'Bank 2 rear O2 sensor signal - open circuit');
    for (const identity of verifiedDieselIdentities) {
        assert.equal(await catalog.forUnit(0x12, identity).describe('000100'), 'Diagnostic entry - no fault assigned');
        assert.equal(await catalog.forUnit(0x18, identity).describe('000100'), 'Description unavailable');
    }
    assert.equal(await catalog.forUnit(0x40, '').describe('12B304'), 'Description unavailable');
});

test('head-unit proximity DTC retains its incomplete flag with an identified or unidentified display', async (t) => {
    const data = cleanData(t);
    const tables = path.join(data, 'fault-texts');
    fs.mkdirSync(path.join(tables, 'texts'), { recursive: true });
    const override = 'CID HW error proximity';
    const variantMeaning = 'CID Hardware Error: Proximity';
    const label = 'Center display - proximity hardware fault';
    const records = {
        'sgbd_index.json': { '63 0F25B0': 'HU_MGU' },
        'unit_names.json': { HU_MGU: 'Head unit' },
        'dtc_texts.json': { '63:B7F901': override },
        'texts/HU_MGU.json': { B7F901: variantMeaning },
    };
    for (const [file, value] of Object.entries(records)) fs.writeFileSync(path.join(tables, file), JSON.stringify(value));

    const identities = new Map();
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) { check(); return new Map([[0x63, Buffer.from('5902FFB7F90150', 'hex')]]); },
        async identifyFaultUnits(check) { check(); return identities; },
    }, data, () => null);
    async function verify(identity, meaning, display) {
        identities.clear();
        if (identity) identities.set(0x63, Buffer.from('62F150' + identity, 'hex'));
        await faults.start();
        faults.action('fault-unit:99');
        const content = inspectOtherEntries(t, faults, 1);
        const unit = content.faults.units.find((unit) => unit.address === 0x63);
        assert.deepEqual([unit.count, unit.incompleteTests, unit.otherCodes, unit.codeCount], [0, 1, 0, 1]);
        assert.equal(content.faults.controls.find((control) => control.id === 'clear-unit').disabled, true);
        assert.deepEqual(content.faults.codes.map((row) => [row.code, row.flag, row.label, row.meaning]),
            [['B7F901', '0x50', 'INCOMPLETE', meaning]]);
        assert.deepEqual(renderedLines(t, content, SIZE.description), [display]);
        assert.deepEqual(renderedLines(t, content, SIZE.faultCode), ['B7F901']);
        assert(renderedLines(t, content, SIZE.compact).includes('0x50'));
        assert(renderedLines(t, content, SIZE.label).includes('INCOMPLETE'));
    }

    await verify('0F25B0', variantMeaning, label);
    await verify('', override, label);
    // The Store-built pack takes the maintained address-specific correction first.
    fs.rmSync(tables, { recursive: true });
    fs.writeFileSync(path.join(data, 'fault-texts.pack'), pack({
        'pp_catalog.json': { schema: 1, precedence: 'addressOverridesFirst' }, ...records,
    }));
    await verify('0F25B0', override, label);
    await verify('', override, label);
    const correctedMeaning = 'CID Hardware Error: Display power supply';
    fs.writeFileSync(path.join(data, 'fault-texts.json'), JSON.stringify({ codes: { '63:B7F901': correctedMeaning } }));
    await verify('0F25B0', correctedMeaning, 'CID Hardware Error - Display power supply');
});
