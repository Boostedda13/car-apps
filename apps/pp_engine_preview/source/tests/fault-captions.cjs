'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { PAGES } = require('../package/data/catalog');
const Faults = require('../package/data/faults');
const { ContentGrid } = require('../package/renderer/pages');
const { FONT, SIZE } = require('../package/renderer/theme');

const headUnitJoke = 'Have you tried turning me off and on?';
const roofJoke = 'The roof forgot where the sky is.';
const catalystJoke = 'Fix your shit.';
const jokes = new Set([headUnitJoke, roofJoke, catalystJoke]);

async function scan(t, cases, overrides = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-fault-captions-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const data = path.join(root, 'oap_12240', 'data');
    fs.mkdirSync(data, { recursive: true });
    if (Object.keys(overrides).length) {
        fs.writeFileSync(path.join(data, 'fault-texts.json'), JSON.stringify({ codes: overrides }));
    }
    const replies = new Map();
    for (const [address, code, status = 0x08] of cases) {
        if (!replies.has(address)) replies.set(address, [0x59, 0x02, 0xff]);
        replies.get(address).push(...Buffer.from(code, 'hex'), status);
    }
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) { check(); return replies; },
        async identifyFaultUnits(check) { check(); return new Map(); },
    }, data, () => null);
    await faults.start();
    return faults;
}

function paint(t, faults, address, language = 'en') {
    faults.action('fault-unit:' + address);
    const content = faults.update(Date.now());
    const grid = new ContentGrid(1);
    const draws = t.mock.method(grid.recording, 'text');
    const boxes = t.mock.method(grid.recording, 'strokeRoundRect');
    const state = { page: 'faults', pages: PAGES, language, content };
    assert.equal(grid.update(state), true);
    const words = draws.mock.calls.map(({ arguments: [text, x, y, size, color, options] }) =>
        ({ text, x, y, size, color, font: options && options.font }));
    assert.equal(grid.update(state), false, 'an unchanged frame should reuse the same drawing');
    assert.equal(draws.mock.calls.length, words.length);
    return {
        rows: content.faults.codes,
        words,
        boxes: boxes.mock.calls.map(({ arguments: [x, y, w, h] }) => ({ x, y, w, h })),
        grid,
    };
}

test('rare captions render below the real fault description and stay within their own row', async (t) => {
    const cases = [
        [0x63, 'E1C440', 'Head unit - reset', headUnitJoke],
        [0x56, '030220', 'Sunroof - system not normalised', roofJoke],
        [0x12, '180001', 'Catalytic converter - efficiency low', catalystJoke],
    ];
    const faults = await scan(t, cases.map(([address, code]) => [address, code]));
    for (const [address, code, meaning, remark] of cases) {
        const { rows, words, boxes, grid } = paint(t, faults, address);
        assert.equal(rows[0].meaning, meaning);
        assert.equal(rows[0].remark, remark);
        assert(words.some((word) => word.text === code && word.size === SIZE.faultCode));
        assert(words.some((word) => word.text === '0x08'));
        const primary = words.find((word) => word.text === meaning);
        const caption = words.find((word) => word.text === remark);
        assert(primary && caption);
        assert.equal(primary.size, SIZE.description);
        assert.equal(primary.font, FONT.value);
        assert.deepEqual(words.filter((word) => jokes.has(word.text)), [caption]);
        assert.equal(caption.x, primary.x);
        assert.equal(caption.font, FONT.value);
        assert.equal(caption.size, SIZE.caption);
        assert(caption.y - caption.size >= primary.y, 'caption intersects the primary diagnosis');
        const rightEdge = caption.x + grid.recording.textWidth(caption.text, caption.size, { font: caption.font });
        assert(boxes.some((box) => box.h === 120 && box.x < primary.x && box.y < primary.y &&
            rightEdge < box.x + box.w && caption.y < box.y + box.h));
        assert.deepEqual(paint(t, faults, address).words.filter((word) => jokes.has(word.text)), [caption]);
    }
});

test('unrelated overrides, other modules, unlisted codes and safety faults keep the diagnosis alone', async (t) => {
    const faults = await scan(t, [[0x63, 'E1C440'], [0x40, 'E1C440'], [0x56, 'EFFFFF'],
        [0x01, '930949'], [0x29, '48069A'], [0x18, '180001'], [0x12, '26F500']], {
        '63:E1C440': 'Auxiliary display - short circuit',
        '18:180001': 'Catalytic converter - efficiency below threshold',
        '12:26F500': 'SCR catalyst - NOx efficiency not below threshold',
    });
    for (const [address, display] of [
        [0x63, 'Auxiliary display - short circuit'], [0x40, 'Description unavailable'],
        [0x56, 'Description unavailable'], [0x01, 'Driver knee airbag - short to ground'],
        [0x29, 'ABS supply - voltage too low'], [0x18, 'Catalytic converter - efficiency below threshold'],
        [0x12, 'SCR catalyst - NOx efficiency not below threshold'],
    ]) {
        const { rows, words } = paint(t, faults, address);
        assert(!rows[0].remark, rows[0].code);
        assert(words.some((word) => word.text === display));
        assert(!words.some((word) => jokes.has(word.text)));
    }
});

test('the catalyst caption belongs to the efficiency finding, including in Spanish', async (t) => {
    const faults = await scan(t, [[0x12, '180001', 0x01], [0x12, '26F500', 0x04]], {
        '12:180001': 'Catalytic converter efficiency test - battery voltage low',
    });
    assert.deepEqual(paint(t, faults, 0x12).rows.map((row) => row.code), ['26F500']);
    faults.action('toggle-entries');
    const { rows, words } = paint(t, faults, 0x12);
    const battery = rows.find((row) => row.code === '180001');
    const scr = rows.find((row) => row.code === '26F500');
    assert.equal(battery.meaning, 'Catalytic converter efficiency test - battery voltage low');
    assert(!battery.remark);
    assert.equal(scr.meaning, 'SCR catalyst - NOx efficiency low');
    assert.equal(scr.remark, catalystJoke);
    assert.deepEqual(words.filter(({ text }) => text === catalystJoke).map(({ text }) => text), [catalystJoke]);
    const spanish = paint(t, faults, 0x12, 'es');
    assert.equal(spanish.words.filter(({ text }) => text === 'Arregla esa mierda.').length, 1);
    assert(!spanish.words.some(({ text }) => text === catalystJoke));
});

test('a long valid catalyst diagnosis keeps both lines and a dim status keeps the diagnosis alone', async (t) => {
    const long = 'Catalytic converter downstream bank one after closed-loop adaptation on the previous ' +
        'operating cycle - efficiency below threshold';
    const faults = await scan(t, [[0x12, '180001'], [0x56, '030220', 0x10], [0x63, 'E1C440', 0x00]], {
        '12:180001': long,
    });
    const { rows, words } = paint(t, faults, 0x12);
    assert.equal(rows[0].meaning, long);
    assert.equal(rows[0].remark, catalystJoke, 'this diagnosis must be eligible before the renderer checks space');
    const lines = words.filter((word) => word.size === SIZE.description && word.font === FONT.value);
    assert.equal(lines.length, 2);
    assert.match(lines[0].text, /^Catalytic converter/);
    assert.match(lines[1].text, /efficiency below threshold$/);
    assert(!words.some((word) => jokes.has(word.text)));
    assert.deepEqual(paint(t, faults, 0x56).rows, []);
    assert.deepEqual(paint(t, faults, 0x63).rows, []);
    faults.action('toggle-entries');
    for (const [address, meaning, badge] of [[0x56, 'Sunroof - system not normalised', 'INCOMPLETE'],
        [0x63, 'Head unit - reset', 'NO FLAGS']]) {
        const view = paint(t, faults, address);
        assert.equal(view.rows[0].meaning, meaning);
        assert(!view.rows[0].remark);
        assert(view.words.some((word) => word.text === meaning));
        assert(view.words.some((word) => word.text === badge));
        assert(!view.words.some((word) => jokes.has(word.text)));
    }
});
