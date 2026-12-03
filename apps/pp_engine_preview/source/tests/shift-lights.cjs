'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createShiftLights } = require('../tools/pp-data-overlays/shift-lights');

const ENABLED = { on: true, hud: true, start: 4500, flash: 6500 };

function fixture(t) {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 10000 });
    const renderers = [];
    const workers = [];
    const lights = createShiftLights(() => {}, {
        createRenderer() {
            const renderer = Object.assign(new EventEmitter(), {
                layers: {}, connect() {}, close() { this.closed = true; },
                effect(definition) {
                    const ref = definition.target;
                    this.layers[ref] = { definition, visible: definition.visible, uniforms: {} };
                    return ref;
                },
                uniform(ref, name, value) { this.layers[ref].uniforms[name] = value[0]; },
                set(ref, update) { Object.assign(this.layers[ref], update); },
            });
            renderers.push(renderer);
            return renderer;
        },
        spawn() {
            const worker = Object.assign(new EventEmitter(), {
                connected: true, send() {}, kill() { this.killed = true; },
                disconnect() { this.connected = false; this.emit('disconnect'); },
            });
            workers.push(worker);
            return worker;
        },
    });
    t.after(() => lights.close());
    function start() {
        lights.configure(ENABLED);
        const renderer = renderers.at(-1);
        assert.ok(renderer);
        renderer.emit('ready');
        return { renderer, worker: workers.at(-1) };
    }
    return { lights, renderers, workers, start };
}

test('cluster and HUD use configured RPM for eight segments and the flash threshold', (t) => {
    const run = fixture(t);
    const { renderer, worker } = run.start();
    const { guide, hud } = renderer.layers;
    for (const [layer, width, height] of [[guide, 702, 213], [hud, 353, 203]]) {
        const { x, y, w, h } = layer.definition;
        assert.ok(x >= 0 && w > 0 && x + w <= width);
        assert.ok(y >= 0 && h > 0 && y + h <= height);
    }
    for (const layer of [guide, hud]) {
        assert.equal(layer.definition.klass, 'overlay');
        assert.equal(layer.definition.time, true);
        assert.equal(layer.visible, 0);
    }
    function sample(rpm, segments, flash) {
        worker.emit('message', { rpm, at: Date.now() });
        for (const layer of [guide, hud]) {
            assert.equal(layer.visible, 1);
            assert.equal(layer.uniforms.u_seg, segments);
            assert.equal(layer.uniforms.u_flash, flash);
        }
    }
    for (let segment = 0; segment <= 8; segment++) {
        sample(4500 + segment * 249, segment, 0);
    }
    sample(6499, 8, 0);
    sample(6500, 8, 1);

    run.lights.configure({ ...ENABLED, start: 5200, flash: 6800 });
    sample(6000, 4, 0);
    sample(6800, 8, 1);
    run.lights.configure({ ...ENABLED, hud: false });
    assert.equal(guide.visible, 1);
    assert.equal(hud.visible, 0);
});

test('fresh RPM maintains hysteresis and stale or disconnected data releases the lights', (t) => {
    const { start } = fixture(t);
    const { renderer, worker } = start();
    const { guide, hud } = renderer.layers;
    const sample = (rpm) => worker.emit('message', { rpm, at: Date.now() });
    sample(3300);
    assert.equal(guide.visible, 0);
    sample(3500);
    assert.equal(guide.visible, 1);
    sample(3000);
    assert.equal(guide.visible, 1);
    sample(2800);
    for (let i = 0; i < 29; i++) {
        t.mock.timers.tick(100);
        sample(2800);
    }
    assert.equal(guide.visible, 1);
    t.mock.timers.tick(100);
    sample(2800);
    assert.equal(guide.visible, 0);
    assert.equal(hud.visible, 0);

    sample(6500);
    t.mock.timers.tick(500);
    assert.equal(guide.visible, 0, 'stale high RPM cannot keep the shift cue active');
    sample(6500);
    assert.equal(guide.visible, 1);
    worker.emit('message', { rpm: null });
    assert.equal(guide.visible, 0);
    for (const at of [Date.now() - 500, Date.now() + 1, undefined]) {
        worker.emit('message', { rpm: 6500, at });
        assert.equal(guide.visible, 0, 'buffered or undated input must not light the guides');
    }
    sample(6500);
    renderer.emit('disconnected');
    worker.emit('message', { rpm: 7000, at: Date.now() });
    assert.equal(guide.visible, 0);
    assert.equal(hud.visible, 0);
});

test('off and native ownership stop custom rendering and ignore retired worker samples', (t) => {
    const run = fixture(t);
    run.lights.configure({ ...ENABLED, on: false });
    assert.equal(run.workers.length, 0);
    const { renderer, worker } = run.start();
    worker.emit('message', { rpm: 6500, at: Date.now() });
    assert.equal(renderer.layers.guide.visible, 1);
    run.lights.configure({ ...ENABLED, on: false });
    assert.ok(renderer.closed);
    assert.ok(worker.killed || !worker.connected);
    worker.emit('message', { rpm: 7000, at: Date.now() });
    assert.equal(run.workers.length, 1);
    worker.emit('close');
    const next = run.start();
    next.worker.emit('message', { rpm: 6400, at: Date.now() });
    assert.equal(next.renderer.layers.guide.visible, 1);
    next.worker.emit('message', { factory: true });
    assert.equal(run.lights.view().own, true);
    assert.ok(next.worker.killed || !next.worker.connected);
    assert.ok(next.renderer.closed || !next.renderer.layers.guide.visible);
});
