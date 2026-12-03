'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { PAGES } = require('../package/data/catalog');
const { Features } = require('../package/data/features');
const { EngineDashboard } = require('../package/renderer/dashboard');
const { bindTabControls } = require('../package/renderer/tab-controls');
const { drawTabs } = require('../package/renderer/pages');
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
});

test('knob focus moves without switching pages, and one press dispatches one tab action', () => {
    const rhmi = new EventEmitter();
    const buttons = PAGES.map((_, i) => Object.assign(new EventEmitter(), { getId: () => 20 + i }));
    const names = PAGES.map(([key]) => 'TAB_' + key.toUpperCase());
    rhmi.getByName = (name) => buttons[names.indexOf(name)];
    const presses = [];
    const dashboard = new EngineDashboard('fixture');
    let active = true;
    bindTabControls(rhmi, PAGES, () => active, (key, focused) => {
        if (focused || dashboard.tabFocus === key) dashboard.focusTab(focused ? key : null);
    }, (key) => presses.push(key));
    buttons[0].emit('focus', { value: true });
    rhmi.emit('userEvent', { eventType: 'FOCUS', sourceId: 21, parameterMap: { 0: '1' } });
    buttons[0].emit('focus', { value: false });
    assert.equal(dashboard.tabFocus, 'fuel');
    assert.deepEqual(presses, []);
    buttons[1].emit('action', { row: 0 });
    rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: 21 });
    assert.deepEqual(presses, ['fuel']);

    const borders = [];
    const targets = drawTabs({ strokeRoundRect: (...args) => borders.push(args), text() {} }, PAGES, 'engine', undefined, 'fuel');
    const focused = borders.filter((args) => args[6] === COLOR.tabFocus);
    assert.deepEqual(focused.map(([x]) => x), [targets[1].x + 4]);
    assert.equal(borders[0][6], COLOR.text);

    active = false;
    dashboard.pauseInput();
    buttons[2].emit('focus', { value: true });
    rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: 22 });
    assert.equal(dashboard.tabFocus, null);
    assert.deepEqual(presses, ['fuel']);
});

test('Engine shows the gear number first and keeps standalone selector positions', () => {
    const features = new Features(() => {}, '/nonexistent');
    for (const [input, expected] of [['D8', '8D'], ['M4', '4M'], ['D10', '10D'], ['P', 'P'], ['N', 'N'], ['R', 'R'], ['P/N', 'P/N']]) {
        features.engineGear = () => input;
        assert.equal(features.enginePage({}, {}, 0, { speed: 0 }, {}).gear, expected);
    }
});
