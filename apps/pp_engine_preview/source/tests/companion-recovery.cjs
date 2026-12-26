'use strict';

// Companion helpers after a damaged file, a standby freeze, a missed read or a repeated crash.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { load, defaults } = require('../tools/pp-data-overlays/config');
const createClimate = require('../tools/pp-data-overlays/climate');
const { createNativeClimate } = require('../tools/pp-data-overlays/climate-worker');
const { createShiftLights } = require('../tools/pp-data-overlays/shift-lights');
const { checkBackoff } = require('./support/helper-processes.cjs');

const settle = async (turns = 20) => { for (let i = 0; i < turns; i++) await new Promise(setImmediate); };

test('damaged Overlays settings are set aside and the service starts with its defaults', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-overlays-'));
    t.after(() => fs.rmSync(directory, { recursive: true }));
    const warnings = t.mock.method(console, 'warn', () => {});
    const file = path.join(directory, 'settings.json');
    for (const contents of ['', '{"count":1,"slo', 'null', '{"count":1,"slots":[{},{},{}]}', '{"count":9,"slots":[{},{},{},{}]}']) {
        fs.writeFileSync(file, contents, { mode: 0o600 });
        assert.deepEqual(await load(file), defaults());
        assert.equal(fs.existsSync(file), false);
        assert.equal(fs.readFileSync(file + '.bad', 'utf8'), contents);
    }
    assert.equal(warnings.mock.callCount(), 5);
    fs.writeFileSync(file, JSON.stringify(defaults()));
    fs.chmodSync(file, 0o666);
    await assert.rejects(load(file), /Unexpected file/, 'a file others can write is still refused');
    assert.equal(fs.existsSync(file), true);
});

test('one failed seat read leaves the seat button in place', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1e6 });
    const master = 'de.bmw.infotainment.climate.climatemaster.ClimateMaster';
    const u8 = (n) => ({ n, t: 'UInt8' });
    const array = (...names) => ({ t: 'Array', e: { t: 'Struct', e: names.map(u8) } });
    const values = {
        statusAvailableSeatClimate: [{ availabilitySeat: 1, operationZone: 1, priorityClientId: 0 }],
        statusSeatClimateHeating: [{ configuredIntensityLevel: 2, operationZone: 1, maxValue: 3 }],
    };
    for (const failing of Object.keys(values)) {
        let failAt = Infinity;
        const levels = [];
        const proxy = {
            init() {}, subscribe() {}, subscribeToAvailability(listener) { listener(true); },
            async getValue(name) {
                await new Promise((resolve) => setTimeout(resolve, 40));
                if (name === failing && Date.now() >= failAt) { failAt = Infinity; throw new Error('timeout'); }
                return values[name];
            },
        };
        const worker = createNativeClimate({ [master]: { methods: { requestSeatClimateSeatHeating: {} }, fields: {
            statusAvailableSeatClimate: { schema: array('availabilitySeat', 'operationZone', 'priorityClientId') },
            statusSeatClimateHeating: { schema: array('configuredIntensityLevel', 'operationZone', 'maxValue') },
        } } }, { [master]: { instances: ['1'], attributes: { statusAvailableSeatClimate: 'rs', statusSeatClimateHeating: 'rs' } } },
        { buildProxy: () => proxy }, ({ snapshot }) => { if (snapshot) levels.push(snapshot['driver.heat']); }, async (fn) => fn());
        const advance = async (ms) => { for (let i = 0; i < ms; i += 20) { t.mock.timers.tick(20); await settle(3); } };
        await worker.start();
        await advance(3000);
        assert.deepEqual(levels.at(-1), { level: 2, max: 3 });
        const before = levels.length;
        failAt = Date.now() + 20000;
        await advance(100000);
        assert.equal(failAt, Infinity, 'the read failed once');
        assert(levels.slice(before).every(Boolean), failing + ' hid the button');
        worker.close();
    }
});

const HELPERS = {
    climate(t, spawn) {
        const manager = createClimate(() => {}, spawn);
        t.after(() => manager.close());
        manager.start();
    },
    'shift light'(t, spawn) {
        const renderer = Object.assign(new EventEmitter(), {
            connect() {}, close() {}, effect: (definition) => definition.target, uniform() {}, set() {},
        });
        const lights = createShiftLights(() => {}, { createRenderer: () => renderer, spawn });
        t.after(() => lights.close());
        lights.configure({ on: true, hud: true, start: 4500, flash: 6500 });
        renderer.emit('ready');
    },
};

for (const [name, start] of Object.entries(HELPERS)) {
    test('a ' + name + ' process that keeps crashing restarts less and less often', (t) => checkBackoff(t, start));
}
