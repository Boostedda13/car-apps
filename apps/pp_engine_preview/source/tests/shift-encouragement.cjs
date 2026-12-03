'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { EGS_GEAR, GEARBOX_ID } = require('../package/data/catalog');
const { key } = require('../package/data/diagnostics');
const { frameAtRpm } = require('../package/data/shift-encouragement');
const { Telemetry, readings } = require('../src/telemetry');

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
        const parked = { since: 10000, stopped: true, park: true };
        assert.equal(!!engineFrame(relaunched, 10000, parked).shiftEncouragement, enabled);
        const final = engineFrame(relaunched, 13500, parked).shiftEncouragement;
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

function engineFrame(features, now, state, rpm = 0) {
    const raw = { stage: 'P', speed: 0, rpm };
    return features.update(readings(raw, features.page), raw, now, state && { ...state, at: now }).engine;
}

test('each eligible Engine visit sweeps up and down through the same eight RPM bands', (t) => {
    const features = foreground(t);
    const since = 10000;
    const parked = { since, stopped: true, park: true };
    assert.equal(engineFrame(features, since, null).shiftEncouragement, undefined);
    for (let index = 0; index < 8; index++) {
        const now = since + 200 + index * 500;
        const low = engineFrame(features, now, parked);
        assert.equal(low.shiftEncouragement.frame, index);
        if (index === 0 || index === 7) assert.equal(low.shiftEncouragement.rpm, index === 0 ? 6000 : 7200);
        // Deliberately inconsistent gauge fixtures separate the live gauge drawing from the timed cue.
        for (const rawRpm of [4000, 28000, 1900]) {
            const varied = engineFrame(features, now, parked, rawRpm);
            assert.deepEqual(varied.shiftEncouragement, low.shiftEncouragement);
            assert.equal(varied.rpm, readings({ rpm: rawRpm }).rpm);
        }
        assert.equal(engineFrame(features, now + 499, parked).shiftEncouragement.frame, index);
    }
    for (let elapsed = 4000; elapsed <= 7500; elapsed += 100) {
        const down = engineFrame(features, since + 200 + elapsed, parked).shiftEncouragement;
        const rpm = 6000 + 1200 * (7500 - elapsed) / 3500;
        assert.equal(down.frame, frameAtRpm(rpm, 7200));
    }
    assert.equal(engineFrame(features, since + 7701, parked).shiftEncouragement, undefined);
    assert.equal(engineFrame(features, since + 12000, parked).shiftEncouragement, undefined);
    features.action('page:fuel');
    assert.equal(engineFrame(features, since + 12100, parked), undefined);
    features.action('page:engine');
    assert.equal(engineFrame(features, since + 12200, { ...parked, since: since + 12200 }).shiftEncouragement.frame, 0);
});

test('the saved Engine speed Alarm defines seven equal intervals and the exact eighth cue', (t) => {
    const since = 10000;
    const parked = { since, stopped: true, park: true };
    const cases = [
        [{ thresholds: { rpm: { warn: 6400, alarm: 7313 } } }, 7313],
        [{ thresholds: { rpm: { alarm: 6879, alarmOff: true } } }, 6879],
        [{ thresholds: { rpm: { alarm: 6001 } } }, 6001],
        [{ thresholds: { rpm: { alarm: 6000.0003 } } }, 6000.0003],
        [{ scales: { rpm: 7500 }, thresholds: { rpm: { alarm: 8103, alarmOff: true } } }, 8103],
        [{ scales: { rpm: 9000 } }, 8100],
        [{ scales: { rpm: 9000 }, thresholds: { rpm: { warn: 8471 } } }, 8471],
        [{ scales: { rpm: 9000 }, thresholds: { rpm: { warn: 8471, warnOff: true } } }, 8100],
    ];
    for (const [saved, alarm] of cases) {
        const features = foreground(t, saved);
        for (let i = 0; i < 7; i++) {
            const at = since + 500 * i;
            const cue = engineFrame(features, at, parked).shiftEncouragement;
            assert.equal(cue.frame, i);
            const next = engineFrame(features, at + 499, parked).shiftEncouragement;
            assert.equal(next.frame, i);
            assert.ok(Math.abs(cue.rpm - (6000 + (alarm - 6000) * i / 7)) < 1e-8);
            assert.ok(next.rpm > cue.rpm && next.rpm < alarm);
        }
        assert.deepEqual(engineFrame(features, since + 3500, parked).shiftEncouragement, { frame: 7, rpm: alarm });
        assert.deepEqual(engineFrame(features, since + 3999, parked).shiftEncouragement, { frame: 7, rpm: alarm });
        assert.deepEqual(engineFrame(features, since + 4000, parked).shiftEncouragement, { frame: 7, rpm: alarm });
        for (let elapsed = 4001; elapsed <= 7500; elapsed += 499) {
            const down = engineFrame(features, since + elapsed, parked).shiftEncouragement;
            assert.equal(down.frame, frameAtRpm(down.rpm, alarm));
        }
        assert.equal(engineFrame(features, since + 7501, parked).shiftEncouragement, undefined);
    }

    for (const alarm of [0, 5999, 6000]) {
        const features = foreground(t, { thresholds: { rpm: { alarm, alarmOff: true } } });
        for (const ms of [0, 500, 3500]) assert.equal(engineFrame(features, since + ms, parked).shiftEncouragement, undefined);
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

test('loss of a parked prerequisite interrupts the sweep and requires a new Engine visit', (t) => {
    const features = foreground(t);
    const parked = { since: 10000, stopped: true, park: true };
    for (const unsafe of [null, { ...parked, stopped: false }, { ...parked, park: false }, { ...parked, park: null }]) {
        assert.equal(engineFrame(features, 10000, parked).shiftEncouragement.frame, 0);
        assert.equal(engineFrame(features, 10500, parked).shiftEncouragement.frame, 1);
        assert.equal(engineFrame(features, 10600, unsafe).shiftEncouragement, undefined);
        assert.equal(engineFrame(features, 11000, parked).shiftEncouragement, undefined);
        features.action('page:settings');
        features.action('page:engine');
    }
});

test('telemetry requires independent fresh zero speed, zero RPM and a current Park report', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 });
    let rpm;
    let speed;
    let selector;
    let enabled = true;
    let malformed;
    const proxy = {
        statusEngineSpeed2: { getValue: () => malformed === 'rpm' ? 0 : { actualValueRPMEngineCrankshaft: rpm } },
        statusCarSpeed2: { getValue: () => malformed === 'speed' ? 0 : { speedVehicleCentreOfGravity: speed } },
        statusGearboxDrive: { subscribe: (callback) => { selector = callback; } },
    };
    const telemetry = new Telemetry(async () => proxy, (_, now) => telemetry.shiftPreviewState(enabled, now));
    const current = (now = Date.now()) => telemetry.shiftPreviewState(enabled, now);
    const sample = async (ms = 100) => { t.mock.timers.tick(ms); await new Promise(setImmediate); return current(); };
    t.after(() => telemetry.hide());
    telemetry.show('engine');
    await new Promise(setImmediate);
    assert.equal(current().stopped, false);
    assert.equal(current().park, null);
    selector({ statusActualStageDrive: 'P' });
    assert.equal(current().park, true);

    for (const [speedSample, rpmSample, eligible] of [
        [0, undefined, false], [undefined, 0, false], [1, 0, false], [0, 1, false],
        [0, 28000, false], [0, 4000, false], [65535, 0, false], [0, 65535, false], [0, 0, true],
    ]) {
        speed = speedSample; rpm = rpmSample;
        assert.equal((await sample()).stopped, eligible);
    }
    for (malformed of ['speed', 'rpm']) {
        assert.equal((await sample()).stopped, false, 'a scalar zero is not a structured vehicle reading');
    }
    malformed = undefined;
    assert.equal((await sample()).stopped, true);
    assert.equal(current(Date.now() + 2001).stopped, false);
    assert.equal(current(Date.now() - 1).stopped, false, 'a future-dated sample is unavailable');
    for (const stage of ['D', 'R', 'N', 4]) {
        selector({ statusActualStageDrive: stage });
        assert.equal(current().park, false);
    }
    const features = foreground(t);
    const now = Date.now();
    for (const [request, reply] of [
        [GEARBOX_ID, [0x62, 0xf1, 0x50, 0x0f, 0x25, 0xd0]], [EGS_GEAR, [0x62, 0xda, 0x2e, 0, 0]],
    ]) features.diagnostics.records.set(key(request), { reply, replyStartedAt: now, replyGeneration: features.diagnostics.generation, at: now });
    for (const report of [
        { statusActualStageDrive: 'P', statusActualGearDrive: 'G3' },
        { statusActualStageDrive: 1, statusActualGearDrive: 5 },
        { statusActualStageDrive: 255 }, { statusActualGearDrive: 255 }, null,
    ]) {
        selector(report);
        assert.equal(current().park, false);
        assert.equal(current(now + 5000).park, false);
        assert.equal(engineFrame(features, now, current()).shiftEncouragement, undefined,
            'a conflicting or malformed selector vetoes a simultaneous EGS Park');
    }
    selector({ statusActualGearDrive: 'N_OR_P' });
    assert.equal(current().park, null);
    for (const gear of ['N_OR_P', 2]) {
        selector({ statusActualStageDrive: 'P', statusActualGearDrive: gear });
        assert.equal(current().park, true);
    }
    selector({ statusActualStageDrive: 1 });
    assert.equal(current().park, true);
    assert.equal(current(Date.now() + 5001).park, null);

    telemetry.show('fuel');
    assert.equal(current(), null);
    telemetry.show('engine');
    assert.equal(current().park, null, 'the last visit’s gear is not current evidence');
    assert.equal(current().stopped, false);
    enabled = false;
    assert.equal(current(), null);
    telemetry.hide();
    assert.equal(current(), null);
});

test('only a current known automatic gearbox can confirm Park when the selector is ambiguous', (t) => {
    const features = foreground(t);
    const now = 20000;
    const since = now - 6000;
    const snapshot = { since, stopped: true, park: null };
    const report = (request, bytes, started, received) =>
        features.diagnostics.records.set(key(request), {
            reply: Buffer.from(bytes), replyStartedAt: started, replyGeneration: features.diagnostics.generation, at: received,
        });
    const identify = (variant) => report(GEARBOX_ID, [0x62, 0xf1, 0x50, ...variant], since, since);
    const selector = (position, started = now, received = now) =>
        report(EGS_GEAR, [0x62, 0xda, 0x2e, 0, position], started, received);
    const cue = (state = snapshot, time = now) => engineFrame(features, time, state).shiftEncouragement;

    selector(0);
    assert.equal(cue(), undefined, 'gearbox identity is missing');
    identify([0xff, 0xff, 0xff]);
    assert.equal(cue(), undefined);
    identify([0x0f, 0x25, 0xd0]);
    selector(0, since - 1, now);
    assert.equal(cue(), undefined, 'the request began before this Engine visit');
    selector(0, now - 4100, now - 4000);
    assert.equal(cue(), undefined, 'the gear sample has expired');
    selector(0, now, now + 1);
    assert.equal(cue(), undefined, 'a future-dated reply cannot confirm Park');
    report(EGS_GEAR, [0x62, 0xda, 0x2e, 0], now, now);
    assert.equal(cue(), undefined);
    report(EGS_GEAR, [0x62, 0xda, 0x2e, 3, 0], now, now);
    assert.equal(cue({ ...snapshot, park: true }), undefined, 'DA2E reports a forward gear despite its Park position');
    selector(3);
    assert.equal(cue({ ...snapshot, park: true }), undefined, 'the live sources disagree');
    selector(0);
    assert.equal(cue({ ...snapshot, park: false }), undefined);
    assert.equal(cue().frame, 0);
    features.action('page:fuel');
    features.action('page:engine');
    assert.equal(cue({ ...snapshot, since: now }), undefined, 'an old response cannot authorize re-entry at the same timestamp');
    selector(0);
    assert.equal(cue({ ...snapshot, since: now }).frame, 0);
    selector(2);
    assert.equal(cue({ ...snapshot, park: true }, now + 600), undefined, 'a change to Neutral cancels playback');
    selector(0);
    assert.equal(cue(snapshot, now + 700), undefined);
});

test('a zero-speed reply issued before leaving Engine cannot arm the next visit', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 });
    let releaseSpeed;
    let selector;
    const proxy = {
        statusEngineSpeed2: { getValue: () => ({ actualValueRPMEngineCrankshaft: 0 }) },
        statusCarSpeed2: { getValue: () => new Promise((resolve) => { releaseSpeed = resolve; }) },
        statusGearboxDrive: { subscribe: (callback) => { selector = callback; } },
    };
    const state = () => telemetry.shiftPreviewState(true, Date.now());
    const telemetry = new Telemetry(async () => proxy, state);
    t.after(() => telemetry.hide());
    telemetry.show('engine');
    await new Promise(setImmediate);
    const previousVisitReply = releaseSpeed;

    telemetry.show('settings');
    telemetry.show('engine');
    selector({ statusActualStageDrive: 'P' });
    previousVisitReply({ speedVehicleCentreOfGravity: 0 });
    await new Promise(setImmediate);
    assert.equal(state().park, true);
    assert.equal(state().stopped, false);
    t.mock.timers.tick(100);
    await new Promise(setImmediate);
    assert.notEqual(releaseSpeed, previousVisitReply);
    releaseSpeed({ speedVehicleCentreOfGravity: 0 });
    await new Promise(setImmediate);
    assert.equal(state().stopped, true);
});
