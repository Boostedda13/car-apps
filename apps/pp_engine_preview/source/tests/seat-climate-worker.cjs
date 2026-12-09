'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createNativeClimate } = require('../tools/pp-data-overlays/climate-worker');

const DRIVER = 'driver.heat';
const MASTER = 'de.bmw.infotainment.climate.climatemaster.ClimateMaster';
const LEGACY = 'de.bmw.infotainment.climate.Climate';
const struct = (...names) => ({ t: 'Struct', e: names.map((n) => ({ n, t: 'UInt8' })) });
const array = (e) => ({ t: 'Array', e });

for (const backend of [MASTER, LEGACY]) {
    test(`${backend.split('.').pop()} confirms each seat heat step through four and wraps to off`, { timeout: 5000 }, async (t) => {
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
                if (message.snapshot) displayed = message.snapshot;
                if (message.done && results.has(message.done)) {
                    results.get(message.done)(message.success);
                    results.delete(message.done);
                }
            }, (fn) => Promise.resolve().then(fn));
        t.after(() => worker.close());
        const press = (id) => new Promise((resolve) => {
            results.set(id, resolve);
            // Worker requests arrive on the next event-loop turn through child-process IPC.
            setImmediate(() => worker.enqueue({ id, key: DRIVER }));
        });

        await worker.start();
        assert.deepEqual(displayed[DRIVER], { level: 0, max: 4 });
        for (const [index, level] of [1, 2, 3, 4, 0].entries()) {
            const accepted = press(index + 1);
            if (level === 4) assert.equal(await press(6), false, 'a second pending tap is rejected');
            assert.equal(await accepted, true);
            assert.deepEqual(displayed[DRIVER], { level, max: 4 });
        }
        assert.deepEqual(writes, [1, 2, 3, 4, 0]);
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
    worker.enqueue({ id: 1, key: DRIVER, expected: { level: 2, max: 4 }, revision: prior });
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
    assert.deepEqual(writes, [3]);

    // BMW applies the write without notifying. The replacement proxy's first subscription is silent.
    echo = false;
    silentSubscriptions = 1;
    worker.enqueue({ id: 4, key: DRIVER });
    await until(() => done(4));
    assert.equal(done(4).success, false);
    assert.equal(latest().snapshot[DRIVER], null, 'drop the unconfirmed event-only cache');
    await until(() => latest().snapshot[DRIVER]?.level === 4);
    assert.deepEqual(writes, [3, 4], 'recovery observes the applied setting without replaying the command');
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
        getValue(name) { assert.equal(name, status); return level(++reads === 1 ? 0 : 1); },
        callMethod(name) { assert.equal(name, request); writes++; return { accepted: 'IS_ACCEPTED' }; },
    };
    const worker = createNativeClimate({ [MASTER]: config }, { [MASTER]: spec }, { buildProxy: () => proxy },
        (message) => messages.push(message), (fn) => Promise.resolve().then(fn));
    t.after(() => worker.close());
    await worker.start();
    worker.enqueue({ id: 1, key: DRIVER, expected: { level: 3, max: 4 } });
    assert.equal(messages.find((m) => m.done === 1).success, false);
    worker.enqueue({ id: 2, key: DRIVER });
    for (const ms of [1, 150, 150, 150, 150]) {
        t.mock.timers.tick(ms);
        await new Promise(setImmediate);
    }
    assert.deepEqual(messages.at(-1), { done: 2, success: true });
    assert.equal(writes, 1);
    assert.equal(reads, 2);
});
