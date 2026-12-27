'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
let createModeWorker;

const DRIVE = 'de.bmw.infotainment.misc.MDrive';
const POWER = 'de.bmw.infrastructure.VehicleCondition';
const CLUSTER = 'de.bmw.infotainment.vehicle.Vehicle2';
const WORKER_FILE = path.resolve(__dirname, '../tools/pp-data-overlays/m-mode-worker.js');
const VEHICLE = 'vehicleConditionNoCrc';
const MODE = 'statusMDriveThree';
const SETUP = 'statusMConfigurationMDrive';
const PANEL = 'controlDisplayMSystems';
const PULSE = 'statusMDriveTwo';
const KOMB = 'statusDisplayKombi';
const BUTTON = 'operationModeButtons';
const STARTING = { controlBase: 0, network: 0, state: 'FAHREN', qualifierStatusConditionVehicle: 'SIGNALWERT_GUELTIG' };
const WAITING = Object.assign({}, STARTING, { state: 'WOHNEN' });
const INVALID = Object.assign({}, STARTING, { qualifierStatusConditionVehicle: 'SIGNALWERT_UNGUELTIG' });

function field(n, t = 'UInt8', e) {
    return e ? { n, t: 'Enum', w: 1, e } : { n, t };
}

const struct = (...e) => ({ t: 'Struct', e });
const stateSchema = struct(field('controlBase'), field('network', 'UInt32'),
    field('state', null, { FAHREN: 10, WOHNEN: 5, TRANSITION: 8, OTHER: 15 }),
    field('qualifierStatusConditionVehicle', null, { SIGNALWERT_GUELTIG: 0, SIGNALWERT_UNGUELTIG: 3 }));
const buttonSchema = () => struct(field('initiator', null, { HMI_HU: 3 }),
    { n: 'reserved', t: 'ArrayF', l: 12, e: { t: 'UInt8' } },
    field('selection', null, { NEUTRAL: 0, ROAD: 1, SPORT: 2, TRACK: 4 }));

function setup({ methodInstead = false, badButton = false, ambiguous = false, getter = false, panelGetter = false, validCode } = {}) {
    const configs = {};
    const database = { interfaces: {}, instanceIDs: {} };
    const profile = (name, serviceId, fields) => {
        configs[name] = { serviceId, version: { major: 1 }, fields, methods: {}, instances: { CID: 1 } };
        database.interfaces[name] = { serviceId, version: { major: 1 }, fields: {}, methods: {} };
        database.instanceIDs[name] = { CID: 1 };
        for (const [key, value] of Object.entries(fields)) {
            if (value.event) database.interfaces[name].fields[key] = { notifier: value.event, getter: value.getter };
        }
    };
    const serviceField = (id, schema, getterId = 0) => ({ schema, event: { id }, getter: getter && getterId ? { id: getterId } : undefined });
    const vehicleSchema = validCode === undefined ? stateSchema : struct(...stateSchema.e.slice(0, -1),
        field('qualifierStatusConditionVehicle', null, { VALID: validCode, INVALID: 3 }));
    profile(POWER, 0x1531, {
        [VEHICLE]: serviceField(0x8002, vehicleSchema),
    });
    profile(DRIVE, 0xb51f, {
        [SETUP]: serviceField(0x8018, struct(field('configuration', null, { NONE: 0, M1: 1, M2: 2, INVALID: 3 })), 24),
        [MODE]: serviceField(0x8005, struct(field('other'), field('requestedMode', null, { ROAD: 1, SPORT: 2, TRACK: 3 })), 5),
        [PANEL]: serviceField(0x8007, struct(field('other'), field('mode'),
            field('spare1'), field('spare2'), field('spare3'), field('panel')), panelGetter ? 7 : 0),
        [PULSE]: serviceField(0x8001, struct(field('press'), field('qualifier'))),
    });
    profile(CLUSTER, 0xb519, { [KOMB]: serviceField(0x807c, struct(field('view')), 124) });
    const schema = buttonSchema();
    if (badButton) schema.e[1].e = { t: 'UInt16' };
    if (!methodInstead || ambiguous) {
        configs[DRIVE].fields[BUTTON] = { setter: { id: 4 }, schema };
        database.interfaces[DRIVE].fields[BUTTON] = { setter: { id: 4 } };
    }
    if (methodInstead || ambiguous) {
        configs[DRIVE].methods[BUTTON] = { id: 4, schema };
        database.interfaces[DRIVE].methods[BUTTON] = { methodId: 4 };
    }
    const rules = [];
    const generate = (_, spec) => {
        rules.push(spec);
        return configs;
    };
    return { database, configs, rules, generate };
}

function fixture(options = {}) {
    const { database, configs, rules, generate } = setup(options);
    const proxies = new Map();
    const events = [];
    const calls = [];
    const delays = [];
    let now = options.now === undefined ? 1000 : options.now;
    let failInit = options.failInit || 0;
    const native = {
        buildProxy(config, instance) {
            assert.equal(instance, 'CID');
            const name = Object.keys(configs).find((item) => configs[item] === config);
            if (options.onBuild) options.onBuild(name);
            const subscriptions = new Map();
            const proxy = {
                config,
                subscriptions,
                init() {
                    if (name === DRIVE && failInit-- > 0) throw Error('transient fixture');
                },
                subscribeToAvailability(fn) {
                    this.availability = fn;
                    if (!options.probe) fn(true);
                },
                isAvailable() { return options.probe ? options.probe(name, this) : true; },
                subscribe({ name: fieldName, onReceive }) {
                    if (options.onSubscribe) options.onSubscribe(name, fieldName, onReceive, this);
                    subscriptions.set(fieldName, onReceive);
                    if (options.initialPower && name === POWER) onReceive(STARTING);
                },
                getValue(fieldName) {
                    if (options.read) return options.read(name, fieldName);
                    throw Error('read fixture');
                },
                setValue(fieldName, payload, timeout) { return this.write('setValue', fieldName, payload, timeout); },
                callMethod(fieldName, payload, timeout) { return this.write('callMethod', fieldName, payload, timeout); },
                write(operation, fieldName, payload, timeout) {
                    calls.push({ operation, fieldName, payload, timeout });
                    if (options.onWrite) return options.onWrite(payload);
                },
                shutdown() { this.closed = true; },
            };
            proxies.set(name, proxy);
            return proxy;
        },
    };
    const worker = createModeWorker(database, native, (event) => {
        events.push(event);
        if (options.emit) options.emit(event);
    }, {
        generate, run: options.run || (fn => Promise.resolve().then(fn)),
        delay: options.delay || ((ms) => { delays.push(ms); return Promise.resolve(); }),
        clock: () => now, pulseClock: () => now,
    });
    const receive = (name, signal, value) => proxies.get(name).subscriptions.get(signal)(value);
    const live = () => {
        receive(POWER, VEHICLE, STARTING);
        receive(DRIVE, SETUP, { configuration: 'NONE' });
        receive(DRIVE, MODE, { other: 0, requestedMode: 'ROAD' });
    };
    return { worker, rules, proxies, events, calls, delays, live, receive, advance(ms) { now += ms; } };
}

async function sp18(t, enabledButton = 1, options = {}) {
    const { createMMode } = require('../tools/pp-data-overlays/m-mode');
    const state = createMMode(() => {}, (mode) => f.worker.command(mode));
    const f = fixture({ now: Date.now(), emit: state.event, ...options });
    const settings = { enabled: true, m1: enabledButton === 1 ? 'sport' : 'road',
        m2: enabledButton === 2 ? 'sport' : 'road' };
    state.configure(settings);
    await f.worker.start();
    f.receive(POWER, VEHICLE, STARTING);
    function panel(code) {
        // Decoded fields used from the G82 0x8007 frame 03 01 0f ff 0f <panel> ...
        f.receive(DRIVE, PANEL, { other: 3, mode: 1, spare1: 15, spare2: 255, spare3: 15, panel: code });
    }
    const pulse = (press, qualifier = 1) => f.receive(DRIVE, PULSE, { press, qualifier });
    function tick(ms) { f.advance(ms); t.mock.timers.tick(ms); }
    return { state, f, settings, panel, pulse, tick,
        close() { state.close(); return f.worker.close(); } };
}

function deferred() {
    let finish;
    const promise = new Promise((resolve) => { finish = resolve; });
    return { promise, finish };
}

const childFixture = process.env.PP_MODE_WORKER_FIXTURE;
if (['signal', 'burst', 'missing-database', 'cluster-read', 'provider-wake'].includes(childFixture)) {
    const Module = require('node:module');
    const actual = Module._load;
    const holdCluster = childFixture === 'cluster-read';
    const { database, generate } = setup({ getter: holdCluster });
    const subscriptions = {};
    const providerWake = childFixture === 'provider-wake';
    let driveAvailability, retiredSetup;
    if (providerWake) process.on('message', ({ fixtureCycle }) => {
        if (fixtureCycle === 'wake') {
            subscriptions[VEHICLE](WAITING);
            // The previous native event group is gone. A positive offer alone cannot revive it.
            retiredSetup = subscriptions[SETUP];
            delete subscriptions[SETUP];
            delete subscriptions[MODE];
            driveAvailability(false);
            subscriptions[VEHICLE](STARTING);
            driveAvailability(true);
        } else if (fixtureCycle === 'delayed') {
            retiredSetup({ configuration: 'M1' });
            process.send({ fixtureDelivered: 'delayed' });
        } else if (fixtureCycle === 'press' && subscriptions[SETUP]) {
            subscriptions[SETUP]({ configuration: 'M1' });
        }
    });
    if (childFixture === 'signal') process.on('message', ({ fixtureSetup }) => {
        if (fixtureSetup === 'M2') subscriptions[SETUP]({ configuration: fixtureSetup });
    });
    if (childFixture === 'burst') process.on('message', ({ fixtureBurst, fixtureSetup }) => {
        if (fixtureBurst) {
            for (let i = 0; i < 64; i++) subscriptions[SETUP]({ configuration: i % 2 ? 'M1' : 'NONE' });
        } else if (fixtureSetup) subscriptions[SETUP]({ configuration: fixtureSetup });
    });
    const clusterReply = deferred();
    if (holdCluster) process.on('message', (message) => {
        if (message.releaseCluster) clusterReply.finish({ view: 1 });
    });
    const native = {
        buildProxy(config) {
            return {
                init() {},
                subscribeToAvailability(fn) {
                    if (providerWake && config.serviceId === 0xb51f) driveAvailability = fn;
                    fn(true);
                },
                subscribe({ name, onReceive }) {
                    subscriptions[name] = onReceive;
                    if (name === VEHICLE) onReceive(STARTING);
                    if (name === SETUP && !holdCluster) onReceive({ configuration: providerWake ? 'NONE' : 'M1' });
                    if (name === MODE) onReceive({ other: 0, requestedMode: 'ROAD' });
                },
                getValue(field) {
                    if (field !== KOMB) throw Error('no getter sample');
                    const panel = (code) => ({ other: 3, mode: 1, spare1: 15, spare2: 255, spare3: 15, panel: code });
                    subscriptions[PULSE]({ press: 0, qualifier: 1 });
                    subscriptions[PANEL](panel(0));
                    subscriptions[PANEL](panel(5));
                    setTimeout(() => subscriptions[PULSE]({ press: 1, qualifier: 1 }), 10);
                    return clusterReply.promise;
                },
                setValue(_, payload) {
                    if ((holdCluster || providerWake) && payload.selection === 'SPORT' && subscriptions[MODE]) {
                        subscriptions[MODE]({ other: 0, requestedMode: 'SPORT' });
                    }
                    return new Promise((resolve, reject) => process.send({ fixtureButton: payload.selection },
                        (error) => error ? reject(error) : resolve()));
                },
                shutdown() {},
            };
        },
    };
    Module._load = function (file, parent, main) {
        if (file === './navigation-worker' && parent && parent.filename === WORKER_FILE) {
            return { loadDatabase: async () => {
                if (childFixture === 'missing-database') throw Error('fixture database is not ready');
                return database;
            }, generateConfigs: generate };
        }
        if (file === '/usr/lib/someip.node') return native;
        return actual.call(Module, file, parent, main);
    };
    Module._load(WORKER_FILE, null, true);
} else {
    createModeWorker = require('../tools/pp-data-overlays/m-mode-worker').createModeWorker;
    test('verified stock setter config emits vehicle, mode, setup, panel, cluster and qualified physical pulses', async () => {
        const f = fixture();
        try {
            await f.worker.start();
            assert.deepEqual(f.events, [{ type: 'availability', ready: false, reason: 'vehicle-condition' }]);
            await assert.rejects(f.worker.command('sport'), /not drive-ready/);
            f.live();
            assert.deepEqual(f.events.slice(1), [
                { type: 'availability', ready: true }, { type: 'vehicle', awake: true },
                { type: 'setup', active: 0, split: true }, { type: 'mode', mode: 'road' },
            ]);
            assert.equal(f.rules[1][DRIVE].attributes[BUTTON], 'w');
            assert.deepEqual(f.rules[1][DRIVE].methods, []);
            f.receive(DRIVE, PULSE, { press: 1, qualifier: 1 });
            f.receive(DRIVE, PULSE, { press: 0, qualifier: 0 });
            f.receive(DRIVE, PULSE, { press: 1, qualifier: 0 });
            f.receive(DRIVE, PULSE, { press: 1, qualifier: 1 });
            assert.deepEqual(f.events.filter((value) => value.type === 'pulse'), [{ type: 'pulse' }]);
            f.receive(DRIVE, PANEL, { other: 0, mode: 5, spare1: 0, spare2: 0, spare3: 0, panel: 7 });
            assert.deepEqual(f.events.at(-1), { type: 'mode', mode: 'track' });
            f.receive(CLUSTER, KOMB, { view: 1 });
            assert.deepEqual(f.events.at(-1), { type: 'cluster', standard: true });
            f.proxies.get(CLUSTER).availability(false);
            assert.deepEqual(f.events.at(-1), { type: 'cluster', standard: null });
            await assert.rejects(f.worker.command('track'), /Unsupported/);
            await f.worker.command('sport');
            assert.deepEqual(f.calls.map(({ operation, fieldName, payload, timeout }) => [operation, fieldName, payload, timeout]), [
                ['setValue', BUTTON, { initiator: 'HMI_HU', reserved: new Array(12).fill(0), selection: 'SPORT' }, 450],
                ['setValue', BUTTON, { initiator: 'HMI_HU', reserved: new Array(12).fill(0), selection: 'NEUTRAL' }, 450],
            ]);
            assert.deepEqual(f.delays, [500]);
        } finally { await f.worker.close(); }
    });

    test('an exact typed Method ID may work, incomplete or ambiguous layouts remain monitor-only', async () => {
        for (const unsupported of [{ badButton: true }, { ambiguous: true }]) {
            const f = fixture(unsupported);
            try {
                await f.worker.start();
                f.live();
                assert.equal(f.events.some(({ type, ready }) => type === 'availability' && ready), false);
                assert.equal(f.events.at(-1).reason, 'm-drive-interface');
                await assert.rejects(f.worker.command('sport'), /unavailable/);
                assert.deepEqual(f.calls, []);
            } finally { await f.worker.close(); }
        }
        const f = fixture({ methodInstead: true });
        try {
            await f.worker.start();
            f.live();
            await f.worker.command('road');
            assert.equal(f.calls.length, 0, 'no redundant pulse in the requested mode');
            f.receive(DRIVE, MODE, { other: 0, requestedMode: 'SPORT' });
            await f.worker.command('road');
            assert.deepEqual(f.calls.map(({ operation, payload }) => [operation, payload.selection]),
                [['callMethod', 'ROAD'], ['callMethod', 'NEUTRAL']]);
        } finally { await f.worker.close(); }
    });

    test('an epoch change before dispatch suppresses the press, genuine standby and wake refresh state', async () => {
        let gate;
        const f = fixture({ run(run) {
            const current = gate;
            return current ? current.promise.then(run) : Promise.resolve().then(run);
        } });
        try {
            await f.worker.start();
            f.live();
            gate = deferred();
            const stale = f.worker.command('sport');
            f.receive(POWER, VEHICLE, WAITING);
            f.receive(DRIVE, MODE, { other: 0, requestedMode: 'ROAD' });
            f.receive(DRIVE, SETUP, { configuration: 'NONE' });
            assert.deepEqual(f.events.at(-1), { type: 'vehicle', awake: false });
            f.live();
            assert.deepEqual(f.events.slice(-3), [
                { type: 'vehicle', awake: true }, { type: 'setup', active: 0, split: true }, { type: 'mode', mode: 'road' },
            ]);
            f.receive(CLUSTER, KOMB, { view: 1 });
            assert.deepEqual(f.events.at(-1), { type: 'cluster', standard: true });
            f.receive(POWER, VEHICLE, WAITING);
            f.receive(CLUSTER, KOMB, { view: 1 });
            f.live();
            f.receive(CLUSTER, KOMB, { view: 1 });
            assert.deepEqual(f.events.at(-1), { type: 'cluster', standard: true });
            gate.finish();
            await assert.rejects(stale, /before the button request/);
            assert.deepEqual(f.calls, []);
            gate = undefined;
            f.receive(POWER, VEHICLE, INVALID);
            assert.deepEqual(f.events.at(-1), { type: 'availability', ready: false, reason: 'vehicle-condition' });
            const depth = f.events.length;
            f.receive(POWER, VEHICLE, Object.assign({}, STARTING, { state: 'TRANSITION' }));
            assert.equal(f.events.length, depth);
            f.live();
            assert.deepEqual(f.events.slice(-4), [
                { type: 'availability', ready: true }, { type: 'vehicle', awake: true },
                { type: 'setup', active: 0, split: true }, { type: 'mode', mode: 'road' },
            ]);
            f.advance(20000);
            f.worker.tick();
            assert.deepEqual(f.events.at(-1), { type: 'availability', ready: false, reason: 'power-provider' });
            await assert.rejects(f.worker.command('sport'), /unavailable/);
        } finally { await f.worker.close(); }
    });

    test('a newer M selection during the deferred native call sends no button', async () => {
        const f = fixture();
        try {
            await f.worker.start();
            f.live();
            const retired = f.worker.command('sport');
            f.receive(DRIVE, SETUP, { configuration: 'M2' });
            assert.equal(await retired, 'read-busy');
            assert.deepEqual(f.calls, []);

            const current = f.worker.command('sport');
            await current;
            assert.deepEqual(f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
        } finally { await f.worker.close(); }
    });

    test('preexisting status and failed initialization recover, panel establishes on and off separately', async () => {
        const f = fixture({ getter: true, failInit: 1, initialPower: true, read(name, fieldName) {
            if (name === DRIVE && fieldName === MODE) return { other: 0, requestedMode: 'ROAD' };
            if (name === DRIVE && fieldName === SETUP) return { configuration: 'INVALID' };
            if (name === CLUSTER) return { view: 3 };
            throw Error('no fixture sample');
        } });
        try {
            await f.worker.start();
            assert.ok(f.events.some(({ type, ready }) => type === 'availability' && ready));
            assert.deepEqual(f.delays, [750]);
            const panel = (value) => ({
                other: 0, mode: 1, spare1: 0, spare2: 0, spare3: 0, panel: value,
            });
            f.receive(DRIVE, PANEL, panel(5));
            f.receive(DRIVE, PANEL, panel(6));
            f.receive(DRIVE, PANEL, panel(7));
            assert.deepEqual(f.events.filter((event) => event.type === 'panel'), [
                { type: 'panel', button: 1, active: true },
                { type: 'panel', button: 1, active: false },
                { type: 'panel', button: 2, active: true },
            ]);
        } finally { await f.worker.close(); }
    });

    test('a temporarily rejected notifier can supply its first baseline without restarting providers', async () => {
        const attempts = [];
        const f = fixture({ onSubscribe(name, field) {
            attempts.push(field);
            if (name === POWER && field === VEHICLE && attempts.filter((entry) => entry === field).length === 1) {
                throw Error('startup notifier registration unavailable');
            }
        } });
        try {
            await f.worker.start();
            const power = f.proxies.get(POWER);
            assert.equal(power.subscriptions.has(VEHICLE), false);
            assert.ok(!f.events.some((event) => event.ready));
            f.advance(5000);
            f.worker.tick();
            await new Promise(setImmediate);
            assert.equal(f.proxies.get(POWER), power);
            assert.equal(power.subscriptions.has(VEHICLE), true);
            f.live();
            assert.ok(f.events.some((event) => event.ready));
            f.advance(5000);
            f.worker.tick();
            await new Promise(setImmediate);
            assert.equal(attempts.filter((entry) => entry === VEHICLE).length, 2);
            assert.equal(attempts.filter((entry) => entry === SETUP).length, 1);
            assert.deepEqual(f.calls, []);
        } finally { await f.worker.close(); }
    });

    test('a stuck startup getter cannot keep the worker healthy or publish after retirement', async () => {
        const entered = deferred();
        const reply = deferred();
        const f = fixture({ getter: true, initialPower: true, read(name, field) {
            if (name === DRIVE && field === MODE) {
                entered.finish();
                return reply.promise;
            }
            if (field === SETUP) return { configuration: 'NONE' };
            return {};
        } });
        const starting = f.worker.start();
        try {
            await entered.promise;
            f.advance(7900);
            assert.equal(f.worker.tick(), true);
            f.advance(100);
            assert.equal(f.worker.tick(), false);
        } finally {
            const closing = f.worker.close();
            reply.finish({ other: 0, requestedMode: 'ROAD' });
            await Promise.all([starting, closing]);
        }
        assert.ok(!f.events.some((event) => event.type === 'mode'));
        assert.deepEqual(f.calls, []);
    });

    test('a pre-press absolute setup getter cannot replace newer live panel evidence', async () => {
        const entered = deferred();
        const reply = deferred();
        let reads = 0;
        const f = fixture({ getter: true, initialPower: true, read(name, signal) {
            if (name === DRIVE && signal === SETUP) {
                if (++reads === 1) { entered.finish(); return reply.promise; }
                return { configuration: 'M2' };
            }
            throw Error('no initial reading');
        } });
        const start = f.worker.start();
        try {
            await entered.promise;
            for (const panel of [0, 5, 7]) f.receive(DRIVE, PANEL,
                { other: 3, mode: 1, spare1: 15, spare2: 255, spare3: 15, panel });
            reply.finish({ configuration: 'NONE' });
            await start;
            assert.deepEqual(f.events.filter((event) => event.type === 'setup'), []);
            assert.equal(f.events.filter((event) => event.type === 'panel').at(-1).button, 2);
            f.advance(5000);
            f.worker.tick();
            await new Promise(setImmediate);
            assert.deepEqual(f.events.filter((event) => event.type === 'setup'), [{ type: 'setup', active: 2, split: true }]);
            assert.equal(reads, 2);
        } finally { reply.finish({}); await start; await f.worker.close(); }
    });

    test('already-offered providers use the startup probe and newer availability wins', async () => {
        const f = fixture({ probe(name, proxy) {
            if (name === DRIVE) proxy.availability(false);
            return true;
        } });
        try {
            await f.worker.start();
            f.receive(POWER, VEHICLE, STARTING);
            assert.ok(!f.events.some((event) => event.ready), 'a newer DRIVE offline report wins over an earlier probe');
            f.proxies.get(DRIVE).availability(true);
            await new Promise(setImmediate);
            f.receive(DRIVE, SETUP, { configuration: 'NONE' });
            f.receive(DRIVE, MODE, { other: 0, requestedMode: 'ROAD' });
            assert.ok(f.events.some((event) => event.ready), 'POWER was already offered and supplied no initial callback');
            await f.worker.command('sport');
            assert.deepEqual(f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
        } finally { await f.worker.close(); }
    });

    test('an unavailable power provider that misses its re-offer is probed and qualified with the firmware enum', async () => {
        let powerOffered = false;
        const f = fixture({ validCode: 2, probe(name) { return name !== POWER || powerOffered; } });
        try {
            await f.worker.start();
            assert.equal(f.events.at(-1).reason, 'power-provider');
            powerOffered = true;
            f.advance(5000);
            f.worker.tick();
            await new Promise(setImmediate);
            assert.equal(f.events.at(-1).reason, 'vehicle-condition', 'same unavailable state, more precise reason');
            f.receive(POWER, VEHICLE, { controlBase: 0, network: 0, state: 10, qualifierStatusConditionVehicle: 0 });
            assert.ok(!f.events.some((event) => event.ready));
            f.receive(POWER, VEHICLE, { controlBase: 0, network: 0, state: 10, qualifierStatusConditionVehicle: 2 });
            assert.ok(f.events.some((event) => event.ready));
            assert.deepEqual(f.calls, []);
        } finally { await f.worker.close(); }
    });

    test('a withdrawn M Drive provider gets fresh subscriptions and its retired callbacks lose authority', async (t) => {
        const { createMMode } = require('../tools/pp-data-overlays/m-mode');
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        let offered = true;
        const state = createMMode(() => {}, (mode) => f.worker.command(mode));
        const f = fixture({ initialPower: true, emit: state.event, probe(name) { return name !== DRIVE || offered; },
            onSubscribe(name, field, receive) {
                if (name === DRIVE && field === SETUP) receive({ configuration: 'M1' });
                if (name === DRIVE && field === MODE) receive({ other: 0, requestedMode: 'ROAD' });
            } });
        t.after(async () => { state.close(); await f.worker.close(); });
        state.configure({ enabled: true, m1: 'road', m2: 'sport' });
        await f.worker.start();
        const previous = f.proxies.get(DRIVE);
        offered = false;
        previous.availability(false);
        previous.availability(true); // Queued old offer.
        previous.subscriptions.get(SETUP)({ configuration: 'M2' });
        assert.equal(f.events.at(-1).reason, 'm-drive');
        f.worker.tick();
        await new Promise(setImmediate);
        const current = f.proxies.get(DRIVE);
        assert.notEqual(current, previous);
        assert.ok(previous.closed);
        assert.equal(current.subscriptions.size, 0);
        offered = true;
        current.availability(true);
        await new Promise(setImmediate);
        const count = f.events.length;
        previous.subscriptions.get(SETUP)({ configuration: 'M2' });
        previous.availability(false);
        t.mock.timers.tick(300);
        assert.equal(f.events.length, count);
        assert.equal(state.view().active, 1);
        assert.deepEqual(f.calls, [], 'replayed active M1 and stale M2 are passive');
        f.receive(DRIVE, SETUP, { configuration: 'M2' });
        t.mock.timers.tick(300);
        await new Promise(setImmediate);
        assert.deepEqual(f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
    });

    test('a silent notifier-only power subscription is renewed with a fresh handle and stops after recovery', async () => {
        let attempts = 0;
        const f = fixture({ onSubscribe(name, field, receive) {
            if (name === POWER && field === VEHICLE && ++attempts === 2) receive(STARTING);
        } });
        try {
            await f.worker.start();
            const previous = f.proxies.get(POWER);
            assert.equal(f.events.at(-1).reason, 'vehicle-condition');
            for (let i = 0; i < 3; i++) { f.advance(5000); f.worker.tick(); await new Promise(setImmediate); }
            assert.ok(previous.closed);
            assert.notEqual(f.proxies.get(POWER), previous);
            assert.ok(f.events.some((event) => event.ready));
            const count = f.events.length;
            previous.subscriptions.get(VEHICLE)(INVALID);
            assert.equal(f.events.length, count);
            f.receive(DRIVE, PANEL, { other: 3, mode: 1, spare1: 15, spare2: 255, spare3: 15, panel: 0 });
            const drive = f.proxies.get(DRIVE);
            for (let i = 0; i < 20; i++) { f.advance(5000); f.worker.tick(); await new Promise(setImmediate); }
            assert.equal(attempts, 2);
            assert.equal(f.proxies.get(DRIVE), drive, 'neutral is a legitimate panel baseline');
            assert.deepEqual(f.calls, []);
        } finally { await f.worker.close(); }
    });

    test('an awake transition gives fresh M Drive notifications time to arrive even after long standby', async () => {
        const f = fixture({ initialPower: true });
        try {
            await f.worker.start();
            f.live();
            const drive = f.proxies.get(DRIVE);
            f.receive(POWER, VEHICLE, WAITING);
            for (let i = 0; i < 12; i++) { f.advance(5000); f.worker.tick(); await new Promise(setImmediate); }
            f.advance(4999);
            f.receive(POWER, VEHICLE, STARTING);
            await new Promise(setImmediate);
            f.advance(1);
            f.worker.tick();
            await new Promise(setImmediate);
            f.receive(DRIVE, SETUP, { configuration: 'M1' });
            assert.deepEqual(f.events.at(-1), { type: 'setup', active: 1, split: true });
            assert.equal(f.proxies.get(DRIVE), drive);
            assert.deepEqual(f.calls, []);
        } finally { await f.worker.close(); }
    });

    test('an offer withdrawn during a native probe drains the old handle before closing it', async () => {
        const probe = deferred();
        let checks = 0;
        const f = fixture({ initialPower: true, probe(name) {
            if (name !== DRIVE) return true;
            return ++checks === 1 ? false : probe.promise;
        } });
        try {
            await f.worker.start();
            const old = f.proxies.get(DRIVE);
            f.advance(5000); f.worker.tick(); await new Promise(setImmediate);
            old.availability(true); old.availability(false);
            await new Promise(setImmediate);
            f.worker.tick(); await new Promise(setImmediate);
            assert.ok(!old.closed);
            probe.finish(false);
            await new Promise(setImmediate);
            f.worker.tick(); await new Promise(setImmediate);
            assert.ok(old.closed);
            assert.notEqual(f.proxies.get(DRIVE), old);
            assert.equal(f.events.at(-1).reason, 'm-drive');
        } finally { probe.finish(false); await f.worker.close(); }
    });

    test('graceful close drains an ordinary availability probe on its still-attached native handle', async () => {
        const probe = deferred();
        let checks = 0;
        const f = fixture({ initialPower: true, probe(name) {
            if (name !== DRIVE) return true;
            return ++checks === 1 ? false : probe.promise;
        } });
        let closing;
        try {
            await f.worker.start();
            const drive = f.proxies.get(DRIVE);
            f.advance(5000); f.worker.tick(); await new Promise(setImmediate);
            assert.equal(checks, 2, 'the native availability read is pending');
            closing = f.worker.close();
            await new Promise(setImmediate);
            assert.ok(!drive.closed, 'shutdown must not overlap the native read');
            probe.finish(true);
            await closing;
            assert.ok(drive.closed);
            assert.deepEqual(f.calls, []);
        } finally { probe.finish(false); await (closing || f.worker.close()); }
    });

    test('a clock reset after a failed native replacement retries against the new clock', async () => {
        let builds = 0;
        const f = fixture({ initialPower: true, onBuild(name) {
            if (name === DRIVE && ++builds === 2) throw Error('provider temporarily missing');
        } });
        try {
            await f.worker.start();
            f.live();
            f.proxies.get(DRIVE).availability(false);
            f.worker.tick(); await new Promise(setImmediate);
            assert.equal(builds, 2);
            f.advance(-10000);
            f.worker.tick(); await new Promise(setImmediate);
            assert.equal(builds, 3);
            assert.ok(f.events.some((event) => event.ready));
            assert.deepEqual(f.calls, []);
        } finally { await f.worker.close(); }
    });

    test('a saved M1/M2 link recovers a missing startup mode without a settings toggle', async (t) => {
        const { EventEmitter } = require('node:events');
        const { defaults } = require('../tools/pp-data-overlays/config');
        const { createController } = require('../tools/pp-data-overlays/service');
        const createTransport = require('../tools/pp-data-overlays/m-mode-transport');
        t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 });
        let modeAvailable = false;
        const child = new EventEmitter();
        const f = fixture({ getter: true, initialPower: true,
            read(name, field) {
                if (field === MODE && modeAvailable) return { other: 0, requestedMode: 'ROAD' };
                if (field === SETUP) return { configuration: 'NONE' };
                if (name === CLUSTER) return { view: 1 };
                throw Error('BMW mode getter still starting');
            },
            emit(event) { child.emit('message', { event }); },
            onWrite({ selection }) {
                if (selection !== 'NEUTRAL') f.receive(DRIVE, MODE, { other: 0, requestedMode: selection });
            },
        });
        child.connected = true;
        child.disconnect = () => { child.connected = false; child.emit('exit'); }; // As Node does: no close.
        child.kill = () => child.disconnect();
        child.send = ({ id, mode }, done) => {
            done();
            f.worker.command(mode).then(() => child.emit('message', { id, ok: true }),
                (error) => child.emit('message', { id, error: error.message }));
        };
        const saved = defaults();
        saved.mMode = { ...saved.mMode, enabled: true, m1: 'sport', m2: 'road', off: 'sport' };
        const controller = createController(saved, () => assert.fail('recovery must not rewrite saved settings'),
            async () => [], {}, () => {}, Date.now, undefined, (mode) => transport.request(mode));
        const transport = createTransport(controller.mModeEvent, controller.mModeDisconnected, () => child);
        t.after(async () => { controller.close(); transport.close(); await f.worker.close(); });
        controller.start();
        transport.start();
        await f.worker.start();
        assert.equal(controller.view().mMode.settings.enabled, true);
        assert.equal(controller.view().mMode.mode, null);

        modeAvailable = true;
        // The unchanged BMW ROAD state may have no notifier after the missed first read.
        for (let i = 0; i < 6 && !controller.view().mMode.mode; i++) {
            f.advance(2000);
            t.mock.timers.tick(2000);
            f.worker.tick();
            await new Promise(setImmediate);
        }
        assert.equal(controller.view().mMode.mode, 'road');
        assert.equal(controller.view().mMode.active, 0);
        assert.deepEqual(f.calls, [], 'restoring the initial setup does not request its mapping');

        for (const [configuration, expected] of [['M1', 'SPORT'], ['M2', 'ROAD']]) {
            f.receive(DRIVE, SETUP, { configuration });
            t.mock.timers.tick(300);
            await new Promise(setImmediate);
            assert.deepEqual(f.calls.slice(-2).map(({ payload }) => payload.selection), [expected, 'NEUTRAL']);
        }
        assert.equal(f.calls.length, 4, 'each real setup change issues one press and release');
    });

    test('saved M1 switches ROAD to SPORT after a notifier-only provider wakes across real IPC', { timeout: 24000 }, async (t) => {
        const { defaults } = require('../tools/pp-data-overlays/config');
        const { createController } = require('../tools/pp-data-overlays/service');
        const createTransport = require('../tools/pp-data-overlays/m-mode-transport');
        const child = fork(__filename, [], {
            env: { ...process.env, PP_MODE_WORKER_FIXTURE: 'provider-wake' }, execArgv: [], silent: true,
        });
        const saved = defaults();
        saved.mMode = { ...saved.mMode, enabled: true, m1: 'sport', off: 'sport', bootSport: false };
        const controller = createController(saved, () => assert.fail('wake must not rewrite the saved mapping'),
            async () => [], {}, () => {}, Date.now, undefined, (mode) => transport.request(mode));
        const transport = createTransport(controller.mModeEvent, controller.mModeDisconnected, () => child);
        t.after(() => {
            controller.close(); transport.close();
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        });
        controller.start();
        transport.start();
        const writes = [];
        const started = deferred();
        child.on('message', ({ fixtureButton, event }) => {
            if (fixtureButton) writes.push(fixtureButton);
            if (event && controller.view().mMode.active === 0 && controller.view().mMode.mode === 'road') started.finish();
        });
        function waitForMessage(matches) {
            return new Promise((resolve) => {
                function message(data) {
                    if (!matches(data)) return;
                    child.removeListener('message', message);
                    resolve();
                }
                child.on('message', message);
            });
        }
        function heartbeat() { return waitForMessage((message) => message.pulse === true); }
        function pressM1() {
            const released = waitForMessage((message) => message.fixtureButton === 'NEUTRAL');
            child.send({ fixtureCycle: 'press' });
            return released;
        }
        await started.promise;
        await pressM1();
        assert.deepEqual(writes, ['SPORT', 'NEUTRAL'], 'the saved M1 mapping worked before standby');
        writes.length = 0;
        child.send({ fixtureCycle: 'wake' });
        await heartbeat();
        await heartbeat(); // The provider's current NONE / ROAD fields have had a full cycle to replay.
        const delivered = waitForMessage((message) => message.fixtureDelivered === 'delayed');
        child.send({ fixtureCycle: 'delayed' });
        await delivered;
        // Leave a full heartbeat interval for any spurious command before sending the fresh press.
        await heartbeat();
        await heartbeat();
        assert.deepEqual(writes, [], 'neither restored Off mapped to SPORT nor the old M1 callback may press the button');

        await pressM1();
        assert.deepEqual(writes, ['SPORT', 'NEUTRAL'], 'one fresh M1 must issue the saved mapping and release');
        assert.equal(controller.view().mMode.mode, 'sport', 'the native fixture acknowledged SPORT');
    });

    test('a failed cluster baseline on wake is retried before the startup SPORT window closes', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const { createMMode } = require('../tools/pp-data-overlays/m-mode');
        const state = createMMode(() => {}, (mode) => f.worker.command(mode));
        let clusterOnline = false;
        let clusterReads = 0;
        const f = fixture({ getter: true, initialPower: true, emit: state.event, read(name, field) {
            if (field === MODE) return { other: 0, requestedMode: 'ROAD' };
            if (field === SETUP) return { configuration: 'NONE' };
            if (field === KOMB) {
                clusterReads++;
                if (clusterOnline) return { view: 1 };
            }
            throw Error('getter not ready');
        } });
        t.after(async () => { state.close(); await f.worker.close(); });
        state.configure({ bootSport: true });
        await f.worker.start();
        f.receive(POWER, VEHICLE, WAITING);
        f.receive(POWER, VEHICLE, STARTING);
        await new Promise(setImmediate);
        const beforeRetry = clusterReads;
        assert.ok(beforeRetry > 0);
        assert.deepEqual(f.calls, []);
        clusterOnline = true;
        f.advance(5000);
        t.mock.timers.tick(5000);
        f.worker.tick();
        await new Promise(setImmediate);
        assert.equal(clusterReads, beforeRetry + 1);
        assert.deepEqual(f.calls, []);
        t.mock.timers.tick(300);
        await new Promise(setImmediate);
        assert.deepEqual(f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
        f.advance(5000);
        f.worker.tick();
        await new Promise(setImmediate);
        assert.equal(clusterReads, beforeRetry + 1, 'a confirmed cluster layout needs no repeat read');
        // No new wake has occurred. An unknown layout must not start background polling.
        f.receive(CLUSTER, KOMB, { view: 0 });
        f.advance(5000);
        f.worker.tick();
        await new Promise(setImmediate);
        assert.equal(clusterReads, beforeRetry + 1);
    });

    test('a verified panel button edge uses mode from its own frame without waiting for the other button', async (t) => {
        const { createMMode } = require('../tools/pp-data-overlays/m-mode');
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const state = createMMode(() => {}, (mode) => f.worker.command(mode));
        const f = fixture({ emit: state.event });
        t.after(async () => { state.close(); await f.worker.close(); });
        state.configure({ enabled: true });
        await f.worker.start();
        const panel = (mode, button) => ({ other: 0, mode, spare1: 0, spare2: 0, spare3: 0, panel: button });
        f.receive(POWER, VEHICLE, STARTING);
        // An already-selected M2 is the first setup report after startup.
        f.receive(DRIVE, PANEL, panel(1, 7));
        t.mock.timers.tick(300);
        await new Promise(setImmediate);
        assert.deepEqual(f.calls, []);

        f.proxies.get(DRIVE).availability(false);
        f.worker.tick();
        await new Promise(setImmediate);
        f.receive(DRIVE, PANEL, panel(0, 6)); // BMW reports M1 inactive, mode still unknown.
        f.receive(DRIVE, PANEL, panel(1, 5)); // First ROAD report and verified M1 activation share a frame.
        t.mock.timers.tick(300);
        await new Promise(setImmediate);
        assert.deepEqual(f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
    });

    test('first SP18 activation after a neutral panel uses the corroborated button mapping', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        for (const button of [1, 2]) {
            const run = await sp18(t, button);
            try {
                run.pulse(0);
                run.panel(0);
                run.panel(button === 1 ? 5 : 7);
                assert.deepEqual(run.f.calls, []);
                run.tick(10); // Captured panel report leads the physical M-button notifier.
                run.pulse(1);
                run.tick(300);
                await new Promise(setImmediate);
                assert.deepEqual(run.f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
                assert.equal(run.state.view().active, button);
            } finally { await run.close(); }
        }
    });

    test('the first live qualified high after wake corroborates either order of an explicit neutral-to-M1 or M2 selection', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        for (const button of [1, 2]) for (const panelFirst of [true, false]) {
            const r = await sp18(t, button);
            try {
                r.panel(0); // G82 03010fff0f00010101.
                r.f.receive(DRIVE, MODE, { other: 3, requestedMode: 'ROAD' }); // 03010009.
                const selected = () => r.panel(button === 1 ? 5 : 7);
                if (panelFirst) selected(); else r.pulse(1);
                r.tick(10);
                if (panelFirst) r.pulse(1); else selected();
                r.tick(300);
                await new Promise(setImmediate);
                assert.equal(r.state.view().active, button);
                assert.deepEqual(r.f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
            } finally { await r.close(); }
        }
    });

    test('the first M1 or M2 press after a wake that brought no panel report counts as a press', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        for (const button of [1, 2]) for (const panelFirst of [true, false]) for (const modeKnown of [true, false]) {
            const r = await sp18(t, button);
            const label = [button, panelFirst, modeKnown].join(' ');
            try {
                r.pulse(0); r.panel(0);
                r.f.receive(POWER, VEHICLE, WAITING);
                r.tick(3000);
                r.f.receive(POWER, VEHICLE, STARTING);
                if (modeKnown) r.f.receive(DRIVE, MODE, { other: 3, requestedMode: 'ROAD' });
                r.tick(2500);
                const selected = () => r.panel(button === 1 ? 5 : 7);
                if (panelFirst) selected(); else r.pulse(1);
                r.tick(10);
                if (panelFirst) r.pulse(1); else selected();
                r.tick(300);
                await new Promise(setImmediate);
                assert.equal(r.state.view().active, button, label);
                assert.deepEqual(r.f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL'], label);
            } finally { await r.close(); }
        }
    });

    test('the car starts with M1 off, so a later first report requests its mode without a button signal beside it', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const cases = {
            'no button signal': r => { r.tick(2500); r.panel(5); },
            'button signal late': r => { r.tick(2500); r.panel(5); r.tick(251); r.pulse(1); },
            'button signal early': r => { r.tick(2500); r.pulse(1); r.tick(251); r.panel(5); },
            'button signal held since the start': r => { r.pulse(1); r.tick(2500); r.panel(5); },
            'after a neutral panel': r => { r.panel(0); r.tick(2500); r.panel(5); },
            'back to ROAD with the press': r => {
                r.f.receive(DRIVE, MODE, { other: 0, requestedMode: 'SPORT' }); r.tick(2500); r.panel(5);
            },
            'found by a renewed subscription': async r => {
                r.tick(5000);
                const old = r.f.proxies.get(DRIVE);
                old.availability(false);
                r.f.worker.tick();
                for (let i = 0; i < 20; i++) await new Promise(setImmediate);
                assert.notEqual(r.f.proxies.get(DRIVE), old);
                r.panel(5);
            },
        };
        for (const [label, sequence] of Object.entries(cases)) {
            const r = await sp18(t);
            try {
                await sequence(r);
                r.tick(600);
                await new Promise(setImmediate);
                assert.deepEqual(r.f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL'], label);
            } finally { await r.close(); }
        }
    });

    test('an M1 left on from before the sleep never requests a mode', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const cases = {
            'reported on waking, then a press much later': r => { r.panel(5); r.tick(5000); r.pulse(1); },
            'reported on waking together with a press': r => { r.panel(5); r.tick(10); r.pulse(1); },
            'switched off by the first press': r => { r.tick(2500); r.pulse(1); r.tick(10); r.panel(6); },
        };
        for (const [label, sequence] of Object.entries(cases)) {
            const r = await sp18(t);
            try {
                sequence(r);
                r.tick(600);
                await new Promise(setImmediate);
                assert.deepEqual(r.f.calls, [], label);
            } finally { await r.close(); }
        }
    });

    test('a qualified high captured during subscription is held until a real release', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const r = await sp18(t, 1, { initialPower: true, onSubscribe(name, field, receive) {
            if (name === DRIVE && field === PULSE) receive({ press: 1, qualifier: 1 });
        } });
        try {
            r.panel(0); r.panel(5); r.pulse(1); r.tick(300);
            await new Promise(setImmediate);
            assert.deepEqual(r.f.calls, []);
        } finally { await r.close(); }
    });

    test('a selection first read five seconds into the drive counts as the first press', async (t) => {
        const { createMMode } = require('../tools/pp-data-overlays/m-mode');
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const state = createMMode(() => {}, (mode) => f.worker.command(mode));
        let panelReads = 0;
        const panel = (code) => ({ other: 3, mode: 1, spare1: 15, spare2: 255, spare3: 15, panel: code });
        const f = fixture({ initialPower: true, getter: true, panelGetter: true, emit: state.event,
            read(name, field) {
                if (name === DRIVE && field === PANEL && ++panelReads > 1) return panel(5);
                throw Error('initial status unavailable');
            } });
        t.after(async () => { state.close(); await f.worker.close(); });
        state.configure({ enabled: true });
        await f.worker.start();
        f.receive(DRIVE, PULSE, { press: 0, qualifier: 1 });
        f.receive(DRIVE, PANEL, panel(0));
        f.advance(5000);
        t.mock.timers.tick(5000);
        f.worker.tick();
        await new Promise(setImmediate);
        assert.equal(panelReads, 2);
        f.advance(10);
        t.mock.timers.tick(10);
        f.receive(DRIVE, PULSE, { press: 1, qualifier: 1 });
        t.mock.timers.tick(300);
        await new Promise(setImmediate);
        assert.equal(state.view().active, 1);
        assert.deepEqual(f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
    });

    test('a brief SP18 selection can be identified before or after its qualified physical press', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const sequences = {
            'pulse then panel': (r) => { r.panel(0); r.pulse(0); r.pulse(1); r.tick(10); r.panel(7); },
            'pulse and release then panel': (r) => { r.panel(0); r.pulse(0); r.pulse(1); r.pulse(0); r.tick(10); r.panel(7); },
            'panel briefly open then idle then pulse': (r) => { r.pulse(0); r.panel(0); r.panel(7); r.panel(0); r.tick(25); r.pulse(1); },
            'two released edges within one second': (r) => {
                r.pulse(0); r.pulse(1); r.tick(120);
                r.pulse(0); r.panel(0); r.panel(7); r.tick(10); r.pulse(1);
            },
        };
        for (const [label, sequence] of Object.entries(sequences)) {
            const r = await sp18(t, 2);
            try {
                sequence(r);
                r.tick(300);
                await new Promise(setImmediate);
                assert.deepEqual(r.f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL'], label);
            } finally { await r.close(); }
        }
    });

    test('a held SP18 signal cannot become a new press when the old debounce expires', async () => {
        const f = fixture();
        try {
            await f.worker.start();
            f.live();
            const pulse = (press) => f.receive(DRIVE, PULSE, { press, qualifier: 1 });
            pulse(0); pulse(1);
            f.advance(100);
            pulse(0); pulse(1);
            const count = f.events.length;
            f.advance(1100);
            pulse(1);
            assert.equal(f.events.length, count);
        } finally { await f.worker.close(); }
    });

    test('a pulse cannot actuate a first panel selection with incomplete or obsolete evidence', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const cases = {
            'pulse without panel': (run) => { run.pulse(0); run.pulse(1); },
            'first active report alone': (run) => { run.pulse(0); run.panel(5); run.pulse(1); },
            'panel without a qualified press': (run) => { run.pulse(0); run.panel(0); run.panel(5); run.pulse(1, 0); },
            'previously observed held press': (run) => { run.pulse(1); run.panel(0); run.panel(5); run.pulse(1); },
            'expired panel': (run) => { run.pulse(0); run.panel(0); run.panel(5); run.tick(1000); run.pulse(1); },
            'expired leading press': (r) => { r.panel(0); r.pulse(0); r.pulse(1); r.tick(251); r.panel(5); },
            'unqualified leading press': (r) => { r.panel(0); r.pulse(0); r.pulse(1, 0); r.panel(5); },
            'leading press across settings change': (r) => {
                r.panel(0); r.pulse(0); r.pulse(1);
                r.state.configure({ ...r.settings, enabled: false }); r.state.configure(r.settings);
                r.panel(5);
            },
            'leading press across manual mode change': (r) => {
                r.panel(0); r.pulse(0); r.pulse(1);
                r.f.receive(DRIVE, MODE, { other: 0, requestedMode: 'TRACK' });
                r.panel(5);
            },
            'delayed IPC delivery': (run) => {
                run.pulse(0); run.panel(0); run.panel(5);
                run.f.advance(10); t.mock.timers.tick(1000); run.pulse(1);
            },
            'repeat of an already-selected M1': (run) => {
                run.panel(5); run.pulse(0); run.panel(0); run.panel(5); run.pulse(1);
            },
            'previous connection': (run) => {
                run.pulse(0); run.panel(0); run.panel(5);
                const drive = run.f.proxies.get(DRIVE);
                drive.availability(false); drive.availability(true);
                run.panel(5); run.pulse(0); run.pulse(1);
            },
            'intervening settings change': (run) => {
                run.pulse(0); run.panel(0); run.panel(5);
                run.state.configure({ ...run.settings, enabled: false });
                run.state.configure(run.settings);
                run.pulse(1);
            },
            'absolute setup takes precedence': (run) => {
                run.pulse(0); run.panel(0);
                run.f.receive(DRIVE, SETUP, { configuration: 'NONE' });
                run.panel(5); run.pulse(1);
            },
        };
        for (const [label, sequence] of Object.entries(cases)) {
            const run = await sp18(t);
            try {
                sequence(run);
                run.tick(600);
                await new Promise(setImmediate);
                assert.deepEqual(run.f.calls, [], label);
            } finally { await run.close(); }
        }
    });

    test('the hold deadline counts press time and release is attempted even when press rejects and close drains', async () => {
        const pressed = deferred();
        const waiting = deferred();
        const held = deferred();
        let remaining;
        const f = fixture({
            onWrite({ selection }) {
                if (selection === 'SPORT') return pressed.promise.then(() => { throw Error('press response timed out'); });
            },
            delay(ms) { remaining = ms; waiting.finish(); return held.promise; },
        });
        await f.worker.start();
        f.live();
        const pulse = f.worker.command('sport');
        await new Promise(setImmediate);
        assert.deepEqual(f.calls.map(({ payload }) => payload.selection), ['SPORT']);
        f.advance(450);
        pressed.finish();
        await waiting.promise;
        assert.equal(remaining, 50);
        await assert.rejects(f.worker.command('road'), /busy/);
        const close = f.worker.close();
        held.finish();
        await assert.rejects(pulse, /timed out/);
        await close;
        assert.deepEqual(f.calls.map(({ payload }) => payload.selection), ['SPORT', 'NEUTRAL']);
        assert.ok(Array.from(f.proxies.values()).every(({ closed }) => closed));
    });

    test('a burst restores one current baseline on the same worker while a submitted button releases', { timeout: 5500 }, async (t) => {
        const { createMMode } = require('../tools/pp-data-overlays/m-mode');
        const createTransport = require('../tools/pp-data-overlays/m-mode-transport');
        const child = fork(__filename, [], {
            env: { ...process.env, PP_MODE_WORKER_FIXTURE: 'burst' }, execArgv: [], silent: true,
        });
        const started = deferred(), restored = deferred(), heartbeat = deferred(), complete = deferred();
        const writes = [];
        const recoveredEvents = [];
        let resets = 0;
        const transport = createTransport((event) => {
            state.event(event);
            if (event.type === 'availability' && !event.ready && writes.length) resets++;
            if (resets) recoveredEvents.push(event.type);
            if (state.view().active === 1 && state.view().mode === 'road') (resets ? restored : started).finish();
        }, () => state.disconnected(), () => child);
        const state = createMMode(() => {}, transport.request);
        t.after(() => { state.close(); transport.close(); if (child.exitCode === null) child.kill('SIGKILL'); });
        child.on('message', ({ fixtureButton, pulse }) => {
            if (fixtureButton) {
                writes.push(fixtureButton);
                if (writes.length === 1) child.send({ fixtureBurst: true });
                if (writes.length === 4) complete.finish();
            }
            if (pulse && resets && writes.includes('NEUTRAL')) heartbeat.finish();
        });
        state.configure({ enabled: true });
        transport.start();
        await started.promise;
        child.send({ fixtureSetup: 'M2' });
        await restored.promise;
        await heartbeat.promise;
        assert.equal(resets, 1);
        assert.deepEqual(recoveredEvents, ['availability', 'availability', 'vehicle', 'mode', 'setup']);
        assert.deepEqual(writes, ['SPORT', 'NEUTRAL'], 'replaying a selected M1 is never a new press');
        child.send({ fixtureSetup: 'M2' });
        await complete.promise;
        assert.deepEqual(writes, ['SPORT', 'NEUTRAL', 'SPORT', 'NEUTRAL']);
    });

    test('panel baseline replay keeps a selected button and can restore two confirmed inactive buttons', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
        const run = await sp18(t);
        try {
            run.panel(5); // M1 already selected at startup.
            run.panel(8); // M2 reports inactive, M1 is still selected.
            run.state.disconnected();
            run.f.worker.replay();
            assert.equal(run.state.view().active, 1);
            run.tick(1000);
            run.panel(6);
            run.state.disconnected();
            run.f.worker.replay();
            assert.equal(run.state.view().active, 0);
            run.tick(1000);
            await new Promise(setImmediate);
            assert.deepEqual(run.f.calls, [], 'restoring either baseline never issues a button request');
        } finally { await run.close(); }
    });

    test('a failed firmware database load exits so the parent can retry discovery', { timeout: 4500 }, async (t) => {
        const child = fork(__filename, [], {
            env: { ...process.env, PP_MODE_WORKER_FIXTURE: 'missing-database' },
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
        const unexpectedHeartbeat = new Promise((_, reject) => {
            child.on('message', (message) => {
                if (message.pulse) reject(Error('failed bootstrap still sends healthy heartbeats'));
            });
        });
        const [code, signal] = await Promise.race([once(child, 'exit'), unexpectedHeartbeat]);
        assert.equal(signal, null);
        assert.notEqual(code, 0);
    });

    test('a corroborated first M1 press waits for a concurrent cluster read across real IPC', { timeout: 5000 }, async (t) => {
        const { createMMode } = require('../tools/pp-data-overlays/m-mode');
        const createTransport = require('../tools/pp-data-overlays/m-mode-transport');
        const child = fork(__filename, [], {
            env: { ...process.env, PP_MODE_WORKER_FIXTURE: 'cluster-read' }, execArgv: [], silent: true,
        });
        const transport = createTransport((event) => state.event(event), () => state.disconnected(), () => child);
        const state = createMMode(() => {}, transport.request);
        t.after(() => { state.close(); transport.close(); if (child.exitCode === null) child.kill('SIGKILL'); });
        const writes = [];
        let busy = false;
        const complete = new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('exit', () => reject(Error('fixture exited before the release')));
            child.on('message', (message) => {
                if (message.error) { reject(Error(message.error)); return; }
                if (message.result === 'read-busy') {
                    busy = true;
                    child.send({ releaseCluster: true });
                }
                if (message.fixtureButton) writes.push(message.fixtureButton);
                if (message.fixtureButton === 'NEUTRAL') resolve();
            });
        });
        state.configure({ enabled: true });
        transport.start();
        await complete;
        assert.equal(busy, true);
        assert.deepEqual(writes, ['SPORT', 'NEUTRAL']);
        assert.equal(state.view().mode, 'sport');
    });

    test('IPC rejects a press overtaken by M2 and drains a current press on SIGTERM', { timeout: 4500 }, async (t) => {
        const child = fork(__filename, [], {
            env: Object.assign({}, process.env, { PP_MODE_WORKER_FIXTURE: 'signal' }),
            execArgv: [],
            silent: true,
        });
        t.after(() => child.kill('SIGKILL'));
        const writes = [];
        const ready = deferred();
        const response = deferred();
        const first = deferred();
        const failed = new Promise((resolve, reject) => {
            child.on('error', reject);
            child.on('message', ({ id, error }) => { if (id === 1 && error) reject(new Error(error)); });
        });
        const finished = once(child, 'close');
        const earlyExit = finished.then(([code, signal]) => { throw new Error('Mode fixture closed early: ' + (signal || code)); });
        const status = new Set();
        let latestRevision;
        child.on('message', ({ event, revision, id, result, fixtureButton }) => {
            if (event) latestRevision = revision;
            if (id === 1) response.finish(result);
            if (event && ['mode', 'setup'].includes(event.type)) {
                status.add(event.type);
                if (status.size === 2) ready.finish();
            }
            if (fixtureButton) writes.push(fixtureButton);
            if (fixtureButton === 'SPORT') first.finish();
        });
        await Promise.race([ready.promise, earlyExit, failed]);
        const beforeSwitch = latestRevision;
        child.send({ fixtureSetup: 'M2' });
        child.send({ id: 1, mode: 'sport', revision: beforeSwitch });
        assert.equal(await Promise.race([response.promise, earlyExit, failed]), 'read-busy');
        assert.deepEqual(writes, [], 'the retired M1 selection must not press SPORT on M2');
        assert.ok(latestRevision > beforeSwitch);
        child.send({ id: 2, mode: 'sport', revision: latestRevision });
        await Promise.race([first.promise, earlyExit, failed]);
        child.kill('SIGTERM');
        assert.deepEqual(await finished, [0, null]);
        assert.deepEqual(writes, ['SPORT', 'NEUTRAL']);
    });
}
