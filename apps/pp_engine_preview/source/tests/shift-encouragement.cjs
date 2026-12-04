'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { Diagnostics, obd } = require('../package/data/diagnostics');
const { EGS_GEAR, ENGINE_BOOST_READS } = require('../package/data/catalog');
const { frameAtRpm } = require('../package/data/shift-encouragement');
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
        assert.deepEqual({ fuelScale: relaunched.flow.k, ...relaunched.display.saved() }, expected);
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

test('normal pictures immediately follow measured RPM in either direction at any vehicle speed or gear', (t) => {
    const features = foreground(t, { thresholds: { rpm: { alarm: 7400, alarmOff: true } } });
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

test('normal pictures use the retained numeric Alarm or the existing Engine default for both switch positions', (t) => {
    for (const [saved, expected] of [
        [{ thresholds: { rpm: { alarm: 7213 } } }, 7213],
        [{ thresholds: { rpm: { alarm: 6001, alarmOff: true } } }, 6001],
        [{ scales: { rpm: 7500 }, thresholds: { rpm: { alarm: 8103, alarmOff: true } } }, 8103],
        [{}, 7200],
        [{ scales: { rpm: 9000 } }, 8100],
        [{ scales: { rpm: 9000 }, thresholds: { rpm: { warn: 8471 } } }, 8471],
        [{ scales: { rpm: 9000 }, thresholds: { rpm: { warn: 8471, warnOff: true } } }, 8100],
    ]) {
        const features = foreground(t, saved);
        for (const [rpm, frame] of [[6000, 0], [expected, 7], [expected + 100, 7]]) {
            assert.deepEqual(engineFrame(features, 10000, { since: 10000, rpm }).shiftEncouragement, { frame, rpm });
        }
    }
    for (const alarm of [0, 5999, 6000]) {
        const features = foreground(t, { thresholds: { rpm: { alarm } } });
        assert.equal(engineFrame(features, 10000, { since: 10000, rpm: 7200 }).shiftEncouragement, undefined);
    }
});

test('RPM alone selects the artwork at, below and above every boundary regardless of direction', () => {
    const alarm = 7481;
    const samples = [[5999, null]];
    for (let frame = 0; frame < 8; frame++) {
        const threshold = 6000 + (alarm - 6000) * frame / 7;
        samples.push([threshold - 0.00001, frame > 0 ? frame - 1 : null], [threshold, frame], [threshold + 0.00001, frame]);
    }
    samples.push([alarm + 100, 7]);
    for (const [rpm, expected] of samples.concat([...samples].reverse(), [samples[7], samples[1], samples[15]])) {
        assert.equal(frameAtRpm(rpm, alarm), expected, String(rpm));
    }
    for (const invalid of [NaN, Infinity, 6000, 5000]) assert.equal(frameAtRpm(6500, invalid), null);
    assert.equal(frameAtRpm(NaN, alarm), null);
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
    const low = foreground(t, { thresholds: { rpm: { alarm: 5900 } } });
    low.diagnostics.tick = features.diagnostics.tick;
    engineFrame(low, 12000, { since: 10000, rpm: null });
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
