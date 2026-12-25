'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { readings } = require('../src/telemetry');

function fixture(t, saved = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-shift-simulation-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'pp-settings.json');
    fs.writeFileSync(file, JSON.stringify(saved));
    const open = () => {
        const features = new Features(() => {}, directory);
        features.diagnostics.tick = () => {};
        return features;
    };
    return { features: open(), file, open };
}

function toggle(features) {
    features.select('settings');
    assert.equal(features.action('settings:simulate'), true);
    features.select('engine');
}

const since = 10000;
function paint(features, ms, stationary, raw = { rpm: 3304, stage: 'D', speed: 0 }) {
    const at = since + ms;
    const state = { at, since, stationary, rpm: raw.rpm / 4 };
    return features.update(readings(raw, features.page), raw, at, state);
}

test('Simulate starts off for each launch and toggles only on the regular Settings page', (t) => {
    const saved = { language: 'es', fuelScale: 2.625, thresholds: { rpm: { alarm: 5941, alarmOff: true } } };
    const { features, file, open } = fixture(t, saved);
    assert.equal(features.simulate, false);
    assert.equal(features.action('settings:simulate'), undefined);
    features.select('settings');
    assert.equal(paint(features, 0, true).content.settings.simulate, false);
    features.overlays.open = true;
    assert.equal(features.action('settings:simulate'), undefined);
    features.overlays.open = false;
    assert.equal(features.startDialEdit('rpm'), true);
    assert.equal(features.action('settings:simulate'), undefined);
    features.finishDialEdit(false);
    assert.equal(features.action('settings:simulate'), true);
    assert.equal(paint(features, 0, true).content.settings.simulate, true);
    features.select('fuel');
    features.pause();
    assert.equal(features.simulate, true);
    assert.equal(features.action('settings:simulate'), undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(saved));
    assert.equal(open().simulate, false);
    features.select('settings');
    assert.equal(features.action('settings:simulate'), true);
    assert.equal(features.simulate, false);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(saved));
});

test('stationary simulation cycles through all eight pictures every 500 ms without holding either endpoint twice', (t) => {
    const period = [0, 1, 2, 3, 4, 5, 6, 7, 6, 5, 4, 3, 2, 1];
    for (const shiftPointEncouragement of [false, true]) {
        const { features } = fixture(t, { shiftPointEncouragement, thresholds: { rpm: { alarm: 5500, alarmOff: true } } });
        toggle(features);
        for (let step = 0; step <= period.length * 2; step++) {
            const i = period[step % period.length];
            for (const offset of [0, 499]) {
                const raw = { rpm: step % 2 ? 6108 : 3500, speed: 0 };
                const frame = paint(features, step * 500 + offset, true, raw).engine;
                assert.deepEqual(frame.shiftEncouragement, { frame: i });
                assert.equal(frame.rpm, readings(raw).rpm);
                assert.equal(frame.simulating, true);
                assert.equal(frame.simulationStatus, undefined);
            }
        }
    }
});

test('movement, speed loss and focus or tab changes interrupt simulation and rearm it at picture one', (t) => {
    const { features } = fixture(t, { shiftPointEncouragement: true });
    toggle(features);
    const raw = { speed: 0, rpm: 28800, stage: 'D' };
    const measured = { since, rpm: 7200 };
    const draw = (ms, stationary) => features.update(readings(raw), raw, since + ms,
        { ...measured, at: since + ms, stationary }).engine;
    const waiting = draw(0, null);
    assert.equal(waiting.simulationStatus, 'Waiting for vehicle speed');
    assert.equal(waiting.shiftEncouragement, undefined, 'the normal high-RPM cue cannot take over during simulation');
    assert.equal(draw(150, true).shiftEncouragement.frame, 0);
    assert.equal(draw(1650, true).shiftEncouragement.frame, 3);
    const moving = draw(1700, false);
    assert.equal(moving.simulationStatus, 'Simulation paused while moving');
    assert.equal(moving.shiftEncouragement, undefined);
    assert.equal(draw(2600, true).shiftEncouragement.frame, 0);
    assert.equal(draw(3600, true).shiftEncouragement.frame, 2);
    assert.equal(draw(3700, null).shiftEncouragement, undefined);
    assert.equal(draw(4200, true).shiftEncouragement.frame, 0);

    const hidden = features.update(readings(raw), raw, since + 4600, null).engine;
    assert.equal(hidden.simulating, undefined);
    assert.equal(hidden.shiftEncouragement, undefined);
    assert.equal(hidden.simulationStatus, undefined);
    assert.equal(draw(5700, true).shiftEncouragement.frame, 0);
    features.pause();
    assert.equal(draw(7700, true).shiftEncouragement.frame, 0);
    features.select('fuel');
    assert.equal(paint(features, 7800, true).engine, undefined);
    features.select('engine');
    assert.equal(draw(8800, true).shiftEncouragement.frame, 0);

    toggle(features);
    assert.equal(paint(features, 9000, true).engine.shiftEncouragement, undefined, 'idle is below the normal cue’s first threshold');
    const normal = draw(9200, true);
    assert.deepEqual(normal.shiftEncouragement, { frame: 7, rpm: 7200 });
    assert.equal(normal.simulating, undefined);
});

test('simulation keeps the ordinary Engine gear lookup when the saved RPM artwork is also enabled', (t) => {
    const { features } = fixture(t, { shiftPointEncouragement: true });
    toggle(features);
    const observed = [];
    const raw = { speed: 0, rpm: 0, stage: 'P' };
    const source = { since, at: since, rpm: 0, stationary: true };
    features.engineGearRequest = (gear) => { observed.push(gear); };
    const frame = features.update(readings(raw), raw, since, source);
    assert.deepEqual(frame.engine.shiftEncouragement, { frame: 0 });
    assert.deepEqual(observed, ['P'], 'simulation never requests a second Park source to qualify its animation');
});

test('stationary preview follows the selected displays even with live encouragement off', t => {
    const { features } = fixture(t);
    toggle(features);
    assert.equal(paint(features, 0, true).engine.widget, false);
    for (const destination of ['dash', 'both']) {
        features.select('settings');
        assert(features.action('shift:destination'));
        assert.equal(features.display.shiftDestination, destination);
        features.select('engine');
        for (let i = 0; i < 8; i++) {
            const engine = paint(features, i * 500, true).engine;
            assert.deepEqual(engine.widget, { preview: i });
            assert.deepEqual(engine.shiftEncouragement, destination === 'both' ? { frame: i } : undefined);
        }
        assert.deepEqual(paint(features, 4100, false).engine.widget, { preview: null });
        assert.deepEqual(paint(features, 4200, null).engine.widget, { preview: null });
    }
});
