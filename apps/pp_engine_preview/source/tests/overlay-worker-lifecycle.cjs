'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const createClimate = require('../tools/pp-data-overlays/climate');
const { createNativeClimate } = require('../tools/pp-data-overlays/climate-worker');
const navigation = require('../tools/pp-data-overlays/navigation');

const MASTER = 'de.bmw.infotainment.climate.climatemaster.ClimateMaster';
const WHEEL = 'de.bmw.body.steeringwheelcomfort.SteeringWheelClimate';
const AVAILABLE = 'statusAvailableSeatClimate';
const HEAT = 'statusSeatClimateHeating';
const DRIVER = 'driver.heat';
const struct = (...names) => ({ t: 'Struct', e: names.map((n) => ({ n, t: 'UInt8' })) });
const seatHeat = (level, max = 4) => [{ configuredIntensityLevel: level, operationZone: 1, maxValue: max }];
const masterConfig = { name: MASTER, fields: {
    [AVAILABLE]: { schema: { t: 'Array', e: struct('availabilitySeat', 'operationZone', 'priorityClientId') } },
    [HEAT]: { schema: { t: 'Array', e: struct('configuredIntensityLevel', 'operationZone', 'maxValue') } },
}, methods: { requestSeatClimateSeatHeating: {} } };
const wheelConfig = { name: WHEEL, fields: {
    heatingState: { schema: struct('functionalityCoded', 'availability', 'heating') },
}, methods: { requestHeating: {} } };

function processFixture() {
    return Object.assign(new EventEmitter(), { connected: true, kills: [], requests: [],
        kill(signal) { this.kills.push(signal); },
        send(request, callback) { this.requests.push(request); callback(); } });
}

test('worker disconnect clears climate state and rejects navigation before close', async () => {
    const heater = processFixture();
    const heat = createClimate(() => {}, () => heater);
    const children = [processFixture(), processFixture()];
    let count = 0;
    const hmi = navigation(() => children[count++]);
    try {
        heat.start();
        heater.emit('message', { snapshot: { [DRIVER]: { level: 1, max: 4 } }, revisions: { [DRIVER]: 1 } });
        assert.equal(heat.tap(DRIVER), true);
        heater.connected = false;
        heater.emit('disconnect');
        assert.equal(heat.state()[DRIVER], null);
        heater.emit('message', { snapshot: { [DRIVER]: { level: 4, max: 4 } } });
        assert.equal(heat.state()[DRIVER], null);
        assert.deepEqual(heater.kills, ['SIGKILL']);

        const first = hmi.current();
        children[0].connected = false;
        children[0].emit('disconnect');
        await assert.rejects(first, /disconnected/);
        await assert.rejects(hmi.current(), /busy/);
        assert.equal(count, 1);
        children[0].emit('close');
        const second = hmi.current();
        const [{ id }] = children[1].requests;
        children[0].emit('message', { id, value: 'stale' });
        children[1].emit('message', { id, value: 'current' });
        assert.equal(await second, 'current');
    } finally { heat.close(); hmi.close(); }
});

function fixture(configs, callbacks = {}) {
    const subscriptions = new Map();
    let beforeRequest;
    const specs = Object.fromEntries(Object.entries(configs).map(([name, config]) => [name, { instances: ['1'],
        attributes: Object.fromEntries(Object.keys(config.fields).map((field) => [field, 'rs'])) }]));
    const values = { [AVAILABLE]: [{ availabilitySeat: 1, operationZone: 1, priorityClientId: 0 }],
        [HEAT]: seatHeat(0), heatingState: { functionalityCoded: 1, availability: 1, heating: 0 } };
    const availability = new Map();
    const messages = [];
    const node = { async buildProxy(config) { return {
        async init() { if (callbacks.init) await callbacks.init(config.name); },
        async subscribeToAvailability(listener) {
            availability.set(config.name, listener);
            if (callbacks.watchAvailability) callbacks.watchAvailability(config.name, listener);
            else listener(true);
        },
        async subscribe({ name, onReceive }) { subscriptions.set(name, onReceive); onReceive(values[name]); },
        async getValue(name) { if (callbacks.getValue) callbacks.getValue(name); return values[name]; },
        isAvailable() { return callbacks.isAvailable ? callbacks.isAvailable(config.name) : true; },
        async callMethod() { return callbacks.callMethod(availability, subscriptions); },
        async shutdown() { if (callbacks.shutdown) callbacks.shutdown(config.name); },
    }; } };
    const worker = createNativeClimate(configs, specs, node, (message) => messages.push(message),
        (operation) => Promise.resolve().then(() => {
            const hook = beforeRequest;
            beforeRequest = null;
            if (hook) hook();
            return operation();
        }));
    return { worker, messages, availability, subscriptions, beforeNextRequest(hook) { beforeRequest = hook; } };
}

function press(messages, id) {
    const current = messages.filter(m => m.snapshot).at(-1);
    return { id, key: DRIVER, at: Date.now(), expected: current.snapshot[DRIVER], revision: current.revisions[DRIVER] };
}

function waitForCompletion(messages, id) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + 1000;
        function verify() {
            const response = messages.find(({ done }) => done === id);
            if (response) resolve(response);
            else if (Date.now() >= deadline) reject(new Error('No climate response'));
            else setTimeout(verify, 15);
        }
        verify();
    });
}

test('climate waits for startup, then ignores listeners and polls from a failed provider', { timeout: 3500 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let unblock;
    let signalStartup;
    const gate = new Promise((resolve) => { unblock = resolve; });
    const waiting = new Promise((resolve) => { signalStartup = resolve; });
    const getters = [];
    const shutDown = [];
    const { worker, messages, availability } = fixture({ [MASTER]: masterConfig, [WHEEL]: wheelConfig }, {
        init(name) { if (name === WHEEL) { signalStartup(); return gate; } },
        watchAvailability(name, listener) {
            listener(true);
            if (name === WHEEL) throw new Error('setup rollback fixture');
        },
        getValue: (name) => getters.push(name), shutdown: (name) => shutDown.push(name),
    });
    t.after(() => { unblock(); worker.close(); });
    const start = worker.start();
    await waiting;
    worker.enqueue(press(messages, 1));
    assert.deepEqual(messages.map((message) => message.snapshot ? message.snapshot[DRIVER] : message.success), [null, null, false]);
    unblock();
    await start;
    assert.deepEqual(shutDown, [WHEEL]);
    assert.deepEqual(messages[messages.length - 1].snapshot[DRIVER], { level: 0, max: 4 });
    assert.equal(messages[messages.length - 1].snapshot['driver.wheel'], null);
    availability.get(WHEEL)(true);

    for (const elapsed of [1, 300, 300]) {
        t.mock.timers.tick(elapsed);
        await new Promise(setImmediate);
    }
    assert.ok(getters.includes(HEAT));
    assert.ok(!getters.includes('heatingState'));
    assert.equal(messages[messages.length - 1].snapshot['driver.wheel'], null);
});

test('a new climate provider epoch cannot complete the prior heater write', { timeout: 2000 }, async (t) => {
    const { worker, messages } = fixture({ [MASTER]: masterConfig }, {
        callMethod(availability, subscriptions) {
            const offered = availability.get(MASTER);
            offered(false);
            offered(true);
            subscriptions.get(AVAILABLE)([{ availabilitySeat: 1, operationZone: 1, priorityClientId: 0 }]);
            subscriptions.get(HEAT)(seatHeat(1));
            return { accepted: 'IS_ACCEPTED' };
        },
    });
    t.after(() => worker.close());
    await worker.start();
    worker.enqueue(press(messages, 2));
    assert.deepEqual(await waitForCompletion(messages, 2), { done: 2, success: false });
    assert.equal(messages.filter(({ snapshot }) => snapshot).at(-1).snapshot[DRIVER], null,
        'delayed callbacks on the withdrawn proxy cannot restore the control');
});

test('changes to a seat level or maximum before dispatch cancel the stale press', { timeout: 2200 }, async (t) => {
    let writes = 0;
    const { worker, messages, subscriptions, beforeNextRequest } = fixture({ [MASTER]: masterConfig }, {
        callMethod() { writes++; return { accepted: 'IS_ACCEPTED' }; },
    });
    t.after(() => worker.close());
    await worker.start();
    for (const [id, nextState] of [[3, seatHeat(2)], [4, seatHeat(2, 3)]]) {
        beforeNextRequest(() => subscriptions.get(HEAT)(nextState));
        worker.enqueue(press(messages, id));
        assert.deepEqual(await waitForCompletion(messages, id), { done: id, success: false });
    }
    assert.equal(writes, 0);
    assert.deepEqual(messages.filter(({ snapshot }) => snapshot).at(-1).snapshot[DRIVER], { level: 2, max: 3 });
});
