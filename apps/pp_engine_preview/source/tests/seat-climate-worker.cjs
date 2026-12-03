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
