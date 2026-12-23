'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const labels = require('../package/data/fault-bulletin-labels.json');
const { openCatalog } = require('../package/data/fault-catalog');

// PP DATA's short labels describe facts in BMW bulletins hosted at
// https://static.nhtsa.gov/odi/tsbs/<year>/<document>.pdf. Most module/address pairs
// also appear in https://github.com/sembsa/bmw-enet-diag/blob/4295cc10b80a3d8b5a7eeb8db32a8ef70dcb0f7c/data/known_codes.json.
const bulletins = {
    '2019/MC-10153777-9999': ['01:930A1C'],
    '2017/MC-10146769-9999': ['01:930A60'],
    // BMW SI B12 37 14 reports these downstream oxygen-sensor faults in the M3/M4 DME.
    '2014/MC-10148171-9999': ['12:12A701', '12:12A902', '12:12AA02', '12:12AB04', '12:12AC04', '12:12B302', '12:12B304'],
    '2024/MC-11008988-0001': ['12:123433'],
    '2024/MC-11005449-0001': ['12:138206', '12:138207', '12:138209', '12:138222', '12:138224',
        '12:138225', '12:13822B', '12:21B042', '12:21B043'],
    '2020/MC-10172490-9999': ['12:1D2008'],
    '2014/MC-10147706-9999': ['12:130104', '12:130108', '12:130304', '12:130308'],
    '2016/MC-10151257-9999': ['12:133B04'],
    // SI M12 04 15 identifies the petrol DME fault on the BMW Group B38/B46/B48 engines.
    '2015/MC-10147907-9999': ['12:180001'],
    '2016/MC-10147576-9999': ['12:1D2401', '12:1D2402', '12:1D2404'],
    // SI B13 01 14 documents the DDE's selective catalytic reduction fault on N47T/N57T diesels.
    '2014/MC-10149353-9999': ['12:26F500'],
    '2019/MC-10153746-9999': ['18:420598'],
    '2019/MC-10166372-9999': ['21:48214E'],
    '2016/MC-10147031-9999': ['29:48068C', '29:480AA3', '29:480AA6'],
    '2020/MC-10174024-9999': ['29:480713', '60:B7F655'],
    '2020/MC-10184593-9999': ['2C:D42DA1'],
    '2017/MC-10142931-9999': ['30:4822A6'],
    '2017/MC-10146635-9999': ['30:482394'],
    '2019/MC-10153776-9999': ['40:804417'],
    '2020/MC-10184586-9999': ['43:805A0F', '44:805B8F'],
    '2023/MC-10236232-9999': ['43:805A22'],
    '2019/MC-10166394-9999': ['45:808607'],
    '2018/MC-10153708-9999': ['60:B7F67E'],
    '2017/MC-10146550-9999': ['60:E11454'],
    '2013/MC-10150135-9999': ['61:B7F33F'],
    '2019/MC-10153772-9999': ['63:B7F8C4'],
    '2013/SB-10051999-5427': [
        '64:803200', '64:80320A', '64:803210', '64:803216', '64:80321C',
        '64:80322E', '64:803234', '64:80323A', '64:803240',
    ],
    '2018/MC-10152652-9999': ['6D:802A05', '6D:802A29', '6D:802A2A'],
};

test('bulletin labels resolve only at their documented ECU address on a clean installation', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-short-bulletins-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = path.join(root, 'oap_12255/data');
    fs.mkdirSync(directory, { recursive: true });
    const catalog = await openCatalog(directory);
    t.after(() => catalog.close());

    const cited = Object.values(bulletins).flat();
    assert.deepEqual(cited.sort(), Object.keys(labels).sort());
    for (const key of cited) {
        const [address, code] = key.split(':');
        assert.match(labels[key], /^[\w ]+ - [\w ]+$/);
        assert.equal(await catalog.forUnit(parseInt(address, 16), '').describe(code), labels[key], key);
        assert.notEqual(await catalog.forUnit(0xF7, '').describe(code), labels[key], key);
    }
    const parking = catalog.forUnit(0x64, '');
    assert.equal(await parking.describe('80320A'), 'Parking sensor - rear outer left');
    assert.equal(await parking.describe('803240'), 'Parking sensor - front outer right');
    assert.equal(await catalog.forUnit(0x12, '').describe('1D2404'), 'Thermostat circuit - open');
    assert.equal(await catalog.forUnit(0x12, '').describe('180001'), 'Catalytic converter - efficiency low');
    assert.equal(await catalog.forUnit(0x12, '').describe('26F500'), 'SCR catalyst - NOx efficiency low');
    // The same bulletin describes the right lamp, but its number takes a different
    // meaning on another generation of that module. Keep it out of address-only labels.
    assert.equal(labels['44:805BA2'], undefined);
});
