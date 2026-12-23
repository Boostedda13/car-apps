'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { PAGES } = require('../package/data/catalog');
const Faults = require('../package/data/faults');
const { ContentGrid, MODULE_LIST } = require('../package/renderer/pages');
const { SIZE } = require('../package/renderer/theme');

// The upstream demonstration uses real codes from several vehicle configurations.
// Only the twelve (address, DTC) pairs come from the demo. Here each module returns a confirmed code.
// https://github.com/cauliflowermossgrape/idrive7-apps/blob/3ae40fb10404aff273bc52d1ecc1cc597ff6256a/apps/dtc_scanner/demo.js
const referenceCases = [
    [0x12, '102A5A', /air.*temperature.*high/i],
    [0x12, '102A63', /intake air.*short.*battery/i],
    [0x40, '801CE5', /LED headlight.*overheat/i],
    [0x63, 'B7F81A', /Bluetooth.*Wi-Fi.*antenna 1.*open/i],
    [0x07, '23F86A', /high-voltage battery.*condition below/i],
    [0x3a, '222F8D', /DC\/DC converter.*temperature.*implausible/i],
    [0x14, '805506', /charging readiness.*open/i],
    [0x29, '48069A', /ABS.*voltage.*low/i],
    [0x30, '4823E8', /steering.*standby.*current/i],
    [0x78, '8012C0', /electric.*compressor.*internal/i],
    [0x18, '231802', /transmission.*PT-CAN2/i],
    [0x5d, '800A05', /camera.*calibration.*missing/i],
];

async function verifyScreen(t, cases, identities = new Map(), headings = new Map()) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-fault-screen-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const replies = new Map();
    for (const [address, code] of cases) {
        if (!replies.has(address)) replies.set(address, [0x59, 0x02, 0xff]);
        replies.get(address).push(...Buffer.from(code, 'hex'), 0x08);
    }
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(beforeSend) { beforeSend(); return replies; },
        async identifyFaultUnits(beforeSend) {
            beforeSend();
            return new Map(Array.from(identities, ([address, index]) =>
                [address, [0x62, 0xf1, 0x50, ...Buffer.from(index, 'hex')]]));
        },
    }, directory, () => null);
    const grid = new ContentGrid(1);
    const drawText = t.mock.method(grid.recording, 'text');
    let lastDraw;
    const paint = () => {
        drawText.mock.resetCalls();
        if (grid.update({ page: 'faults', pages: PAGES, language: 'en', content: faults.update(Date.now()) })) {
            lastDraw = drawText.mock.calls.map(({ arguments: [text, x, y, size] }) => ({ text, x, y, size }));
        }
        return lastDraw;
    };
    paint();
    const scan = grid.targets.find(({ id }) => id === 'scan');
    assert.ok(scan);
    const start = t.mock.method(faults, 'start');
    faults.action(scan.id);
    await start.mock.calls[0].result;

    const seen = new Set();
    const inspected = new Set();
    do {
        paint();
        const units = grid.targets.filter(({ id, offscreen }) => id.startsWith('fault-unit:') && !offscreen);
        assert.ok(units.length, 'module selections should be reachable from the scan result');
        for (const { id } of units) {
            if (inspected.has(id)) continue;
            inspected.add(id);
            faults.action(id);
            const address = Number(id.slice('fault-unit:'.length));
            const expected = new Map(cases.filter((entry) => entry[0] === address).map(([, code, match]) => [code, match]));
            do {
                const drawn = paint();
                if (headings.has(address)) assert.ok(drawn.some(({ text }) => text === headings.get(address)));
                for (const code of drawn.filter(({ size }) => size === SIZE.faultCode)) {
                    const match = expected.get(code.text);
                    assert.ok(match, id + ' unexpected or repeated DTC ' + code.text);
                    const meaning = drawn.filter(({ x, y, size }) => size === SIZE.description &&
                        x > code.x && Math.abs(y - code.y) < 45).map(({ text }) => text).join(' ');
                    assert.match(meaning, match, id + ' ' + code.text);
                    expected.delete(code.text);
                    seen.add(id + '/' + code.text);
                }
                const nextCodes = grid.targets.find(({ id }) => id === 'next');
                if (!nextCodes) break;
                faults.action(nextCodes.id);
            } while (true);
            assert.equal(expected.size, 0, id + ' missing code or unreachable detail page');
        }
    } while (grid.setModuleOffset(grid.moduleOffset + MODULE_LIST.h / 2, faults.view(Date.now()).faults.units.length));
    assert.equal(inspected.size, replies.size, 'every reporting module is reachable by scrolling');
    assert.equal(seen.size, cases.length);
}

test('Fault Codes renders each reference scan code with its module-specific meaning while scrolling the roster', async (t) => {
    await verifyScreen(t, referenceCases);
});

test('short fault labels keep the condition, direction and affected cylinder visible', async (t) => {
    await verifyScreen(t, [
        [0x12, '120208', /^Turbo boost - pressure too high$/],
        [0x12, '120308', /^Turbo boost - pressure too low$/],
        [0x12, '140101', /^Cylinder 1 - injection cut after misfire$/],
        [0x12, '140110', /^Cylinder 1 - misfire$/],
        [0x12, '140210', /^Cylinder 2 - misfire$/],
        [0x12, '1A2806', /^Cooling fan - limited operation$/],
        [0x01, '930949', /^Driver knee airbag - short to ground$/],
        [0x01, '93094F', /^Passenger knee airbag - short to ground$/],
    ]);
});

test('BMW bulletin codes render through the scrolling roster and fault pagination without an external catalog', async (t) => {
    // The codes were transcribed from the BMW/NHTSA bulletins cited next to the runtime definitions.
    // 0x29 has five results so the fourth wheel-sensor definition is reached through the code pager.
    const cases = [
        [0x01, '930C1E', /airbag.*internal/i],
        [0x06, '8031CC', /front ultrasonic.*supply short/i], [0x06, '8031CD', /rear ultrasonic.*supply short/i],
        [0x18, '4209A1', /transmission temperature.*first warning/i], [0x18, '4209A2', /temperature.*torque/i],
        [0x19, '440105', /transfer case.*calibration fault/i],
        [0x21, '7E01AA', /front radar.*visibility/i],
        [0x29, '48069A', /ABS.*voltage/i], [0x29, '480712', /left front wheel speed/i],
        [0x29, '480715', /right front wheel speed/i], [0x29, '480718', /left rear wheel speed/i],
        [0x29, '48071B', /right rear wheel speed/i], [0x40, 'D90D0D', /right exterior mirror.*LIN/i],
        [0x40, '80419A', /left high-beam.*short/i], [0x40, '8041A5', /short-circuit count exceeded/i],
        [0x53, '8067A7', /left front seat.*installed position/i], [0x56, '0302A0', /sunshade.*travel limits/i],
        [0x59, '806927', /right front seat.*installed position/i], [0x5D, '800AC8', /camera.*persistent.*calibration/i],
        [0x61, 'B7F33C', /telematics.*internal/i], [0x63, 'B7F924', /SiriusXM 360L.*unavailable/i],
        [0x6E, '802C1E', /passenger seat.*engine start/i], [0x78, 'E71459', /EDH.*heater.*AC-LIN/i],
    ];
    await verifyScreen(t, cases, new Map([[0x19, '0F1480'], [0x78, '0F2830']]),
        new Map([[0x19, 'Transfer case · 0x19 · 0F1480']]));
});

test('440105 in the LMV G70 transfer case has its own meaning and an unidentified module cannot inherit it', async (t) => {
    await verifyScreen(t, [[0x19, '440105', /internal monitor/i]], new Map([[0x19, '0F29E0']]));
    await verifyScreen(t, [[0x19, '440105', /^Description unavailable$/i]]);
});
