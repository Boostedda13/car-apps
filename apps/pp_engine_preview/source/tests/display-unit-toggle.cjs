'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { readings, Telemetry } = require('../src/telemetry');

function fixture(t, saved, recover = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-unit-toggle-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'pp-settings.json');
    if (saved) fs.writeFileSync(file, JSON.stringify(saved));
    const open = () => {
        const features = new Features(() => {}, dir, undefined, undefined, { recover });
        features.select('settings');
        return features;
    };
    return { file, open, saved: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function render(features, unit, now = Date.now()) {
    const raw = { pressureUnit: unit };
    return features.update(readings(raw, 'settings', features.display.override), raw, now).content.settings;
}

test('one units press flips the displayed car default and preserves the chosen mode on reopening', (t) => {
    const saved = { language: 'es', vendorExtension: { colors: [1, 2] },
        scales: { boost: 2, oil: 150, heat: 50 }, thresholds: { oil: { warn: 110 }, heat: { alarm: 60 } } };
    for (const [input, expected] of [['BAR', false], [1, false], ['KPA', false], [2, false],
        ['PSI', true], [3, true], [255, false]]) {
        const f = fixture(t, saved);
        const features = f.open();
        assert.equal(render(features, input).sae, expected);
        assert.equal(features.action('units:toggle'), true);
        const view = render(features, input);
        assert.equal(view.sae, !expected);
        const card = (key) => view.cards.find((item) => item.key === key);
        assert.equal(card('boost').max.value, view.sae ? '29 psi' : '2.00 bar');
        assert.equal(card('oil').limits[0].value, view.sae ? '230 °F' : '110 °C');
        assert.equal(card('heat').limits[1].value, view.sae ? '108 °F' : '60 °C');
        assert.deepEqual(f.saved(), { ...saved, units: view.sae ? 'sae' : 'metric' });
        const reopened = f.open();
        assert.equal(render(reopened, expected ? 'PSI' : 'BAR').sae, !expected);
        assert.equal(reopened.action('units:toggle'), true);
        assert.deepEqual(f.saved(), { ...saved, units: expected ? 'sae' : 'metric' });
    }
});

test('explicit units actions remain idempotent and a pending toggle survives settings recovery', (t) => {
    const f = fixture(t, null, true);
    const features = f.open();
    assert.equal(render(features, 'PSI').sae, true);
    assert.equal(features.action('units:toggle'), true);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(features.restoreSettings({ units: 'sae', priorField: { calibrations: [1, 3] } }), true);
    assert.deepEqual(f.saved(), { units: 'metric', priorField: { calibrations: [1, 3] } });
    assert.equal(features.action('units:metric'), undefined);
    assert.equal(features.action('units:invalid'), undefined);
    assert.equal(features.action('units:sae'), true);
    assert.equal(features.action('units:sae'), undefined);
    assert.equal(render(features, 'BAR').sae, true);
    assert.equal(features.action('units:metric'), true);
    assert.equal(render(features, 'PSI').sae, false);
});

test('opening Settings first can discover the BMW unit preference without querying dashboard metrics', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 });
    const f = fixture(t);
    const features = f.open();
    const services = [];
    const telemetry = new Telemetry(async (name) => {
        services.push(name);
        return { statusNewCurrentUnitsStatusExt: { getValue: async () => ({ unitOfMeasurementAirPressure: 3 }) } };
    }, (raw, now) => render(features, raw.pressureUnit, now));
    t.after(() => telemetry.hide());
    telemetry.show('settings');
    await new Promise(setImmediate);
    t.mock.timers.tick(500);
    assert.equal(features.display.view().sae, true);
    assert.deepEqual(services, ['de.bmw.infotainment.vehicle.Vehicle']);
    features.action('units:toggle');
    assert.equal(f.saved().units, 'metric');
});
