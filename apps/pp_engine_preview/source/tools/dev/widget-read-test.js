'use strict';

// Read-only check of the grouped requests listed in docs/WIDGET-REQUESTS.md. Run it on the
// car over SSH, parked and idling, with PP DATA closed and the cluster on Maps:
//   ssh -T <car> "/usr/bin/node -" < tools/dev/widget-read-test.js
// It sends only services 01, 22 and 23 from the fixed list below, one at a time. It installs
// nothing, changes no session and stops by itself. Runs on Node 8.
process.env.VSOMEIP_APPLICATION_NAME = 'pp-data-readtest-' + process.pid;
const fs = require('fs');
const ROOT = '/var/opt/pp-data-diagnostics/current/tools/pp-data-overlays/';
const TASU = 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu';
const INSTANCE = 'SystemFunctionsInternalTasuInst1';
const DME = 0x12, EGS = 0x18;
const GAP_MS = 125, REPLY_MS = 2000, LIMIT_MS = 75000, SPEED_TEST_MS = 20000;

// First timing correction address per DME software, then the cylinder of each word.
// Source: MHD 5.42 logger definitions, RamSources.java in the owner's MHD_DISASEMBLY repo.
const OLD = [1, 5, 3, 6, 2, 4], NEW = [1, 2, 3, 4, 5, 6];
const TIMING = {
    '00005C64143206': [0x600038d6, OLD], '00005C64143C05': [0x600038d6, OLD],
    '00005C64144606': [0x600038d6, OLD], '00005C64145007': [0x600038d6, OLD],
    '00005C64145A05': [0x600038ce, OLD], '00005C64146E06': [0x600038ce, OLD],
    '00005C64148205': [0x600038be, OLD], '00005C64148706': [0x600038be, OLD],
    '00005C6414C808': [0x60003864, NEW],
};

const u8 = (b, at) => b[at];
const u16 = (b, at) => b.readUInt16BE(at);
const s8 = (b, at) => b.readInt8(at);
const s16 = (b, at) => b.readInt16BE(at);
const f = (label, id, size, read, scale, offset, unit) => ({ label, id, size, read, scale, offset, unit });
const D = {
    boost: f('boost, absolute', 0x58dd, 2, u16, 0.078125, 0, 'hPa'),
    spare: f('BMW boost, absolute', 0x4205, 2, u16, 0.078125, 0, 'hPa'),
    air: f('air pressure', 0x4201, 2, u16, 0.0390625, 0, 'hPa'),
    retard: f('average retard', 0x554c, 1, s8, 0.375, 0, 'deg'),
    deviation: f('target minus boost', 0x4536, 2, s16, 0.125, 0, 'hPa'),
    wastegate: f('wastegate duty', 0x4651, 2, u16, 100 / 65536, 0, '%'),
    oilPressure: f('oil pressure, absolute', 0x4436, 2, u16, 1, 0, 'hPa'),
    gearbox: f('gearbox oil', 0x4650, 1, u8, 0.75, -48, 'C'),
    oil: f('engine oil', 0x4402, 2, u16, 0.75, -48, 'C'),
    coolant: f('coolant', 0x4300, 2, s16, 0.1, -273.14, 'C'),
    rail: f('rail', 0x5658, 2, u16, 0.29007548, 0, 'psi'),
    railTarget: f('rail target', 0x56c1, 2, u16, 0.29007548, 0, 'psi'),
    lambda: f('lambda x100', 0x5889, 2, u16, 100 / 4096, 0, ''),
    lambdaTarget: f('lambda target x100', 0x5816, 2, u16, 100 / 4096, 0, ''),
    lowPressure: f('low pressure', 0x58f3, 2, u16, 0.0145037738, 0, 'psi'),
};
const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
const obd = pid => ({ ecu: DME, sid: 1, data: [pid], echo: [pid] });
const did = (ecu, ids) => {
    const data = [];
    for (const id of ids) data.push(id >> 8, id & 255);
    return { ecu, sid: 0x22, data, echo: data.slice(0, 2) };
};
const memory = (address, size) => ({ ecu: DME, sid: 0x23, size, echo: [],
    data: [0x24, address >>> 24, address >>> 16 & 255, address >>> 8 & 255, address & 255, size >> 8, size & 255] });

function value(field, bytes, at) {
    return field.label + ' ' + (field.read(bytes, at) * field.scale + field.offset).toFixed(1) + ' ' + field.unit;
}

/** Every identifier must repeat in order with its exact size, or the whole reply is refused. */
function splitGroup(reply, fields) {
    if (reply[0] !== 0x62) return null;
    const out = [];
    let at = 1;
    for (const field of fields) {
        if (at + 2 + field.size > reply.length || reply.readUInt16BE(at) !== field.id) return null;
        out.push(value(field, reply, at + 2));
        at += 2 + field.size;
    }
    return at === reply.length ? out : null;
}

function software(reply) {
    for (let at = 20; at + 8 <= reply.length; at += 8) {
        if (reply[at] !== 8) continue;
        const id = reply.slice(at + 1, at + 8).toString('hex').toUpperCase();
        if (TIMING[id]) return id;
    }
    return null;
}

/** RAM words arrive low byte first, unlike every service 22 value. */
function timing(reply, order) {
    if (reply.length !== 13 || reply[0] !== 0x63) return null;
    const byCylinder = [];
    order.forEach((cylinder, i) => { byCylinder[cylinder - 1] = reply.readInt16LE(1 + 2 * i) / 10; });
    return byCylinder.every(angle => Math.abs(angle) <= 60) ? byCylinder.map((angle, i) => 'cyl ' + (i + 1) + ' ' + angle.toFixed(1)) : null;
}

function readerRunning() {
    return fs.readdirSync('/proc').some(pid => {
        if (!/^\d+$/.test(pid)) return false;
        try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes('diagnostic-reader.js'); }
        catch (error) { return false; }
    });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const say = (name, text) => console.log(name.padEnd(30) + text);

async function main() {
    const { generateConfigs, loadDatabase } = require(ROOT + 'navigation-worker');
    const { createNativeInvoker } = require(ROOT + 'native-invoke');
    if (readerRunning()) throw new Error('a PP widget is reading the DME. Put the cluster on Maps first.');
    const configs = await generateConfigs(await loadDatabase(), { [TASU]: {
        instances: [INSTANCE], methods: ['sendTasuRequest'], broadcasts: ['sendTasuResponse'] } });
    if (!configs || !configs[TASU]) throw new Error('no TASU schema');
    const invoke = createNativeInvoker();
    const proxy = await invoke(() => require('/usr/lib/someip.node').buildProxy(configs[TASU], INSTANCE));
    let waiting = null, foreign = 0, misses = 0;
    const end = Date.now() + LIMIT_MS;

    function receive(event) {
        const frame = event && (event.udsResponse || event);
        let b = frame && (frame.data || frame);
        if (b && b.data) b = b.data;
        if (!b || !(b.length >= 5)) return;
        b = Buffer.from(Array.prototype.slice.call(b));
        const w = waiting;
        if (!w) { foreign++; return; }
        if (b[2] === 0x7f) return w.done({ error: 'transport refused' });
        const uds = b.slice(9);
        if (b[6] !== w.request.ecu || !uds.length) { foreign++; return; }
        if (uds[0] === 0x7f && uds[1] === w.request.sid) {
            if (uds[2] !== 0x78) w.done({ error: 'refused, code ' + hex(uds[2], 2) });
        } else if (uds[0] === w.request.sid + 0x40 && w.request.echo.every((byte, i) => uds[i + 1] === byte)) w.done({ reply: uds });
        else foreign++;
    }

    async function ask(request, gap) {
        if (Date.now() > end) throw new Error('time limit reached');
        await wait(gap === undefined ? GAP_MS : gap);
        const at = Date.now();
        const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => finish({ error: 'no reply' }), REPLY_MS);
            function finish(outcome) {
                clearTimeout(timer);
                waiting = null;
                resolve(outcome);
            }
            waiting = { request, done: finish };
            invoke(() => proxy.callMethod('sendTasuRequest', { sourceAddress: 0xf2, targetAddress: request.ecu,
                serviceID: request.sid, subroutineID: 0, udsDataLength: request.data.length,
                udsData: Buffer.from(request.data), deadlockTime: 0 }, REPLY_MS)).then(answer => {
                const status = answer && typeof answer === 'object' ? answer.TasuErrorEnum : answer;
                if (![undefined, 0, 1, '0', '1', 'NO_ERROR', 'REQUEST_PENDING'].includes(status)) finish({ error: 'declined, ' + status });
            }, reject);
        });
        result.ms = Date.now() - at;
        misses = result.error === 'no reply' ? misses + 1 : 0;
        if (misses >= 3) throw new Error('three requests in a row had no reply');
        return result;
    }

    async function show(name, request, decode) {
        const { reply, error, ms } = await ask(request);
        const values = reply && decode(reply);
        say(name, error || (values ? 'OK, ' + values.join(', ') : 'answered, but not in the expected layout') +
            ' [' + (reply ? reply.length + ' bytes, ' : '') + ms + ' ms]');
        return values;
    }

    async function parked() {
        const rpm = (await ask(obd(0x0c))).reply, speed = (await ask(obd(0x0d))).reply;
        if (!rpm || rpm.length !== 4 || !speed || speed.length !== 3) throw new Error('RPM or speed did not answer');
        if (rpm.readUInt16BE(2) / 4 < 400) throw new Error('the engine is not running');
        if (speed[2] !== 0) throw new Error('the car is moving');
    }

    try {
        await invoke(() => proxy.init());
        await invoke(() => proxy.subscribe({ name: 'sendTasuResponse', onReceive: receive }));
        for (let i = 0; i < 20 && !await invoke(() => proxy.isAvailable()); i++) await wait(250);
        await wait(2500);
        if (foreign) throw new Error('something else is reading the car. Close PP DATA and other diagnostic apps.');
        await parked();

        const list = (await ask(did(DME, [0xf101]))).reply;
        const program = list && software(list);
        say('DME software', program || 'not in the MHD list, so memory reads are skipped');
        if (program) {
            const [address, order] = TIMING[program];
            await show('Timing correction, 6 cyl', memory(address, 12), reply => timing(reply, order));
            await show('MHD values', memory(0xb00060c2, 60), reply => reply.length === 61 && reply[0] === 0x63 &&
                ['active ethanol ' + reply[1] + '%', 'CAN ethanol ' + reply[17] + '%', 'fuel ' + (reply[15] - 40) + ' C', 'map ' + (reply[60] + 1)]);
            await show('Widget ethanol + map', memory(0xb00060d2, 44), reply => reply.length === 45 && reply[0] === 0x63 &&
                ['CAN ethanol ' + reply[1] + '%', 'map ' + (reply[44] + 1)]);
            await show('CAN ethanol alone', memory(0xb00060d2, 1), reply => reply.length === 2 && reply[0] === 0x63 && [reply[1] + '%']);
        }
        const groups = [
            ['Boost group', [D.boost, D.deviation, D.wastegate, D.retard, D.air]],
            ['Both boost readings', [D.boost, D.spare]],
            ['PP HEAT group', [D.oilPressure, D.air, D.gearbox, D.oil, D.coolant]],
            ['Fuel group', [D.rail, D.railTarget, D.lambda, D.lambdaTarget, D.lowPressure]],
        ];
        const single = new Set();
        for (const [name, fields] of groups) {
            // A refused group says nothing about its members, so ask for each one.
            if (!await show(name, did(DME, fields.map(field => field.id)), reply => splitGroup(reply, fields)))
                fields.forEach(field => single.add(field));
        }
        for (const field of single) await show('  ' + hex(field.id, 4) + ' alone', did(DME, [field.id]), reply => splitGroup(reply, [field]));
        await show('OBD 70 boost pair', obd(0x70), reply => reply.length >= 7 && [
            'target ' + (reply[2] & 1 ? (u16(reply, 3) / 32).toFixed(1) + ' kPa' : 'not supported'),
            'actual ' + (reply[2] & 2 ? (u16(reply, 5) / 32).toFixed(1) + ' kPa' : 'not supported')]);
        await show('Gearbox D9D0', did(EGS, [0xd9d0]), reply => reply.length >= 8 &&
            ['raw ' + reply.slice(3).toString('hex'), 'oil ' + (reply[7] - 40) + ' C']);

        await parked();
        // Ask again as soon as each reply lands. Any refusal ends the test.
        const times = [], started = Date.now();
        let stop = 'finished';
        while (Date.now() - started < SPEED_TEST_MS) {
            const { reply, error, ms } = await ask(did(DME, [D.boost.id]), 0);
            if (!reply) { stop = 'stopped early, ' + error; break; }
            times.push(ms);
        }
        const seconds = (Date.now() - started) / 1000;
        times.sort((a, b) => a - b);
        say('Speed, boost only', stop + (times.length ? ', ' + (times.length / seconds).toFixed(1) + ' replies a second, middle ' +
            times[times.length >> 1] + ' ms, slowest ' + times[times.length - 1] + ' ms' : ''));
        say('Replies to other readers', String(foreign));
    } finally {
        await invoke(() => proxy.shutdown && proxy.shutdown());
    }
}

const guard = setTimeout(() => { console.log('Stopped: overall time limit'); process.exit(1); }, LIMIT_MS + 15000);
main().then(() => { clearTimeout(guard); console.log('Done. Nothing was changed on the car.'); process.exit(0); },
    error => { console.log('Stopped: ' + error.message); process.exit(1); });
