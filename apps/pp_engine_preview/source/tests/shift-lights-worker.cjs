'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createShiftWorker } = require('../tools/pp-data-overlays/shift-worker');

const CDS = 'de.bmw.infotainment.vehicle.CDS';
const DRIVE = 'de.bmw.infotainment.misc.MDrive';
const SPEED = 'statusEngineSpeed2';
const DME = 'controlShiftligts';
const RPM = 'actualValueRPMEngineCrankshaft';
const settle = () => new Promise(setImmediate);

function fixture(t, invalid = false) {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 10000 });
    const rpmSchema = { t: 'Struct', e: [{ n: RPM, t: invalid ? 'UInt8' : 'UInt16' }] };
    const dmeSchema = { t: 'Struct', e: [{ n: 'segments', t: 'UInt8' },
        { n: 'blink', t: 'Enum', w: 1, e: { FLASH: 1, STEADY: 2, INVALID: 15 } }] };
    const configs = {
        [CDS]: { serviceId: 0xb513, fields: { [SPEED]: { schema: rpmSchema, getter: { id: 25 }, event: { id: 0x8019 } } } },
        [DRIVE]: { serviceId: 0xb51f, fields: { [DME]: { schema: dmeSchema, event: { id: 0x8010 } } } },
    };
    const database = { interfaces: {}, instanceIDs: {} };
    for (const [name, service] of Object.entries(configs)) {
        service.instances = { CID: 1 };
        service.version = { major: 1 };
        database.interfaces[name] = { serviceId: service.serviceId, version: { major: 1 }, fields: {} };
        database.instanceIDs[name] = { CID: 1 };
        for (const [field, entry] of Object.entries(service.fields)) {
            database.interfaces[name].fields[field] = { notifier: entry.event, getter: entry.getter };
        }
    }
    if (invalid) database.interfaces[DRIVE].fields.alsoShift = { notifier: { id: 0x8010 } };
    const events = [];
    const reads = [];
    const rules = [];
    const proxies = {};
    const worker = createShiftWorker(database, {
        buildProxy(config, instance) {
            assert.equal(instance, 'CID');
            const id = config.serviceId === 0xb513 ? CDS : DRIVE;
            const proxy = {
                subscriptions: {},
                init() {},
                subscribeToAvailability(callback) { this.available = callback; callback(true); },
                subscribe({ name, onReceive }) { this.subscriptions[name] = onReceive; },
                getValue(name) {
                    assert.equal(id, CDS);
                    assert.equal(name, SPEED);
                    return new Promise((resolve) => reads.push(resolve));
                },
                shutdown() { this.closed = true; },
            };
            proxies[id] = proxy;
            return proxy;
        },
    }, (event) => events.push(event), (_, spec) => {
        rules.push(spec);
        return configs;
    });
    t.after(() => worker.close());
    const advance = async (ms) => { t.mock.timers.tick(ms); await settle(); };
    return { worker, rules, events, reads, proxies, advance };
}

test('RPM reads are serialized and a late reply cannot restore stale or closed vehicle data', async (t) => {
    const f = fixture(t);
    await f.worker.start();
    await f.advance(50);
    assert.equal(f.reads.length, 1);
    await f.advance(100);
    assert.equal(f.reads.length, 1, 'only one RPM read may be pending');
    f.proxies[CDS].available(false);
    f.proxies[CDS].available(true);
    f.reads[0]({ [RPM]: 26000 });
    await settle();
    assert.ok(!f.events.some((event) => event.rpm === 6500));

    await f.advance(100);
    assert.equal(f.reads.length, 2);
    f.reads[1]({ [RPM]: 22000 });
    await settle();
    assert.equal(f.events.at(-1).rpm, 5500);
    assert.ok(Number.isFinite(f.events.at(-1).at));
    await f.advance(100);
    f.reads[2]({ [RPM]: 65535 });
    await settle();
    assert.equal(f.events.at(-1).rpm, null);
    await f.advance(100);
    await f.advance(500);
    f.reads[3]({ [RPM]: 27200 });
    await settle();
    assert.ok(!f.events.some((event) => event.rpm === 6800), 'expired read at the current provider is discarded');
    await f.advance(100);
    const pending = f.reads[4];
    const closing = f.worker.close();
    pending({ [RPM]: 28000 });
    await closing;
    await f.advance(200);
    assert.ok(!f.events.some((event) => event.rpm === 7000));
    assert.equal(f.reads.length, 5);
    assert.ok(Object.values(f.proxies).every((proxy) => proxy.closed));
});

test('qualified DME reports identify factory lights and the firmware rules request only reads', async (t) => {
    const f = fixture(t);
    await f.worker.start();
    const dme = f.proxies[DRIVE];
    const signal = dme.subscriptions[DME];
    assert.equal(typeof signal, 'function');
    for (const value of [{ segments: 15, blink: 'FLASH' }, { segments: 8, blink: 'INVALID' }]) signal(value);
    assert.ok(!f.events.some((event) => event.factory));
    dme.available(false);
    signal({ segments: 8, blink: 'FLASH' });
    assert.ok(!f.events.some((event) => event.factory));
    dme.available(true);
    signal({ segments: 6, blink: 'STEADY' });
    assert.ok(f.events.some((event) => event.factory === true));
    for (const spec of f.rules) {
        for (const rule of Object.values(spec)) {
            assert.ok(Object.values(rule.attributes).every((mode) => ['r', 's', 'rs'].includes(mode)));
            assert.deepEqual(rule.methods || [], []);
        }
    }
});

test('ambiguous MDrive events and incompatible RPM schemas produce no vehicle samples', async (t) => {
    const f = fixture(t, true);
    await f.worker.start();
    await f.advance(200);
    assert.ok(!f.proxies[DRIVE] || !f.proxies[DRIVE].subscriptions[DME]);
    assert.equal(f.reads.length, 0);
    assert.ok(!f.events.some((event) => event.factory || Number.isFinite(event.rpm)));
});
