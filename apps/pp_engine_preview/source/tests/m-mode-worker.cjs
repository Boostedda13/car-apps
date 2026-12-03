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

function setup({ methodInstead = false, badButton = false, ambiguous = false, getter = false } = {}) {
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
    profile(POWER, 0x1531, {
        [VEHICLE]: serviceField(0x8002, stateSchema),
    });
    profile(DRIVE, 0xb51f, {
        [SETUP]: serviceField(0x8018, struct(field('configuration', null, { NONE: 0, M1: 1, M2: 2, INVALID: 3 })), 24),
        [MODE]: serviceField(0x8005, struct(field('other'), field('requestedMode', null, { ROAD: 1, SPORT: 2, TRACK: 3 })), 5),
        [PANEL]: serviceField(0x8007, struct(field('other'), field('mode'),
            field('spare1'), field('spare2'), field('spare3'), field('panel'))),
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
    let now = 1000;
    let failInit = options.failInit || 0;
    const native = {
        buildProxy(config, instance) {
            assert.equal(instance, 'CID');
            const name = Object.keys(configs).find((item) => configs[item] === config);
            const subscriptions = new Map();
            const proxy = {
                config,
                subscriptions,
                init() {
                    if (name === DRIVE && failInit-- > 0) throw Error('transient fixture');
                },
                subscribeToAvailability(fn) {
                    this.availability = fn;
                    fn(true);
                },
                subscribe({ name: fieldName, onReceive }) {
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

function deferred() {
    let finish;
    const promise = new Promise((resolve) => { finish = resolve; });
    return { promise, finish };
}

if (process.env.PP_MODE_WORKER_FIXTURE === 'signal') {
    const Module = require('node:module');
    const actual = Module._load;
    const { database, generate } = setup();
    const native = {
        buildProxy(config) {
            return {
                init() {},
                subscribeToAvailability(fn) { fn(true); },
                subscribe({ name, onReceive }) {
                    if (name === VEHICLE) onReceive(STARTING);
                    if (name === SETUP) onReceive({ configuration: 'M1' });
                    if (name === MODE) onReceive({ other: 0, requestedMode: 'ROAD' });
                },
                setValue(_, payload) {
                    return new Promise((resolve, reject) => process.send({ fixtureButton: payload.selection },
                        (error) => error ? reject(error) : resolve()));
                },
                shutdown() {},
            };
        },
    };
    Module._load = function (file, parent, main) {
        if (file === './navigation-worker' && parent && parent.filename === WORKER_FILE) {
            return { loadDatabase: async () => database, generateConfigs: generate };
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
            assert.deepEqual(f.events, [{ type: 'availability', ready: false }]);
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
            assert.deepEqual(f.events.at(-1), { type: 'availability', ready: false });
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
            assert.deepEqual(f.events.at(-1), { type: 'availability', ready: false });
            await assert.rejects(f.worker.command('sport'), /unavailable/);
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

    test('SIGTERM during a pulse drains the release before the process exits', { timeout: 4500 }, async (t) => {
        const child = fork(__filename, [], {
            env: Object.assign({}, process.env, { PP_MODE_WORKER_FIXTURE: 'signal' }),
            execArgv: [],
            silent: true,
        });
        t.after(() => child.kill('SIGKILL'));
        const writes = [];
        const ready = deferred();
        const first = deferred();
        const failed = new Promise((resolve, reject) => {
            child.on('error', reject);
            child.on('message', ({ id, error }) => { if (id === 1 && error) reject(new Error(error)); });
        });
        const finished = once(child, 'close');
        const earlyExit = finished.then(([code, signal]) => { throw new Error('Mode fixture closed early: ' + (signal || code)); });
        const status = new Set();
        child.on('message', ({ event, fixtureButton }) => {
            if (event && ['mode', 'setup'].includes(event.type)) {
                status.add(event.type);
                if (status.size === 2) ready.finish();
            }
            if (fixtureButton) writes.push(fixtureButton);
            if (fixtureButton === 'SPORT') first.finish();
        });
        await Promise.race([ready.promise, earlyExit, failed]);
        child.send({ id: 1, mode: 'sport' });
        await Promise.race([first.promise, earlyExit, failed]);
        child.kill('SIGTERM');
        assert.deepEqual(await finished, [0, null]);
        assert.deepEqual(writes, ['SPORT', 'NEUTRAL']);
    });
}
