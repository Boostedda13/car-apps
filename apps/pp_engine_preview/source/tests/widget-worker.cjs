'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createNativeInvoker } = require('../tools/pp-data-overlays/native-invoke');
const { createWidgetWorker } = require('../tools/pp-data-overlays/widget-worker');

const VEHICLE = 'de.bmw.infotainment.vehicle.Vehicle';
const FES = 'de.bmw.infotainment.drivingexcitement.FES';
const CDS = 'de.bmw.infotainment.vehicle.CDS';
const ENV = 'de.bmw.infrastructure.EnvironmentalInformation';
const UNIT = 'statusNewCurrentUnitsStatusExt';
const BOOST = 'statusSwitchDriveDynamicSport2';
const RPM = 'statusEngineSpeed2';
const OUTSIDE = 'ExteriorTemperature';
const settle = () => new Promise(setImmediate);

function fixture(t, corrupt) {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 });
    const fields = {
        [VEHICLE]: [0xb510, { [UNIT]: [31, 'getter', 'Enum', 'unitOfMeasurementAirPressure'] }],
        [FES]: [0xb518, { [BOOST]: [57, 'getter', 'UInt8', 'displayBoostPressure'] }],
        [CDS]: [0xb513, { [RPM]: [25, 'getter', 'UInt16', 'actualValueRPMEngineCrankshaft'] }],
        [ENV]: [0x1102, { [OUTSIDE]: [0x8009, 'event', 'UInt8', 'temperatureExterior'] }],
    };
    const configs = {};
    const database = { instanceIDs: {}, interfaces: {} };
    for (const [service, [serviceId, signals]] of Object.entries(fields)) {
        const version = { major: 1 };
        const config = { serviceId, version, instances: { CID: 1 }, fields: {} };
        const descriptor = { serviceId, version, fields: {} };
        for (const [field, [id, action, type, ...names]] of Object.entries(signals)) {
            config.fields[field] = { [action]: { id }, schema: { t: 'Struct', e: names.map((n) => ({ n, t: type })) } };
            descriptor.fields[field] = { [action === 'event' ? 'notifier' : action]: { id } };
        }
        configs[service] = config;
        database.interfaces[service] = descriptor;
        database.instanceIDs[service] = { CID: 1 };
    }
    if (corrupt) corrupt(configs, database);
    const values = {
        [UNIT]: { unitOfMeasurementAirPressure: 'PSI' },
        [BOOST]: { displayBoostPressure: 180 },
        [RPM]: { actualValueRPMEngineCrankshaft: 8400 },
        [OUTSIDE]: { temperatureExterior: 144 },
    };
    const events = [];
    const reads = [];
    const rules = [];
    const proxies = [];
    const worker = createWidgetWorker(database, {
        buildProxy(config, instance) {
            assert(Object.hasOwn(config.instances, instance));
            const service = Object.keys(configs).find((key) => configs[key] === config);
            const proxy = {
                service,
                init() {},
                subscribeToAvailability(callback) { this.offer = callback; callback(true); },
                subscribe({ name, onReceive }) { this.receive = onReceive; onReceive(values[name]); },
                getValue(name) {
                    assert(Object.hasOwn(config.fields, name));
                    reads.push(name);
                    return typeof values[name] === 'function' ? values[name]() : values[name];
                },
                shutdown() { this.closed = (this.closed || 0) + 1; },
            };
            proxies.push(proxy);
            return proxy;
        },
    }, (event) => events.push(event), (_, spec) => { rules.push(spec); if (Object.keys(spec).some(name => !configs[name])) throw Error('unsupported service'); return configs; });
    t.after(() => worker.close());
    async function advance(ms, step = 250) {
        for (let left = ms; left > 0; left -= step) {
            t.mock.timers.tick(Math.min(left, step));
            await settle();
        }
    }
    const proxy = (service) => proxies.filter((link) => link.service === service).at(-1);
    return { worker, events, reads, rules, proxies, values, proxy, advance };
}

test('only existing read-only signals supply canonical and timestamped values', async (t) => {
    const f = fixture(t);
    await f.worker.start();
    await f.advance(1000);
    const { boost, outside, rpm, intake, heat, sae, at } = f.events.at(-1);
    assert(Math.abs(boost - 1.241056) < 0.0001);
    assert.deepEqual({ outside, rpm, intake, heat, sae },
        { outside: 32, rpm: 2100, intake: null, heat: null, sae: true });
    assert.equal(at, Date.now());
    assert.equal(f.rules.length, 4);
    const combined = Object.assign({}, ...f.rules);
    for (const rule of Object.values(combined)) {
        assert.deepEqual(rule.methods, []);
        assert(Object.values(rule.attributes).every((mode) => mode === 'r' || mode === 's'));
    }
    assert.deepEqual(combined[CDS].attributes, { [RPM]: 'r' });
    assert.equal(f.proxies.filter((proxy) => proxy.service === CDS).length, 1);
    assert(!f.reads.includes(OUTSIDE));

    f.values[UNIT] = { unitOfMeasurementAirPressure: 2 };
    f.values[BOOST] = { displayBoostPressure: 97 };
    await f.advance(2250);
    assert.equal(f.events.at(-1).boost, 0.97);
    assert.equal(f.events.at(-1).sae, false);
});

test('pending replies cannot cross offer generations and an old subscription stays retired', async (t) => {
    const f = fixture(t);
    const pending = [];
    f.values[BOOST] = () => new Promise((resolve) => pending.push(resolve));
    await f.worker.start();
    await f.advance(1000);
    assert.equal(pending.length, 1);
    const oldEnvironment = f.proxy(ENV);
    f.proxy(FES).offer(false);
    f.proxy(FES).offer(true);
    oldEnvironment.offer(false);
    oldEnvironment.receive({ temperatureExterior: 200 });
    pending[0]({ displayBoostPressure: 180 });
    await f.advance(500, 125);
    assert.equal(f.events.at(-1).boost, null);
    assert.equal(f.events.at(-1).outside, null);
    assert.equal(pending.length, 2);
    f.values[BOOST] = { displayBoostPressure: 90 };
    pending[1](f.values[BOOST]);
    await f.advance(500);
    assert(Math.abs(f.events.at(-1).boost - 0.620528) < 0.0001);
    await f.advance(4500);
    assert.notEqual(f.proxy(ENV), oldEnvironment);
    assert.equal(oldEnvironment.closed, 1);
    oldEnvironment.receive({ temperatureExterior: 200 });
    await f.advance(250);
    assert.equal(f.events.at(-1).outside, 32);

    await f.worker.close();
    const eventCount = f.events.length;
    const queryCount = f.reads.length;
    await f.advance(2000);
    assert.equal(f.events.length, eventCount);
    assert.equal(f.reads.length, queryCount);
    assert(f.proxies.every((proxy) => proxy.closed === 1));
});

test('timed-out samples expire and incompatible generated fields never poll', async (t) => {
    const f = fixture(t, (configs) => { configs[CDS].fields[RPM].getter.id = 26; });
    await f.worker.start();
    await f.advance(1000);
    assert(!f.reads.includes(RPM));
    assert.equal(f.events.at(-1).rpm, null);
    f.values[BOOST] = () => Promise.reject(new Error('timed out'));
    await f.advance(1500);
    assert.equal(f.events.at(-1).boost, null);

});

test('shift mode accelerates RPM, expires its samples promptly and continues reading boost', async (t) => {
    const f = fixture(t);
    await f.worker.start();
    await f.advance(1000, 125);
    assert.equal(f.reads.filter((field) => field === RPM).length, 4);
    const offset = f.reads.length;
    f.worker.setShift(true);
    await f.advance(1000, 125);
    assert(f.reads.slice(offset).filter((field) => field === RPM).length >= 6);
    assert(f.reads.slice(offset).includes(BOOST));
    assert.equal(f.events.at(-1).rpm, 2100);
    const pending = [];
    f.values[RPM] = () => new Promise((resolve) => pending.push(resolve));
    await f.advance(500, 125);
    assert.equal(pending.length, 1);
    assert.equal(f.events.at(-1).rpm, null);
    f.worker.setShift(false);
    f.values[RPM] = { actualValueRPMEngineCrankshaft: 9600 };
    pending[0]({ actualValueRPMEngineCrankshaft: 32000 });
    await f.advance(500, 125);
    assert(!f.events.some((sample) => sample.rpm === 8000));
    assert.equal(f.events.at(-1).rpm, 2400);
});

test('standalone readings survive absent aliases, inherited fields and unavailable outside service', async t => {
    const f = fixture(t, (configs, db) => {
        for (const name of [CDS, FES, VEHICLE]) {
            delete db.instanceIDs[name];
            configs[name].instances = { '1': 1 };
        }
        db.instanceIDs[VEHICLE] = { '1': 7 };
        configs[VEHICLE].instances['1'] = 7;
        db.interfaces.base = {fields: db.interfaces[CDS].fields};
        db.interfaces[CDS] = {serviceId: 0xb513, extends: 'base'};
        delete configs[ENV];
    });
    await f.worker.start();
    await f.advance(2000, 125);
    const live = f.events.at(-1);
    assert.equal(live.rpm,2100);
    assert(live.boost > 1.24);
    assert.equal(live.outside,null);
});

test('fuel widget keeps RPM gating and suspends unused pressure polling',async t=>{
    const f=fixture(t);
    f.worker.setFuel(true);
    await f.worker.start();
    await f.advance(1000,125);
    assert(f.reads.includes(RPM));
    assert(!f.reads.includes(BOOST));
    f.worker.setFuel(false);
    await f.advance(1000,125);
    assert(f.reads.includes(BOOST));
});

test('native value wrappers preserve crankshaft RPM and boost without a foreground app', async t => {
    const f = fixture(t);
    for (const key of Object.keys(f.values)) f.values[key] = { value: f.values[key] };
    await f.worker.start();
    await f.advance(1000,125);
    assert.equal(f.events.at(-1).rpm,2100);
    assert(f.events.at(-1).boost > 1);
});

test('native setup and TASU take fresh turns and passive getter waits do not delay the next request', async () => {
    const invoke = createNativeInvoker();
    const events = [];
    let finishSetup, finishRead;
    const setup = invoke(() => new Promise(resolve => {
        events.push('setup');
        finishSetup = resolve;
    }));
    const getter = invoke.getter(() => new Promise(resolve => {
        events.push('getter');
        finishRead = resolve;
    }));
    const tasu = invoke(() => events.push('tasu'));
    await Promise.resolve();
    assert.deepEqual(events,[]);
    await settle();
    await settle();
    assert.deepEqual(events,['setup']);
    finishSetup();
    await setup;
    assert.deepEqual(events,['setup']);
    await settle();
    assert.deepEqual(events,['setup','getter']);
    await tasu;
    assert.deepEqual(events,['setup','getter','tasu']);
    finishRead();
    await getter;
    await assert.rejects(invoke(() => { throw Error('no service'); }),/no service/);
    assert.equal(await invoke(() => 42),42);
});

test('native work is bounded and expired or discarded operations never reach a proxy', async () => {
    let now = 1000;
    const invoke = createNativeInvoker(() => now);
    let count = 0;
    const job = () => ++count;
    const expired = Array.from({length:12}, () => assert.rejects(invoke(job),/expired/));
    await assert.rejects(invoke(job),/queue full/);
    now += 1000;
    await Promise.all(expired);
    const closing = assert.rejects(invoke(job),/closing/);
    invoke.discard();
    await closing;
    assert.equal(await invoke(() => 'shutdown'),'shutdown');
    assert.equal(count,0);
});
