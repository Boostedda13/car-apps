'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { PAGES } = require('../package/data/catalog');
const { Features } = require('../package/data/features');
const { EngineDashboard } = require('../package/renderer/dashboard');
const { bindControls, MAX_CONTROLS } = require('../package/renderer/tab-controls');
const { ContentGrid, SCREEN, drawTabs, drawEngineStrip, drawControllerFocus } = require('../package/renderer/pages');
const { Recorder } = require('../package/renderer/kit/record');
const { Dial } = require('../package/renderer/dial');
const { COLOR } = require('../package/renderer/theme');

test('every graphical tab has a matching native RHMI focusable button', () => {
    const id8 = path.join(__dirname, '../package/rhmiData/uiDescriptions/ID8');
    const xml = readFileSync(path.join(id8, 'application.xml'), 'utf8');
    const { components } = require(path.join(id8, 'uiDescription.json')).containers[1];
    const controls = Object.entries(components).filter(([, control]) => control.name.startsWith('TAB_'));
    assert.deepEqual(controls.map(([, control]) => control.name), PAGES.map(([key]) => 'TAB_' + key.toUpperCase()));
    for (const [id, button] of controls) {
        assert.equal(button.type, 'button');
        assert.equal(button.properties.Focusable.value, 3);
        assert.match(xml, new RegExp(`<component id="${id}" type="button" widget="LT_Button_MediaEntry_1Row">\\s*<property id="2" value="1"/>\\s*<property id="3" value="3"/>`));
    }
    const proxies = Object.entries(components).filter(([, control]) => control.name.startsWith('CONTROL_'));
    assert.equal(proxies.length, MAX_CONTROLS);
    for (const [id, proxy] of proxies) {
        assert.equal(proxy.properties.Visible.value, 0);
        assert.equal(proxy.properties.Focusable.value, 3);
        assert.match(xml, new RegExp(`<component id="${id}" type="button" widget="LT_Button_MediaEntry_1Row">`));
    }
    const editor = require(path.join(id8, 'uiDescription.json')).containers[1000];
    assert.equal(editor.name, 'DIAL_EDITOR');
    assert.equal(editor.components[1002].name, 'DIAL_SAVE');
});

test('knob focus moves without switching pages, and one press dispatches one tab action', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const rhmi = new EventEmitter();
    const buttons = PAGES.map((_, i) => Object.assign(new EventEmitter(), { getId: () => 20 + i }));
    const names = PAGES.map(([key]) => 'TAB_' + key.toUpperCase());
    rhmi.getByName = (name) => buttons[names.indexOf(name)];
    const presses = [];
    const dashboard = new EngineDashboard('fixture');
    let active = true;
    bindControls(rhmi, PAGES, { canNavigate: () => active, focus: (id) => dashboard.focusControl(id),
        select: ({ id }) => presses.push(id) });
    buttons[0].emit('focus', { value: true });
    rhmi.emit('userEvent', { eventType: 'FOCUS', sourceId: 21, parameterMap: { 0: '1' } });
    buttons[0].emit('focus', { value: false });
    assert.equal(dashboard.controlFocus, 'page:fuel');
    assert.deepEqual(presses, []);
    buttons[1].emit('action', { row: 0 });
    rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: 21 });
    assert.deepEqual(presses, ['page:fuel']);
    t.mock.timers.tick(4999);
    assert.equal(dashboard.controlFocus, 'page:fuel');
    t.mock.timers.tick(1);
    assert.equal(dashboard.controlFocus, null);
    buttons[2].emit('focus', { value: true });
    assert.equal(dashboard.controlFocus, 'page:transmission');

    const borders = [];
    const canvas = { strokeRoundRect: (...args) => borders.push(args), text() {} };
    const targets = drawTabs(canvas, PAGES, 'engine');
    drawControllerFocus(canvas, targets, 'page:fuel');
    const focused = borders.filter((args) => args[6] === COLOR.tabFocus);
    assert.deepEqual(focused.map(([x]) => x), [targets[1].x + 4]);
    assert.equal(borders[0][6], COLOR.text);

    active = false;
    dashboard.pauseInput();
    buttons[2].emit('focus', { value: true });
    rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: 22 });
    assert.equal(dashboard.controlFocus, null);
    assert.deepEqual(presses, ['page:fuel']);
});

test('native knob buttons follow the current enabled controls and refuse a stale action after a page change', async () => {
    const rhmi = new EventEmitter();
    const buttons = [0, 1, 2].map((index) => Object.assign(new EventEmitter(), {
        getId: () => index + 100, setProperty(prop, value) { assert.equal(prop, 'Visible'); this.visible = value; },
    }));
    rhmi.getByName = (name) => name.startsWith('CONTROL_') && buttons[Number(name.slice(8))];
    const actions = [];
    const focused = [];
    const controls = bindControls(rhmi, [], { canNavigate: () => true, focus: (id) => focused.push(id), select: (item) => actions.push(item.id) });
    const features = new Features(() => {}, '/nonexistent');
    const grid = new ContentGrid(1);
    grid.update({ page: 'settings', pages: PAGES, content: { settings: features.display.view() } });
    const fields = grid.targets.filter(({ id }) => id === 'edit:rpm' || id === 'rpm:+' || id === 'rpm:-');
    assert.equal(fields.length, 3);
    controls.update(fields, 'settings', true);
    await Promise.resolve();
    assert.equal(buttons[0].visible, 1);
    assert.equal(buttons[1].visible, undefined);
    buttons[0].emit('focus', { value: true });
    buttons[0].emit('action');
    assert.deepEqual(actions, ['edit:rpm']);

    controls.update([{ id: 'fault:clear', x: 0, y: 0 }], 'fault-confirmation', false);
    buttons[0].emit('action');
    assert.deepEqual(actions, ['edit:rpm']);
    assert.equal(focused[focused.length - 1], 'fault:clear');
    buttons[0].emit('action');
    assert.deepEqual(actions, ['edit:rpm', 'fault:clear']);

    controls.update(fields, 'settings', false);
    await Promise.resolve();
    assert.equal(buttons[1].visible, 1, 'native +/- remain available without the detent subscription');
    buttons[1].emit('focus', { value: true });
    buttons[1].emit('action');
    assert.equal(actions[actions.length - 1], 'rpm:+');
});

test('dial uses signed detents, ignores unavailable readings and suspends outside edit mode', async () => {
    const moves = [];
    let notify;
    const dial = new Dial(async () => ({ statusRotaryEncoderState: {
        subscribe: async (listener) => { notify = listener; }, getValue: async () => ({ frontRotaryEncoderOperation: 65534 }),
    } }), (value) => moves.push(value));
    await dial.start();
    dial.active = true;
    for (const value of [65535, 0, 65534, 400, 402]) notify({ frontRotaryEncoderOperation: value });
    assert.deepEqual(moves, [2, -2, 2]);
    dial.active = false;
    notify({ frontRotaryEncoderOperation: 407 });
    assert.deepEqual(moves, [2, -2, 2]);
});

test('knob focus reaches all enabled MHD choices and each press uses the normal action path', async () => {
    let coolingReady = true;
    const features = new Features(() => {}, '/nonexistent', undefined, (coolingOn) => !coolingOn || coolingReady);
    features.display.mhdStrip = true;
    const writes = [];
    features.diagnostics.adjustMhd = async (selector, value, beforeSend) => {
        beforeSend();
        writes.push([selector, value]);
    };
    const rhmi = new EventEmitter();
    const slots = Array.from({ length: 9 }, (_, i) => Object.assign(new EventEmitter(), {
        getId: () => 100 + i, setProperty() {},
    }));
    rhmi.getByName = (name) => name.startsWith('CONTROL_') && slots[Number(name.slice(8))];
    const highlights = [];
    const nav = bindControls(rhmi, [], { canNavigate: () => true,
        focus: (id) => highlights.push(id), select: ({ id }) => features.action(id) });
    const record = new Recorder(SCREEN.w, SCREEN.h);
    const targets = [];
    drawEngineStrip(record, features.mhd.view(), targets);
    const choices = [[1, 0], [1, 1], [1, 2], [1, 3], [2, 0], [2, 1], [2, 2], [3, 0], [3, 1]];
    assert.deepEqual(targets.map(({ id }) => id), choices.map(([group, value]) => `mhd:${group}:${value}`));
    nav.update(targets, 'engine', true);
    for (let i = 0; i < slots.length; i++) {
        slots[i].emit('focus', { value: true });
        assert.equal(highlights[highlights.length - 1], targets[i].id);
        slots[i].emit('action');
        await Promise.resolve();
    }
    assert.deepEqual(writes, choices);

    coolingReady = false;
    const restricted = [];
    drawEngineStrip(record.reset(), features.mhd.view(), restricted);
    nav.update(restricted, 'engine', true);
    slots[8].emit('focus', { value: true });
    slots[8].emit('action');
    assert.equal(writes.length, choices.length);
});

test('turning the dial edits a draft and saves only on confirmation', () => {
    const features = new Features(() => {}, '/nonexistent');
    features.select('settings');
    let saved = 0;
    features.saveSettings = () => saved++;
    assert.ok(features.startDialEdit('rpm'));
    assert.ok(features.rotateDial(2));
    assert.equal(features.dialEdit.display.scales.rpm, 8002);
    assert.equal(features.display.scales.rpm, 8000);
    features.finishDialEdit(false);
    assert.equal(saved, 0);
    assert.ok(features.startDialEdit('rpm'));
    assert.ok(features.rotateDial(-3));
    features.finishDialEdit(true);
    assert.equal(features.display.scales.rpm, 7997);
    assert.equal(saved, 1);
});

test('Engine shows the gear number first and keeps standalone selector positions', () => {
    const features = new Features(() => {}, '/nonexistent');
    for (const [input, expected] of [['D8', '8D'], ['M4', '4M'], ['D10', '10D'], ['P', 'P'], ['N', 'N'], ['R', 'R'], ['P/N', 'P/N']]) {
        features.engineGear = () => input;
        assert.equal(features.enginePage({}, {}, 0, { speed: 0 }, {}).gear, expected);
    }
});
