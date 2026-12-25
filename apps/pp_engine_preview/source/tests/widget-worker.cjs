'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createWidgetWorker } = require('../tools/pp-data-overlays/widget-worker');

const VEHICLE = 'de.bmw.infotainment.vehicle.Vehicle';
const FES = 'de.bmw.infotainment.drivingexcitement.FES';
const CDS = 'de.bmw.infotainment.vehicle.CDS';
const ENV = 'de.bmw.infrastructure.EnvironmentalInformation';
const UNIT = 'statusNewCurrentUnitsStatusExt';
const BOOST = 'statusSwitchDriveDynamicSport2';
const TEMP = 'statusEngineTemperature';
const RPM = 'statusEngineSpeed2';
const OUTSIDE = 'ExteriorTemperature';
const settle = () => new Promise(setImmediate);

function fixture(t, corrupt) {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 });
    const fields = {
        [VEHICLE]: [0xb510, { [UNIT]: [31, 'getter', 'Enum', 'unitOfMeasurementAirPressure'] }],
        [FES]: [0xb518, { [BOOST]: [57, 'getter', 'UInt8', 'displayBoostPressure'] }],
        [CDS]: [0xb513, { [RPM]: [25, 'getter', 'UInt16', 'actualValueRPMEngineCrankshaft'],
            [TEMP]: [28, 'getter', 'UInt8', 'temperatureEngineOilDrive', 'temperatureEngineDrive'] }],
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
    if (corrupt) corrupt(configs);
    const values = {
        [UNIT]: { unitOfMeasurementAirPressure: 'PSI' },
        [BOOST]: { displayBoostPressure: 180 },
        [TEMP]: { temperatureEngineOilDrive: 154, temperatureEngineDrive: 149 },
        [RPM]: { actualValueRPMEngineCrankshaft: 8400 },
        [OUTSIDE]: { temperatureExterior: 144 },
    };
    const events = [];
    const reads = [];
    const rules = [];
    const proxies = [];
    const worker = createWidgetWorker(database, {
        buildProxy(config, instance) {
            assert.equal(instance, 'CID');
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
    }, (event) => events.push(event), (_, spec) => { rules.push(spec); return configs; });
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
    const { boost, oil, coolant, outside, rpm, intake, heat, sae, at } = f.events.at(-1);
    assert(Math.abs(boost - 1.241056) < 0.0001);
    assert.deepEqual({ oil, coolant, outside, rpm, intake, heat, sae },
        { oil: 106, coolant: 101, outside: 32, rpm: 2100, intake: null, heat: null, sae: true });
    assert.equal(at, Date.now());
    assert.equal(f.rules.length, 1);
    for (const rule of Object.values(f.rules[0])) {
        assert.deepEqual(rule.methods, []);
        assert(Object.values(rule.attributes).every((mode) => mode === 'r' || mode === 's'));
    }
    assert.deepEqual(f.rules[0][CDS].attributes, { [RPM]: 'r', [TEMP]: 'r' });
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
    await f.advance(500);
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
    assert.equal(f.events.at(-1).oil, 106);
    f.values[BOOST] = () => Promise.reject(new Error('timed out'));
    f.values[TEMP] = { temperatureEngineOilDrive: 255, temperatureEngineDrive: 150 };
    await f.advance(1500);
    assert.equal(f.events.at(-1).boost, null);
    assert.equal(f.events.at(-1).oil, null);
    assert.equal(f.events.at(-1).coolant, 102);
});

test('shift mode accelerates RPM, expires its samples promptly and continues reading temperature', async (t) => {
    const f = fixture(t);
    await f.worker.start();
    await f.advance(1000, 125);
    assert.equal(f.reads.filter((field) => field === RPM).length, 2);
    const offset = f.reads.length;
    f.worker.setShift(true);
    await f.advance(1000, 125);
    assert(f.reads.slice(offset).filter((field) => field === RPM).length >= 6);
    assert(f.reads.slice(offset).includes(TEMP));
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
