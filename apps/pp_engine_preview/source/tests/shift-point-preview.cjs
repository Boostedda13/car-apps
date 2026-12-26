'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { gzipSync, gunzipSync } = require('node:zlib');
const { Features } = require('../package/data/features');
const { Telemetry, readings } = require('../src/telemetry');
const { APP, SCREEN, EngineDashboard, MetricGrid } = require('../package/renderer/dashboard');
const { Canvas } = require('../package/renderer/kit/canvas');
const { FRAME_FILES } = require('../package/renderer/shift-artwork');
const { imageById, play } = require('../package/renderer/kit/record');
const { RenderClient } = require('../package/renderer/kit/renderd');
const { bindControls, MAX_CONTROLS } = require('../package/renderer/tab-controls');

const TOGGLE = 'settings:shift-point-encouragement';
const SIMULATE = 'settings:simulate';
const PARKED = { rpm: 0, speed: 0, stage: 'P', torque: 2047, boost: 0, oil: 110, coolant: 117, voltage: 12.6 };
const START = 100000;

function fixture(t, settings) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-encouragement-'));
    if (settings) fs.writeFileSync(path.join(dir, 'pp-settings.json'), JSON.stringify(settings));
    const features = new Features(() => {}, dir);
    t.mock.method(features.diagnostics, 'tick', () => {});
    t.after(() => {
        features.pause();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return features;
}

function preview(name, canvas) {
    const dir = process.env.PP_SHIFT_PREVIEW_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name + '.png'), canvas.png());
}

function rasterize(grid) {
    return play(grid.recording.words(), new Canvas(SCREEN.w, SCREEN.h));
}

function openDashboard(t, action) {
    const dashboard = new EngineDashboard('fixture', action);
    // Retain the production renderer, input dispatch and layer lifecycle while replacing the transport.
    t.mock.method(RenderClient.prototype, 'connect', function () {
        this.version = 3;
        this.ready = true;
        this.emit('ready', SCREEN);
    });
    t.mock.method(RenderClient.prototype, 'frame', () => true);
    t.after(() => dashboard.hide());
    dashboard.show();
    return dashboard;
}

test('regular Settings switches units and opens Overlays by touch and iDrive press', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const features = fixture(t);
    features.select('settings');
    const actions = [];
    const dashboard = openDashboard(t, (id, held) => {
        actions.push(id);
        const changed = features.action(id, held);
        refresh();
        return changed;
    });
    const refresh = () => dashboard.update(features.update(readings(PARKED, 'settings', features.display.override), PARKED, START));
    t.mock.method(features.overlays, 'connect', () => Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} }));
    refresh();

    function toggleBox(id) {
        const matches = dashboard.rendered.targets.filter((target) => target.id === id);
        assert.equal(matches.length, 1);
        const [box] = matches;
        assert(box.x >= 0 && box.x + box.w <= SCREEN.w && box.y >= APP.y && box.y + box.h <= APP.y + APP.h);
        for (const other of dashboard.rendered.targets) {
            if (other === box) continue;
            assert(other.x + other.w <= box.x || box.x + box.w <= other.x ||
                other.y + other.h <= box.y || box.y + box.h <= other.y, 'switch overlaps ' + other.id);
        }
        return box;
    }

    const simulate = toggleBox(SIMULATE);
    assert.equal(dashboard.frame.content.settings.simulate, false);
    dashboard.client.emit('touch', 'down', simulate.x + simulate.w - 8, simulate.y + simulate.h / 2);
    dashboard.client.emit('touch', 'up', simulate.x + simulate.w - 8, simulate.y + simulate.h / 2);
    assert.equal(dashboard.frame.content.settings.simulate, true);
    assert.equal(features.display.shiftPointEncouragement, false);
    const box = toggleBox(TOGGLE);
    assert.equal(features.display.shiftPointEncouragement, false);
    dashboard.client.emit('touch', 'down', box.x + box.w / 2, box.y + box.h / 2);
    dashboard.client.emit('touch', 'up', box.x + box.w / 2, box.y + box.h / 2);
    assert.deepEqual(actions, [SIMULATE, TOGGLE]);
    assert.equal(features.display.shiftPointEncouragement, true);
    preview('shift-point-settings-en', rasterize(dashboard.rendered));

    features.action('settings:spanish');
    refresh();
    toggleBox(SIMULATE);
    toggleBox(TOGGLE);
    const slots = Array.from({ length: MAX_CONTROLS }, (_, index) =>
        Object.assign(new EventEmitter(), { getId: () => index, setProperty() {} }));
    const rhmi = new EventEmitter();
    rhmi.getByName = (name) => name.startsWith('CONTROL_') && slots[Number(name.slice(8))];
    let focused;
    const controls = bindControls(rhmi, [], { canNavigate: () => true, focus: (id) => { focused = id; },
        select: (target) => target.field ? features.startDialEdit(target.field) : dashboard.onAction(target.id) });
    function knobSlots(editAvailable = true) {
        controls.update(dashboard.rendered.targets, features.overlays.open ? 'settings:overlays' : 'settings', editAvailable);
        const mapped = new Map();
        for (const slot of slots) {
            focused = null;
            slot.emit('focus', { value: true });
            if (focused) {
                assert(!mapped.has(focused), focused + ' has only one knob slot');
                mapped.set(focused, slot);
            }
        }
        return mapped;
    }
    function press(id, editAvailable = true) {
        const button = knobSlots(editAvailable).get(id);
        assert(button, id + ' has a native iDrive focus slot');
        const before = actions.length;
        button.emit('focus', { value: true });
        button.emit('action');
        rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: button.getId() });
        assert.deepEqual(actions.slice(before), [id], 'one physical press sends exactly one action');
    }
    press(TOGGLE);
    assert.deepEqual(actions, [SIMULATE, TOGGLE, TOGGLE]);
    assert.equal(features.display.shiftPointEncouragement, false);
    assert.equal(dashboard.frame.content.settings.simulate, true, 'the two switches are independent');
    press(SIMULATE);
    assert.equal(dashboard.frame.content.settings.simulate, false);
    assert.equal(features.display.shiftPointEncouragement, false);
    preview('shift-point-settings-es', rasterize(dashboard.rendered));

    const touch = (id, phase, fraction = 0.5) => {
        const target = dashboard.rendered.targets.find((item) => item.id === id);
        assert(target, 'missing touch target ' + id);
        dashboard.client.emit('touch', phase, target.x + target.w * fraction, target.y + target.h / 2);
    };
    touch('rpm:alarm:on', 'down');
    touch('rpm:alarm:on', 'up');
    const initial = features.display.thresholds.rpm.alarm;
    touch('rpm:alarm:+', 'down');
    t.mock.timers.tick(500);
    touch('rpm:alarm:+', 'up');
    assert.equal(features.display.thresholds.rpm.alarm, initial + 100, 'holding the adjacent + applies one coarse step');
    const mapped = knobSlots();
    assert.deepEqual(Array.from(mapped.keys()).slice(0, 6),
        [TOGGLE, SIMULATE, 'settings:mhd', 'settings:spanish', 'units:toggle', 'settings:overlays'],
        'knob finishes the preference block before moving to gauges');
    assert(!mapped.has('units:metric') && !mapped.has('units:sae'));
    assert(mapped.has('rpm:alarm:on') && mapped.has('edit:rpm:alarm'));

    const tap = (id, fraction) => { touch(id, 'down', fraction); touch(id, 'up', fraction); };
    const oilMax = () => dashboard.frame.content.settings.cards.find((card) => card.key === 'oil').max.value;
    for (const fraction of [0.05, 0.97]) {
        tap('units:toggle', fraction);
        assert.equal(features.display.units, 'sae');
        assert.equal(oilMax(), '302 °F', 'tapping either end of the row converts the gauges');
        press('units:toggle');
        assert.equal(features.display.units, 'metric');
        assert.equal(oilMax(), '150 °C', 'one knob press restores Metric');
    }
    tap('settings:overlays', 0.95);
    assert(dashboard.frame.content.overlays && !knobSlots().has('units:toggle'));
    const state = { count: 0, slots: [{}, {}, {}, {}] };
    features.overlays.receive({state});
    refresh();
    press('overlay:back');
    assert.equal(oilMax(), '150 °C');
    press('settings:overlays');
    assert(dashboard.frame.content.overlays);
    tap('overlay:back');
    assert(knobSlots().has('units:toggle'));

    press(TOGGLE);
    const editors = knobSlots();
    assert.deepEqual([...editors.keys()].slice(0, 5), [TOGGLE, SIMULATE, 'edit:shift:start', 'edit:shift:optimal', 'settings:mhd']);
    assert.deepEqual([...knobSlots(false).keys()].slice(0, 7),
        [TOGGLE, SIMULATE, 'shift:start:-', 'shift:start:+', 'shift:optimal:-', 'shift:optimal:+', 'settings:mhd']);
    const destination = 'shift:destination';
    assert.equal([...editors.keys()][5], destination);
    assert.equal([...knobSlots(false).keys()][7], destination);
    toggleBox(destination);
    tap(destination);
    assert.equal(features.display.shiftDestination, 'dash');
    press(destination);
    assert.equal(features.display.shiftDestination, 'both');
    press(destination);
    assert.equal(features.display.shiftDestination, 'head-unit');
    const start = features.display.shiftStartRpm;
    const optimal = features.display.shiftOptimalRpm;
    tap('shift:start:+');
    touch('shift:optimal:+', 'down');
    t.mock.timers.tick(500);
    touch('shift:optimal:+', 'up');
    assert.equal(features.display.shiftStartRpm, start + 1);
    assert.equal(features.display.shiftOptimalRpm, optimal + 100);
    press('shift:start:-', false);
    assert.equal(features.display.shiftStartRpm, start);
    for (const [field, key, save] of [['start', 'shiftStartRpm', false], ['optimal', 'shiftOptimalRpm', true]]) {
        const before = features.display[key];
        const editor = knobSlots().get('edit:shift:' + field);
        editor.emit('focus', { value: true });
        editor.emit('action');
        assert.equal(features.dialEdit.field, 'shift:' + field);
        assert(features.rotateDial(2));
        refresh();
        assert.equal(dashboard.frame.content.settings[key], before + 2);
        assert.equal(features.display[key], before, 'the knob shows a draft until confirmed');
        features.finishDialEdit(save);
        refresh();
        assert.equal(features.display[key], save ? before + 2 : before);
    }
    press(TOGGLE);
    assert(![...knobSlots().keys(), ...knobSlots(false).keys()].some((id) => id.includes('shift:')));
    assert(knobSlots().has(SIMULATE));
});

// Compare complete rendered rows, including the reserved top and climate strips.
function checkSurroundings(base, current, box) {
    const before = Buffer.from(base.d.buffer, base.d.byteOffset, base.d.byteLength);
    const after = Buffer.from(current.d.buffer, current.d.byteOffset, current.d.byteLength);
    const stride = base.w * 4;
    function equal(from, end) { return before.subarray(from, end).equals(after.subarray(from, end)); }
    let changed = false;
    for (let y = 0; y < base.h; y++) {
        const start = y * stride;
        if (y < box.y || y >= box.y + box.h) assert(equal(start, start + stride), 'changed dashboard row ' + y);
        else {
            const left = start + box.x * 4;
            const right = left + box.w * 4;
            assert(equal(start, left) && equal(right, start + stride), 'changed pixels beside the upper-left artwork at row ' + y);
            if (!equal(left, right)) changed = true;
        }
    }
    assert(changed, 'art appears over the Engine gauges');
}

const ART_DIRECTORY = path.resolve(__dirname, '../package/renderer/shift-artwork');

function assignedArtwork() {
    const installed = fs.readdirSync(ART_DIRECTORY).filter((name) => name.endsWith('.rgba.gz')).sort();
    assert.equal(installed.length, 8);
    assert.deepEqual([...FRAME_FILES].sort(), installed, 'each packaged picture is assigned to exactly one stage');
    const art = FRAME_FILES.map((filename) => gunzipSync(fs.readFileSync(path.join(ART_DIRECTORY, filename))));
    assert.equal(new Set(art.map((pixels) => createHash('sha256').update(pixels).digest('hex'))).size, installed.length);
    return art;
}

// Another picture may be loading first, one at a time.
async function loaded(grid, index) {
    while (grid.shiftArtwork.picture(index) === undefined) await grid.shiftArtwork.load(index);
}

function shiftCommands(grid) {
    const words = grid.recording.words();
    return (grid.recording.imageAt || []).filter((command) => imageById.get(words[command + 6])?.w === 384);
}

function assertPicture(grid, pixels) {
    const commands = shiftCommands(grid);
    assert.equal(commands.length, 1);
    const [command] = commands;
    const words = grid.recording.words();
    const picture = imageById.get(words[command + 6]);
    assert(picture && Buffer.from(picture.data).equals(pixels), 'renderer submitted the assigned bundled picture');
}

async function checkMeasuredRpm(t, withMhd, spanish) {
    const alarm = withMhd ? 7391 : 7200;
    const features = fixture(t, { language: spanish ? 'es' : 'en', mhdStrip: withMhd, shiftStartRpm: 6000, shiftOptimalRpm: alarm,
        thresholds: withMhd ? { rpm: { alarm, alarmOff: !spanish } } : {} });
    const art = assignedArtwork();
    const grid = new MetricGrid(1);
    const plain = new MetricGrid(1);
    t.after(() => { grid.dispose(); plain.dispose(); });
    features.select('settings');
    features.action(TOGGLE);
    features.select('engine');
    let now = START;
    const suffix = (withMhd ? '-mhd' : '') + (spanish ? '-es' : '');
    function sample(rpm, elapsed = 135, measured = rpm) {
        now += elapsed;
        const raw = { ...PARKED, rpm: rpm * 4, speed: 64 * 64, stage: 'D', torque: 2111 };
        const state = { since: START, at: now, rpm: measured, stationary: false };
        const frame = features.update(readings(raw, 'engine'), raw, now, state);
        assert.equal(frame.engine.rpm, rpm + ' rpm');
        assert.equal(frame.engine.speed, '64 km/h');
        grid.update(frame.engine, frame.pages, frame.language);
        return frame;
    }

    const below = sample(5999);
    if (grid.titleArtwork) {
        await grid.titleArtwork.load(0);
        grid.update(below.engine, below.pages, below.language);
    }
    assert.equal(shiftCommands(grid).length, 0);
    preview('engine-live-below-band' + suffix, rasterize(grid));
    const layout = grid.cards;
    const targets = grid.targets.slice();
    const box = withMhd || spanish ? { x: 40, y: 202, w: 420, h: 420 } : { x: 40, y: 154, w: 468, h: 468 };
    for (const target of targets.filter((item) => item.id.startsWith('mhd:'))) assert(target.y + target.h <= box.y);
    async function check(rpm, index, elapsed, name) {
        const frame = sample(rpm, elapsed);
        assert.deepEqual(frame.engine.shiftEncouragement, { frame: index, rpm });
        await loaded(grid, index);
        grid.update(frame.engine, frame.pages, frame.language);
        assertPicture(grid, art[index]);
        assert.strictEqual(grid.cards, layout);
        assert.deepEqual(grid.targets, targets);
        if (name) {
            const [at] = shiftCommands(grid);
            const words = grid.recording.words();
            const coords = new Float32Array(words.buffer, words.byteOffset, words.length);
            assert.deepEqual(Array.from(coords.subarray(at + 1, at + 5)), [box.x, box.y, box.w, box.h]);
            const plainEngine = { ...frame.engine, shiftEncouragement: null };
            plain.update(plainEngine, frame.pages, frame.language);
            if (plain.titleArtwork) {
                await plain.titleArtwork.load(0);
                plain.update(plainEngine, frame.pages, frame.language);
            }
            const canvas = rasterize(grid);
            checkSurroundings(rasterize(plain), canvas, box);
            preview('engine-live-' + name + suffix, canvas);
        }
    }
    // Use whole measured RPMs at or just above each lower boundary, with irregular sample times.
    const bands = art.map((_, i) => Math.ceil(6000 + i * (alarm - 6000) / (art.length - 1)));
    for (const [index, rpm] of bands.entries()) {
        await check(rpm, index, 80 + 15 * index, rpm === 6000 ? '6000' : rpm === alarm ? 'alarm' : null);
    }
    for (let i = art.length - 1; i >= 0; i--) await check(bands[i], i, 71);
    await check(6900, withMhd ? 4 : 5, 1, '6900');
    await check(6900, withMhd ? 4 : 5, 60000); // A fresh sample of the same RPM stays in the same band.
    await check(alarm + 100, art.length - 1, 100);
    sample(alarm, 100, null);
    assert.equal(shiftCommands(grid).length, 0, 'no fresh measurement clears a previously displayed picture');
    sample(5999);
    assert.equal(shiftCommands(grid).length, 0);
}

for (const withMhd of [false, true]) {
    for (const spanish of [false, true]) {
        const layout = (spanish ? 'Spanish' : 'English') + (withMhd ? ' with MHD' : ' without MHD');
        test('measured RPM selects the same artwork on rising and falling Engine readings in ' + layout,
            (t) => checkMeasuredRpm(t, withMhd, spanish));
    }
}

test('the Engine renderer selects picture six from a typed crankshaft sample of 6900 RPM in motion', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START });
    const proxy = {
        statusEngineSpeed2: { getValue: () => ({ actualValueRPMEngineCrankshaft: 27600 }) },
        statusCarSpeed2: { getValue: () => ({ speedVehicleCentreOfGravity: 4096 }) },
    };
    const features = fixture(t, { shiftPointEncouragement: true });
    const grid = new MetricGrid(1);
    let frame;
    const telemetry = new Telemetry(async () => proxy, (raw, now) => {
        frame = features.update(readings(raw), raw, now, telemetry.shiftPreviewState(true, now));
        grid.update(frame.engine, frame.pages, frame.language);
    });
    t.after(() => { telemetry.hide(); grid.dispose(); });
    telemetry.show('engine');
    await new Promise(setImmediate);
    t.mock.timers.tick(100);
    assert.equal(frame.engine.rpm, '6900 rpm');
    assert.equal(frame.engine.speed, '64 km/h');
    assert.deepEqual(frame.engine.shiftEncouragement, { frame: 5, rpm: 6900 });
    await loaded(grid, 5);
    // No provider callback or new RPM sample. The foreground paint clock picks up the decoded picture.
    t.mock.timers.tick(100);
    assertPicture(grid, assignedArtwork()[5]);
});

test('stationary Simulate supplies the zero-RPM MHD dashboard and eight frames for the standalone preview', async (t) => {
    const features = fixture(t, { mhdStrip: true });
    const grid = new MetricGrid(1);
    t.after(() => grid.dispose());
    function paint(step) {
        const now = START + step * 500;
        const state = { since: START, at: now, rpm: 0, stationary: true };
        const frame = features.update(readings(PARKED), PARKED, now, state);
        assert.equal(frame.engine.rpm, '0 rpm');
        grid.update(frame.engine, frame.pages, frame.language);
        return frame.engine;
    }
    assert.equal(paint(0).shiftEncouragement, undefined);
    if (process.env.PP_SHIFT_PREVIEW_DIR) preview('engine-simulate-parked-mhd', rasterize(grid));
    features.select('settings');
    features.action(SIMULATE);
    features.select('engine');
    const art = assignedArtwork();
    for (const [index, expected] of art.entries()) {
        assert.deepEqual(paint(index).shiftEncouragement, { frame: index });
        await loaded(grid, index);
        paint(index);
        assertPicture(grid, expected);
        if (process.env.PP_SHIFT_PREVIEW_DIR) preview('engine-simulate-frame-' + (index + 1) + '-mhd', rasterize(grid));
    }
});

test('in-app Simulate loops over live Engine readings, clears outside Engine, and explains blocked playback', async (t) => {
    const features = fixture(t, { mhdStrip: true, thresholds: { rpm: { alarm: 5500, alarmOff: true } } });
    const dashboard = openDashboard(t);
    const grid = dashboard.grid;
    const text = t.mock.method(grid.recording, 'text');
    const raw = { ...PARKED, rpm: 3400, stage: 'D', torque: 2111 };
    const order = [0, 1, 2, 3, 4, 5, 6, 7, 6, 5, 4, 3, 2, 1];
    const art = assignedArtwork();
    let since = START;
    function paint(at, stationary) {
        const speed = stationary === null ? undefined : stationary ? 0 : 640;
        const live = { ...raw, speed };
        const state = { since, at, stationary, rpm: live.rpm / 4 };
        const frame = features.update(readings(live, features.page), live, at, state);
        text.mock.resetCalls();
        dashboard.update(frame);
        return frame.engine;
    }
    function expectStatus(at, stationary, label) {
        paint(at, stationary);
        assert.equal((grid.recording.imageAt || []).length, 0, 'blocked simulation clears its last drawn picture');
        assert(text.mock.calls.some((call) => call.arguments[0] === label), 'visible Engine status: ' + label);
    }
    async function expectFrame(at, index) {
        const engine = paint(at, true);
        assert.deepEqual(engine.shiftEncouragement, { frame: index });
        assert.equal(engine.rpm, '850 rpm');
        assert.equal(engine.speed, '0 km/h');
        assert.equal(engine.torque, '32 Nm');
        await loaded(grid, index);
        paint(at, true);
        assertPicture(grid, art[index]);
    }

    paint(START, true);
    const baseline = rasterize(grid);
    features.select('settings');
    assert.equal(features.action(SIMULATE), true);
    assert.equal(features.display.shiftPointEncouragement, false);
    paint(START, null);
    preview('settings-simulate-on', rasterize(dashboard.rendered));
    features.select('engine');
    expectStatus(START, null, 'Waiting for vehicle speed');
    since += 100;
    for (const [step, index] of [...order, ...order, 0].entries()) {
        await expectFrame(since + step * 500, index);
        await expectFrame(since + step * 500 + 499, index);
        if (step === art.length - 1) {
            const canvas = rasterize(grid);
            checkSurroundings(baseline, canvas, { x: 40, y: 202, w: 420, h: 420 });
            preview('engine-simulate-idle', canvas);
        }
    }
    since += (order.length * 2 + 2) * 500;
    expectStatus(since, false, 'Simulation paused while moving');
    assert.equal(dashboard.frame.engine.speed, '10 km/h');
    dashboard.client.version = 2;
    expectStatus(since + 50, true, 'Renderer does not support simulation images');
    dashboard.client.version = 3;
    await expectFrame(since + 100, 0);
    await expectFrame(since + 1100, 2);

    features.select('settings');
    paint(since + 1200, true);
    assert.equal(dashboard.frame.content.settings.simulate, true);
    assert.equal(grid.shiftArtwork, null, 'leaving Engine releases the picture');
    assert.equal((dashboard.rendered.recording.imageAt || []).length, 0);
    features.action('settings:spanish');
    features.select('engine');
    since += 1500;
    expectStatus(since, null, 'Esperando la velocidad del vehículo');
    await expectFrame(since + 100, 0);
    dashboard.client.version = 2;
    expectStatus(since + 200, true, 'El renderizador no admite imágenes');
    expectStatus(since + 300, false, 'Simulación en pausa con el vehículo en marcha');
    dashboard.client.version = 3;
    await expectFrame(since + 400, 0);
    features.select('settings');
    features.action(SIMULATE);
    features.select('engine');
    paint(since + 500, true);
    assert.equal(dashboard.frame.engine.simulating, undefined);
    assert.equal(shiftCommands(grid).length, 0);
});

test('a missing simulation image shows a localized notice and the next bundled image restores playback', async (t) => {
    const base = { ...PARKED, rpm: 3200 };
    const dashboard = openDashboard(t);
    const grid = dashboard.grid;
    const text = t.mock.method(grid.recording, 'text');
    const readFile = fs.readFile;
    t.mock.method(fs, 'readFile', function (file, callback) {
        if (file === path.join(ART_DIRECTORY, FRAME_FILES[0])) {
            setImmediate(() => callback(Object.assign(new Error('missing test fixture image'), { code: 'ENOENT' })));
            return;
        }
        return readFile.call(this, file, callback);
    });
    const warnings = t.mock.method(console, 'warn', () => {});
    for (const language of ['en', 'es']) {
        const features = fixture(t, { language });
        features.select('settings');
        features.action(SIMULATE);
        features.select('engine');
        function paint(at, live) {
            text.mock.resetCalls();
            const state = { since: START, at, stationary: live.speed === 0, rpm: live.rpm / 4 };
            dashboard.update(features.update(readings(live), live, at, state));
        }
        const notice = language === 'es' ? 'Imagen de simulación no disponible' : 'Simulation image unavailable';
        paint(START, base);
        await loaded(grid, 0);
        paint(START, base);
        assert.equal(shiftCommands(grid).length, 0);
        assert(text.mock.calls.some((call) => call.arguments[0] === notice));
        paint(START + 500, base);
        await loaded(grid, 1);
        paint(START + 500, base);
        assert.equal(shiftCommands(grid).length, 1);
        assert(!text.mock.calls.some((call) => call.arguments[0] === notice));
        features.select('settings');
        features.action(SIMULATE);
        features.action(TOGGLE);
        features.select('engine');
        paint(START + 1000, { ...base, rpm: 6000 * 4, speed: 64 * 64, stage: 'D' });
        assert.equal(shiftCommands(grid).length, 0);
        assert(!text.mock.calls.some((call) => call.arguments[0] === notice), 'normal measured-RPM artwork stays silent');
        features.select('settings');
        paint(START + 1100, base);
    }
    assert(warnings.mock.calls.some((call) => String(call.arguments[0]).includes('missing test fixture image')));
});

test('the renderer hiding PP DATA after an outside touch restores it, while a lost connection does not', (t) => {
    const dashboard = openDashboard(t);
    const { client } = dashboard;
    const shows = [];
    let lost = 0;
    client.ready = true;
    client.show = (on) => shows.push(on);
    dashboard.canRestore = () => true;
    dashboard.onClosed = () => lost++;
    client.emit('closed');
    assert.deepEqual(shows, [true]);
    assert.equal(lost, 0);
    client.emit('close');
    assert.deepEqual(shows, [true]);
    assert.equal(lost, 1);
});

function engineArtworkView(index) {
    return { page: 'engine', pages: [], language: 'en', engine: {
        rpm: '850 rpm', speed: '0 km/h', simulating: true, shiftEncouragement: { frame: index },
    } };
}

function wireError(client, message) {
    const text = Buffer.from(message);
    const packet = Buffer.alloc(8 + text.length);
    packet.writeUInt32LE(103, 0);
    packet.writeUInt32LE(text.length, 4);
    text.copy(packet, 8);
    client._data(packet);
}

test('the Spanish title uploads its optional thumbnail once and recovers from image refusal', async (t) => {
    const frame = RenderClient.prototype.frame;
    const dashboard = openDashboard(t);
    const { client, grid } = dashboard;
    const uploads = [];
    const drops = [];
    t.mock.method(client, 'frame', frame);
    t.mock.method(client, '_write', (packet) => {
        if (packet.readUInt32LE(0) === 10) uploads.push(packet.readUInt32LE(8));
        if (packet.readUInt32LE(0) === 11) drops.push(packet.readUInt32LE(8));
        return true;
    });
    t.mock.method(console, 'warn', () => {});
    const pixels = Buffer.alloc(224 * 104 * 4);
    pixels.set([17, 90, 52, 255], 4);
    const compressed = gzipSync(pixels);
    const readFile = fs.readFile;
    const thumbnailReads = [];
    t.mock.method(fs, 'readFile', function (file, callback) {
        if (path.basename(file) === 'jomars-g80.rgba.gz') thumbnailReads.push(callback);
        else readFile.call(this, file, callback);
    });
    const english = engineArtworkView(0);
    const spanish = { ...english, language: 'es' };
    const registrySize = imageById.size;
    client.version = 2;
    dashboard.update(spanish);
    assert.equal(thumbnailReads.length, 0, 'a renderer without image support does not load a picture');
    client.version = 3;
    dashboard.update(english);
    const shift = loaded(grid, 0);
    dashboard.update(spanish);
    dashboard.update(spanish);
    const title = grid.titleArtwork.load(0);
    const targets = grid.targets.slice();
    assert.equal(thumbnailReads.length, 1);
    thumbnailReads[0](null, compressed);
    await Promise.all([title, shift]);
    dashboard.update(spanish);
    dashboard.update(spanish);
    const picture = grid.titleArtwork.picture(0);
    assert.deepEqual(picture.data, pixels);
    assert.equal(uploads.filter((id) => id === picture.imageId).length, 1);
    assert.equal(shiftCommands(grid).length, 1);
    assert.deepEqual(grid.targets, targets);

    wireError(client, 'image ' + picture.imageId + ': no room on the GPU');
    assert.equal(dashboard.client, client);
    assert.equal(dashboard.failed, false);
    assert.equal(shiftCommands(grid).length, 1, 'the named title refusal leaves shift artwork visible');
    assert.equal(imageById.has(picture.imageId), false);
    assert(drops.includes(picture.imageId));
    dashboard.update(spanish);
    assert.equal(thumbnailReads.length, 1, 'a refusal is not retried within the same visit');

    dashboard.update(english);
    dashboard.update(spanish);
    assert.equal(thumbnailReads.length, 2);
    const late = grid.titleArtwork.load(0);
    dashboard.update({ page: 'settings', pages: [], content: {} });
    thumbnailReads[1](null, compressed);
    await late;
    assert.equal(grid.titleArtwork, null);
    assert.equal(imageById.size, registrySize, 'a retired thumbnail cannot be uploaded');
});

test('Simulate keeps rendering fresh Engine readings after the GPU refuses its first picture', { timeout: 5000 }, async (t) => {
    const features = fixture(t);
    const frame = RenderClient.prototype.frame;
    const dashboard = openDashboard(t, id => features.action(id));
    const { client, grid } = dashboard;
    const packets = new Map();
    const text = t.mock.method(grid.recording, 'text');
    t.mock.method(client, 'frame', frame);
    t.mock.method(client, '_write', packet => { packets.set(packet.readUInt32LE(0), packet); return true; });
    t.mock.method(console, 'warn', () => {});
    function refresh(rpm) {
        const raw = { ...PARKED, rpm: rpm * 4 };
        const view = features.update(readings(raw, features.page), raw, START, { since: START, at: START, stationary: true, rpm });
        dashboard.update(view);
    }

    features.select('settings');
    refresh(850);
    const button = dashboard.rendered.targets.find(target => target.id === SIMULATE);
    assert(button, 'Settings exposes Simulate');
    for (const phase of ['down', 'up']) client.emit('touch', phase, button.x + button.w / 2, button.y + button.h / 2);
    refresh(850);
    assert.equal(dashboard.frame.content.settings.simulate, true);
    features.select('engine');
    // Drive normal foreground refreshes until the first IMAGE goes out on either a sync or async loader.
    refresh(850);
    while (!packets.has(10) && !t.signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, 10));
        refresh(850);
    }
    assert(packets.has(10), 'the first simulated shift picture reaches the renderer');
    wireError(client, 'image: the GPU refused it (out of memory?)');
    packets.clear();
    text.mock.resetCalls();
    refresh(2750);
    assert(packets.has(7), 'fresh Engine telemetry must produce a FRAME after the shift picture is refused');
    assert(text.mock.calls.some(call => call.arguments[0] === '2750'), 'the new frame draws the changed RPM');
    const words = grid.recording.words();
    assert.deepEqual(packets.get(7).subarray(8), Buffer.from(words.buffer, words.byteOffset, words.byteLength));
    assert.equal((grid.recording.imageAt || []).length, 0);
    assert(!packets.has(10), 'the failed picture is not immediately retried');
});

test('repeat playback reuses every uploaded picture and an image refusal leaves the gauges live', async (t) => {
    const frame = RenderClient.prototype.frame;
    const dashboard = openDashboard(t);
    const { client, grid } = dashboard;
    t.mock.method(client, 'frame', frame);
    const uploads = [];
    const drops = [];
    t.mock.method(client, '_write', (packet) => {
        if (packet.readUInt32LE(0) === 10) uploads.push(packet.readUInt32LE(8));
        if (packet.readUInt32LE(0) === 11) drops.push(packet.readUInt32LE(8));
        return true;
    });
    const text = t.mock.method(grid.recording, 'text');
    const warnings = t.mock.method(console, 'warn', () => {});
    const sizeBefore = imageById.size;
    const draw = async (index) => {
        const view = engineArtworkView(index);
        dashboard.update(view);
        await loaded(grid, index);
        dashboard.update(view);
    };
    const indices = FRAME_FILES.map((_, i) => i);
    for (const index of [...indices, ...indices.slice().reverse(), ...indices]) await draw(index);
    assert.equal(uploads.length, indices.length, 'revisiting a band retains the same GPU texture');
    assert.equal(new Set(uploads).size, indices.length);
    assert.equal(imageById.size, sizeBefore + indices.length);
    assert.equal(drops.length, 0);
    wireError(client, 'image ' + uploads[indices.length - 1] + ': no room on the GPU');
    assert.strictEqual(dashboard.client, client);
    assert.equal(dashboard.failed, false);
    assert.equal(grid.recording.imageAt, null);
    assert(text.mock.calls.some((call) => call.arguments[0] === 'Simulation image unavailable'));
    assert.deepEqual(drops, uploads);
    assert.equal(imageById.size, sizeBefore);
    await draw(0);
    assert.equal(uploads.length, indices.length, 'the refused visit does not repeatedly upload images');
    wireError(client, 'image ' + uploads[0] + ': out of memory');
    assert.strictEqual(dashboard.client, client, 'a delayed rejection for a retired picture is harmless');
    dashboard.update({ page: 'settings', pages: [], content: {} });
    await draw(0);
    assert.equal(uploads.length, indices.length + 1);
    assert.notEqual(uploads[indices.length], uploads[0]);
    const anonymous = 'image: the GPU refused it (out of memory?)';
    dashboard.update({ page: 'settings', pages: [], content: {} });
    wireError(client, anonymous);
    assert.strictEqual(dashboard.client, client, 'a delayed anonymous error cannot close Settings');
    await draw(0);
    assert.equal(uploads.length, indices.length + 2);
    wireError(client, anonymous);
    assert.strictEqual(dashboard.client, client);
    assert.equal(dashboard.failed, false);
    assert.equal(grid.recording.imageAt, null);
    assert.equal(imageById.size, sizeBefore);
    dashboard.hide();
    assert.equal(imageById.size, sizeBefore);
    assert.equal(drops.length, indices.length + 2);
    assert.equal(warnings.mock.callCount(), 2);
    dashboard.show();
    wireError(dashboard.client, 'invalid layer');
    assert.equal(dashboard.failed, true, 'a renderer failure unrelated to an optional picture retains its handling');
});

test('an unfinished artwork read cannot draw a stale band or register a picture after disconnect', async (t) => {
    const dashboard = openDashboard(t);
    const { client, grid } = dashboard;
    const sizeBefore = imageById.size;
    const bytes = fs.readFileSync(path.join(ART_DIRECTORY, FRAME_FILES[0]));
    const pendingReads = [];
    t.mock.method(fs, 'readFile', (file, complete) => {
        pendingReads.push({ file, complete });
    });
    const first = engineArtworkView(0);
    const next = engineArtworkView(1);
    dashboard.update(first);
    const firstLoad = grid.shiftArtwork.load(0);
    dashboard.update(next);
    assert.equal(pendingReads.length, 1, 'a new RPM band cannot stack a second read');
    pendingReads[0].complete(null, bytes);
    await firstLoad;
    dashboard.update(next);
    assert.equal(grid.recording.imageAt, null, 'the previous band completed after the measured RPM changed');
    assert.equal(pendingReads.length, 2);
    assert(pendingReads[1].file.endsWith(FRAME_FILES[1]));
    const secondLoad = grid.shiftArtwork.load(1);
    client.emit('close');
    assert.equal(grid.shiftArtwork, null);
    assert.equal(dashboard.frame.engine.shiftEncouragement, null);
    client.emit('ready', SCREEN);
    dashboard.update(first);
    assert.equal(pendingReads.length, 2, 'a new visit waits for prior I/O to finish');
    pendingReads[1].complete(null, bytes);
    await secondLoad;
    assert.equal(imageById.size, sizeBefore, 'an old connection cannot repopulate the image registry');
    dashboard.update(first);
    assert.equal(pendingReads.length, 3);
    const thirdLoad = grid.shiftArtwork.load(0);
    dashboard.hide();
    pendingReads[2].complete(null, bytes);
    await thirdLoad;
    assert.equal(imageById.size, sizeBefore);
});

test('every shift picture is ready before the first pull reaches it', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START });
    let crankshaft = 4 * 2500;
    const proxy = { statusEngineSpeed2: { getValue: () => ({ actualValueRPMEngineCrankshaft: crankshaft }) } };
    const features = fixture(t, { shiftPointEncouragement: true });
    const grid = new MetricGrid(1);
    let frame;
    const telemetry = new Telemetry(async () => proxy, (raw, now) => {
        frame = features.update(readings(raw), raw, now, telemetry.shiftPreviewState(true, now));
        grid.update(frame.engine, frame.pages, frame.language);
    });
    t.after(() => { telemetry.hide(); grid.dispose(); });
    telemetry.show('engine');
    const paint = async () => { t.mock.timers.tick(100); await new Promise((resolve) => setTimeout(resolve, 40)); };
    for (let i = 0; i < 12; i++) await paint();
    assert.equal(frame.engine.shiftEncouragement, undefined, 'the engine is still below Start RPM');
    crankshaft = 4 * 8000;
    await paint(); // Reads the new RPM.
    await paint(); // Draws it.
    assert.equal(frame.engine.shiftEncouragement.frame, 7);
    assertPicture(grid, assignedArtwork()[7]);
});

test('shift pictures stay unloaded while the head unit is not showing them', (t) => {
    const grid = new MetricGrid(1);
    t.after(() => grid.dispose());
    const features = fixture(t, { shiftPointEncouragement: true, shiftDestination: 'dash' });
    const frame = features.update(readings({ rpm: 10000 }), { rpm: 10000 }, START, { since: START, at: START, rpm: 2500, stationary: null });
    grid.update(frame.engine, frame.pages, frame.language);
    assert(!grid.shiftArtwork);
});
