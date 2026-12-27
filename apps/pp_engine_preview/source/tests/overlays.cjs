'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createController } = require('../tools/pp-data-overlays/service');
const { APP_ID, defaults, load, resetSlots } = require('../tools/pp-data-overlays/config');
const { createHmi } = require('../tools/pp-data-overlays/navigation-worker');
const { select: selectHeat, createNativeClimate } = require('../tools/pp-data-overlays/climate-worker');
const { hitAreas, paint, startStrip } = require('../tools/pp-data-overlays/strip');
const { Recorder, play } = require('../package/renderer/kit/record');
const { Canvas } = require('../package/renderer/kit/canvas');
const { APP, appPlacement, EngineDashboard } = require('../package/renderer/dashboard');

const markers = ['M', 'N', 'P', 'A'].map((mark) => ({ mark }));
const heaters = { 'driver.heat': { level: 3, max: 3 }, 'passenger.heat': { level: 0, max: 3 }, 'driver.wheel': { level: 1, max: 1 } };
const pending = () => {
    let finish;
    const promise = new Promise((resolve) => { finish = resolve; });
    return { promise, finish };
};

test('fresh settings use the centered PP DATA shortcut and allow changing or disabling it', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pp-overlays-defaults-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const state = await load(path.join(dir, 'settings.json'));
    const ui = require('../package/rhmiData/uiDescriptions/ID8/uiDescription.json');
    const { app, state: screen, offset } = state.slots[0].target;
    assert.equal(app, APP_ID);
    assert.equal(ui.containers[screen].name, 'ENGINE');
    assert.equal(offset, 0);
    assert.equal(state.slots[0].icon, null);
    assert.deepEqual(hitAreas(state.count).map(({ x }) => x), [1132]);

    const apps = [
        { id: APP_ID, applet: 20042, state: screen, offset, title: 'PP DATA', iconSource: { uid: 12227 } },
        { id: 'another_app', applet: 20043, state: 2, offset: 0, title: 'Another app' },
    ];
    let saved;
    const opened = [];
    const scan = async () => apps;
    const controller = createController(state, async (next) => { saved = next; }, scan, {
        async open(route) { opened.push(route); },
        async current() { return opened.at(-1); },
    }, () => {});
    assert.equal(controller.view().slots[0].title, 'PP DATA');
    await controller.catalog();
    assert.equal(controller.view().slots[0].previewId, APP_ID);
    await controller.gesture(0, false);
    assert.deepEqual(opened, [{ state: screen, applet: 20042 }]);
    const replacement = { app: 'another_app', state: 2, offset: 0 };
    assert.equal((await controller.command({ op: 'slot', i: 0, target: replacement })).state.slots[0].title, 'Another app');
    assert.deepEqual(saved.slots[0].target, replacement);
    await controller.command({ op: 'count', count: 0 });
    const restarted = createController(saved, async () => {}, scan, {}, () => {});
    await restarted.catalog();
    assert.equal(restarted.view().count, 0);
    assert.equal(restarted.view().slots[0].title, 'Another app');
    controller.close();
    restarted.close();
});

test('an install-time catalog refresh follows a stale scan without overlapping it', async () => {
    const firstScan = pending();
    const app = { id: APP_ID, applet: 20042, state: 1, offset: 0, title: 'PP DATA' };
    let scans = 0;
    const controller = createController(defaults(), async () => {}, () => {
        scans++;
        return scans === 1 ? firstScan.promise : [app];
    }, {}, () => {});

    const stale = controller.catalog();
    await Promise.resolve();
    const refreshed = controller.catalog(true);
    await Promise.resolve();
    assert.equal(scans, 1);
    assert.equal((await controller.command({ op: 'count', count: 0 })).state.count, 0);
    firstScan.finish([]);
    assert.deepEqual(await stale, []);
    assert.deepEqual(await refreshed, [app]);
    assert.equal(scans, 2);
    assert.equal(controller.view().count, 0);
    controller.close();
});

test('0 to 4 shortcuts and the three OE heater positions leave stock temperature and Climate Menu clear', () => {
    const x = [[], [1132], [1132, 1617], [1059, 1204, 1617], [1059, 1204, 1544, 1689]];
    const protectedAreas = [[365, 843], [1386, 1495], [1987, 2465]];
    for (let count = 0; count <= 4; count++) {
        assert.deepEqual(hitAreas(count).map((area) => area.x), x[count]);
        const zones = hitAreas(count, heaters);
        assert.deepEqual(zones.slice(count).map((area) => area.x), [20, 864, 2486]);
        assert.ok(zones.every((area) => area.y >= 0 && area.y + area.h <= 120));
        assert.ok(zones.every((area) => protectedAreas.every(([left, right]) => area.x >= right || area.x + area.w <= left)));
        for (const area of zones) {
            assert.ok(zones.every((other) => area === other || area.x >= other.x + other.w || area.x + area.w <= other.x));
        }
    }
});

test('ClimateMaster decodes the level and maximum from the same reported seat as the zone', () => {
    const schema = (...names) => ({ t: 'Array', e: { t: 'Struct', e: names.map((n) => ({ n, t: 'UInt8' })) } });
    const available = 'statusAvailableSeatClimate';
    const status = 'statusSeatClimateHeating';
    const at = Date.now();
    const values = new Map([[available, { at, value: [1, 2].map((zone) =>
        ({ availabilitySeat: 1, operationZone: zone, priorityClientId: 0 })) }]]);
    const service = { available: true, values, config: { methods: { requestSeatClimateSeatHeating: {} }, fields: {
        [available]: { schema: schema('availabilitySeat', 'operationZone', 'priorityClientId') },
        [status]: { schema: schema('configuredIntensityLevel', 'maxValue', 'operationZone') },
    } } };
    const services = new Map([['de.bmw.infotainment.climate.climatemaster.ClimateMaster', service]]);
    for (const [zone, key, otherKey] of [[1, 'driver.heat', 'passenger.heat'], [2, 'passenger.heat', 'driver.heat']]) {
        const other = { operationZone: 3 - zone, configuredIntensityLevel: 3, maxValue: 3 };
        for (const incomplete of [{ maxValue: 4 }, { configuredIntensityLevel: 2 }]) {
            values.set(status, { at, value: { seats: [Object.assign({ operationZone: zone }, incomplete), other] } });
            assert.equal(selectHeat(services, key), null);
            assert.deepEqual(selectHeat(services, otherKey).part, { level: 3, max: 3 });
        }
        values.set(status, { at, value: { seats: [other, { operationZone: zone, configuredIntensityLevel: 2, maxValue: 4 }] } });
        assert.deepEqual(selectHeat(services, key).part, { level: 2, max: 4 });
    }
});

test('a partial legacy climate notification retains only fresh, explicitly confirmed modes for each seat', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const legacy = 'de.bmw.infotainment.climate.Climate';
    const modes = 'statusACFunctionsAvailibility';
    const mode = (driver, passenger) => ({ statusModeAirConditioningDR: driver, statusModeAirConditioningPS: passenger });
    const struct = (...names) => ({ schema: { t: 'Struct', e: names.map((n) => ({ n, t: 'UInt8' })) } });
    const setter = 'operationStratificationSeatHeating';
    const fields = {
        [modes]: struct(...Object.keys(mode(0, 0))),
        statusSeatHeatingDR: struct('statusSeatHeaterDR'), statusSeatHeatingPS: struct('statusSeatHeaterPS'),
        [setter]: struct(...Array.from({ length: 17 }, (_, i) => ({ 4: 'drvSeatHeat', 6: 'psSeatHeat' })[i] || 'other' + i)),
    };
    const values = { [modes]: mode(0, 0), statusSeatHeatingDR: { statusSeatHeaterDR: 2 }, statusSeatHeatingPS: { statusSeatHeaterPS: 1 } };
    const subscriptions = new Map();
    let offered;
    let snapshot;
    let reads = 0;
    const proxy = {
        async init() {}, async subscribeToAvailability(fn) { offered = fn; fn(true); },
        async subscribe({ name, onReceive }) { subscriptions.set(name, onReceive); onReceive(values[name]); },
        async getValue(name) { if (name === modes) reads++; return values[name]; },
    };
    const worker = createNativeClimate({ [legacy]: { fields, methods: {} } }, { [legacy]: {
        instances: ['1'], attributes: { [modes]: 'rs', statusSeatHeatingDR: 'rs', statusSeatHeatingPS: 'rs', [setter]: 'w' },
    } }, { buildProxy: async () => proxy }, (message) => { if (message.snapshot) snapshot = message.snapshot; }, (fn) => Promise.resolve().then(fn));
    t.after(() => worker.close());
    const step = async (time) => { t.mock.timers.tick(time); await new Promise(setImmediate); };
    const driver = { level: 2, max: 3 }, passenger = { level: 1, max: 3 };
    await worker.start();
    subscriptions.get(modes)(mode(3, 0));
    assert.deepEqual(snapshot['driver.heat'], driver);
    assert.deepEqual(snapshot['passenger.heat'], passenger);

    // A complete getter returning the same bytes explicitly invalidates the driver's cached mode.
    values[modes] = mode(3, 0);
    await step(1);
    assert.equal(reads, 1);
    assert.equal(snapshot['driver.heat'], null);
    assert.deepEqual(snapshot['passenger.heat'], passenger);

    subscriptions.get(modes)(mode(0, 0));
    t.mock.timers.setTime(61002);
    subscriptions.get('statusSeatHeatingPS')(values.statusSeatHeatingPS);
    subscriptions.get('statusSeatHeatingDR')(values.statusSeatHeatingDR);
    subscriptions.get(modes)(mode(3, 0));
    assert.equal(snapshot['driver.heat'], null, 'new passenger reports cannot extend the driver mode');
    assert.deepEqual(snapshot['passenger.heat'], passenger);
    subscriptions.get(modes)(mode(0, 3));
    assert.deepEqual(snapshot['driver.heat'], driver);
    assert.deepEqual(snapshot['passenger.heat'], passenger);
    offered(false);
    subscriptions.get(modes)(mode(0, 0));
    assert.equal(snapshot['driver.heat'], null);
    assert.equal(snapshot['passenger.heat'], null);
});

test('the dashboard surface ends before the factory climate bar while preserving logical coordinates', () => {
    assert.deepEqual(appPlacement(2880, 960),
        { x: 0, y: 76, w: 2880, h: 764, scale: 1, ox: 0, oy: -76 });
    for (const [w, h] of [[2880, 960], [1920, 720], [2879, 960]]) {
        const bounds = appPlacement(w, h);
        const top = (h - 960 * bounds.scale) / 2;
        assert.ok(bounds.y >= top + APP.y * bounds.scale);
        assert.ok(bounds.y + bounds.h <= top + (APP.y + APP.h) * bounds.scale);
        const screenY = top + 400 * bounds.scale;
        assert.ok(Math.abs((screenY - bounds.y - bounds.oy) / bounds.scale - 400) < 1e-6);
    }
});

test('a forwarded climate touch restores the cached dashboard only while PP DATA has focus', () => {
    let active = true;
    let suspended = 0;
    const shows = [];
    const client = { ready: true, show: (on) => shows.push(on) };
    const dashboard = new EngineDashboard('fixture', null, () => suspended++, null, () => active);
    dashboard.client = client;
    dashboard.pressed = 'page:faults';

    dashboard.rendererClosed(client, true);
    assert.equal(dashboard.pressed, null);
    assert.deepEqual(shows, [true]);
    assert.equal(suspended, 0);

    dashboard.rendererClosed({ ready: true }, true);
    active = false;
    dashboard.rendererClosed(client, true);
    active = true;
    dashboard.rendererClosed(client, false);
    assert.deepEqual(shows, [true]);
    assert.equal(suspended, 1);
});

test('all four optional shortcuts use their assigned destinations and an acknowledged no-op tries the other applet', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const state = defaults();
    state.count = 4;
    const apps = [APP_ID, 'music_app', 'maps_app', 'info_app'].map((id, i) => ({ id, applet: 20003 + i, state: 1 + i }));
    state.slots = apps.map(({ id, state }, i) => ({ target: { app: id, state, offset: i === 2 ? 3000 : 0 }, icon: null }));
    const opened = [];
    let shown = { state: 20000, applet: 4 };
    let scans = 0;
    const controller = createController(state, async () => assert.fail('navigation must not overwrite settings'),
        async () => ++scans === 1 ? [] : apps, {
            async open(route) {
                opened.push(route);
                if (route.applet !== 20003) shown = route;
            },
            async current() { return shown; },
            async start() { assert.fail('the apps are already up'); },
        }, () => {});

    const first = controller.gesture(0, false);
    await new Promise(setImmediate);
    assert.deepEqual(opened, [{ state: 1, applet: 20003 }]);
    assert.equal(controller.view().navigation, 'unknown');
    t.mock.timers.tick(300);
    await first;
    for (const i of [1, 2, 3]) await controller.gesture(i, false);
    assert.equal(scans, 2);
    assert.deepEqual(opened, [
        { state: 1, applet: 20003 }, { state: 1, applet: 23003 }, { state: 2, applet: 20004 },
        { state: 3, applet: 23005 }, { state: 4, applet: 20006 },
    ]);
    assert.equal(controller.view().navigation, 'ready');
    controller.close();
});

test('an acknowledged cold open still tries AppStart when the HMI context is unavailable', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const app = { id: APP_ID, applet: 20003, state: 1 };
    const opened = [];
    let starts = 0;
    const controller = createController(defaults(), async () => {}, async () => [app], {
        async open(route) { opened.push(route.applet); },
        async current() {
            if (!starts) throw Error('context fixture unavailable');
            return { state: 1, applet: 20003 };
        },
        async start() { starts++; },
    }, () => {});
    const launch = controller.gesture(0, false);
    await new Promise(setImmediate);
    assert.deepEqual(opened, [20003, 23003]);
    assert.equal(starts, 1);
    t.mock.timers.tick(2000);
    await launch;
    assert.deepEqual(opened, [20003, 23003, 20003]);
    assert.equal(controller.view().navigation, 'ready');
    controller.close();
});

test('a cold shortcut launches the app, then opens its screen after registration', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const state = defaults();
    state.count = 1;
    state.slots[0] = { target: { app: 'sample', state: 3000, offset: 0 }, icon: null };
    const history = [];
    let started = false;
    const hmi = {
        async open(route) {
            history.push({ route, at: Date.now() });
            if (!started || route.applet === 20001) throw Error('screen not registered');
        },
        async current() { return history.at(-1).route; },
        async start(name) {
            history.push({ name, at: Date.now() });
            started = true;
        },
    };
    const controller = createController(state, async () => {}, async () => [{ id: 'sample', applet: 20001 }], hmi, () => {});
    const gesture = controller.gesture(0, false);
    await new Promise(setImmediate);
    assert.deepEqual(history.map((entry) => entry.name || entry.route.applet), [20001, 23001, 'sample']);
    t.mock.timers.tick(2000);
    await gesture;
    assert.deepEqual(history.map((entry) => entry.name || entry.route.applet), [20001, 23001, 'sample', 20001, 23001]);
    assert.equal(controller.view().navigation, 'ready');
    controller.close();
});

test('a cold shortcut cannot open a stale screen after settings change or shutdown', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const shutdown of [false, true]) {
        const state = defaults();
        state.count = 1;
        state.slots[0] = { target: { app: 'sample', state: 3000, offset: 0 }, icon: null };
        const opened = [];
        const controller = createController(state, async () => {}, async () => [{ id: 'sample', applet: 20001 }], {
            async open(route) {
                opened.push(route);
                throw Error('screen not registered');
            },
            async start() {},
        }, () => {});
        const gesture = controller.gesture(0, false);
        await new Promise(setImmediate);
        assert.equal(opened.length, 2);
        if (shutdown) controller.close();
        else assert.equal((await controller.command({ op: 'count', count: 0 })).state.count, 0);
        await gesture;
        t.mock.timers.tick(2000);
        assert.equal(opened.length, 2);
        if (shutdown) assert.ok((await controller.command({ op: 'count', count: 0 })).error);
        controller.close();
    }
});

test('the native worker accepts AppStart already-running responses and reads the reported visual context', async () => {
    const database = { interfaces: {
        'test.AppStart': { serviceId: 0xf9ca, methods: { start: { id: 1, inArgs: { appId: 'String', flags: 'UInt32' } } } },
        'test.HMIControl2': { serviceId: 0xb0a5, methods: { open: { id: 4, inArgs: {
            initiator: 'UInt8', state: 'UInt32', applet: 'UInt32', focusIndex: 'UInt32', focusApplet: 'UInt32', listIndex: 'Int32',
        } } } },
        'test.HMIContext2': { serviceId: 0xb0a4, fields: { context: { getter: { id: 3 } } } },
    } };
    let startReply = 2;
    const calls = [];
    const native = { buildProxy() { return {
        init() {},
        callMethod(name, args) {
            calls.push({ name, args });
            return name === 'start' ? startReply : 2;
        },
        getValue() { return { value: { GraphicalContext: { VisualContext: { StateId: 1, AppletId: 23003 } } } }; },
    }; } };
    const hmi = createHmi(database, native, async (_, service) => database.interfaces[service.name]);
    assert.equal(await hmi.start(APP_ID), true);
    startReply = { errorCode: 'APP_ALREADY_RUNNING' };
    assert.equal(await hmi.start(APP_ID), true);
    assert.deepEqual(calls[0].args, { appId: APP_ID, flags: 0 });
    assert.deepEqual(await hmi.current(), { state: 1, applet: 23003 });
    await assert.rejects(hmi.open({ state: 1, applet: 23003 }), /screen request \(2\)/);
    startReply = 1;
    await assert.rejects(hmi.start(APP_ID), /app start \(1\)/);
});

test('the native worker uses firmware-generated request and return schemas and waits for availability', async () => {
    const serviceName = 'test.HMIControl2';
    const database = { interfaces: { [serviceName]: { serviceId: 0xb0a5, methods: { open: { methodId: 4 } } } } };
    const schema = { t: 'Struct', e: [
        { n: 'initiator', t: 'Enum', w: 1, e: { HMI_HU: 3 } },
        { n: 'graphicalContext', t: 'Struct', e: [
            { n: 'visualContext', t: 'Struct', e: [{ n: 'stateId', t: 'UInt32' }, { n: 'appletId', t: 'UInt32' }] },
            { n: 'focusIndex', t: 'Struct', e: [{ n: 'focusIndex', t: 'UInt32' }, { n: 'appletId', t: 'UInt32' }] },
            { n: 'listIndex', t: 'Int32' },
        ] },
    ] };
    const retSchema = { t: 'Struct', e: [{ n: 'confirmation', t: 'Enum', e: { REQUEST_ACCEPTED: 0, DENIED: 1 } }] };
    const cfg = { methods: { open: { schema, retSchema } } };
    const sequence = [];
    let confirmation = 'REQUEST_ACCEPTED';
    let expectedArgs = { initiator: 'HMI_HU', graphicalContext: {
        visualContext: { stateId: 1, appletId: 23003 }, focusIndex: { focusIndex: 0, appletId: 0 }, listIndex: -1,
    } };
    const native = { buildProxy() { return {
        init() { sequence.push('init'); },
        subscribeToAvailability() { sequence.push('subscribe'); },
        waitUntilAvailable() { sequence.push('available'); },
        callMethod(name, args) {
            assert.equal(name, 'open');
            assert.deepEqual(args, expectedArgs);
            sequence.push('open');
            return { confirmation };
        },
    }; } };
    const hmi = createHmi(database, native, async () => cfg);
    assert.equal(await hmi.open({ state: 1, applet: 23003 }), true);
    assert.deepEqual(sequence, ['init', 'subscribe', 'available', 'open']);
    confirmation = 'DENIED';
    await assert.rejects(hmi.open({ state: 1, applet: 23003 }), /screen request \(1\)/);
    assert.deepEqual(sequence, ['init', 'subscribe', 'available', 'open', 'available', 'open']);

    cfg.methods.open.schema = { t: 'Struct', e: [
        { n: 'role', t: 'Enum', w: 1, e: { HMI_HU: 3 } },
        ...['a', 'b', 'c', 'd', 'e'].map((name) => ({ n: name, t: 'UInt32' })),
    ] };
    expectedArgs = { role: 'HMI_HU', a: 1, b: 23003, c: 0, d: 0, e: 0xffffffff };
    confirmation = 'REQUEST_ACCEPTED';
    assert.equal(await hmi.open({ state: 1, applet: 23003 }), true);
    cfg.methods.open.schema.e.push({ n: 'extra', t: 'UInt32' });
    await assert.rejects(hmi.open({ state: 1, applet: 23003 }), /input types unavailable or incompatible/);
});

test('retains all assignments as shortcut count changes, and publishes only saved updates', async () => {
    const changes = [];
    const written = [];
    const app = { id: 'sample', title: 'Example', applet: 20034, state: 3000, offset: 0 };
    const saved = { count: 0, slots: resetSlots() };
    const controller = createController(saved, async (next) => written.push(next), async () => [app], {}, (view) => changes.push(view));
    controller.start();
    assert.equal(controller.view().count, 0);
    for (const count of [1, 2, 3, 4, 0, 4]) {
        const response = await controller.command({ op: 'count', count });
        assert.equal(response.state.count, count);
        assert.equal(written.at(-1).count, count);
        assert.equal(changes.at(-1).count, count);
    }
    assert.equal((await controller.command({ op: 'targets' })).targets.apps[0].id, 'sample');
    const assigned = await controller.command({ op: 'slot', i: 0, target: { app: 'sample', state: 3000, offset: 0 } });
    assert.equal(assigned.state.slots[0].title, 'Example');
    assert.equal((await controller.command({ op: 'icon', i: 0, icon: 'phone' })).state.slots[0].iconName, 'Phone');
    assert.equal((await controller.command({ op: 'slot', i: 0, target: null })).state.slots[0].empty, true);
    assert.ok((await controller.command({ op: 'slot', i: 0, target: { state: 45678, applet: 9876 } })).error);
    assert.equal((await controller.command({ op: 'icons', q: 'phone' })).icons.items[0].name, 'Phone');
    assert.equal((await controller.command({ op: 'reset' })).state.slots[0].title, 'Media');
});

test('the companion starts shift lights from saved settings and applies only committed edits', async () => {
    const oldSettings = { count: 0, slots: resetSlots() };
    const writes = [];
    const changes = [];
    const configured = [];
    let closed = false;
    let factoryLights = false;
    let failWrite = false;
    const shift = (changed) => ({
        configure(settings) { configured.push(settings); },
        setFactory(value) { factoryLights = value; changed(); },
        view() { return { own: factoryLights, renderer: 'off' }; },
        close() { closed = true; },
    });
    const start = (initial) => createController(initial, async (next) => {
        if (failWrite) throw Error('disk fixture');
        writes.push(next);
    }, async () => [], {}, (view) => changes.push(view), Date.now, undefined, undefined, shift);
    const controller = start(oldSettings);
    controller.start();
    const edit = (key, value) => controller.command({ op: 'shift', key, value });
    try {
        assert.deepEqual(configured, [{ on: false, hud: true, start: 4500, flash: 6500 }]);
        assert.deepEqual(controller.view().shift.settings, configured[0]);
        for (const [key, value] of [['auto', true], ['__proto__', 1], ['hud', 1], ['start', 1999],
            ['flash', 10001], ['start', 4510]]) {
            assert.equal((await edit(key, value)).error, 'Invalid shift light setting');
        }
        assert.equal(writes.length, 0);
        await edit('on', true);
        await edit('hud', false);
        await edit('start', 9000);
        assert.equal(writes.at(-1).shift.start, 6000);
        await edit('flash', 3000);
        assert.deepEqual(configured.at(-1), { on: true, hud: false, start: 2500, flash: 3000 });
        assert.deepEqual(changes.at(-1).shift.settings, configured.at(-1));
        assert.deepEqual(writes.at(-1).slots, oldSettings.slots);
        assert.equal(writes.at(-1).count, oldSettings.count);
        await edit('flash', 3000);
        assert.equal(writes.length, 4, 'unchanged settings skip disk and renderer');
        failWrite = true;
        assert.equal((await edit('flash', 7000)).error, 'Could not save Overlays settings');
        assert.equal(controller.view().shift.settings.flash, 3000);
        assert.equal(configured.length, 5);
        controller.mModeEvent({ type: 'availability', ready: true });
        controller.mModeEvent({ type: 'vehicle', awake: true });
        controller.mModeEvent({ type: 'setup', active: 0, split: true });
        assert.equal(changes.at(-1).shift.own, true, 'a confirmed MDrive setup identifies factory lights');
    } finally { controller.close(); }
    assert.equal(closed, true);

    const restarted = start(writes.at(-1));
    try {
        restarted.start();
        assert.deepEqual(configured.at(-1), writes.at(-1).shift);
    } finally { restarted.close(); }
});

test('a competing commit cannot overwrite a write in progress or a stale hold', async () => {
    const disk = pending();
    const current = pending();
    const untilWrite = pending();
    const hmi = { current: () => current.promise };
    const controller = createController(defaults(), () => { untilWrite.finish(); return disk.promise; }, async () => [], hmi, () => {});
    const first = controller.command({ op: 'count', count: 3 });
    await untilWrite.promise;
    assert.equal(controller.view().count, 1);
    assert.equal((await controller.command({ op: 'count', count: 4 })).error, 'Overlays is busy');
    disk.finish();
    assert.equal((await first).state.count, 3);

    const holding = controller.gesture(0, true);
    await controller.command({ op: 'count', count: 2 });
    current.finish({ state: 1, applet: 4 });
    await holding;
    assert.equal(controller.view().count, 2);
    assert.equal(controller.view().slots[0].title, 'PP DATA');
});

test('a rejected persistence write leaves the last confirmed count intact', async () => {
    const controller = createController(defaults(), async () => { throw Error('disk fixture'); }, async () => [], {}, () => {});
    const response = await controller.command({ op: 'count', count: 4 });
    assert.ok(response.error);
    assert.equal(controller.view().count, 1);
});

test('renderer confines surfaces and touch claims to individual controls and closes them', () => {
    const recording = new Recorder(2880, 120);
    const zones = hitAreas(4, heaters);
    for (let n = 0; n < 10000; n++) paint(recording, markers, zones, n % 4, heaters);
    assert.equal(recording.buf.byteLength, 65536);

    class RenderFixture extends EventEmitter {
        connect() {
            this.ready = true;
            this.emit('ready', { w: 2880, h: 960 }, { touch: true });
        }
        close() { this.closed = true; }
        place(placement) { this.placement = placement; }
        claim(rects) { this.claims = rects; }
        show(value) { this.visible = value; }
        frame(value) { this.lastFrame = value; }
    }
    const clients = [];
    let now = 0;
    const actions = [];
    const createClient = () => {
        const client = new RenderFixture();
        clients.push(client);
        return client;
    };
    const strip = startStrip(createClient, (...args) => actions.push(args), () => {}, () => now);
    try {
        strip.replace(4, markers, heaters);
        assert.equal(clients.length, 7);
        assert.ok(clients.every((client) => !client.visible));
        now = 16000;
        strip.replace(4, markers, heaters);
        zones.forEach(({ x, y, w, h, touch }, i) => {
            const client = clients[i];
            assert.deepEqual(client.placement, { x, y: 840 + y, w, h, scale: 1 });
            assert.deepEqual(client.claims, [touch || { x: 0, y: 0, w, h }]);
            assert.ok(client.visible);
            assert.ok([[365, 843], [1386, 1495], [1987, 2465]].every(([left, right]) => x >= right || x + w <= left));
        });
        const first = clients[0];
        const frame = new Canvas(132, 94);
        frame.clear('#000000');
        play(first.lastFrame.words(), frame);
        assert.equal(frame.d[3], 0, 'unused corners of a button remain transparent');
        assert.ok(frame.d.some((value, index) => index % 4 === 3 && value > 0), 'the shortcut icon is drawn');
        first.emit('touch', 'down', 1400, 50);
        first.emit('touch', 'up', 1400, 50);
        first.emit('touch', 'down', 21, 50);
        first.emit('touch', 'up', 21, 50);
        clients[5].emit('touch', 'down', 36, 4);
        clients[5].emit('touch', 'up', 36, 4);
        clients[5].emit('touch', 'down', 36, 50);
        clients[5].emit('touch', 'up', 36, 50);
        assert.deepEqual(actions, [[0, false], ['driver.heat', false]]);
        strip.replace(1, markers, heaters);
        assert.equal(first.placement.x, hitAreas(1)[0].x);
        assert.ok(clients.slice(1, 4).every((client) => client.closed && !client.claims.length));
        strip.replace(0, markers, heaters);
        assert.equal(clients.filter((client) => client.visible).length, 3);
        strip.replace(0, markers);
    } finally { strip.close(); }
    assert.ok(clients.every((client) => client.closed && !client.visible && !client.claims.length));
});

test('PP DASH sits beside the heated wheel, clear of the BMW controls, with no shortcuts and independent touch and paint', async t => {
    // Pictures belong to the recorder that made them. The packaged tool carries its own copy.
    const tool = require('node:fs').realpathSync(require.resolve('../tools/pp-data-overlays/strip'));
    const { play } = require('node:module').createRequire(tool)('../../package/renderer/kit/record');
    const clients = [], taps = [];
    let now = 10000;
    const strip = startStrip(() => {
        const c = Object.assign(new EventEmitter(),{
            connect(){this.ready=true; this.emit('ready',{w:2880,h:960},{touch:true});},
            place(p){this.box=p;},claim(r){this.rects=r;},show(){},close(){},
            frame(r){this.image=play(r.words(), new Canvas(r.w,r.h));}
        });
        clients.push(c);
        return c;
    },key=>taps.push(key),()=>{},()=>now);
    t.after(()=>strip.close());
    for (let n=0;n<=4;n++) {
        const areas=hitAreas(n,{...heaters,widget:true});
        const pp=areas.pop();
        assert.equal(pp.key,'widget');
        assert(areas.every(area=>area.x+area.w<pp.x || area.x>pp.x+pp.w));
        // BMW draws seat ventilation from x 222 on cars that have it.
        assert(pp.x>=20+120 && pp.x+pp.w<=222);
    }
    const show=widget=>strip.replace(0,[],{...heaters,widget});
    show(true);
    now+=16000;
    show(true);
    const pp=clients.find(c=>c.box.x===141);
    assert.deepEqual(pp.box,{x:141,y:840,w:80,h:120,scale:1});
    assert.equal(pp.image.d[3],0);
    const painted=(r,g,b)=>{let n=0;for(let i=0;i<pp.image.d.length;i+=4)
        if(pp.image.d[i]===r&&pp.image.d[i+1]===g&&pp.image.d[i+2]===b&&pp.image.d[i+3]===255)n++;return n;};
    assert(painted(0x75,0x32,0xe5)>100 && painted(255,255,255)>100, 'the PP logo');
    assert(painted(0,0xf0,0x50)>100 && !painted(255,0,0x20), 'a green word while on');
    const on=pp.image.png();
    pp.emit('touch','down',37,45);
    pp.emit('touch','move',-2,45);
    pp.emit('touch','up',37,45);
    assert.deepEqual(taps,[]);
    pp.emit('touch','down',37,45);
    pp.emit('touch','up',37,45);
    assert.deepEqual(taps,['widget']);
    // The whole surface is the button, not only the logo and the word.
    assert.deepEqual(pp.rects,[{x:0,y:0,w:80,h:120}]);
    for(const [x,y] of [[0,0],[79,0],[0,119],[79,119],[40,68]]){
        taps.length=0;
        pp.emit('touch','down',x,y);
        pp.emit('touch','up',x,y);
        assert.deepEqual(taps,['widget'],x+','+y);
    }
    const alpha=(x,y)=>pp.image.d[(y*pp.image.w+x)*4+3];
    for(let y=0;y<120;y++) assert(!alpha(0,y) && !alpha(79,y),'nothing is cut off at the sides');
    show(false);
    assert(painted(255,0,0x20)>100 && !painted(0,0xf0,0x50), 'a red word while off');
    if(process.env.PP_SWITCH_PREVIEW){
        const fs=require('node:fs');
        fs.writeFileSync(process.env.PP_SWITCH_PREVIEW+'-on.png',on);
        fs.writeFileSync(process.env.PP_SWITCH_PREVIEW+'-off.png',pp.image.png());
    }
    const folder=await mkdtemp(path.join(tmpdir(),'pp-switch-'));
    t.after(()=>rm(folder,{recursive:true,force:true}));
    const file=path.join(folder,'settings.json');
    const config=require('../tools/pp-data-overlays/config');
    await config.save(file,{...config.defaults(),widget:false});
    assert.equal(config.config(await config.readJson(file,8192,[process.getuid()])).widget,undefined);
});
