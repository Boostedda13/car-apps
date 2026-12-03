'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const Overlays = require('../package/data/overlays');
const { PAGES } = require('../package/data/catalog');
const { Canvas } = require('../package/renderer/kit/canvas');
const { ContentGrid } = require('../package/renderer/pages');
const { bindControls, MAX_CONTROLS } = require('../package/renderer/tab-controls');
const { play } = require('../package/renderer/kit/record');

const socket = new EventEmitter();
const requests = [];
socket.setEncoding = () => {};
socket.write = (line) => requests.push(JSON.parse(line));
socket.destroy = () => { socket.destroyed = true; };
const overlays = new Overlays(() => socket);
const grid = new ContentGrid(1);
const deliver = (message) => socket.emit('data', JSON.stringify(message) + '\n');

function state(count) {
    return {
        count, render: 'ready', navigation: 'ready',
        slots: ['PP DATA', 'Navigation', 'Phone', 'All apps'].map((title) =>
            ({ title, iconName: title === 'PP DATA' ? 'Media' : '' })),
        climate: {
            'driver.heat': { level: 2, max: 3 },
            'passenger.heat': { level: 0, max: 3 },
            'driver.wheel': { level: 1, max: 1 },
        },
        mMode: {
            settings: { enabled: false, m1: 'sport', m2: 'sport', off: 'road', bootSport: false },
            capability: 'split', active: 1, mode: 'sport', status: 'ready',
        },
    };
}

function render(language = 'en', name) {
    grid.update({ page: 'settings', pages: PAGES, language, content: { overlays: overlays.view() } });
    const targets = grid.targets;
    assert(targets.length - PAGES.length <= MAX_CONTROLS, 'the current picker exceeds the native knob focus slots');
    const seen = new Set();
    targets.forEach((box, i) => {
        assert(box.x >= 0 && box.y >= 76 && box.x + box.w <= 2880 && box.y + box.h <= 840, box.id + ' outside app area');
        assert(!seen.has(box.id), 'duplicate target ' + box.id);
        seen.add(box.id);
        assert(!box.id.startsWith('overlay:group:'), 'obsolete settings tab ' + box.id);
        targets.slice(0, i).forEach((other) => assert(
            box.x >= other.x + other.w || other.x >= box.x + box.w ||
            box.y >= other.y + other.h || other.y >= box.y + box.h, box.id + ' overlaps ' + other.id));
    });
    if (name && process.env.PP_OVERLAY_PREVIEW_DIR) {
        const canvas = play(grid.recording.words(), new Canvas(2880, 960));
        fs.writeFileSync(path.join(process.env.PP_OVERLAY_PREVIEW_DIR, name + '.png'), canvas.png());
    }
    return seen;
}

function tap(id) {
    assert(render().has('overlay:' + id), 'missing touch target ' + id);
    overlays.action('overlay:' + id);
}

function selectByKnob(id) {
    assert(render().has('overlay:' + id), 'missing knob target ' + id);
    const items = grid.targets.filter(({ id }) => !id.startsWith('page:')).sort((a, b) => a.y - b.y || a.x - b.x);
    const buttons = items.map((_, index) => Object.assign(new EventEmitter(), { getId: () => index, setProperty() {} }));
    const rhmi = new EventEmitter();
    rhmi.getByName = (name) => name.startsWith('CONTROL_') ? buttons[Number(name.slice(8))] : undefined;
    const focused = [];
    const controls = bindControls(rhmi, [], {
        canNavigate: () => true, focus: (key) => focused.push(key), select: ({ id }) => overlays.action(id),
    });
    controls.update(grid.targets, 'settings:overlays', false);
    const button = buttons[items.findIndex((item) => item.id === 'overlay:' + id)];
    const before = requests.length;
    button.emit('focus', { value: true });
    assert.strictEqual(focused[focused.length - 1], 'overlay:' + id);
    assert.strictEqual(requests.length, before);
    button.emit('action');
    rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: button.getId() });
    assert.strictEqual(requests.length, before + 1);
}

function checkOverview(language, expected, removed) {
    const canvasText = grid.recording.text;
    const labels = [];
    grid.recording.text = function (label, ...args) {
        labels.push(label);
        return canvasText.call(this, label, ...args);
    };
    try {
        render(language, 'settings-' + language);
        for (const label of expected) assert(labels.includes(label), 'missing active section or control: ' + label);
        for (const label of removed) assert(!labels.includes(label), 'obsolete overlay card: ' + label);
    } finally {
        grid.recording.text = canvasText;
    }
}

try {
    overlays.enter();
    render();
    deliver({ state: state(0) });
    assert(!render().has('overlay:slot:0'));
    tap('count:4');
    assert.deepStrictEqual(requests.pop(), { op: 'count', count: 4 });
    deliver({ update: true, state: state(4) });
    assert.strictEqual(overlays.view().busy, true);
    assert(!render().has('overlay:slot:0'));
    deliver({ state: state(4) });
    assert.strictEqual(overlays.view().busy, false);
    assert.deepStrictEqual(overlays.view().climateRows.map(({ status }) => status), ['2 / 3', 'Off', '1 / 1']);
    checkOverview('en', ['Shortcuts', 'Climate', 'Driver seat heat', 'Passenger seat heat', 'Steering wheel heat', 'M Mode',
        'Link to M1 / M2', 'Start in SPORT', 'M1 on', 'M2 on', 'M1 / M2 off', 'M1 active · SPORT',
        'SPORT can change driver assistance. Select TRACK in BMW M Mode.'], ['Shift lights']);
    checkOverview('es', ['Accesos directos', 'Climatización', 'Calor del asiento del conductor', 'Calor del asiento del pasajero',
        'Calefacción del volante', 'Modo M', 'Vincular a M1 / M2', 'Iniciar en SPORT', 'M1 activado', 'M2 activado',
        'M1 / M2 desactivados', 'M1 activo · SPORT', 'SPORT puede cambiar la asistencia al conductor. Selecciona TRACK en el Modo M de BMW.'],
        ['Luces de cambio', 'M Mode', 'Shift lights']);

    tap('m-mode:m1:track');
    assert.deepStrictEqual(requests.pop(), { op: 'm-mode', key: 'm1', value: 'track' });
    assert.strictEqual(overlays.view().mMode.settings.m1, 'sport');
    const modeChanged = state(4);
    modeChanged.mMode.settings.m1 = 'track';
    modeChanged.mMode.status = 'use-factory-track';
    deliver({ update: true, state: modeChanged });
    assert.strictEqual(overlays.view().busy, true);
    assert(!render().has('overlay:m-mode:m1:road'));
    deliver({ state: modeChanged });
    assert.strictEqual(overlays.view().busy, false);
    assert.strictEqual(overlays.view().mMode.settings.m1, 'track');
    checkOverview('es', ['M1 activo · SPORT · Selecciona TRACK en Modo M de BMW'], []);

    selectByKnob('m-mode:bootSport:toggle');
    assert.deepStrictEqual(requests.pop(), { op: 'm-mode', key: 'bootSport', value: true });
    modeChanged.mMode.settings.bootSport = true;
    deliver({ state: modeChanged });
    tap('m-mode:enabled:toggle');
    assert.deepStrictEqual(requests.pop(), { op: 'm-mode', key: 'enabled', value: true });
    modeChanged.mMode.settings.enabled = true;
    deliver({ state: modeChanged });
    tap('m-mode:off:sport');
    assert.deepStrictEqual(requests.pop(), { op: 'm-mode', key: 'off', value: 'sport' });
    modeChanged.mMode.settings.off = 'sport';
    deliver({ state: modeChanged });

    modeChanged.mMode.capability = 'shared';
    deliver({ state: modeChanged });
    checkOverview('en', ['M1 / M2 on'], ['M1 on', 'M2 on']);
    assert(!render().has('overlay:m-mode:m2:road'));
    overlays.action('overlay:m-mode:m2:road');
    overlays.action('overlay:m-mode:m1:invalid');
    assert.strictEqual(requests.length, 0);

    for (const capability of ['checking', 'unavailable']) {
        modeChanged.mMode.capability = capability;
        modeChanged.mMode.active = modeChanged.mMode.mode = null;
        modeChanged.mMode.status = capability;
        deliver({ state: modeChanged });
        const label = capability === 'checking' ? 'Checking vehicle support' : 'M Mode unavailable';
        checkOverview('en', [label, 'Link to M1 / M2', 'Start in SPORT', 'TRACK'], []);
        assert(render().has('overlay:m-mode:enabled:toggle'));
        assert(render().has('overlay:m-mode:m2:road'));
        const previous = modeChanged.mMode.settings.m1;
        const next = previous === 'track' ? 'road' : 'track';
        tap('m-mode:m1:' + next);
        assert.deepStrictEqual(requests.pop(), { op: 'm-mode', key: 'm1', value: next });
        assert.strictEqual(overlays.view().mMode.settings.m1, previous);
        modeChanged.mMode.settings.m1 = next;
        deliver({ state: modeChanged });
        assert.strictEqual(overlays.view().mMode.settings.m1, next);
    }
    const oldTool = state(4);
    delete oldTool.mMode;
    deliver({ state: oldTool });
    assert.strictEqual(overlays.view().mMode.capability, 'unavailable');
    assert(!render().has('overlay:m-mode:enabled:toggle'));
    overlays.action('overlay:m-mode:enabled:toggle');
    assert.strictEqual(requests.length, 0);
    deliver({ state: state(4) });

    tap('slot:0');
    assert.deepStrictEqual(requests.pop(), { op: 'targets' });
    assert(![...render()].some((id) => id.startsWith('overlay:m-mode:')));
    const bmw = ['Media', 'Navigation', 'Phone', 'All apps', 'Home', 'Climate'].map((title, i) =>
        ({ title, state: 20 + i, applet: 4 }));
    const apps = ['PP DATA', 'Reverse Camera', 'Diagnostics', 'Torque Display', 'Spotify', 'Weather', 'Trip Monitor'].map((title, i) =>
        ({ title, id: 'app_' + i, state: 42, offset: 0 }));
    deliver({ targets: { bmw, apps } });
    render('en', 'picker-en');
    render('es', 'picker-es');
    assert.deepStrictEqual(overlays.view().climateRows.map(({ status }) => status), ['2 / 3', 'Off', '1 / 1']);
    tap('page:next');
    assert.strictEqual(overlays.view().items.length, 1);
    tap('page:previous');
    tap('default-icon');
    assert.deepStrictEqual(requests.pop(), { op: 'icon', i: 0, icon: null });
    const changed = state(4);
    changed.slots[0].iconName = '';
    deliver({ state: changed });
    assert(!render().has('overlay:default-icon'));
    tap('pick-icon');
    assert.deepStrictEqual(requests.pop(), { op: 'icons', q: '', page: 0 });
    const icons = Array.from({ length: 24 }, (_, i) => ({ id: 'icon_' + i, name: 'Icon ' + i, mark: 'M' }));
    deliver({ icons: { items: icons, pages: 2, page: 0 } });
    render('es');
    assert(render().has('overlay:select:23'));
    tap('search');
    render('es');
    tap('key:P');
    tap('key:done');
    assert.deepStrictEqual(requests.pop(), { op: 'icons', q: 'P', page: 0 });
    deliver({ icons: { items: icons.slice(0, 2), pages: 1, page: 0 } });
    tap('select:0');
    assert.deepStrictEqual(requests.pop(), { op: 'icon', i: 0, icon: 'icon_0' });
    deliver({ state: state(4) });
    tap('clear-slot');
    assert.deepStrictEqual(requests.pop(), { op: 'slot', i: 0, target: null });
    changed.slots[0].empty = true;
    deliver({ state: changed });
    assert(!render().has('overlay:clear-slot'));
    tap('select:6');
    assert.deepStrictEqual(requests.pop(), { op: 'slot', i: 0, target: { app: 'app_0', state: 42, offset: 0 } });
    deliver({ state: state(4) });
    tap('reset-ask');
    tap('all-slots');
    assert.strictEqual(overlays.view().panel, 'settings');
    tap('reset-ask');
    tap('reset');
    assert.deepStrictEqual(requests.pop(), { op: 'reset' });
    deliver({ state: state(4) });
    tap('count:2');
    deliver({ error: 'Could not save Overlays settings' });
    assert.strictEqual(overlays.view().shortcutCount, 4);
    assert.strictEqual(overlays.view().notice, 'Could not save Overlays settings');
    render();
    tap('back');
    assert(socket.destroyed);
    assert(!overlays.open);
} finally {
    overlays.leave();
}

console.log('Overlay overview and inline pickers passed in English and Spanish.');
