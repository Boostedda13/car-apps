'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Faults = require('../package/data/faults');
const { Diagnostics } = require('../package/data/diagnostics');

function directory(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-live-modules-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const data = path.join(root, 'oap_12255/data');
    fs.mkdirSync(data, { recursive: true });
    return data;
}

test('each actual TASU discovery and read reply updates its module before the request completes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
    const requests = [];
    let callback;
    const diagnostics = new Diagnostics(async () => ({
        sendTasuResponse: { subscribe: async (handler) => { callback = handler; } },
        async sendTasuRequest(request) { requests.push(request); return 'REQUEST_PENDING'; },
    }));
    const changes = [];
    const faults = new Faults(diagnostics, directory(t), () => null, () => {
        changes.push(faults.view(Date.now(), null, null).faults.units.map((u) => [u.address, u.status]));
    });
    const view = () => faults.view(Date.now(), null, null).faults;
    const statuses = () => view().units.map((u) => [u.address, u.status, u.count]);
    const nextTick = () => new Promise((resolve) => setImmediate(resolve));
    function frame(address, uds) {
        const header = Buffer.alloc(9);
        header[6] = address;
        callback({ udsResponse: Buffer.concat([header, Buffer.from(uds, 'hex')]) });
    }
    const done = faults.start();
    await nextTick();
    assert.deepEqual(requests.map((r) => [r.targetAddress, r.serviceID, r.udsData.toString('hex')]), [[0xdf, 0x22, 'f150']]);
    assert.equal(view().message, 'Detecting control units...');
    frame(0x40, '62F150000111');
    frame(0x18, '7F2278');
    frame(0x64, '62F150000222');
    frame(0x17, '62F155000333');          // another service's DID does not add a module
    assert.deepEqual(statuses(), [[0x40, 'Detected', 0], [0x18, 'Identification pending', 0], [0x64, 'Detected', 0]]);
    frame(0x18, '62F150000444');
    frame(0x61, '7F2231');
    faults.action('fault-unit:24');
    assert.equal(faults.selected, 0x18);
    t.mock.timers.tick(4001);
    await nextTick();
    t.mock.timers.tick(501);
    await nextTick();
    assert.deepEqual(requests.map((r) => [r.targetAddress, r.serviceID, r.udsData.toString('hex')]), [
        [0xdf, 0x22, 'f150'], [0xdf, 0x19, '02ff'],
    ]);
    assert(view().units.every((unit) => unit.status === 'Reading...'));
    frame(0x18, '7f1978');
    assert.equal(view().message, 'Response pending');
    frame(0x40, '5902ff');
    frame(0x18, '5902ff42089327');
    frame(0x61, '7f1931');
    frame(0xe9, '5902ff123456');
    frame(0x18, '7f1931');                 // late refusal cannot undo a valid read
    assert.deepEqual(statuses(), [[0x40, 'No codes reported', 0], [0x18, 'Codes received', 1],
        [0x64, 'Reading...', 0], [0x61, 'Read refused (0x31)', 0], [0xe9, 'Incomplete reply', 0]]);
    assert.equal(view().units.find((u) => u.address === 0xe9).otherCodes, 1);
    assert.equal(view().codes[0].meaning, 'Looking up description...');
    assert(view().controls.find((button) => button.id === 'clear-unit').disabled);
    t.mock.timers.tick(4001);
    await done;
    assert.equal(view().codes[0].meaning, 'Second microcontroller - excessive gradient');
    assert.deepEqual(statuses(), [[0x40, 'No codes reported', 0], [0x18, 'Checked', 1],
        [0x64, 'No fault response', 0], [0x61, 'Read refused (0x31)', 0], [0xe9, 'Incomplete reply', 0]]);
    assert.deepEqual([faults.result.count, faults.result.codeCount, faults.result.read, faults.result.incomplete], [1, 2, 3, 3]);
    assert.equal(faults.selected, 0x18);
    assert(changes.some((units) => units.some(([address, status]) => address === 0x18 && status === 'Checking descriptions...')));
    assert.equal(requests.length, 2);
    faults.action('clear-all');
    assert.equal(faults.confirmation, null, 'only the ECU with a known failure status is eligible to clear');
    faults.action('clear-unit');
    assert.deepEqual(faults.confirmation.targets.map((u) => u.address), [0x18]);
});

test('rescans retain module order and selection, retire prior responses and do not clear stale fault memory', async (t) => {
    let onRead, onIdentify, completeRead;
    const diagnostics = {
        faultScanReadyAt: 0,
        async identifyFaultUnits(check, emit) { check(); onIdentify = emit; return new Map(); },
        scanFaults(check, emit) {
            check(); onRead = emit;
            return new Promise((resolve) => { completeRead = resolve; });
        },
    };
    const faults = new Faults(diagnostics, directory(t), () => null);
    const nextTick = () => new Promise((resolve) => setImmediate(resolve));
    const view = () => faults.view(Date.now(), null, null).faults;
    const read = (address, hex) => onRead(address, Buffer.from(hex, 'hex'));
    const first = faults.start();
    await nextTick();
    read(0x12, '5902ff18000108');
    read(0x40, '5902ff');
    faults.action('fault-unit:64');
    completeRead(new Map());
    await first;
    const retired = onRead;
    const second = faults.start();
    await nextTick();
    assert.deepEqual(view().units.map((unit) => [unit.address, unit.count, unit.status]), [
        [0x12, 0, 'Reading...'], [0x40, 0, 'Reading...'],
    ]);
    assert.equal(faults.selected, 0x40);
    retired(0xed, Buffer.from('5902ffabcdef01', 'hex'));  // callback from retired scan
    onIdentify(0xec, Buffer.from('62f150abcdef', 'hex')); // callback from completed identity phase
    read(0x40, '5902ff12345659');
    read(0x40, '5902ff12345710');
    // A raw adapter can deliver a final duplicate of its last frame.
    completeRead(new Map([[0x40, Buffer.from('5902ff12345710', 'hex')]]));
    await second;
    assert.deepEqual(view().units.map((unit) => [unit.address, unit.count, unit.status]), [
        [0x12, 0, 'No fault response'], [0x40, 1, 'Checked'],
    ]);
    faults.action('fault-unit:18');
    assert(view().controls.find((button) => button.id === 'clear-unit').disabled);
    faults.action('clear-unit');
    assert.equal(faults.confirmation, null);

    const third = faults.start();
    await nextTick();
    read(0x40, '5902ffabcdef23');
    faults.cancel();
    read(0x44, '5902ff');
    completeRead(new Map([[0x44, Buffer.from('5902ff', 'hex')]]));
    await third;
    faults.action('fault-unit:64');
    assert.deepEqual(view().codes, []);
    faults.action('toggle-entries');
    assert.deepEqual(view().codes.map((code) => [code.code, code.meaning]), [['ABCDEF', 'Description unavailable']]);
    assert(!view().units.some((unit) => unit.address === 0x44));
    assert(view().controls.find((button) => button.id === 'clear-unit').disabled);
    faults.action('clear-unit');
    assert.equal(faults.confirmation, null);
});

test('110 head-unit and 146 roof records stay inspectable without counting unfinished tests as failures', async (t) => {
    const data = directory(t);
    const ids = [0x63, 0x56];
    const scans = new Map();
    const diagnostics = {
        faultScanReadyAt: 0,
        async identifyFaultUnits(check) { check(); return new Map(); },
        async scanFaults(check) { check(); return scans; },
        async clearFaults() { assert.fail('No clear was confirmed'); },
    };
    const faults = new Faults(diagnostics, data, () => null);
    const view = () => faults.update(Date.now()).faults;
    const summaries = () => view().units.map((u) => [u.address, u.count, u.incompleteTests, u.otherCodes, u.codeCount]);
    const button = (id) => view().controls.find((control) => control.id === id);
    function reply(first, total, statuses = {}) {
        const data = Buffer.alloc(3 + 4 * total);
        data.set([0x59, 0x02, 0xFF]);
        for (let i = 0; i < total; i++) {
            data.writeUIntBE(first + i, 3 + 4 * i, 3);
            data[6 + 4 * i] = Object.hasOwn(statuses, i) ? statuses[i] : 0x50;
        }
        return data;
    }
    const allCodes = (address) => {
        faults.action('fault-unit:' + address);
        const rows = [];
        for (;;) {
            const snapshot = view();
            rows.push(...snapshot.codes);
            if (!snapshot.codeNext) return rows;
            faults.action('next');
        }
    };
    scans.set(ids[0], reply(0xB7F900, 110));
    scans.set(ids[1], reply(0x030200, 146));
    await faults.start();
    assert.deepEqual(summaries(), [[0x63, 0, 110, 0, 110], [0x56, 0, 146, 0, 146]]);
    assert.equal(faults.update(Date.now()).subtitle, '0 faults · 2 modules read');
    assert.deepEqual(view().codes, []);
    assert.equal(view().message, 'No pending or confirmed faults');
    assert.equal(view().entryToggle.id, 'toggle-entries');
    faults.action('toggle-entries');
    assert.equal(faults.update(Date.now()).subtitle, '0 faults · 256 incomplete tests · 2 modules read');
    assert.deepEqual(allCodes(ids[0]).map((c) => c.code), Array.from({ length: 110 }, (_, i) => (0xB7F900 + i).toString(16).toUpperCase()));
    const roof = allCodes(ids[1]);
    assert.equal(new Set(roof.map((c) => c.code)).size, 146);
    assert(roof.every((c) => c.flag === '0x50' && c.label === 'INCOMPLETE'));
    assert(button('clear-unit').disabled);
    assert(button('clear-all').disabled);
    faults.action('clear-unit');
    faults.action('clear-all');
    assert.equal(faults.confirmation, null);

    // Most monitors remain incomplete. The recent and stored failures have
    // the highest numerical DTCs and must still appear on the first page.
    faults.action('toggle-entries');
    scans.set(ids[0], reply(0xB7F900, 110, { 109: 0x27, 108: 0x5C, 107: 0x23 }));
    await faults.start();
    assert.deepEqual(summaries(), [[0x63, 2, 107, 1, 110], [0x56, 0, 146, 0, 146]]);
    assert.equal(faults.update(Date.now()).subtitle, '2 faults · 2 modules read');
    const filtered = allCodes(ids[0]);
    assert.deepEqual(filtered.map((c) => [c.code, c.flag, c.label]),
        [['B7F96D', '0x27', 'PENDING'], ['B7F96C', '0x5C', 'CONFIRMED']]);
    faults.action('toggle-entries');
    assert.equal(faults.update(Date.now()).subtitle, '2 faults · 253 incomplete tests · 1 other code · 2 modules read');
    const head = allCodes(ids[0]);
    assert.equal(new Set(head.map((c) => c.code)).size, 110);
    assert.deepEqual(head.slice(0, 2).map((c) => [c.code, c.flag, c.label]),
        [['B7F96D', '0x27', 'ACTIVE'], ['B7F96C', '0x5C', 'PENDING']]);
    assert.equal(head[2].label, 'ACTIVE');
    assert.equal(head.at(-1).label, 'INCOMPLETE');
    assert.equal(head.find((c) => c.code === 'B7F901').label, 'INCOMPLETE');
    faults.action('clear-unit');
    assert.deepEqual(faults.confirmation.targets.map((u) => u.address), [0x63]);
    faults.action('clear-cancel');
    assert(button('clear-all').disabled);
    assert.deepEqual(new Faults(diagnostics, data, () => null).update(Date.now()).faults.lastScan,
        { schema: 2, at: faults.lastScan.at, count: 2, incompleteTests: 253, otherCodes: 1, codeCount: 256, modules: 2 });

    scans.set(ids[1], reply(0x030200, 146, { 145: 0x84 }));
    await faults.start();
    assert(!button('clear-all').disabled);
    faults.action('clear-all');
    assert.deepEqual(faults.confirmation.targets.map((u) => u.address), ids);
});

test('a previous total-only scan retains its historical record count without implying any failures', (t) => {
    const data = directory(t);
    const file = path.join(data, 'pp-last-fault-scan.json');
    const old = { at: 1700000000000, count: 256, modules: 2 };
    fs.writeFileSync(file, JSON.stringify(old));
    const faults = new Faults({ faultScanReadyAt: 0 }, data, () => null);
    assert.deepEqual(faults.update(Date.now()).faults.lastScan,
        { at: old.at, modules: 2, count: null, codeCount: 256 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), old);
});

test('every raw status byte is classified using only the bits supported by its own reply', async (t) => {
    const scans = new Map();
    const masks = [0xff, 0x08, 0x04, 0xf3, 0x50, 0x00];
    const statuses = Array.from({ length: 256 }, (_, i) => i);
    masks.forEach((mask, index) => {
        const raw = Buffer.from([0x59, 0x02, mask, ...statuses.flatMap((value) => [0xcf, 0x00, value, value])]);
        scans.set(index + 1, raw);
    });
    const faults = new Faults({
        faultScanReadyAt: 0,
        async identifyFaultUnits(check) { check(); return new Map(); },
        async scanFaults(check) { check(); return scans; },
    }, directory(t), () => null);
    await faults.start();
    const view = () => faults.view(Date.now(), null, null).faults;
    for (const [index, mask] of masks.entries()) {
        const expected = statuses.filter((value) => value & mask & 0x0c);
        const incomplete = statuses.filter((value) => !(value & mask & 0xaf) && (value & mask & 0x50)).length;
        const module = view().units[index];
        assert.deepEqual([module.count, module.incompleteTests, module.otherCodes, module.codeCount],
            [expected.length, incomplete, 256 - expected.length - incomplete, 256]);
        faults.action('fault-unit:' + (index + 1));
        const collected = [];
        for (;;) {
            const page = view();
            collected.push(...page.codes);
            if (!page.codeNext) break;
            faults.action('next');
        }
        assert.deepEqual(collected.map((row) => row.status).sort((a, b) => a - b), expected);
        for (const row of collected) {
            assert.equal(row.label, row.status & mask & 0x08 ? 'CONFIRMED' : 'PENDING');
            assert.equal(row.flag, '0x' + row.status.toString(16).toUpperCase().padStart(2, '0'));
        }
        assert.equal(view().controls.find((control) => control.id === 'clear-unit').disabled, !expected.length);
        faults.action('toggle-entries');
        assert.equal(view().codePrevious, false, 'changing filters returns to the first visible page');
        assert.equal(view().codes.length, 4);
        assert.equal(faults.result.units[index].codes.length, 256, 'a masked flag never removes a retained record');
        faults.action('toggle-entries');
    }
});

test('fractional DTC scrolling, four-row controls and live filter changes agree on the same bounded window', async (t) => {
    let receive, finish;
    const diagnostics = {
        faultScanReadyAt: 0,
        async identifyFaultUnits(check) { check(); return new Map(); },
        scanFaults(check, fn) { check(); receive = fn; return new Promise((resolve) => { finish = resolve; }); },
    };
    const faults = new Faults(diagnostics, directory(t), () => null);
    const view = () => faults.view(Date.now(), null, null).faults;
    const scroll = (offset, context = view().codeContext) => faults.action('fault-scroll:' + context + ':' + offset);
    const faultCode = (n) => 'B7F9' + n.toString(16).toUpperCase().padStart(2, '0');
    function report(address, states) {
        receive(address, Buffer.from([0x59, 0x02, 0xff, ...states.flatMap(([n, status]) => [0xb7, 0xf9, n, status])]));
    }
    const scan = faults.start();
    await new Promise(setImmediate);
    report(0x63, Array.from({ length: 11 }, (_, n) => [n, n < 9 ? 0x08 : 0x50]));
    report(0x56, [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8]]);
    const first = view().codeContext;
    scroll(0.5);
    assert.equal(view().codeCount, 9);
    assert.equal(view().codeOffset, 0.5);
    assert.deepEqual(view().codes.map((c) => c.code), [0, 1, 2, 3, 4].map(faultCode));
    faults.action('next');
    assert.equal(view().codeOffset, 4.5, 'Next starts four rows below the continuous position');
    scroll(1, first);
    assert.equal(view().codeOffset, 4.5, 'late movement from the drag cannot override the page jump');
    assert.deepEqual(view().codes.map((c) => c.code), [4, 5, 6, 7, 8].map(faultCode));
    faults.action('previous');
    assert.equal(view().codeOffset, 0.5);
    scroll(100);
    assert.equal(view().codeOffset, 5, 'a swipe fills the bottom of the pane');
    assert.equal(view().codeNext, false);
    scroll(-100);
    faults.action('next');
    assert.deepEqual(view().codes.map((c) => c.code), [4, 5, 6, 7].map(faultCode));
    faults.action('next');
    assert.equal(view().codeOffset, 8);
    assert.deepEqual(view().codes.map((c) => c.code), [faultCode(8)], 'aligned pages preserve each row exactly once');
    scroll(7.75);
    assert.equal(view().codeOffset, 7.75, 'dragging back from a partial button page moves only the requested distance');
    scroll('NaN');
    assert.equal(view().codeOffset, 7.75);
    // Live status changes hide six rows in the default view.
    report(0x63, [3, 4, 5, 6, 7, 8].map((n) => [n, 0x50]));
    assert.equal(view().codeOffset, 0);
    assert.equal(view().codeCount, 3);
    assert.deepEqual(view().codes.map((c) => c.code), [0, 1, 2].map(faultCode));

    faults.action('toggle-entries');
    assert.equal(view().codeCount, 11);
    scroll(3, first);
    assert.equal(view().codeOffset, 0, 'a late drag cannot move a different filter');
    const allContext = view().codeContext;
    scroll(3.25);
    faults.action('fault-unit:86');
    scroll(4, allContext);
    assert.equal(view().codeOffset, 0, 'a late drag cannot move a different module');
    scroll(1);
    finish(new Map());
    await scan;
    faults.action('clear-unit');
    scroll(0);
    assert.equal(view().codeOffset, 1, 'the confirmation dialog rejects gestures');
    faults.action('clear-cancel');
    const oldScan = view().codeContext;
    const second = faults.start();
    await new Promise(setImmediate);
    report(0x56, [1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, 8]));
    scroll(2, oldScan);
    assert.equal(view().codeOffset, 0, 'rescan drops prior gestures');
    scroll(2);
    assert.equal(view().codes.length, 4);
    finish(new Map());
    await second;
});

function busyScanner(t, verdicts) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
    const requests = [];
    let receive;
    const diagnostics = new Diagnostics(async () => ({
        sendTasuResponse: { subscribe(handler) { receive = handler; } },
        async sendTasuRequest({ serviceID, udsData }) {
            requests.push([serviceID, udsData.toString('hex')]);
            const verdict = verdicts.shift();
            if (verdict) return { TasuErrorEnum: verdict };
            const reply = serviceID === 0x22 ? '62f1500f2426' : '5902ff12b3040800010050';
            receive({ udsResponse: Buffer.from('000000000000120000' + reply, 'hex') });
            return 'REQUEST_PENDING';
        },
    }));
    const faults = new Faults(diagnostics, directory(t), () => null);
    async function advance(...steps) {
        for (const ms of steps) {
            await new Promise(setImmediate);
            t.mock.timers.tick(ms);
        }
        await new Promise(setImmediate);
    }
    const lateReply = () => receive({ udsResponse: Buffer.from('0000000000001800005902ffabcdef08', 'hex') });
    return { faults, requests, diagnostics, advance, lateReply };
}

test('a temporary refusal after discovery retries just the read and keeps one confirmed code', async (t) => {
    const { faults, requests, advance } = busyScanner(t, [null, 'APP_REQUEST_TEMPORARILY_NOT_ACCEPTED', 'BUSY']);
    const done = faults.start();
    await advance(4001, 501);
    assert.equal(faults.update(Date.now()).subtitle, 'Diagnostic service busy · retrying');
    assert.equal(faults.update(Date.now()).faults.canScan, false);
    await advance(1000, 2000, 4001);
    await done;
    assert.deepEqual(requests, [[34, 'f150'], [25, '02ff'], [25, '02ff'], [25, '02ff']]);
    assert.equal(faults.result.count, 1);
    assert.equal(faults.result.codeCount, 2);
    assert.equal(faults.result.finished, true);
});

test('permanent refusal shows only the error, and a manual retry can succeed', async (t) => {
    const { faults, requests, advance } = busyScanner(t, [null, 'APP_REQUEST_NOT_ALLOWED']);
    const done = faults.start();
    await advance(4001, 501);
    await done;
    const content = faults.update(Date.now());
    assert.equal(content.faults.canScan, true);
    const { ContentGrid } = require('../package/renderer/pages');
    const grid = new ContentGrid(1);
    const labels = [];
    const draw = grid.recording.text.bind(grid.recording);
    grid.recording.text = (text, ...args) => { labels.push(text); return draw(text, ...args); };
    grid.update({ page: 'faults', pages: [], language: 'en', content });
    assert(!labels.includes('Ready to scan'));
    assert(labels.includes('Diagnostic request refused · try again'));
    assert.equal(requests.length, 2);
    const retry = faults.start();
    await advance(501, 4001, 501, 4001);
    await retry;
    assert.equal(faults.result.read, 1);
});

test('leaving during a busy read cancels retries and a busy clear is never resent', async (t) => {
    const { faults, diagnostics, requests, advance } = busyScanner(t, ['BUSY', 'BUSY']);
    const done = faults.start();
    await advance(100);
    faults.cancel();
    diagnostics.reset();
    await advance(30000);
    await done;
    assert.equal(requests.length, 1);
    await assert.rejects(diagnostics.clearFaults(0x12, () => {}), /BUSY/);
    assert.deepEqual(requests, [[34, 'f150'], [20, 'ffffff']]);
});

test('clearing codes needs a stopped car, and a clear in progress ends when the car moves', async (t) => {
    let moving = false;
    let resets = 0;
    const sent = [];
    let answer;
    const diagnostics = {
        faultScanReadyAt: 0, reset() { resets++; },
        async identifyFaultUnits() { return new Map(); },
        async scanFaults() {
            return new Map([[0x12, Buffer.from('5902ff12b30408', 'hex')], [0x40, Buffer.from('5902ff12345608', 'hex')]]);
        },
        clearFaults(address, beforeSend) {
            beforeSend();
            sent.push(address);
            return new Promise((resolve) => { answer = resolve; });
        },
    };
    const faults = new Faults(diagnostics, directory(t), (now, parked) => parked && moving ? { text: 'Stop the car', tone: 'warning' } : null);
    const clearDisabled = () => faults.update(Date.now()).faults.controls.find(({ id }) => id === 'clear-all').disabled;
    await faults.start();
    assert(!clearDisabled());
    moving = true;
    assert(clearDisabled());
    faults.action('clear-all');
    assert.equal(faults.confirmation, null);

    moving = false;
    faults.action('clear-all');
    assert(faults.confirmation);
    moving = true;
    faults.update(Date.now());
    assert.equal(faults.confirmation, null, 'moving withdraws the question');
    moving = false;
    faults.action('clear-all');
    faults.action('clear-confirm');
    resets = 0;
    await new Promise(setImmediate);
    assert.deepEqual(sent, [0x12]);
    moving = true;
    faults.update(Date.now());
    assert.equal(faults.operation, null);
    assert.equal(resets, 1);
    answer([0x54]);
    await new Promise(setImmediate);
    assert.deepEqual(sent, [0x12], 'the next module is not cleared');
});

test('persistent transport contention stops after four retries and leaves Scan enabled', async (t) => {
    const { faults, requests, advance } = busyScanner(t, [null, ...Array(5).fill('BUSY')]);
    const done = faults.start();
    await advance(4001, 501, 1000, 2000, 3000, 4000);
    await done;
    const content = faults.update(Date.now());
    assert.equal(content.subtitle, 'Diagnostic service busy · try again');
    assert.equal(content.faults.canScan, true);
    assert.equal(requests.length, 6);
    assert.equal(faults.lastScan, null);
});

// Check a reused renderer through state changes, including its actual hit targets.
function headerCheck(t, faults) {
    const { ContentGrid } = require('../package/renderer/pages');
    const { FAULT_TONES } = require('../package/renderer/theme');
    const { translator } = require('../package/data/language');
    const grid = new ContentGrid(1);
    const draw = t.mock.method(grid.recording, 'text');
    return (expected, tone, enabled) => {
        const content = faults.update(Date.now());
        for (const language of ['en', 'es']) {
            draw.mock.resetCalls();
            grid.update({ page: 'faults', pages: [], language, content });
            const heading = draw.mock.calls.map((call) => call.arguments)
                .filter(([, x, y]) => y === 166 && x < 1440);
            const label = translator(language)(expected);
            if (language === 'es') assert.notEqual(label, expected, 'untranslated status ' + expected);
            assert.deepEqual(heading.map(([text,,,, color]) => [text, color]), [[label, FAULT_TONES[tone].text]]);
            assert.equal(grid.targets.some(({ id }) => id === 'scan'), enabled, expected);
            assert.equal(content.faults.canScan, enabled);
        }
    };
}

test('one localized header and the Scan target agree through busy discovery, failure and recovery', async (t) => {
    const { faults, requests, advance } = busyScanner(t, ['BUSY', null, 'APP_REQUEST_NOT_ALLOWED', null, null]);
    const check = headerCheck(t, faults);
    check('Ready to scan', 'ready', true);
    const scan = faults.start();
    check('Detecting control units...', 'info', false);
    await advance(1);
    check('Diagnostic service busy · retrying', 'warning', false);
    faults.action('scan');
    await advance(998);
    assert.equal(requests.length, 1);
    await advance(1);
    check('Detecting control units...', 'info', false);
    await advance(4001, 501);
    await scan;
    check('Diagnostic request refused · try again', 'error', true);
    const retry = faults.start();
    await advance(501, 4001, 501);
    check('Reading fault memory...', 'info', false);
    await advance(4001);
    await retry;
    assert.match(faults.status.text, /^1 fault · 1 modules? read$/);
    check(faults.status.text, 'ready', true);
    faults.action('clear-unit');
    check('Clear awaiting confirmation', 'warning', false);
    faults.action('clear-cancel');
    check(faults.status.text, 'ready', true);
    assert.deepEqual(requests.map(([sid]) => sid), [34, 34, 25, 34, 25]);
});

test('the read retry schedule stops immediately on tab exit and cannot consume a late frame', async (t) => {
    const { faults, requests, diagnostics, advance, lateReply } = busyScanner(t, [null, 'BUSY']);
    const check = headerCheck(t, faults);
    const done = faults.start();
    await advance(4001, 501);
    check('Diagnostic service busy · retrying', 'warning', false);
    faults.cancel();
    diagnostics.reset();
    await done;
    check('Previous diagnostic request still settling', 'warning', false);
    lateReply();
    assert.deepEqual(faults.result.units.map((unit) => unit.address), [0x12]);
    await advance(25001);
    check('Scan stopped', 'error', true);
    assert.equal(requests.length, 2);
    assert.equal(faults.lastScan, null);
});
