'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { readings } = require('../src/telemetry');
const { APP, SCREEN, EngineDashboard, MetricGrid } = require('../package/renderer/dashboard');
const { Canvas } = require('../package/renderer/kit/canvas');
const { imageById, play } = require('../package/renderer/kit/record');
const { RenderClient } = require('../package/renderer/kit/renderd');
const { bindControls, MAX_CONTROLS } = require('../package/renderer/tab-controls');

const TOGGLE = 'settings:shift-point-encouragement';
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

test('regular Settings switches units and opens Overlays by touch and iDrive press', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const features = fixture(t);
    features.select('settings');
    const actions = [];
    const dashboard = new EngineDashboard('fixture', (id, held) => {
        actions.push(id);
        const changed = features.action(id, held);
        refresh();
        return changed;
    });
    const refresh = () => dashboard.update(features.update(readings(PARKED, 'settings', features.display.override), PARKED, START));
    t.mock.method(features.overlays, 'connect', () => Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} }));
    // Exercise the production touch handler and renderer, replacing its socket transport.
    t.mock.method(RenderClient.prototype, 'connect', function () {
        this.version = 3;
        this.ready = true;
        this.emit('ready', SCREEN);
    });
    t.mock.method(RenderClient.prototype, 'frame', () => true);
    t.after(() => dashboard.hide());
    refresh();
    dashboard.show();

    function toggleBox() {
        const matches = dashboard.rendered.targets.filter((target) => target.id === TOGGLE);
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

    const box = toggleBox();
    assert.equal(features.display.shiftPointEncouragement, false);
    dashboard.client.emit('touch', 'down', box.x + box.w / 2, box.y + box.h / 2);
    dashboard.client.emit('touch', 'up', box.x + box.w / 2, box.y + box.h / 2);
    assert.deepEqual(actions, [TOGGLE]);
    assert.equal(features.display.shiftPointEncouragement, true);
    preview('shift-point-settings-en', rasterize(dashboard.rendered));

    features.action('settings:spanish');
    refresh();
    toggleBox();
    const slots = Array.from({ length: MAX_CONTROLS }, (_, index) =>
        Object.assign(new EventEmitter(), { getId: () => index, setProperty() {} }));
    const rhmi = new EventEmitter();
    rhmi.getByName = (name) => name.startsWith('CONTROL_') && slots[Number(name.slice(8))];
    let focused;
    const controls = bindControls(rhmi, [], { canNavigate: () => true, focus: (id) => { focused = id; },
        select: (target) => dashboard.onAction(target.id) });
    function knobSlots() {
        controls.update(dashboard.rendered.targets, features.overlays.open ? 'settings:overlays' : 'settings', true);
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
    function press(id) {
        const button = knobSlots().get(id);
        assert(button, id + ' has a native iDrive focus slot');
        const before = actions.length;
        button.emit('focus', { value: true });
        button.emit('action');
        rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: button.getId() });
        assert.deepEqual(actions.slice(before), [id], 'one physical press sends exactly one action');
    }
    press(TOGGLE);
    assert.deepEqual(actions, [TOGGLE, TOGGLE]);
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
    assert.deepEqual(Array.from(mapped.keys()).slice(0, 5),
        [TOGGLE, 'settings:mhd', 'settings:spanish', 'units:toggle', 'settings:overlays'],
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
    press('overlay:back');
    assert.equal(oilMax(), '150 °C');
    press('settings:overlays');
    assert(dashboard.frame.content.overlays);
    tap('overlay:back');
    assert(knobSlots().has('units:toggle'));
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

function checkParkedPlayback(t, withMhd, spanish = false) {
    const alarm = withMhd ? 7391 : 7200;
    const features = fixture(t, withMhd ? { thresholds: { rpm: { alarm, alarmOff: !spanish } } } : undefined);
    const grid = new MetricGrid(1);
    t.after(() => grid.dispose());
    if (withMhd || spanish) {
        features.select('settings');
        if (withMhd) features.action('settings:mhd');
        if (spanish) features.action('settings:spanish');
        features.select('engine');
    }
    function update(now) {
        const parked = { since: START, at: now, stopped: true, park: true };
        const frame = features.update(readings(PARKED, 'engine'), PARKED, now, parked);
        grid.update(frame.engine, frame.pages, frame.language);
        return frame.engine;
    }
    update(START);
    const baseline = rasterize(grid);
    const layout = grid.cards;
    const targets = grid.targets.slice();
    if (withMhd) assert(targets.some((target) => target.id.startsWith('mhd:')));
    if (!spanish) preview(withMhd ? 'engine-parked-mhd' : 'engine-parked', baseline);

    features.select('settings');
    features.action(TOGGLE);
    features.select('engine');
    const hashes = [];
    for (let stage = 0; stage < 8; stage++) {
        const engine = update(START + 500 * stage);
        assert.equal(engine.shiftEncouragement.frame, stage);
        const expectedRpm = 6000 + (alarm - 6000) * stage / 7;
        assert(Math.abs(engine.shiftEncouragement.rpm - expectedRpm) < 1e-8, 'art follows the Engine speed Alarm range');
        assert.equal(engine.rpm, '0 rpm', 'simulated RPM stays out of the live Engine reading');
        assert.strictEqual(grid.cards, layout, 'playback does not rebuild the dashboard layout');
        assert.deepEqual(grid.targets, targets, 'art leaves touch and focus targets intact');
        assert.equal((grid.recording.imageAt || []).length, 1, 'the renderer records a single production artwork image');
        const at = grid.recording.imageAt[0];
        const words = grid.recording.words();
        const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
        const [x, y, w, h] = floats.slice(at + 1, at + 5);
        const box = { x, y, w, h };
        const expected = (withMhd || spanish) ? { x: 40, y: 202, w: 420, h: 420 } : { x: 40, y: 154, w: 468, h: 468 };
        assert.deepEqual(box, expected);
        for (const target of targets.filter((item) => item.id.startsWith('mhd:'))) {
            assert.ok(target.y + target.h <= box.y, target.id + ' stays above the picture');
        }
        const image = imageById.get(words[at + 6]);
        assert(image, 'image command references production artwork');
        hashes.push(createHash('sha256').update(image.data).digest('hex'));
        if (stage === 0 || stage === 7 || (withMhd && !spanish && process.env.PP_SHIFT_PREVIEW_DIR)) {
            const canvas = rasterize(grid);
            checkSurroundings(baseline, canvas, box);
            const suffix = (withMhd ? '-mhd' : '') + (spanish ? '-es' : '');
            preview('engine-frame-' + (stage + 1) + suffix, canvas);
        }
    }
    assert.equal(new Set(hashes).size, 8, 'each simulated stage draws different artwork');
    for (let stage = 7; stage >= 0; stage--) {
        const engine = update(START + 7500 - 500 * stage);
        assert.equal(engine.shiftEncouragement.frame, stage);
        const at = grid.recording.imageAt[0];
        const image = imageById.get(grid.recording.words()[at + 6]);
        assert.equal(createHash('sha256').update(image.data).digest('hex'), hashes[stage]);
    }
    update(START + 7600);
    assert(Buffer.from(rasterize(grid).d).equals(Buffer.from(baseline.d)), 'the original Engine pixels return after playback');
}

test('parked playback draws eight distinct pictures over the original English Engine grid', (t) => checkParkedPlayback(t, false));
test('parked playback shifts down below the English MHD controls', (t) => checkParkedPlayback(t, true));
test('parked playback follows the Spanish Engine card in both strip configurations', (t) => {
    checkParkedPlayback(t, false, true);
    checkParkedPlayback(t, true, true);
});
