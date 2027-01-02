'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { Diagnostics, obd } = require('../package/data/diagnostics');
const { EGS_GEAR, ENGINE_BOOST_READS } = require('../package/data/catalog');
const { frameAtRpm, FRAME_COUNT } = require('../package/data/shift-encouragement');
const { readings } = require('../src/telemetry');

test('upgrading an existing PP DATA settings file preserves every saved value through toggles and relaunches', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-encouragement-settings-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'pp-settings.json');
    // Complete 0.2.30 file, including retained values for disabled Warning / Alarm switches.
    const previous = {
        fuelScale: 2.625,
        scales: { rpm: 8300, boost: 2.75, power: 718, torque: 900, oil: 167, coolant: 147, intake: 95, heat: 70 },
        thresholds: {
            rpm: { warn: 6371, alarm: 7523, alarmOff: true },
            boost: { warn: 1.6, warnOff: true, alarm: 2.2 },
            oil: { warn: 119, alarm: 145 },
            coolant: { warn: 103, warnOff: true, alarm: 114, alarmOff: true },
            intake: { warn: 65, alarm: 75 },
            heat: { warn: 47, alarm: 55, alarmOff: true },
        },
        units: 'sae', language: 'es', mhdStrip: true,
    };
    const load = () => new Features(() => {}, dir);
    assert.equal(load().display.shiftPointEncouragement, false);
    const priorFile = JSON.stringify(previous);
    fs.writeFileSync(file, priorFile);
    assert.equal(load().display.shiftPointEncouragement, false);
    assert.equal(fs.readFileSync(file, 'utf8'), priorFile, 'loading the old file does not rewrite it');

    for (const enabled of [true, false, true]) {
        const features = load();
        features.select('settings');
        assert.equal(features.action('settings:shift-point-encouragement'), true);
        const expected = { ...previous, shiftPointEncouragement: enabled };
        assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
        const relaunched = load();
        assert.deepEqual({ fuelScale: relaunched.flow.k, ...relaunched.display.saved() },
            { ...expected, shiftDestination: 'head-unit', shiftStartRpm: 6000, shiftOptimalRpm: 7523,
                clusterWidgets: { ppdata: true, ppfuel: true, ppboost: true, ppheat: true, ppknock: true, pppull: true } });
        relaunched.diagnostics.tick = () => {};
        const driving = { since: 10000, rpm: previous.thresholds.rpm.alarm };
        const final = engineFrame(relaunched, 10000, driving).shiftEncouragement;
        if (enabled) assert.deepEqual(final, { frame: 7, rpm: previous.thresholds.rpm.alarm });
        else assert.equal(final, undefined);
        assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected, 'playback does not change saved limits');
    }
});

function foreground(t, saved) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-encouragement-engine-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (saved) fs.writeFileSync(path.join(dir, 'pp-settings.json'), JSON.stringify(saved));
    const features = new Features(() => {}, dir);
    features.diagnostics.tick = () => {};
    features.action('page:settings');
    features.action('settings:shift-point-encouragement');
    features.action('page:engine');
    return features;
}

function engineFrame(features, now, state, raw = { stage: 'D', speed: 2560, rpm: 0 }) {
    return features.update(readings(raw, features.page), raw, now, state && { ...state, at: now }).engine;
}

test('destination persists independently of enablement and routes real and simulated images', (t) => {
    const features = foreground(t, { shiftStartRpm: 6000, shiftOptimalRpm: 7400 });
    const file = features.settingsStore.file;
    const state = { since: 10000, rpm: 6400, stationary: true };
    assert.deepEqual(engineFrame(features, 10000, state).shiftEncouragement, { frame: 2, rpm: 6400 });

    features.select('settings');
    assert.equal(features.action('shift:destination'), true);
    assert.equal(features.action('shift:destination:invalid'), undefined);
    assert.equal(features.display.shiftOnHeadUnit, false);
    features.select('engine');
    assert.equal(engineFrame(features, 10100, state).shiftEncouragement, undefined);
    features.select('settings');
    assert.equal(features.action('settings:simulate'), true);
    features.select('engine');
    const dash = engineFrame(features, 10200, state);
    assert.equal(dash.shiftEncouragement, undefined);
    assert.deepEqual(dash.widget, { preview: 0 });

    const reopened = new Features(() => {}, path.dirname(file));
    reopened.diagnostics.tick = () => {};
    assert.equal(reopened.display.shiftDestination, 'dash');
    assert.equal(reopened.display.shiftPointEncouragement, true);
    assert.equal(engineFrame(reopened, 10300, state).shiftEncouragement, undefined);
    reopened.select('settings');
    reopened.action('shift:destination');
    reopened.select('engine');
    assert.deepEqual(engineFrame(reopened, 10400, state).shiftEncouragement, { frame: 2, rpm: 6400 });

    reopened.select('settings');
    reopened.action('settings:shift-point-encouragement');
    assert.equal(reopened.action('shift:destination'), undefined);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.shiftDestination, 'both');
    assert.equal(saved.shiftPointEncouragement, false);
    assert.deepEqual([saved.shiftStartRpm, saved.shiftOptimalRpm], [6000, 7400]);
});

test('normal pictures immediately follow measured RPM in either direction at any vehicle speed or gear', (t) => {
    const features = foreground(t, { shiftStartRpm: 6000, shiftOptimalRpm: 7400 });
    const samples = [
        [0, null], [5999.75, null], [6000, 0], [6200, 1], [6400, 2], [6600, 3],
        [6800, 4], [7000, 5], [7200, 6], [7399.75, 6], [7400, 7], [8000, 7],
        [7199.75, 5], [6000, 0], [4000, null], [7400, 7], [null, null], [6100, 0],
    ];
    for (const [i, [rpm, picture]] of samples.entries()) {
        const now = 10000 + i * 100;
        const state = { since: 10000, stationary: i % 2 === 0, rpm };
        const raw = { stage: i % 2 ? 'R' : 'P', speed: i % 2 ? 6400 : 0, rpm: (rpm || 6850) * 4 };
        const frame = engineFrame(features, now, state, raw);
        assert.equal(frame.rpm, readings(raw).rpm);
        assert.deepEqual(frame.shiftEncouragement, picture === null ? undefined : { frame: picture, rpm });
    }
    for (const now of [20000, 26000, 50000]) {
        assert.equal(engineFrame(features, now, { since: 10000, rpm: 6700 }).shiftEncouragement.frame, 3,
            'the same measured RPM stays on the same picture as the clock advances');
    }
    assert.equal(engineFrame(features, 50100, null).shiftEncouragement, undefined);
    features.select('settings');
    features.action('settings:shift-point-encouragement');
    features.select('engine');
    assert.equal(engineFrame(features, 50200, { since: 50200, rpm: 8000 }).shiftEncouragement, undefined);
});

test('the old effective gauge Alarm seeds Optimal when valid, including its scale and active Warning bounds', (t) => {
    for (const [saved, expected] of [
        [{ thresholds: { rpm: { alarm: 7213 } } }, 7213],
        [{ thresholds: { rpm: { alarm: 6001, alarmOff: true } } }, 6001],
        [{ scales: { rpm: 7500 }, thresholds: { rpm: { alarm: 8103, alarmOff: true } } }, 8103],
        [{}, 7200],
        [{ scales: { rpm: 9000 } }, 8100],
        [{ scales: { rpm: 9000 }, thresholds: { rpm: { warn: 8471 } } }, 8471],
        [{ scales: { rpm: 9000 }, thresholds: { rpm: { warn: 8471, warnOff: true } } }, 8100],
        ...[0, 5999, 6000, 12001, 7213.5, '7300'].map((alarm) => [{ thresholds: { rpm: { alarm } } }, 7200]),
    ]) {
        const features = foreground(t, saved);
        assert.equal(features.display.shiftStartRpm, 6000);
        assert.equal(features.display.shiftOptimalRpm, expected);
        for (const [rpm, frame] of [[6000, 0], [expected, 7], [expected + 100, 7]]) {
            assert.deepEqual(engineFrame(features, 10000, { since: 10000, rpm }).shiftEncouragement, { frame, rpm });
        }
    }
});

test('later scale and warning changes preserve the pre-upgrade shift point without an explicit gauge Alarm', (t) => {
    for (const [saved, change, expectedOptimal] of [
        [{ scales: { rpm: 9000 } }, 'rpm:+', 8100],
        [{ scales: { rpm: 9000 }, thresholds: { rpm: { warn: 8471 } } }, 'rpm:warn:on', 8471],
        [{ scales: { rpm: 9000 }, thresholds: { rpm: { warn: 8471, warnOff: true } } }, 'rpm:warn:on', 8100],
    ]) {
        const features = foreground(t, saved);
        features.select('settings');
        assert.ok(features.action(change));
        const reopened = new Features(() => {}, path.dirname(features.settingsStore.file));
        assert.equal(reopened.display.shiftOptimalRpm, expectedOptimal);
        assert.notEqual(reopened.display.thresholdValue('rpm', 'alarm'), expectedOptimal);
    }
});

test('touch and dial edits respect ordering, persist when disabled, and are independent of gauge Alarm edits', (t) => {
    const features = foreground(t, { thresholds: { rpm: { alarm: 6500 } } });
    features.select('settings');
    const file = features.settingsStore.file;
    const reopen = () => new Features(() => {}, path.dirname(file)).display;
    assert.equal(features.action('rpm:alarm:+'), true);
    assert.equal(reopen().thresholds.rpm.alarm, 6501);
    assert.equal(reopen().shiftOptimalRpm, 6500);
    assert.equal(features.action('shift:optimal:+', true), true);
    features.flushSettings();
    assert.equal(reopen().shiftOptimalRpm, 6600);
    assert.equal(features.action('shift:start:+'), true);
    assert.equal(reopen().shiftStartRpm, 6001);
    assert.ok(features.startDialEdit('shift:start'));
    assert.ok(features.rotateDial(5));
    features.finishDialEdit(false);
    assert.equal(reopen().shiftStartRpm, 6001);
    assert.ok(features.startDialEdit('shift:optimal'));
    assert.ok(features.rotateDial(-3));
    features.finishDialEdit(true);
    assert.equal(reopen().shiftOptimalRpm, 6597);
    assert.equal(reopen().thresholds.rpm.alarm, 6501);
    for (let i = 0; i < 8; i++) features.action('shift:start:+', true);
    features.flushSettings();
    assert.equal(reopen().shiftStartRpm, 6596);
    assert.equal(features.action('shift:start:+'), undefined);
    assert.equal(features.action('shift:optimal:-'), undefined);
    features.action('settings:shift-point-encouragement');
    assert.equal(reopen().view().shiftRpmControls, undefined);
    assert.equal(features.startDialEdit('shift:start'), false);
    assert.equal(features.action('shift:start:-'), undefined);
    features.action('settings:shift-point-encouragement');
    assert.equal(reopen().shiftStartRpm, 6596);
    assert.equal(reopen().shiftOptimalRpm, 6597);
    features.overlays.open = true;
    assert.equal(features.action('shift:start:-'), undefined);
    assert.equal(reopen().shiftStartRpm, 6596);
});

test('held RPM adjustments clamp at the two supported limits', (t) => {
    const features = foreground(t, { shiftStartRpm: 2, shiftOptimalRpm: 11999 });
    features.select('settings');
    assert.ok(features.action('shift:start:-', true));
    assert.ok(features.action('shift:optimal:+', true));
    features.flushSettings();
    const saved = JSON.parse(fs.readFileSync(features.settingsStore.file));
    assert.equal(saved.shiftStartRpm, 1);
    assert.equal(saved.shiftOptimalRpm, 12000);
    assert.deepEqual(features.display.view().shiftRpmControls, {
        start: { canMinus: false, canPlus: true }, optimal: { canMinus: true, canPlus: false },
    });
});

test('RPM selects one of eight pictures at, below and above each configured boundary in either direction', () => {
    const start = 5432, optimal = 7481;
    const samples = [[start - 1, null]];
    assert.equal(FRAME_COUNT, 8);
    for (let frame = 0; frame < FRAME_COUNT; frame++) {
        const threshold = start + (optimal - start) * frame / (FRAME_COUNT - 1);
        samples.push([threshold - 0.00001, frame > 0 ? frame - 1 : null], [threshold, frame], [threshold + 0.00001, frame]);
    }
    samples.push([optimal + 100, 7]);
    for (const [rpm, expected] of samples.concat([...samples].reverse(), [samples[7], samples[1], samples[15]])) {
        assert.equal(frameAtRpm(rpm, start, optimal), expected, String(rpm));
    }
    for (const invalid of [NaN, Infinity, start, 5000, 12001]) assert.equal(frameAtRpm(6500, start, invalid), null);
    assert.equal(frameAtRpm(NaN, start, optimal), null);
});

test('fresh current-visit OBD engine RPM backs up CDS without reusing the longer gauge cache', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
    const features = foreground(t, { thresholds: { rpm: { alarm: 7400 } } });
    const diag = features.diagnostics;
    let reply = [0x41, 0x0c, 0x6a, 0x40]; // 6,800 RPM
    diag.link = { silent: () => false, physical: async () => reply, cancel() {}, wake() {} };
    const poll = () => diag.poll(obd(0x0c, 5000), diag.generation, Date.now());
    let since = Date.now();
    const cue = (rpm = null) => engineFrame(features, Date.now(), { since, rpm }).shiftEncouragement;
    await poll();
    assert.deepEqual(cue(), { frame: 4, rpm: 6800 });
    assert.equal(cue(0), undefined, 'a measured zero overrides the recent OBD response');
    assert.deepEqual(cue(7400), { frame: 7, rpm: 7400 });
    t.mock.timers.tick(2000);
    assert.deepEqual(cue(), { frame: 4, rpm: 6800 });
    t.mock.timers.tick(1);
    assert.equal(diag.obdValue(0x0c, Date.now()), 6800, 'the ordinary gauge cache still has a value');
    assert.equal(cue(), undefined, 'stale gauge data clears the artwork');
    await poll();
    features.select('fuel');
    features.select('engine');
    since = Date.now();
    assert.equal(cue(), undefined, 'a same-millisecond re-entry requires a new reply');

    for (const unavailable of [null, [0x7f, 0x01, 0x22], [0x41, 0x0c, 0x60],
        [0x41, 0x0d, 0x6a, 0x40], [0x41, 0x0c, 0xff, 0xff]]) {
        reply = [0x41, 0x0c, 0x6a, 0x40];
        await poll();
        assert.equal(cue().rpm, 6800);
        reply = unavailable;
        await poll();
        assert.equal(cue(), undefined);
    }

    let finish;
    diag.link.physical = () => new Promise((resolve) => { finish = resolve; });
    const delayed = poll();
    t.mock.timers.tick(2001);
    finish([0x41, 0x0c, 0x6a, 0x40]);
    await delayed;
    assert.equal(cue(), undefined, 'freshness starts when the read is issued');
    const beforeVisit = poll();
    t.mock.timers.tick(100);
    since = Date.now();
    finish([0x41, 0x0c, 0x6a, 0x40]);
    await beforeVisit;
    assert.equal(cue(), undefined, 'a late reply issued before focus cannot qualify the new visit');
});

test('only missing foreground CDS RPM adds a preferred diagnostic read, after giving CDS its first chance', (t) => {
    const features = foreground(t);
    let preferredRpm;
    features.diagnostics.tick = (requests, now, preferred, rpmRequest) => { preferredRpm = rpmRequest; };
    const draw = (now, rpm) => engineFrame(features, now, { since: 10000, rpm });
    draw(10499, null);
    assert.equal(preferredRpm, null);
    draw(10500, null);
    assert.equal(preferredRpm, null, 'a cold Engine visit keeps its two initial pressure reads');
    t.mock.method(features.diagnostics, 'hasRequested', () => true);
    draw(10500, null);
    assert.equal(preferredRpm.id, 0x0c);
    assert.equal(preferredRpm.optional, true);
    for (const valid of [0, 750, 6800]) {
        draw(12000, valid);
        assert.equal(preferredRpm, null);
    }
    engineFrame(features, 12000, null);
    assert.equal(preferredRpm, null);
    features.select('settings');
    features.action('settings:simulate');
    features.select('engine');
    draw(12000, null);
    assert.equal(preferredRpm, null);
    features.select('settings');
    features.action('settings:simulate');
    features.action('settings:shift-point-encouragement');
    features.select('engine');
    draw(12000, null);
    assert.equal(preferredRpm, null);
});

test('OBD-only Engine updates keep fresh RPM, gear, boost and other fields on the shared diagnostic queue', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
    const features = foreground(t);
    let fallback;
    features.diagnostics.tick = (requests, now, preferred, rpmRequest) => { fallback = rpmRequest; };
    t.mock.method(features.diagnostics, 'hasRequested', () => true);
    engineFrame(features, 10500, { since: 10000, rpm: null });
    const requests = features.requests(Date.now());
    const diag = new Diagnostics();
    const calls = new Map();
    let rpmReply = [0x41, 0x0c, 0x70, 0x00];
    function note(id) {
        const times = calls.get(id) || [];
        times.push(Date.now());
        calls.set(id, times);
    }
    diag.link = {
        silent: () => false,
        read: async (ecu, id) => { note(id); return [0x62, id >> 8, id & 255, 0, 0]; },
        readMany: async (ecu, ids) => { note(ids[0]); return [0x62].concat(...ids.map((id) => [id >> 8, id & 255, 0].concat(id === 0x554c ? [] : 0))); },
        physical: async (ecu, service, [id]) => { note(id); return id === 0x0c ? rpmReply : [0x41, id, 0]; },
    };
    const preferred = [EGS_GEAR, ENGINE_BOOST_READS[2]];
    async function pollFor(ms) {
        for (let elapsed = 0; elapsed < ms; elapsed += 100) {
            diag.tick(requests, Date.now(), preferred, fallback);
            await new Promise(setImmediate);
            t.mock.timers.tick(100);
        }
    }
    await pollFor(60000);
    const times = calls.get(0x0c);
    assert.ok(times.length > 20);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] <= 2000);
    for (const request of requests.concat(preferred)) assert.ok(calls.get(request.id).length >= 2);
    const ordered = [...calls.values()].flat().sort((a, b) => a - b);
    for (let i = 1; i < ordered.length; i++) assert.ok(ordered[i] - ordered[i - 1] >= 500);

    rpmReply = [0x7f, 0x01, 0x21];
    const beforeFailures = times.length;
    await pollFor(16000);
    const retries = times.slice(beforeFailures);
    assert.ok(retries.length >= 2);
    for (let i = 1; i < retries.length; i++) assert.ok(retries[i] - retries[i - 1] >= 5000);
    rpmReply = [0x7f, 0x01, 0x31];
    await pollFor(20000);
    assert.equal(times.length, beforeFailures + retries.length + 1, 'unsupported RPM does not get polled again');
});
