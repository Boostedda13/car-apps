'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { readings } = require('../src/telemetry');

const softwareRequest = [0x12, 0x22, 0xF1, 0x01];
const slotRequest = [0x12, 0x23, 0x24, 0xB0, 0, 0x60, 0xFD, 0, 1];
const software = (id) => [0x62, 0xF1, 1, ...Array(17).fill(0), 8, 0, 0, id >> 8, id & 255, 1, 0, 0];
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const activeMap = (view) => view.groups[0].controls.find((control) => control.active)?.label;

function car(t, reply, visible = () => true) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-mhd-'));
    fs.writeFileSync(path.join(directory, 'pp-settings.json'), JSON.stringify({ mhdStrip: true }));
    let receive;
    const requests = [];
    function frame(address, bytes) {
        const header = Array(9).fill(0);
        header[6] = address;
        receive({ errorCode: 'NO_ERROR', udsResponse: header.concat(bytes) });
    }
    const service = {
        sendTasuResponse: { subscribe(callback) { receive = callback; } },
        sendTasuRequest({ targetAddress, serviceID, udsData }) {
            const request = [targetAddress, serviceID, ...udsData];
            requests.push(request);
            const response = reply(request, frame);
            if (response !== null) {
                const ordinary = serviceID === 0x01 ? [0x41, udsData[0], 0] : [0x7f, serviceID, 0x31];
                frame(targetAddress, response || ordinary);
            }
            return 'REQUEST_PENDING';
        },
    };
    const features = new Features(async () => service, directory, undefined, visible);
    t.after(() => {
        features.pause();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const raw = { rpm: 800, speed: 0, stage: 'P', boost: 0, torque: 0 };
    const paint = () => features.update(readings(raw, features.page), raw, Date.now());
    const advance = async (ms) => {
        for (let elapsed = 0; elapsed < ms; elapsed += 100) {
            paint();
            await nextTurn();
            t.mock.timers.tick(Math.min(100, ms - elapsed));
            await nextTurn();
        }
        return paint();
    };
    return { features, requests, frame, paint, advance };
}

test('Engine detects Map 3 on the same visit after TASU drops the first software reply', async (t) => {
    let softwareQueries = 0;
    const { advance, requests } = car(t, (request) => {
        if (same(request, softwareRequest)) return ++softwareQueries > 1 ? software(0x5D55) : null;
        if (same(request, slotRequest)) return [0x63, 2];
    });
    let observedMap;
    for (let elapsed = 0; elapsed < 20000; elapsed += 100) {
        const { mhd } = (await advance(100)).engine;
        if (mhd.status.state === 'read') {
            assert.equal(activeMap(mhd), '3');
            observedMap = mhd.status.label;
        } else {
            assert.equal(observedMap, undefined, 'a successful startup read holds for the visit');
            assert.equal(activeMap(mhd), undefined, 'no selection before the DME confirms the slot');
        }
    }
    assert.equal(softwareQueries, 2);
    assert.equal(requests.filter((request) => same(request, slotRequest)).length, 1);
    assert.equal(requests.filter((request) => request[1] === 0x2f).length, 0);
    assert.equal(observedMap, '3');
});

test('returning to Engine reads a supported 5C64 map even when Fuel gauges are backing off and PID 0B has never run', async (t) => {
    let slot = 1;
    let foreground = false;
    const { features, requests, advance, paint } = car(t, (request) => {
        if (same(request, softwareRequest)) return software(0x5C64);
        if (same(request, slotRequest)) return [0x63, slot];
        if (request[1] === 0x01) throw new Error('Gauge service temporarily unavailable');
    }, () => foreground);
    features.action('page:fuel');
    await advance(2500); // the refused groups and single DME reads come first
    const retryAt = features.diagnostics.retryAt;
    assert(retryAt > Date.now() + 10000);
    features.action('page:engine');
    await advance(300);
    assert(!requests.some((r) => same(r, softwareRequest)), 'a hidden renderer cannot read the map');
    foreground = true;
    const detected = await advance(800);
    assert(Date.now() < retryAt);
    assert(!requests.some((r) => same(r, [0x12, 1, 0x0b])));
    assert.equal(activeMap(detected.engine.mhd), '2');
    assert.equal(detected.engine.mhd.status.state, 'read');
    features.action('page:fuel');
    slot = 3;
    features.action('page:engine');
    assert.equal(activeMap(paint().engine.mhd), undefined, 'a visit starts without the previous map highlighted');
    assert.equal(activeMap((await advance(800)).engine.mhd), '4');
    slot = 0;
    foreground = false;
    features.cancelMhdOperation();
    assert.equal(activeMap((await advance(300)).engine.mhd), undefined);
    foreground = true;
    assert.equal(activeMap((await advance(800)).engine.mhd), '1', 'focus recovery also reads the current map');
    assert.equal(requests.filter((r) => same(r, slotRequest)).length, 3);
    assert(!requests.some((r) => r[1] === 0x2f));
});

test('a waking DME can finish its software list after a real response-pending, while a valid slot still requires its own reply', async (t) => {
    const { advance, requests, frame } = car(t, (request, emit) => {
        if (same(request, softwareRequest)) {
            setTimeout(() => emit(0x12, software(0x5D55)), 3100);
            return [0x7f, 0x22, 0x78];
        }
        if (same(request, slotRequest)) return null;
    });
    assert.equal((await advance(2500)).engine.mhd.status.state, 'checking');
    assert(!requests.some((r) => same(r, slotRequest)));
    assert.equal((await advance(1000)).engine.mhd.status.state, 'connected');
    assert.equal(requests.filter((r) => same(r, slotRequest)).length, 1);
    frame(0x40, [0x63, 3]);
    assert.equal(activeMap((await advance(100)).engine.mhd), undefined, 'another ECU cannot select a map');
    frame(0x12, [0x63, 0]);
    assert.equal(activeMap((await advance(100)).engine.mhd), '1');
    assert.equal(requests.filter((r) => same(r, softwareRequest)).length, 1, 'a pending wake-up reply does not need a duplicate request');
});

test('a tap preempts an outstanding read, rejects its late reply, and retries an unconfirmed map on a fresh read', async (t) => {
    let slotReads = 0;
    const { advance, features, requests, frame } = car(t, (request) => {
        if (same(request, softwareRequest)) return software(0x5D55);
        if (same(request, slotRequest)) return ++slotReads === 1 ? null : [0x63, 3];
        if (request[1] === 0x2f) return [0x7f, 0x2f, 0x22];
    });
    await advance(300);
    assert.equal(slotReads, 1);
    features.action('mhd:1:2');
    const command = await advance(300);
    assert.equal(command.engine.mhd.status.state, 'rejected', 'the tap can dispatch before the abandoned read timeout');
    frame(0x12, [0x63, 1]);
    assert.equal(activeMap((await advance(500)).engine.mhd), undefined);
    assert.equal(slotReads, 1, 'an untagged late slot must settle before another map read');
    const recovered = await advance(15000);
    assert.equal(activeMap(recovered.engine.mhd), '4');
    assert.equal(recovered.engine.mhd.status.state, 'read');
    assert.equal(requests.filter((r) => r[1] === 0x2f).length, 1, 'the rejected command is never replayed');
});

test('an unsupported DME program is reported only when its complete software list identifies it', async (t) => {
    let identity = software(0xABCD);
    const { advance, requests, features } = car(t, (request) => {
        if (same(request, softwareRequest)) return identity;
        if (same(request, slotRequest)) return [0x7f, 0x23, 0x31];
    });
    let map = (await advance(400)).engine.mhd;
    assert.equal(map.status.state, 'readUnavailable');
    assert.equal(map.status.program, '0000ABCD');
    assert.equal(activeMap(map), undefined);
    await advance(10000);
    assert.equal(requests.filter((r) => same(r, softwareRequest)).length, 1);
    assert(!requests.some((r) => same(r, slotRequest)));

    features.select('fuel');
    identity = software(0xABCD).concat(software(0xDEAD).slice(20));
    features.select('engine');
    map = (await advance(600)).engine.mhd;
    assert.equal(map.status.state, 'readUnavailable');
    assert.equal(map.status.program, undefined, 'no one unsupported program is uniquely identified');
    assert(!requests.some((r) => same(r, slotRequest)));

    features.select('fuel');
    identity = software(0x5C64);
    features.select('engine');
    map = (await advance(1000)).engine.mhd;
    assert.equal(map.status.state, 'readUnavailable');
    assert.equal(map.status.program, undefined, 'a slot refusal on a supported program must not claim the program is unsupported');
    assert.equal(requests.filter((r) => same(r, slotRequest)).length, 1);
});
