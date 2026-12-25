'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Features } = require('../package/data/features');

function preferences() {
    return {
        units: 'sae', language: 'en', mhdStrip: true, shiftPointEncouragement: true, fuelScale: 2.75,
        scales: { rpm: 8700, boost: 2.7, oil: 165, coolant: 135, intake: 90, heat: 85, power: 710, torque: 950,
            futureGauge: 123 },
        thresholds: {
            rpm: { warn: 6500, warnOff: true, alarm: 7250, alarmOff: true, futureStyle: 'flash' },
            boost: { warn: 1.65, alarm: 2.4, alarmOff: true }, futureGauge: { warn: 63, alarm: 84 },
        },
        futurePreference: { channels: ['cluster', 'hud'], enabled: false },
    };
}

function fixture(t, saved) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-settings-recovery-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'pp-settings.json');
    const readFile = fs.readFileSync;
    if (saved) fs.writeFileSync(file, JSON.stringify(saved));
    function open() {
        const features = new Features(() => {}, dir, undefined, undefined, { recover: true });
        features.select('settings');
        return features;
    }
    return { file, open, read: () => JSON.parse(readFile(file, 'utf8')) };
}

test('a language change during a transient settings read error preserves the whole prior file', (t) => {
    const saved = preferences();
    const { file, open, read } = fixture(t, saved);
    const readFile = fs.readFileSync;
    const blocked = t.mock.method(fs, 'readFileSync', function (filename, ...args) {
        if (filename === file) throw Object.assign(new Error('settings temporarily unreadable'), { code: 'EIO' });
        return readFile.call(this, filename, ...args);
    });
    const features = open();
    assert.equal(features.action('settings:spanish'), true);
    features.flushSettings();
    assert.deepEqual(read(), saved, 'a failed read must never authorize writing defaults over the file');
    features.restoreSettings(null);
    features.restoreSettings({ language: 'en', thresholds: {} });
    assert.deepEqual(read(), saved, 'neither an empty nor a populated backup can replace an unreadable local file');

    blocked.mock.restore();
    features.flushSettings();
    const expected = { ...saved, language: 'es' };
    assert.deepEqual(read(), expected);
    const restarted = open();
    assert.equal(restarted.display.language, 'es');
    assert.equal(restarted.flow.k, saved.fuelScale);
    assert.deepEqual(restarted.display.thresholds.rpm, { warn: 6500, warnOff: true, alarm: 7250, alarmOff: true });
});

test('a missing app file waits for the companion snapshot and merges only the intervening edits', (t) => {
    const { file, open, read } = fixture(t);
    const features = open();
    assert.equal(features.action('settings:spanish'), true);
    assert.equal(features.action('rpm:+'), true);
    features.select('engine');
    assert.equal(fs.existsSync(file), false, 'leaving Settings must not turn a pending restore into a fresh install');

    const saved = preferences();
    features.restoreSettings(saved);
    const expected = { ...saved, language: 'es', scales: { ...saved.scales, rpm: 8001 } };
    assert.deepEqual(read(), expected, 'the local RPM scale change must not replace the other gauges');
    assert.equal(features.display.units, 'sae');
    assert.equal(features.display.mhdStrip, true);
    assert.equal(features.flow.k, saved.fuelScale);
    assert.equal(features.display.scales.rpm, 8001);
    assert.equal(features.display.thresholds.rpm.alarm, 7250);
    assert.equal(features.display.thresholds.rpm.alarmOff, true);

    features.select('settings');
    features.action('settings:mhd');
    features.restoreSettings(saved);
    assert.deepEqual(read(), { ...expected, mhdStrip: false }, 'a late reply cannot undo subsequent local edits');
    assert.equal(open().display.mhdStrip, false);
});

test('a temporarily inaccessible file loads on foreground retry without a user edit or a backup', (t) => {
    const saved = preferences();
    const { file, open, read } = fixture(t, saved);
    const readFile = fs.readFileSync;
    const blocked = t.mock.method(fs, 'readFileSync', function (filename, ...args) {
        if (filename === file) throw Object.assign(new Error('settings permission temporarily unavailable'), { code: 'EACCES' });
        return readFile.call(this, filename, ...args);
    });
    const features = open();
    blocked.mock.restore();
    features.refreshSettings();
    assert.equal(features.display.units, 'sae');
    assert.equal(features.display.mhdStrip, true);
    assert.equal(features.display.thresholds.rpm.alarm, 7250);
    assert.equal(features.flow.k, saved.fuelScale);
    assert.deepEqual(read(), saved);
});

test('edits queued before an update restore survive process restart and clear only after commit', (t) => {
    const { file, open, read } = fixture(t);
    const journal = path.join(path.dirname(file), 'pp-settings-pending.json');
    const first = open();
    first.action('settings:spanish');
    first.action('rpm:warn:on');
    first.action('rpm:alarm:on');
    first.action('rpm:alarm:+');
    const editedAlarm = first.display.thresholds.rpm.alarm;
    assert.ok(fs.existsSync(journal));
    assert.equal(fs.existsSync(file), false, 'a pending user edit is not a replacement for the missing file');

    // The app process ends before receiving any reply or running its shutdown handler.
    const restarted = open();
    assert.equal(fs.existsSync(file), false);
    const saved = preferences();
    const rename = fs.renameSync;
    const blocked = t.mock.method(fs, 'renameSync', function (from, to) {
        if (to === file) throw Object.assign(new Error('primary settings file busy'), { code: 'EBUSY' });
        return rename.call(this, from, to);
    });
    restarted.restoreSettings(saved);
    assert.equal(fs.existsSync(file), false);
    assert.ok(fs.existsSync(journal), 'a failed primary write retains all outstanding edits');

    blocked.mock.restore();
    const retry = open();
    retry.restoreSettings(saved);
    const expected = structuredClone(saved);
    expected.language = 'es';
    expected.shiftStartRpm = 6000;
    expected.shiftOptimalRpm = saved.thresholds.rpm.alarm;
    expected.thresholds.rpm.alarm = editedAlarm;
    delete expected.thresholds.rpm.warnOff;
    delete expected.thresholds.rpm.alarmOff;
    assert.deepEqual(read(), expected, 'both removals and the explicit numeric edit survive a restart');
    assert.equal(fs.existsSync(journal), false);
    assert.equal(open().display.thresholds.rpm.alarm, editedAlarm);
});

test('a shift RPM edit survives restart and merges with the other recovered RPM setting', (t) => {
    for (const [field, recoveredStart, recoveredOptimal, start, optimal] of [
        ['start', 5500, 7900, 6001, 7900],
        ['start', 5100, 5600, 6001, 6002],
        ['optimal', 7600, 8200, 7200, 7201],
    ]) {
        const { open, read } = fixture(t);
        const first = open();
        first.action('settings:shift-point-encouragement');
        assert.equal(first.action('shift:' + field + ':+'), true);
        const restored = open();
        const previous = { ...preferences(), shiftStartRpm: recoveredStart, shiftOptimalRpm: recoveredOptimal };
        assert.equal(restored.restoreSettings(previous), true);
        assert.deepEqual(read(), { ...previous, shiftStartRpm: start, shiftOptimalRpm: optimal });
        assert.equal(restored.display.shiftStartRpm, start);
        assert.equal(restored.display.shiftOptimalRpm, optimal);
    }
});

test('a shift destination edit survives a queued settings restore without replacing saved RPM thresholds', (t) => {
    const { file, open, read } = fixture(t);
    const first = open();
    first.action('settings:shift-point-encouragement');
    assert.equal(first.action('shift:destination'), true);
    assert.equal(fs.existsSync(file), false);

    const restored = open();
    assert.equal(restored.display.shiftDestination, 'dash');
    const previous = { ...preferences(), shiftDestination: 'both', shiftStartRpm: 6250, shiftOptimalRpm: 7600 };
    assert.equal(restored.restoreSettings(previous), true);
    assert.deepEqual(read(), { ...previous, shiftDestination: 'dash' });
    assert.equal(restored.display.shiftOnHeadUnit, false);
    assert.deepEqual([restored.display.shiftStartRpm, restored.display.shiftOptimalRpm], [6250, 7600]);
});

test('first install saves queued edits once the companion confirms it has no backup', (t) => {
    const { file, open, read } = fixture(t);
    const features = open();
    features.action('units:sae');
    features.action('settings:spanish');
    features.pause();
    assert.equal(fs.existsSync(file), false);
    features.restoreSettings(null);
    assert.equal(read().language, 'es');
    assert.equal(read().units, 'sae');
    const restarted = open();
    assert.equal(restarted.display.units, 'sae');
    assert.equal(restarted.display.language, 'es');
});

test('a journal left by a failed unlink cannot undo a newer confirmed edit on restart', (t) => {
    const { file, open, read } = fixture(t);
    const journal = path.join(path.dirname(file), 'pp-settings-pending.json');
    const features = open();
    features.action('settings:spanish');
    const unlink = fs.unlinkSync;
    const busy = t.mock.method(fs, 'unlinkSync', function (name) {
        if (name === journal) throw Object.assign(new Error('journal busy'), { code: 'EBUSY' });
        return unlink.call(this, name);
    });
    features.restoreSettings(preferences());
    assert.equal(read().language, 'es');
    features.action('settings:spanish');
    assert.equal(read().language, 'en');
    assert.ok(fs.existsSync(journal));
    busy.mock.restore();
    assert.equal(open().display.language, 'en');
    assert.deepEqual(read(), preferences());
    assert.equal(fs.existsSync(journal), false);
});

test('a warning enabled while recovery is pending stays enabled alongside the saved disabled alarm', (t) => {
    const { open, read } = fixture(t);
    const features = open();
    features.action('rpm:warn:on');
    features.action('settings:spanish');
    features.action('settings:spanish');
    const saved = preferences();
    saved.language = 'es';
    features.restoreSettings(saved);
    const restarted = open();
    assert.equal(restarted.display.language, 'en', 'the last explicit language choice wins');
    const warning = restarted.display.view().cards.find(({ key }) => key === 'rpm').limits[0];
    assert.equal(warning.enabled, true, 'the old warnOff flag no longer applies');
    assert.equal(restarted.display.thresholds.rpm.warn, saved.thresholds.rpm.warn,
        'enabling a warning does not replace its previously chosen number');
    const result = read().thresholds.rpm;
    assert.equal(result.alarm, saved.thresholds.rpm.alarm);
    assert.equal(result.alarmOff, true);
    assert.equal(result.futureStyle, saved.thresholds.rpm.futureStyle);
});

test('an atomic write failure preserves the last complete file and later retries all changed settings', (t) => {
    const saved = preferences();
    const { file, open, read } = fixture(t, saved);
    const features = open();
    const rename = fs.renameSync;
    const blocked = t.mock.method(fs, 'renameSync', function (from, to) {
        if (to === file) throw Object.assign(new Error('settings filesystem full'), { code: 'ENOSPC' });
        return rename.call(this, from, to);
    });
    features.action('settings:spanish');
    features.action('settings:mhd');
    features.pause();
    assert.deepEqual(read(), saved);
    assert.equal(fs.existsSync(file + '.tmp'), false);

    blocked.mock.restore();
    features.flushSettings();
    assert.deepEqual(read(), { ...saved, language: 'es', mhdStrip: false });
    const restarted = open();
    assert.equal(restarted.display.language, 'es');
    assert.equal(restarted.display.mhdStrip, false);
    assert.equal(restarted.flow.k, saved.fuelScale);
});

test('Diagnostics defaults on, persists off across restarts and survives unrelated settings edits', t => {
    const saved = preferences();
    const { open, read } = fixture(t, saved);
    const first = open();
    assert.equal(first.display.diagnosticsEnabled, true);
    assert.equal(first.action('settings:diagnostics'), true);
    first.flushSettings();
    assert.deepEqual(read(), { ...saved, diagnosticsEnabled: false });
    const second = open();
    assert.equal(second.display.diagnosticsEnabled, false);
    second.action('settings:spanish');
    second.flushSettings();
    assert.equal(open().display.diagnosticsEnabled, false);
    assert.equal(second.action('settings:diagnostics'), true);
    second.flushSettings();
    assert.equal(open().display.diagnosticsEnabled, true);
});

test('confirmed fresh install stores a diagnostics preference, queued Off overrides an older backup', t => {
    const a = fixture(t);
    assert(a.open().restoreSettings(null));
    assert.equal(a.read().diagnosticsEnabled,true);
    const b = fixture(t);
    const pending = b.open();
    pending.action('settings:diagnostics');
    pending.pause();
    const next = b.open();
    assert(next.restoreSettings({diagnosticsEnabled:true,language:'es'}));
    assert.equal(b.read().diagnosticsEnabled,false);
    assert.equal(next.diagnostics.enabled,false);
    assert.equal(b.read().language,'es');
});

test('Background diagnostics is separate from global permission and replays pending Off after recovery', t => {
    const { open, read } = fixture(t);
    const pending = open();
    assert.equal(pending.display.backgroundDiagnostics, true);
    assert(pending.action('settings:background-diagnostics'));
    pending.pause();
    const next = open();
    assert(next.restoreSettings({ diagnosticsEnabled: true, backgroundDiagnostics: true }));
    assert.equal(read().backgroundDiagnostics, false);
    assert.equal(next.diagnostics.enabled, true);
    assert(next.action('settings:diagnostics'));
    assert(next.action('settings:background-diagnostics'));
    next.flushSettings();
    const restored = open();
    assert.equal(restored.display.backgroundDiagnostics, true);
    assert.equal(restored.diagnostics.enabled, false);
    assert.equal(fixture(t, { backgroundDiagnostics: 'true' }).open().display.backgroundDiagnostics, false);
});
