'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { Diagnostics, uds, obd, EGS } = require('../package/data/diagnostics');
const { readings } = require('../src/telemetry');

const DME = 0x12;
// Every live signal the car can publish for Engine. Boost is above zero, so it is trusted.
const LIVE = { rpm: 12000, speed: 6400, torque: 2447, oil: 140, coolant: 138, outside: 120, boost: 50,
    pressureUnit: 'BAR', voltage: 14.1, stage: 'D', gear: '5' };

function answer(ecu, service, bytes) {
    const id = bytes.length > 1 ? bytes[0] * 256 + bytes[1] : bytes[0];
    if (service === 1) return [0x41, id, 90, 20, 20, 20, 20, 20, 20, 20, 20];
    if (service === 0x23) return [0x7f, 0x23, 0x31];
    if (ecu === EGS && id === 0xf150) return [0x62, 0xf1, 0x50, 0x0f, 0x25, 0xd0];
    const body = [0x62];
    for (let i = 0; i < bytes.length; i += 2) body.push(bytes[i], bytes[i + 1], 16, 0);
    return body;
}

// The real page scheduler and read queue against ECUs that answer after 40 ms.
function drive(t, page, target, reply = answer) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-app-reads-'));
    let receive;
    const sent = [];
    const features = new Features(async () => ({
        sendTasuResponse: { subscribe: async (fn) => { receive = fn; } },
        sendTasuRequest: async (request) => {
            const bytes = Array.from(request.udsData);
            const id = bytes.length > 1 ? bytes[0] * 256 + bytes[1] : bytes[0];
            sent.push({ id, ecu: request.targetAddress, at: Date.now() });
            const body = reply(request.targetAddress, request.serviceID, bytes);
            if (body) setTimeout(() => receive({ errorCode: 'NO_ERROR',
                udsResponse: Buffer.from([0, 0, 0, 0, 0, 0, request.targetAddress, 0, 0, ...body]) }), 40);
            return 'NO_ERROR';
        },
    }), directory);
    t.after(() => { features.diagnostics.reset(); fs.rmSync(directory, { recursive: true, force: true }); });
    features.diagnostics.setEnabled(true);
    features.display.mhdStrip = false;
    features.page = page;
    features.clusterTarget = target;
    const paint = page === 'engine' ? 100 : target ? 200 : 500;
    let frame;
    async function run(ms, raw) {
        for (let at = 0; at < ms; at += 5) {
            if (at % paint === 0) {
                const now = typeof raw === 'function' ? raw(Date.now()) : raw;
                frame = features.update(readings(now, page), now, Date.now(), null);
            }
            for (let i = 0; i < 4; i++) await new Promise(setImmediate);
            t.mock.timers.tick(5);
        }
        return frame;
    }
    const asked = (id, since = 0) => sent.filter((request) => request.id === id && request.at >= since).length;
    return { features, sent, asked, run };
}

test('Engine asks the DME only for values the car does not already publish', async (t) => {
    const { asked, run } = drive(t, 'engine');
    const live = await run(20000, LIVE);
    for (const id of [0x33, 0x0b, 0x70, 0x87, 0x0c, 0x0d, 0x05, 0x5c, 0xa4, 0x62, 0x63, 0x46, 0x580f]) {
        assert.equal(asked(id), 0, 'live signal already covers ' + id.toString(16));
    }
    assert(asked(0x0f) > 1, 'intake temperature has no live signal');
    assert.equal(live.engine.intake, '50 °C');
    const lost = Date.now();
    const fallback = await run(14000, { outside: 120 });
    for (const id of [0x33, 0x0b, 0x0c, 0x0d, 0x05, 0x5c, 0x62, 0x63]) assert(asked(id, lost) > 0, 'fallback ' + id.toString(16));
    assert.notEqual(fallback.engine.coolant, '--');
    assert.notEqual(fallback.engine.rpm, '--');
    assert(Number.isFinite(fallback.engine.boostBar));
});

test('live boost from the first frame still lets Engine identify the gearbox', async (t) => {
    const { asked, run } = drive(t, 'engine');
    await run(5000, Object.assign({}, LIVE, { stage: undefined, gear: undefined }));
    assert(asked(0xf150) > 0);
    assert(asked(0xda2e) > 0, 'the supported gearbox then supplies the gear');
});

test('the intake fallback is read only when the standard reading is unavailable', async (t) => {
    const { asked, run } = drive(t, 'engine', null, (ecu, service, bytes) => service === 1 && bytes[0] === 0x0f ?
        [0x7f, 1, 0x12] : answer(ecu, service, bytes));
    const frame = await run(15000, LIVE);
    assert(asked(0x580f) > 0);
    assert.notEqual(frame.engine.intake, '--');
});

test('steady injection gives steady fuel flow at every repaint rate', async (t) => {
    const { features, run } = drive(t, 'fuel', 'ppdata');
    const shown = [];
    // The car's counter is polled every 600 ms and rises by 600 counts a second.
    await run(40000, (now) => {
        if (now > 1020000) shown.push(features.lph);
        return { injection: Math.floor(now / 600) * 360 % 65535, outside: 120 };
    });
    assert(shown.length > 50);
    // The DME reports 4096 counts of 0.00119209 ml/s, or 17.58 L/h.
    assert(features.flow.k > 0, 'steady flow lets the counter calibrate itself');
    assert(Math.min(...shown) > 15.8 && Math.max(...shown) < 19.4, Math.min(...shown) + ' to ' + Math.max(...shown));
});

test('Details asks for an alternative identifier only after the first choice has no value', async (t) => {
    const { DETAIL_PAGES } = require('../package/data/catalog');
    const { cards } = DETAIL_PAGES[0];
    const items = [].concat(...cards.map((card) => card.items || [])).filter((item) => !item.minus && item.candidates.length > 1);
    assert(items.length > 2);
    const wanted = new Set();
    for (const card of cards) for (const item of card.items || []) {
        for (const { request } of item.minus ? item.candidates : item.candidates.slice(0, 1)) wanted.add(request.service + '/' + request.id);
    }
    const spare = items.flatMap((item) => item.candidates.slice(1)).filter(({ request }) => !wanted.has(request.service + '/' + request.id));
    assert(spare.length > 2);
    const { features } = drive(t, 'details');
    const has = ({ request }) => features.requests(Date.now()).some((r) => r.service === request.service && r.id === request.id);
    assert(spare.every((candidate) => !has(candidate)), 'nothing has been asked yet');
    const item = items.find(({ candidates }) => spare.includes(candidates[1]));
    // The first choice was refused for good.
    features.diagnostics.records.set([DME, item.candidates[0].request.service, item.candidates[0].request.id].join('/'),
        { startedAt: Date.now(), next: Infinity, finished: true });
    assert(has(item.candidates[1]), 'the next identifier takes over');
});

function queue(t, respond) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
    let receive;
    const sent = [];
    const diagnostics = new Diagnostics(async () => ({
        sendTasuResponse: { subscribe: async (fn) => { receive = fn; } },
        sendTasuRequest: async (request) => {
            const bytes = Array.from(request.udsData);
            sent.push({ ecu: request.targetAddress, id: bytes.length > 1 ? bytes[0] * 256 + bytes[1] : bytes[0], at: Date.now() });
            if (respond(request.targetAddress, bytes)) setTimeout(() => receive({ errorCode: 'NO_ERROR', udsResponse:
                Buffer.from([0, 0, 0, 0, 0, 0, request.targetAddress, 0, 0, ...answer(request.targetAddress, request.serviceID, bytes)]) }), 40);
            return 'NO_ERROR';
        },
    }));
    t.after(() => diagnostics.reset());
    async function run(ms, requests, preferred, widget) {
        for (let at = 0; at < ms; at += 5) {
            if (at % 100 === 0) diagnostics.tick(requests, Date.now(), preferred, undefined, widget);
            for (let i = 0; i < 4; i++) await new Promise(setImmediate);
            t.mock.timers.tick(5);
        }
    }
    return { diagnostics, sent, run };
}

// A DME making 34 psi with a target of 36, above what the car's own one-byte value can hold.
const WORDS = { 0x58dd: Math.round((1000 + 2344.2) / 0.078125), 0x4205: Math.round((1000 + 1379) / 0.078125),
    0x4536: Math.round(137.9 / 0.125), 0x4651: 0x4000, 0x4201: 1000 * 25.6, 0x5658: 17500 };
function boosted(refuse = () => false) {
    return (ecu, service, bytes) => {
        if (service !== 0x22 || ecu !== DME) return answer(ecu, service, bytes);
        if (refuse(bytes)) return [0x7f, service, 0x31];
        const body = [0x62];
        for (let i = 0; i < bytes.length; i += 2) {
            const id = bytes[i] * 256 + bytes[i + 1], value = id in WORDS ? WORDS[id] : 4096;
            body.push(bytes[i], bytes[i + 1], ...(id === 0x554c ? [0] : [value >> 8, value & 255]));
        }
        return body;
    };
}
const PSI = Object.assign({}, LIVE, { pressureUnit: 'PSI' });

test('Engine and Fuel show the full boost of the DME to a tenth of a psi', async (t) => {
    const engine = drive(t, 'engine', null, boosted());
    const frame = await engine.run(10000, PSI);
    assert.equal(frame.engine.boost, '34.0 psi');
    assert(Math.abs(frame.engine.boostBar - 2.344) < 0.001);
    assert(engine.asked(0x58dd) >= 20, engine.asked(0x58dd) + ' boost reads in ten seconds');
    for (const id of [0x0b, 0x33, 0x70, 0x87, 0x4205]) assert.equal(engine.asked(id), 0, id.toString(16) + ' is not needed');
    t.mock.timers.reset();
    const fuel = drive(t, 'fuel', null, boosted());
    const shown = JSON.stringify((await fuel.run(10000, PSI)).content);
    assert(shown.includes('34.0 psi') && shown.includes('36.0 psi'), shown);
    const { actual: boost, target } = fuel.features.fuelBoost(Date.now());
    const { hp } = fuel.features.fuel(Date.now(), {});
    assert(Math.abs(boost - 2.344) < 0.001 && Math.abs(target - 2.482) < 0.001, boost + ' ' + target);
    assert(Math.abs(hp - 350) < 0.1, hp + ' bar of rail pressure');
    for (const id of [0x0b, 0x23, 0x70, 0x87, 0x4ab0]) assert.equal(fuel.asked(id), 0, id.toString(16) + ' is not needed');
});

test('a refused boost group falls back to single reads, and a refused 58DD to BMW\'s own sensor value', async (t) => {
    const grouped = (bytes) => bytes.length > 2;
    const single = drive(t, 'engine', null, boosted(grouped));
    await single.run(10000, PSI);
    assert(single.asked(0x58dd) > 5);
    assert(Math.abs(single.features.dmeBoost(Date.now()).actual - 2.344) < 0.001);
    assert.equal(single.asked(0x4205), 0);
    t.mock.timers.reset();
    const spare = drive(t, 'engine', null, boosted((bytes) => bytes[0] === 0x58));
    await spare.run(15000, PSI);
    assert(Math.abs(spare.features.dmeBoost(Date.now()).actual - 1.379) < 0.001);
});

test('an open page and the selected widget share one boost request', async (t) => {
    for (const view of ['ppdata', 'ppboost', 'ppknock', 'pppull']) {
        const { features } = drive(t, 'engine', view, boosted());
        const groups = features.requests(Date.now()).filter((r) => r.group && r.group.includes(0x58dd));
        assert.equal(groups.length, 1, view);
        t.mock.timers.reset();
    }
});

test('a gearbox that stops answering does not pause engine readings', async (t) => {
    const { sent, run } = queue(t, (ecu) => ecu !== EGS);
    const boost = uds(0x4205, 250);
    await run(60000, [uds(0x6000, 3000, EGS), uds(0xda2a, 3000, EGS), uds(0xda34, 3000, EGS),
        uds(0xda22, 3000, EGS), uds(0x413a, 3000, EGS), boost], [boost], true);
    const times = sent.filter(({ id }) => id === 0x4205).map(({ at }) => at);
    const longest = Math.max(...times.slice(1).map((at, i) => at - times[i]));
    assert(longest < 2500, 'longest engine gap ' + longest + ' ms');
    const gearbox = sent.filter(({ ecu }) => ecu === EGS).length;
    assert(gearbox > 2 && gearbox < 12, gearbox + ' gearbox attempts in a minute');
});

test('fields an answering ECU never supplies back off without a widget too', async (t) => {
    const missing = [0xa4, 0x62, 0x63];
    const { sent, run } = queue(t, (ecu, [pid]) => !missing.includes(pid));
    await run(120000, [0x0f, 0x05, 0xa4, 0x62, 0x63].map((pid) => obd(pid, 5000)), [], false);
    const late = sent.filter(({ at }) => at > 1060000);
    const wasted = late.filter(({ id }) => missing.includes(id)).length;
    assert(wasted <= 6, wasted + ' unanswered reads in the second minute');
    const intake = late.filter(({ id }) => id === 0x0f).map(({ at }) => at);
    assert(Math.max(...intake.slice(1).map((at, i) => at - intake[i])) < 9000);
});

test('a sleeping ECU is asked for everything promptly once it wakes', async (t) => {
    let awake = false;
    const { diagnostics, sent, run } = queue(t, () => awake);
    const requests = [0x0f, 0x05, 0x5c, 0x46].map((pid) => obd(pid, 5000));
    await run(120000, requests, requests, true);
    assert(sent.length < 60, 'a silent ECU is not hammered');
    awake = true;
    await run(20000, requests, requests, true);
    for (const pid of [0x0f, 0x05, 0x5c, 0x46]) assert(diagnostics.reply(obd(pid), Date.now(), 15000), pid.toString(16) + ' is back');
});

test('the queue wakes for the next due widget read instead of the next repaint', async (t) => {
    const { sent, run } = queue(t, () => true);
    const boost = uds(0x4205, 250);
    await run(20000, [boost], [boost], true);
    const gaps = sent.slice(1).map(({ at }, i) => at - sent[i].at);
    assert(Math.max(...gaps) <= 260, 'longest gap ' + Math.max(...gaps) + ' ms');
    assert(Math.min(...gaps) >= 250);
});

test('a queue timer that fires a millisecond early still sends the read that is due', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
    const diagnostics = new Diagnostics(async () => {});
    const delays = [];
    t.mock.method(global, 'setTimeout', (fn, delay) => { delays.push(delay); return { unref() {} }; });
    diagnostics.next = Date.now() + 125;
    diagnostics.run = { until: Date.now() + 400, reads: [[], []] };
    diagnostics.continueRun();
    assert(delays[0] > 125, 'Node 8 can run a timer up to 1 ms before its time');
});
