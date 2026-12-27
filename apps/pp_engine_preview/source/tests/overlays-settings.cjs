'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const Overlays = require('../package/data/overlays');
const { PAGES } = require('../package/data/catalog');
const { translator } = require('../package/data/language');
const { Canvas } = require('../package/renderer/kit/canvas');
const { ContentGrid } = require('../package/renderer/pages');
const { bindControls, MAX_CONTROLS } = require('../package/renderer/tab-controls');
const { play, dropImage } = require('../package/renderer/kit/record');
const { OVERLAY_COLORS } = require('../package/renderer/theme');
const { PP_DATA_ICON, loadIcon } = require('../tools/pp-data-overlays/app-icons');
const { SCREENS } = require('../tools/pp-data-overlays/config');
const { encodePreview } = require('../tools/pp-data-overlays/service');

const socket = new EventEmitter();
const requests = [];
socket.setEncoding = () => {};
let ppPreview;
socket.write = (line) => {
    const request = JSON.parse(line);
    if (request.op === 'previews') {
        for (const id of request.ids) {
            deliver({ preview: { seq: request.seq, id, image: id === 'pp_engine_preview' ? ppPreview : null } });
        }
    } else requests.push(request);
};
socket.destroy = () => { socket.destroyed = true; };
const overlays = new Overlays(() => socket);
const grid = new ContentGrid(1);
const deliver = (message) => socket.emit('data', JSON.stringify(message) + '\n');

function state(count) {
    return {
        count, render: 'ready', navigation: 'ready', iconPreviews: true,
        slots: [{ title: 'PP DATA', previewId: 'pp_engine_preview' }, { title: 'Navigation', symbol: 'navigation' },
            { title: 'Phone', symbol: 'phone' }, { title: 'All apps', symbol: 'apps' }],
        climate: {
            'driver.heat': { level: 2, max: 3 },
            'passenger.heat': { level: 0, max: 3 },
            'driver.wheel': { level: 1, max: 1 },
        },
        shift: { settings: { on: false, hud: true, start: 4500, flash: 6500 }, renderer: 'off', layer: 'hidden', own: false },
        mMode: {
            settings: { enabled: false, m1: 'sport', m2: 'sport', off: 'road', bootSport: false },
            capability: 'split', active: 1, mode: 'sport', status: 'ready',
        },
    };
}

function render(language = 'en', name) {
    const view = overlays.view();
    const editing = view.shift && view.shift.editing ? 'edit:overlay:shift:' + view.shift.editing : null;
    grid.update({ page: 'settings', pages: PAGES, language, editing, controlFocus: editing, content: { overlays: view } });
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

function nativeButtons(dialAvailable) {
    const buttons = Array.from({ length: MAX_CONTROLS }, (_, index) =>
        Object.assign(new EventEmitter(), { getId: () => index, setProperty() {} }));
    const rhmi = new EventEmitter();
    rhmi.getByName = (name) => name.startsWith('CONTROL_') ? buttons[Number(name.slice(8))] : undefined;
    let focused;
    const controls = bindControls(rhmi, [], {
        canNavigate: () => true, focus: (key) => { focused = key; }, select: ({ id }) => overlays.action(id),
    });
    controls.update(grid.targets, 'settings:overlays', dialAvailable);
    const byId = new Map();
    for (const button of buttons) {
        focused = null;
        button.emit('focus', { value: true });
        if (focused) {
            assert(!byId.has(focused), 'duplicate native focus slot: ' + focused);
            byId.set(focused, button);
        }
    }
    return { byId, rhmi };
}

function checkKnobGroups() {
    for (const dialAvailable of [false, true]) {
        const { byId } = nativeButtons(dialAvailable);
        const ids = [...byId.keys()];
        const expected = grid.targets.filter((box) => !box.id.startsWith('page:') &&
            (dialAvailable ? !box.adjustment : !box.knobOnly)).map(({ id }) => id);
        assert.deepStrictEqual(new Set(ids), new Set(expected), 'every enabled target has one native focus slot');
        const groups = ids.map((id) => id.includes(':shift:') ? 2 : id.startsWith('overlay:m-mode:') ? 1 : 0);
        assert.deepStrictEqual([...new Set(groups)], [0, 1, 2]);
        assert.deepStrictEqual(groups, [...groups].sort(), 'rotation finishes each card before entering the next');
    }
}

function selectByKnob(id) {
    assert(render().has('overlay:' + id), 'missing knob target ' + id);
    const before = requests.length;
    const { byId, rhmi } = nativeButtons(false);
    const button = byId.get('overlay:' + id);
    assert(button, 'no native button for ' + id);
    button.emit('focus', { value: true });
    assert.strictEqual(requests.length, before);
    button.emit('action');
    rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: button.getId() });
    assert.strictEqual(requests.length, before + 1);
}

function measureLayout(language, preview) {
    const recording = grid.recording;
    const canvasText = recording.text;
    const outline = recording.strokeRoundRect;
    const labels = [];
    const cards = [];
    recording.text = function (label, x, y, size, color, options = {}) {
        const before = this.n;
        const width = canvasText.call(this, label, x, y, size, color, options);
        const left = options.align === 'right' ? x - width : options.align === 'center' ? x - width / 2 : x;
        let top = y, bottom = y;
        // The production text command stores one x/y/width/height/UV quad per visible glyph.
        for (let i = before + 4; i < this.n; i += 8) {
            top = Math.min(top, this.f[i + 1]);
            bottom = Math.max(bottom, this.f[i + 1] + this.f[i + 3]);
        }
        labels.push({ label, left, right: left + width, y, top, bottom });
        return width;
    };
    recording.strokeRoundRect = function (x, y, w, h, radius, line, color) {
        if (h > 100 && Object.values(OVERLAY_COLORS.sections).includes(color)) cards.push({ x, y, w, h, color });
        return outline.call(this, x, y, w, h, radius, line, color);
    };
    try {
        grid.last = '';
        render(language, preview);
        return { labels, cards: cards.sort((a, b) => a.x - b.x) };
    } finally {
        recording.text = canvasText;
        recording.strokeRoundRect = outline;
    }
}

function checkOverview(language, expected, removed, preview) {
    const { labels, cards } = measureLayout(language, preview);
    const text = labels.map(({ label }) => label);
    const sentences = text.join(' ');
    for (const label of expected) assert(sentences.includes(label), 'missing section text: ' + label);
    for (const label of removed) assert(!text.includes(label), 'obsolete overlay card: ' + label);
    const accent = OVERLAY_COLORS.sections;
    assert.deepStrictEqual(cards.map(({ color }) => color), [accent.Shortcuts, accent.mMode, accent.shiftLights],
        'overview columns read left to right');
    for (const [index, card] of cards.entries()) {
        assert.strictEqual(card.y, cards[0].y, 'column headers must align');
        assert.strictEqual(card.h, cards[0].h, 'column bottoms must align in every state');
        assert(Math.abs(card.w - cards[0].w) <= 1, 'the three columns must have equal widths');
        if (index) assert(card.x > cards[index - 1].x + cards[index - 1].w, 'columns need a visible gutter');
    }
    const insideCard = (left, right, y, bottom, card) => left >= card.x && right <= card.x + card.w &&
        y >= card.y && bottom <= card.y + card.h;
    for (const label of labels.filter(({ y }) => y >= cards[0].y && y < cards[0].y + cards[0].h)) {
        assert(cards.some((card) => insideCard(label.left, label.right, label.top, label.bottom, card)),
            'text crosses an overview card edge: ' + label.label);
    }
    const modeText = labels.filter((label) => insideCard(label.left, label.right, label.top, label.bottom, cards[1]));
    for (const [i, label] of modeText.entries()) {
        for (const other of modeText.slice(i + 1)) {
            assert(label.right <= other.left || other.right <= label.left || label.bottom <= other.top || other.bottom <= label.top,
                `overlapping M Mode labels in ${language}: "${label.label}" and "${other.label}"`);
        }
    }
    for (const target of grid.targets.filter(({ y }) => y >= cards[0].y && y < cards[0].y + cards[0].h)) {
        const index = target.id.includes(':shift:') ? 2 : target.id.startsWith('overlay:m-mode:') ? 1 : 0;
        assert(insideCard(target.x, target.x + target.w, target.y, target.y + target.h, cards[index]),
            'control outside its own overview card: ' + target.id);
    }
    const t = translator(language);
    const pairs = [
        ['Shortcut count', 'overlay:count:0'], ['Link to M1 / M2', 'overlay:m-mode:enabled:toggle'],
        ['Start in SPORT', 'overlay:m-mode:bootSport:toggle'], ['M1 on', 'overlay:m-mode:m1:road'],
        ['M1 / M2 on', 'overlay:m-mode:m1:road'], ['M2 on', 'overlay:m-mode:m2:road'],
        ['M1 / M2 off', 'overlay:m-mode:off:road'], ['Shift lights', 'overlay:shift:on:toggle'],
        ['Lights start at', 'edit:overlay:shift:start'],
        ['All flash at', 'edit:overlay:shift:flash'], ['Head-up display', 'overlay:shift:hud:toggle'],
    ];
    for (const [source, id] of pairs) {
        const target = grid.targets.find((item) => item.id === id);
        if (!target) continue;
        const label = labels.find((item) => item.label === t(source) && item.y >= target.y && item.y <= target.y + target.h);
        if (!label && (source === 'M1 on' || source === 'M1 / M2 on')) continue;
        assert(label, 'control and label need to share a row: ' + source);
        const gap = target.x - label.right;
        assert(gap >= 0 && gap <= 80, `${source} in ${language}: gap to ${id} was ${gap.toFixed(1)} px`);
    }
    const columns = ['road', 'sport', 'track'].map((mode) => ['m1', 'm2', 'off'].map((key) => `overlay:m-mode:${key}:${mode}`));
    columns.push(['overlay:m-mode:enabled:toggle', 'overlay:m-mode:bootSport:toggle']);
    columns.push(['edit:overlay:shift:start', 'edit:overlay:shift:flash']);
    for (const sign of ['-', '+']) columns.push(['start', 'flash'].map((key) => `overlay:shift:${key}:${sign}`));
    for (const ids of columns) {
        const controls = grid.targets.filter((box) => ids.includes(box.id));
        for (const box of controls.slice(1)) {
            assert.strictEqual(box.x, controls[0].x, 'controls in the same column must align: ' + box.id);
            assert.strictEqual(box.w, controls[0].w, 'controls in the same column must share a width: ' + box.id);
        }
    }
}

function checkPicker(language, name) {
    const { cards } = measureLayout(language, name);
    assert(cards.every(({ color }) => color === OVERLAY_COLORS.sections.Shortcuts),
        'shortcut editing has exclusive use of the overview area');
    const slots = grid.targets.filter(({ id }) => id.startsWith('overlay:slot:'));
    const choices = grid.targets.filter(({ id }) => id.startsWith('overlay:select:'));
    assert.strictEqual(slots.length, 4, 'all slot assignments remain accessible beside the picker');
    assert(choices.length > 0);
    const endOfSlots = Math.max(...slots.map(({ x, w }) => x + w));
    assert(choices.every(({ x }) => x > endOfSlots), 'destination choices occupy the adjacent editing area');
}

test('Overlays overview, native focus and shortcut pickers in English and Spanish', async (t) => {
    t.after(() => overlays.leave());
    const picture = await loadIcon(PP_DATA_ICON);
    assert(picture, 'missing bundled PP artwork');
    ppPreview = encodePreview(picture);
    dropImage(picture);
    overlays.enter();
    render();
    deliver({ state: state(0) });
    assert(!render().has('overlay:slot:0'));
    checkOverview('en', ['Choose a shortcut count to show slots.'], []);
    tap('count:4');
    assert.deepStrictEqual(requests.pop(), { op: 'count', count: 4 });
    deliver({ update: true, state: state(4) });
    assert.strictEqual(overlays.view().busy, true);
    assert(!render().has('overlay:slot:0'));
    deliver({ state: state(4) });
    assert.strictEqual(overlays.view().busy, false);
    const hideAction = 'hide-iterio-seat-buttons';
    const stateWithHeat = state(4);
    const requestCount = requests.length;
    deliver({ update: true, state: stateWithHeat });
    assert.strictEqual(requests.length, requestCount, 'receiving seat state must not change another tool');
    for (const language of ['en', 'es']) {
        const name = translator(language)('Hide IterioDev seat buttons');
        checkOverview(language, [name], []);
    }
    selectByKnob(hideAction);
    assert.deepStrictEqual(requests.pop(), { op: hideAction });
    deliver({ update: true, state: stateWithHeat });
    assert(overlays.view().busy);
    assert(!render().has('overlay:' + hideAction), 'a pending operation must not be sent twice');
    const failure = 'Could not confirm IterioDev seat button settings';
    deliver({ error: failure });
    deliver({ update: true, state: stateWithHeat });
    for (const language of ['en', 'es']) checkOverview(language, [translator(language)(failure)], []);
    for (const notice of ['IterioDev seat buttons hidden', 'No active IterioDev seat buttons', 'IterioDev Overlays is not running']) {
        tap(hideAction);
        assert.deepStrictEqual(requests.pop(), { op: hideAction });
        deliver({ state: { ...stateWithHeat, notice } });
        deliver({ update: true, state: stateWithHeat });
        for (const language of ['en', 'es']) checkOverview(language, [translator(language)(notice)], []);
    }
    checkOverview('en', ['Shortcuts', 'M Mode', 'Shift lights', 'Lights start at', 'All flash at', 'Head-up display',
        'Signal source', 'Cluster renderer', '4500 rpm', '6500 rpm', 'Link to M1 / M2', 'Start in SPORT',
        'M1 on', 'M2 on', 'M1 / M2 off', 'M1 active · SPORT',
        'SPORT can change driver assistance. Select TRACK in BMW M Mode.'],
        ['Climate', 'Driver seat heat', 'Passenger seat heat', 'Steering wheel heat', 'Widget diagnostics']);
    checkOverview('es', ['Accesos directos', 'Modo M', 'Luces de cambio', 'Encender luces a', 'Parpadear todas a',
        'Pantalla frontal', 'Fuente de la señal', 'Renderizador del cuadro', 'Vincular a M1 / M2',
        'Iniciar en SPORT', 'M1 activado', 'M2 activado', 'M1 / M2 desactivados', 'M1 activo · SPORT',
        'SPORT puede cambiar la asistencia al conductor. Selecciona TRACK en el Modo M de BMW.'],
        ['Climatización', 'Calor del asiento del conductor', 'Calor del asiento del pasajero', 'Calefacción del volante',
            'Shift lights', 'Lights start at', 'All flash at', 'Head-up display', 'Cluster renderer', 'Signal source', 'Diagnóstico de widgets']);
    checkKnobGroups();
    for (const capability of ['shared', 'split']) {
        const active = capability === 'shared' ? 'M1 / M2 active' : 'M2 active';
        for (const [status, message] of [['requested', 'Waiting for M Mode confirmation'], ['request-failed', 'M Mode request failed'],
            ['use-factory-track', 'Select TRACK in BMW M Mode']]) {
            const longStatus = state(4);
            Object.assign(longStatus.mMode, { capability, active: 2, mode: 'track', status });
            deliver({ state: longStatus });
            for (const language of ['en', 'es']) {
                const t = translator(language);
                const context = [t(active), 'TRACK', t(message)].join(' · ');
                checkOverview(language, [context, t('SPORT can change driver assistance.'), t('Select TRACK in BMW M Mode.')], []);
            }
        }
    }
    deliver({ state: state(4) });
    const draft = overlays.startShiftEdit('overlay:shift:start');
    assert(overlays.rotateShiftEdit(draft, 1));
    checkOverview('en', ['4600 rpm', 'Turn to adjust · Press to save · Left to cancel'], [], 'settings-edit-en');
    checkOverview('es', ['4600 rpm', 'Gira para ajustar · Pulsa para guardar · Izquierda para cancelar'], [], 'settings-edit-es');
    overlays.finishShiftEdit(draft, false);

    const shiftChanged = state(4);
    for (const [id, key, value] of [
        ['on:toggle', 'on', true], ['start:+', 'start', 4600], ['flash:-', 'flash', 6400], ['hud:toggle', 'hud', false],
    ]) {
        const target = 'shift:' + id;
        if (key === 'on' || key === 'flash') selectByKnob(target);
        else tap(target);
        assert.deepStrictEqual(requests.pop(), { op: 'shift', key, value });
        assert(!render().has('overlay:' + target), 'prevent duplicate input until the service confirms the update');
        shiftChanged.shift.settings[key] = value;
        deliver({ state: shiftChanged });
        assert.strictEqual(overlays.view().shift.settings[key], value);
    }
    shiftChanged.shift.settings.start = 2000;
    shiftChanged.shift.settings.flash = 10000;
    shiftChanged.shift.renderer = 'missing';
    deliver({ state: shiftChanged });
    assert(!render().has('overlay:shift:start:-'));
    assert(!render().has('overlay:shift:flash:+'));
    checkOverview('en', ['2000 rpm', '10000 rpm', 'Not installed', 'Requires Cluster renderer 0.3.6 or newer.'], [], 'settings-missing-en');
    checkOverview('es', ['2000 rpm', '10000 rpm', 'Sin instalar', 'Requiere Cluster renderer 0.3.6 o posterior.'], [], 'settings-missing-es');
    shiftChanged.shift.own = true;
    shiftChanged.shift.layer = 'factory';
    deliver({ state: shiftChanged });
    checkOverview('en', ['Factory shift lights'], ['Head-up display']);
    assert(!render().has('overlay:shift:hud:toggle'));
    const editTargets = grid.targets.filter(({ knobOnly }) => knobOnly);
    assert.deepStrictEqual(editTargets.map(({ field }) => field), ['overlay:shift:start', 'overlay:shift:flash']);
    deliver({ state: state(4) });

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
        const oldM2 = modeChanged.mMode.settings.m2;
        const nextM2 = oldM2 === 'sport' ? 'road' : 'sport';
        const choose = capability === 'checking' ? tap : selectByKnob;
        choose('m-mode:m2:' + nextM2);
        assert.deepStrictEqual(requests.pop(), { op: 'm-mode', key: 'm2', value: nextM2 });
        assert.strictEqual(overlays.view().mMode.settings.m2, oldM2);
        modeChanged.mMode.settings.m2 = nextM2;
        deliver({ state: modeChanged });
        assert.strictEqual(overlays.view().mMode.settings.m2, nextM2);
    }
    for (const [reason, en, es] of [
        ['worker', 'Reconnecting to vehicle services', 'Reconectando con el vehículo'],
        ['power-provider', 'Waiting for BMW vehicle status service', 'Esperando el servicio de estado de BMW'],
        ['vehicle-condition', 'Waiting for vehicle status', 'Esperando el estado del vehículo'],
        ['drive-ready', 'Waiting for drive-ready state', 'Esperando que el vehículo esté listo para conducir'],
        ['m-drive', 'Waiting for BMW M Drive service', 'Esperando el servicio BMW M Drive'],
        ['m-drive-interface', 'Unrecognized BMW M Mode interface', 'Interfaz de Modo M no reconocida'],
        ['mode', 'Waiting for current M Mode', 'Esperando el Modo M actual'],
        ['setup', 'Waiting for M1/M2 status', 'Esperando el estado de M1/M2'],
    ]) {
        modeChanged.mMode.status = reason === 'mode' || reason === 'setup' ? 'checking' : 'unavailable';
        modeChanged.mMode.reason = reason;
        deliver({ state: modeChanged });
        checkOverview('en', [en], ['M Mode unavailable']);
        checkOverview('es', [es], ['Modo M no disponible']);
    }
    const oldTool = state(4);
    delete oldTool.mMode;
    delete oldTool.shift;
    deliver({ state: oldTool });
    assert.strictEqual(overlays.view().mMode.capability, 'unavailable');
    assert(![...render()].some((id) => id.includes('overlay:shift:')));
    checkOverview('en', ['Update PP DATA Overlays'], []);
    assert(!render().has('overlay:m-mode:enabled:toggle'));
    overlays.action('overlay:m-mode:enabled:toggle');
    assert.strictEqual(requests.length, 0);
    const factoryOverview = state(4);
    factoryOverview.shift.own = true;
    factoryOverview.mMode.settings.enabled = true;
    deliver({ state: factoryOverview });
    checkOverview('en', ['Factory shift lights'], ['Head-up display'], 'settings-factory-en');
    checkOverview('es', ['Luces de cambio de fábrica'], ['Pantalla frontal'], 'settings-factory-es');
    const customOverview = state(4);
    Object.assign(customOverview.mMode, { capability: 'unavailable', active: null, mode: null, status: 'unavailable' });
    customOverview.shift.settings.on = true;
    customOverview.shift.renderer = 'connected';
    deliver({ state: customOverview });
    assert(overlays.view().previews.get('pp_engine_preview'), 'preview displays the production PP DATA artwork');
    checkOverview('en', [], [], 'settings-en');
    checkOverview('es', [], [], 'settings-es');
    tap('slot:0');
    assert.deepStrictEqual(requests.pop(), { op: 'targets' });
    assert(![...render()].some((id) => id.startsWith('overlay:m-mode:') || id.includes('overlay:shift:')));
    const bmw = SCREENS.map(({ title, state, applet, icon }) => ({ title, state, applet, symbol: icon }));
    const apps = ['PP DATA', 'Reverse Camera', 'Diagnostics', 'Torque Display', 'Spotify', 'Weather', 'Trip Monitor'].map((title, i) =>
        ({ title, id: i === 0 ? 'pp_engine_preview' : 'app_' + i, state: 42, offset: 0 }));
    deliver({ targets: { bmw, apps } });
    checkPicker('en', 'picker-en');
    checkPicker('es', 'picker-es');
    tap('page:next');
    assert.strictEqual(overlays.view().items.length, 1);
    tap('page:previous');
    const withOverride = state(4);
    Object.assign(withOverride.slots[0], { iconName: 'Media', previewId: '', symbol: 'music' });
    deliver({ update: true, state: withOverride });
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
    assert.deepStrictEqual(requests.pop(), { op: 'slot', i: 0, target: { app: 'pp_engine_preview', state: 42, offset: 0 } });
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
});

test('Settings chooses the dash widgets, keeps at least one and saves the choice', (t) => {
    const DisplaySettings = require('../package/data/display-settings');
    const { WIDGET_VIEWS } = require('../package/data/widget-views');
    const display = new DisplaySettings({ clusterWidgets: { ppfuel: false, ppheat: 'no' } });
    assert.deepEqual(display.enabledWidgets, WIDGET_VIEWS.filter((name) => name !== 'ppfuel'));
    assert.equal(display.action('widget:ppfuel'), true);
    assert.deepEqual(display.enabledWidgets, WIDGET_VIEWS);
    for (const name of WIDGET_VIEWS.slice(1)) assert.equal(display.action('widget:' + name), true);
    assert.equal(display.action('widget:ppdata'), false, 'the last widget stays');
    assert.equal(display.action('widget:constructor'), false);
    assert.deepEqual(new DisplaySettings(JSON.parse(JSON.stringify(display.saved()))).enabledWidgets, ['ppdata']);
    assert.deepEqual(new DisplaySettings({ clusterWidgets: Object.fromEntries(WIDGET_VIEWS.map((name) => [name, false])) }).enabledWidgets, ['ppdata']);

    const { Features } = require('../package/data/features');
    const fs = require('node:fs'), path = require('node:path');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pp-widget-choice-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const features = new Features(() => {}, dir);
    features.select('settings');
    features.settingsStore.resolved = true;
    features.overlays.open = true;
    assert.equal(features.action('widget:pppull'), true);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'pp-settings.json'), 'utf8'));
    assert.equal(saved.clusterWidgets.pppull, false);
});

test('The dash row lists every widget, in both languages', () => {
    const { WIDGET_VIEWS } = require('../package/data/widget-views');
    overlays.enter();
    deliver({ state: state(4) });
    for (const language of ['en', 'es']) for (const on of [true, false]) {
        const view = Object.assign(overlays.view(), { widgets: WIDGET_VIEWS.map((name, i) => ({ name, on: !i || on })) });
        grid.update({ page: 'settings', pages: PAGES, language, controlFocus: null, content: { overlays: view } });
        const row = grid.targets.filter(({ id }) => id.startsWith('widget:'));
        assert.deepEqual(row.map(({ id }) => id), WIDGET_VIEWS.slice(on ? 0 : 1).map((name) => 'widget:' + name));
        row.forEach((box, i) => {
            assert(box.y >= 744 && box.y + box.h <= 840 && box.w >= 200 && box.x + box.w <= 2824);
            if (i) assert(box.x >= row[i - 1].x + row[i - 1].w);
        });
        if (process.env.PP_OVERLAY_PREVIEW_DIR) fs.writeFileSync(path.join(process.env.PP_OVERLAY_PREVIEW_DIR, 'dash-' + language + '-' + on + '.png'),
            play(grid.recording.words(), new Canvas(2880, 960)).png());
    }
    overlays.leave();
});
