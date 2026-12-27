'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createNativeClimate } = require('../tools/pp-data-overlays/climate-worker');

const DRIVER = 'driver.heat';
const MASTER = 'de.bmw.infotainment.climate.climatemaster.ClimateMaster';
const LEGACY = 'de.bmw.infotainment.climate.Climate';
const struct = (...names) => ({ t: 'Struct', e: names.map((n) => ({ n, t: 'UInt8' })) });
const array = (e) => ({ t: 'Array', e });

function requestFor(message, id, key = DRIVER) {
    return { id, key, at: Date.now(), expected: message.snapshot[key], revision: message.revisions[key] };
}

for (const backend of [MASTER, LEGACY]) {
    test(`${backend.split('.').pop()} turns seat heat fully on with one tap and off with the next`, { timeout: 5000 }, async (t) => {
        const master = backend === MASTER;
        const status = master ? 'statusSeatClimateHeating' : 'statusAURAPerso';
        const setter = master ? 'requestSeatClimateSeatHeating' : 'operationAURAPerso';
        const aura = struct('autoSeatHeatDR', 'autoSeatHeatPS', ...Array.from({ length: 13 }, (_, i) => 'other' + i));
        const fields = master ? {
            statusAvailableSeatClimate: { schema: array(struct('availabilitySeat', 'operationZone', 'priorityClientId')) },
            [status]: { schema: array(struct('configuredIntensityLevel', 'operationZone', 'maxValue')) },
        } : {
            statusACFunctionsAvailibility: { schema: struct('statusModeAirConditioningDR', 'statusModeAirConditioningPS') },
            statusSeatHeatingDR: { schema: struct('statusSeatHeaterDR') },
            [status]: { schema: aura },
            [setter]: { schema: aura },
        };
        const seatState = (level) => master ? [{ configuredIntensityLevel: level, operationZone: 1, maxValue: 4 }] :
            { autoSeatHeatDR: level === 4 ? 5 : level };
        const values = Object.assign(master ? {
            statusAvailableSeatClimate: [{ availabilitySeat: 1, operationZone: 1, priorityClientId: 0 }],
        } : {
            statusACFunctionsAvailibility: { statusModeAirConditioningDR: 1, statusModeAirConditioningPS: 0 },
            statusSeatHeatingDR: { statusSeatHeaterDR: 0 },
        }, { [status]: seatState(0) });
        const attributes = Object.fromEntries(Object.keys(values).map((name) => [name, !master && name === status ? 's' : 'rs']));
        if (!master) attributes[setter] = 'w';
        const subscriptions = new Map();
        const results = new Map();
        const writes = [];
        let availability;
        let displayed;
        let report;
        const publishLevel = (level) => {
            values[status] = seatState(level);
            subscriptions.get(status)(values[status]);
        };
        const proxy = {
            async init() {},
            async subscribeToAvailability(listener) { availability = listener; listener(true); },
            async subscribe({ name, onReceive }) { subscriptions.set(name, onReceive); onReceive(values[name]); },
            async getValue(name) { return values[name]; },
            async callMethod(name, request) {
                assert.equal(name, setter);
                assert.equal(request.seatClimateHeating[0].operationZone, 1);
                const level = request.seatClimateHeating[0].configuredIntensityLevel;
                writes.push(level);
                publishLevel(level);
                return { accepted: 'IS_ACCEPTED' };
            },
            async setValue(name, request) {
                assert.equal(name, setter);
                assert.equal(request.autoSeatHeatPS, 15);
                writes.push(request.autoSeatHeatDR);
                publishLevel(request.autoSeatHeatDR);
            },
        };
        const worker = createNativeClimate({ [backend]: { fields, methods: master ? { [setter]: {} } : {} } },
            { [backend]: { attributes, instances: ['1'] } }, { buildProxy: async () => proxy }, (message) => {
                if (message.snapshot) { report = message; displayed = message.snapshot; }
                if (message.done && results.has(message.done)) {
                    results.get(message.done)(message.success);
                    results.delete(message.done);
                }
            }, (fn) => Promise.resolve().then(fn));
        t.after(() => worker.close());
        const press = (id) => new Promise((resolve) => {
            results.set(id, resolve);
            // Worker requests arrive on the next event-loop turn through child-process IPC.
            setImmediate(() => worker.enqueue(requestFor(report, id)));
        });

        await worker.start();
        assert.deepEqual(displayed[DRIVER], { level: 0, max: 4 });
        for (const [index, level] of [4, 0, 4, 0].entries()) {
            const accepted = press(index + 1);
            if (!index) assert.equal(await press(6), false, 'a second pending tap is rejected');
            assert.equal(await accepted, true);
            assert.deepEqual(displayed[DRIVER], { level, max: 4 });
        }
        assert.deepEqual(writes, [4, 0, 4, 0]);
        for (const partial of [1, 2, 3]) {
            publishLevel(partial); // Chosen in BMW's climate menu.
            assert.equal(await press(10 + partial), true);
            assert.deepEqual(displayed[DRIVER], { level: 0, max: 4 }, 'any heat turns off with one tap');
        }
        assert.deepEqual(writes.slice(4), [0, 0, 0]);
        availability(false);
        assert.equal(displayed[DRIVER], null);
        publishLevel(4);
        assert.equal(displayed[DRIVER], null, 'a late status must not restore the unavailable button');
    });
}

test('legacy AUTO event-only subscriptions recover on startup and after a wake', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const mode = 'statusACFunctionsAvailibility';
    const manual = 'statusSeatHeatingDR';
    const auto = 'statusAURAPerso';
    const setter = 'operationAURAPerso';
    const shape = struct('autoSeatHeatDR', 'autoSeatHeatPS', ...Array.from({ length: 13 }, (_, i) => 'other' + i));
    const config = { fields: {
        [mode]: { schema: struct('statusModeAirConditioningDR', 'statusModeAirConditioningPS') },
        [manual]: { schema: struct('statusSeatHeaterDR') }, [auto]: { schema: shape }, [setter]: { schema: shape },
    } };
    const spec = { attributes: { [mode]: 'rs', [manual]: 'rs', [auto]: 's', [setter]: 'w' }, instances: ['1'] };
    const values = { [mode]: { statusModeAirConditioningDR: 1, statusModeAirConditioningPS: 0 },
        [manual]: { statusSeatHeaterDR: 0 }, [auto]: { autoSeatHeatDR: 2 } };
    const connections = [];
    const writes = [];
    const messages = [];
    let configAttempts = 0;
    let subscriptionAttempts = 0;
    let oldListener;
    let silentSubscriptions = 0;
    let echo = true;
    const step = (fn) => Promise.resolve().then(fn);
    const native = { buildProxy() {
        const proxy = {
            listeners: {}, closed: false,
            init() {},
            subscribeToAvailability(listener) { this.offer = listener; }, // Changes only.
            isAvailable() { return Promise.resolve(true); },
            subscribe({ name, onReceive }) {
                if (name === auto && ++subscriptionAttempts === 1) {
                    oldListener = onReceive;
                    throw new Error('AUTO event group starting');
                }
                this.listeners[name] = onReceive;
                if (name === auto && silentSubscriptions > 0) { silentSubscriptions--; return; }
                onReceive(values[name]);
            },
            getValue(name) { assert.notEqual(name, auto); return values[name]; },
            setValue(name, payload) {
                writes.push(payload.autoSeatHeatDR);
                values[auto] = { autoSeatHeatDR: payload.autoSeatHeatDR };
                if (echo) this.listeners[auto](values[auto]);
            },
            shutdown() { this.closed = true; },
        };
        connections.push(proxy);
        return proxy;
    } };
    const worker = createNativeClimate({}, { [LEGACY]: spec }, native, (message) => messages.push(message), step, () => {
        if (++configAttempts === 1) throw new Error('firmware generator starting');
        return config;
    });
    t.after(() => worker.close());
    const latest = () => messages.filter((message) => message.snapshot).at(-1);
    const done = (id) => messages.find((message) => message.done === id);
    const tick = async (ms = 300) => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
    const until = async (condition) => {
        for (let i = 0; i < 45 && !condition(); i++) await tick();
        assert.ok(condition());
    };

    await worker.start();
    assert.equal(latest().snapshot[DRIVER], null);
    await until(() => latest().snapshot[DRIVER]?.level === 2);
    assert.equal(configAttempts, 2);
    assert.equal(subscriptionAttempts, 2);
    oldListener({ autoSeatHeatDR: 1 });
    assert.equal(latest().snapshot[DRIVER].level, 2);
    const prior = latest().revisions[DRIVER];
    worker.enqueue(requestFor(latest(), 1));
    const first = connections[0];
    first.offer(false);
    first.offer(true);
    first.listeners[auto]({ autoSeatHeatDR: 4 });
    assert.equal(latest().snapshot[DRIVER], null);
    await until(() => done(1));
    assert.equal(done(1).success, false);
    assert.deepEqual(writes, []);
    await until(() => latest().snapshot[DRIVER]?.level === 2);
    assert.equal(first.closed, true);
    assert.equal(connections.length, 2);
    assert.equal(subscriptionAttempts, 3, 'an unchanged AUTO level arrives on the new subscription');
    first.listeners[auto]({ autoSeatHeatDR: 4 });
    assert.equal(latest().snapshot[DRIVER].level, 2);
    worker.enqueue({ id: 2, key: DRIVER, expected: { level: 2, max: 4 }, at: Date.now(), revision: prior });
    assert.equal(done(2).success, false, 'a press from an identical display on the old provider is stale');
    worker.enqueue({ id: 3, key: DRIVER, expected: { level: 2, max: 4 }, at: Date.now(), revision: latest().revisions[DRIVER] });
    await until(() => done(3));
    assert.equal(done(3).success, true);
    assert.deepEqual(writes, [0]);

    // BMW applies the write without notifying. The replacement proxy's first subscription is silent.
    echo = false;
    silentSubscriptions = 1;
    worker.enqueue(requestFor(latest(), 4));
    await until(() => done(4));
    assert.equal(done(4).success, false);
    assert.equal(latest().snapshot[DRIVER], null, 'drop the unconfirmed event-only cache');
    await until(() => latest().snapshot[DRIVER]?.level === 4);
    assert.deepEqual(writes, [0, 4], 'recovery observes the applied setting without replaying the command');
    assert.equal(connections.length, 4);

    silentSubscriptions = 10;
    connections.at(-1).offer(false);
    await until(() => connections.length === 6);
    for (let i = 0; i < 55; i++) await tick();
    assert.equal(connections.length, 6, 'a persistently silent AUTO field stays subscribed without restarting repeatedly');
    assert.equal(latest().snapshot[DRIVER], null);
});

test('a pending seat command confirms from a second read after a delayed provider update', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const status = 'statusSeatClimateHeating';
    const available = 'statusAvailableSeatClimate';
    const request = 'requestSeatClimateSeatHeating';
    const config = { fields: {
        [available]: { schema: array(struct('availabilitySeat', 'operationZone', 'priorityClientId')) },
        [status]: { schema: array(struct('configuredIntensityLevel', 'operationZone', 'maxValue')) },
    }, methods: { [request]: {} } };
    const spec = { attributes: { [available]: 'rs', [status]: 'rs' }, instances: ['1'] };
    const level = (n) => [{ configuredIntensityLevel: n, operationZone: 1, maxValue: 4 }];
    const availability = [{ availabilitySeat: 1, operationZone: 1, priorityClientId: 0 }];
    const messages = [];
    let reads = 0;
    let writes = 0;
    const proxy = {
        init() {}, subscribeToAvailability(listener) { listener(true); },
        subscribe({ name, onReceive }) { onReceive(name === status ? level(0) : availability); },
        getValue(name) { assert.equal(name, status); return level(++reads === 1 ? 0 : 4); },
        callMethod(name) { assert.equal(name, request); writes++; return { accepted: 'IS_ACCEPTED' }; },
    };
    const worker = createNativeClimate({ [MASTER]: config }, { [MASTER]: spec }, { buildProxy: () => proxy },
        (message) => messages.push(message), (fn) => Promise.resolve().then(fn));
    t.after(() => worker.close());
    await worker.start();
    const report = messages.filter(m => m.snapshot).at(-1);
    worker.enqueue({ ...requestFor(report, 1), expected: { level: 3, max: 4 } });
    assert.equal(messages.find((m) => m.done === 1).success, false);
    worker.enqueue(requestFor(report, 2));
    for (const ms of [1, 150, 150, 150, 150]) {
        t.mock.timers.tick(ms);
        await new Promise(setImmediate);
    }
    assert.deepEqual(messages.at(-1), { done: 2, success: true });
    assert.equal(writes, 1);
    assert.equal(reads, 2);
});

async function mixedClimate(t, previousMasterZones = []) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const available = 'statusAvailableSeatClimate', status = 'statusSeatClimateHeating';
    const mode = 'statusACFunctionsAvailibility', aura = 'statusAURAPerso', setter = 'operationAURAPerso';
    const shape = struct('autoSeatHeatDR', 'autoSeatHeatPS', ...Array.from({ length: 13 }, (_, i) => 'other' + i));
    const master = { fields: {
        [available]: { schema: array(struct('availabilitySeat', 'operationZone', 'priorityClientId')) },
        [status]: { schema: array(struct('configuredIntensityLevel', 'operationZone', 'maxValue')) },
    }, methods: { requestSeatClimateSeatHeating: {} } };
    const legacy = { fields: { [mode]: { schema: struct('statusModeAirConditioningDR', 'statusModeAirConditioningPS') },
        statusSeatHeatingDR: { schema: struct('statusSeatHeaterDR') }, statusSeatHeatingPS: { schema: struct('statusSeatHeaterPS') },
        [aura]: { schema: shape }, [setter]: { schema: shape } }, methods: {} };
    const specs = {
        [MASTER]: { attributes: { [available]: 'rs', [status]: 'rs' }, instances: ['1'] },
        [LEGACY]: { attributes: { [mode]: 'rs', statusSeatHeatingDR: 'rs', statusSeatHeatingPS: 'rs', [aura]: 's', [setter]: 'w' }, instances: ['1'] },
    };
    const messages = [], writes = [], proxies = new Map();
    const masterValues = {};
    const legacyValues = { [mode]: { statusModeAirConditioningDR: 1, statusModeAirConditioningPS: 1 },
        statusSeatHeatingDR: { statusSeatHeaterDR: 0 }, statusSeatHeatingPS: { statusSeatHeaterPS: 0 },
        [aura]: { autoSeatHeatDR: 1, autoSeatHeatPS: 1 } };
    const native = { buildProxy(config) {
        const values = config === master ? masterValues : legacyValues;
        const listeners = new Map();
        const proxy = {
            init() {}, shutdown() {},
            subscribeToAvailability(listener) { this.offer = listener; listener(config === legacy); },
            subscribe({ name, onReceive }) {
                listeners.set(name, onReceive);
                if (values[name] !== undefined) onReceive(values[name]);
            },
            getValue(name) { return values[name]; },
            publish(name, value) { values[name] = value; if (listeners.has(name)) listeners.get(name)(value); },
            subscribed(name) { return listeners.has(name); },
            callMethod(name, { seatClimateHeating: [change] }) {
                assert.equal(name, 'requestSeatClimateSeatHeating');
                writes.push([MASTER, change.operationZone, change.configuredIntensityLevel]);
                this.publish(status, values[status].map(row => row.operationZone === change.operationZone ?
                    Object.assign({}, row, { configuredIntensityLevel: change.configuredIntensityLevel }) : row));
                return { accepted: 'IS_ACCEPTED' };
            },
            setValue(name, value) {
                assert.equal(name, setter);
                const zones = ['autoSeatHeatDR', 'autoSeatHeatPS'];
                const index = zones.findIndex(k => value[k] !== 15);
                assert.ok(index >= 0);
                assert.equal(value[zones[1 - index]], 15);
                writes.push([LEGACY, index + 1, value[zones[index]]]);
                this.publish(aura, Object.assign({}, values[aura], { [zones[index]]: value[zones[index]] }));
            },
        };
        proxies.set(config, proxy);
        return proxy;
    } };
    const worker = createNativeClimate({ [MASTER]: master, [LEGACY]: legacy }, specs, native,
        message => messages.push(message), fn => Promise.resolve().then(fn), undefined, previousMasterZones);
    t.after(() => worker.close());
    await worker.start();
    const tick = async () => { t.mock.timers.tick(300); await new Promise(setImmediate); };
    const until = async function(condition) {
        for (let i = 0; i < 45 && !condition(); i++) await tick();
        assert.ok(condition());
    };
    const tap = async function(id, key) {
        worker.enqueue(requestFor(messages.filter(m => m.snapshot).at(-1), id, key));
        await until(() => messages.some(m => m.done === id));
        return messages.find(m => m.done === id).success;
    };
    return { worker, writes, until, tap, master: () => proxies.get(master),
        latest: () => messages.filter(m => m.snapshot).at(-1), messages,
        advertise(...zones) { proxies.get(master).publish(available, zones.map(z => ({ availabilitySeat: 1, operationZone: z, priorityClientId: 0 }))); },
        heat(...zones) { proxies.get(master).publish(status, zones.map(z => ({ configuredIntensityLevel: 4, maxValue: 4, operationZone: z }))); } };
}

test('a seat advertised by ClimateMaster waits for its own fresh level through partial reports and withdrawal', async t => {
    const psg = 'passenger.heat';
    const { master, latest, until, tap, writes, advertise, heat, worker, messages } = await mixedClimate(t);
    assert.ok(await tap(1, psg), 'a configured but unoffered Master does not block native Climate');
    const first = master();
    first.offer(true);
    assert.equal(latest().snapshot[DRIVER].level, 1, 'a silent Master has not claimed the native Climate seat');
    assert.equal(latest().snapshot[psg].level, 0);
    advertise(1);
    await until(() => first.subscribed('statusAvailableSeatClimate'));
    assert.equal(latest().snapshot[DRIVER], null, 'the claimed seat waits for a Master intensity');
    assert.equal(latest().snapshot[psg].level, 0, 'an unclaimed native seat keeps its live provider');
    advertise(1, 2);
    assert.equal(latest().snapshot[psg], null, 'advertised passenger heat needs a Master intensity');
    heat(2, 1);
    await until(() => latest().snapshot[DRIVER]?.level === 4);
    assert.deepEqual(latest().snapshot[psg], { level: 4, max: 4 });
    await until(() => first.subscribed('statusSeatClimateHeating') && first.subscribed('statusAvailableSeatClimate'));
    heat(2);
    assert.equal(latest().snapshot[DRIVER], null, 'a partial Master report cannot substitute a Climate level for the driver');
    assert.equal(await tap(2, DRIVER), false);
    assert.equal(latest().snapshot[psg].level, 4);
    heat(1);
    assert.equal(latest().snapshot[psg], null);
    assert.equal(await tap(3, psg), false);
    heat(1, 2);
    advertise(2);
    assert.equal(latest().snapshot[DRIVER], null);
    assert.deepEqual(latest().snapshot[psg], { level: 4, max: 4 });
    heat(2, 1);
    advertise(1, 2);
    assert.equal(latest().snapshot[DRIVER], null, 'a returning seat cannot reuse a status received before reannouncement');
    heat(2);
    assert.equal(latest().snapshot[DRIVER], null);
    heat(2, 1);
    assert.equal(latest().snapshot[DRIVER].level, 4);
    for (const [i, field] of ['expected', 'revision', 'at'].entries()) {
        const request = requestFor(latest(), 10 + i);
        delete request[field];
        worker.enqueue(request);
        assert.deepEqual(messages.at(-1), { done: request.id, success: false });
    }
    worker.enqueue(requestFor(latest(), 4));
    first.offer(false);
    assert.equal(latest().snapshot[DRIVER], null);
    assert.equal(latest().snapshot[psg], null);
    first.publish('statusSeatClimateHeating', []);
    await until(() => messages.some(m => m.done === 4));
    assert.equal(messages.find(m => m.done === 4).success, false);
    assert.equal(await tap(5, psg), false);
    await until(() => master() !== first);
    assert.equal(latest().snapshot[DRIVER], null);
    master().offer(true);
    heat(1, 2);
    await until(() => latest().snapshot[DRIVER]?.level === 4);
    assert.ok(await tap(6, DRIVER));
    assert.ok(await tap(7, psg));
    assert.deepEqual(writes, [[LEGACY, 2, 0], [MASTER, 1, 0], [MASTER, 2, 0]]);
});

test('a replacement worker preserves known Master ownership without restoring old levels', async t => {
    const { latest, tap, writes } = await mixedClimate(t, [1]);
    assert.equal(latest().snapshot[DRIVER], null);
    assert.equal(await tap(1, DRIVER), false);
    assert.ok(await tap(2, 'passenger.heat'));
    assert.deepEqual(writes, [[LEGACY, 2, 0]]);
});

test('a delayed level read cannot revive a seat that lost and regained Master availability', async t => {
    const { master, latest, until, tap, writes, advertise, heat } = await mixedClimate(t);
    const proxy = master(), status = 'statusSeatClimateHeating';
    proxy.offer(true);
    advertise(1, 2);
    heat(1, 2);
    await until(() => latest().snapshot[DRIVER]?.level === 4 && proxy.subscribed(status) && proxy.subscribed('statusAvailableSeatClimate'));
    const get = proxy.getValue;
    let finishRead;
    proxy.getValue = function(name) {
        if (name !== status) return get.call(this, name);
        const oldLevels = get.call(this, name);
        return new Promise(resolve => { finishRead = () => resolve(oldLevels); });
    };
    t.mock.timers.tick(30001);
    await new Promise(setImmediate);
    await until(() => finishRead);
    advertise(2);
    advertise(1, 2);
    assert.equal(latest().snapshot[DRIVER], null);
    finishRead();
    await new Promise(setImmediate);
    assert.equal(latest().snapshot[DRIVER], null, 'the old getter cannot restore the driver after reannouncement');
    assert.equal(latest().snapshot['passenger.heat'].level, 4);
    assert.equal(await tap(9, DRIVER), false);
    heat(2, 1);
    assert.equal(latest().snapshot[DRIVER].level, 4);
    assert.deepEqual(writes, []);
});
