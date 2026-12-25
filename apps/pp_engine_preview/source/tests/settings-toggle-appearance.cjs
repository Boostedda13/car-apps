'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const DisplaySettings = require('../package/data/display-settings');
const { PAGES } = require('../package/data/catalog');
const { translator } = require('../package/data/language');
const { APP, SCREEN, ContentGrid } = require('../package/renderer/pages');
const { Canvas, rgba } = require('../package/renderer/kit/canvas');
const { play } = require('../package/renderer/kit/record');
const { COLOR, FONT, METRIC_COLORS, PAGE_COLORS } = require('../package/renderer/theme');
const { MAX_CONTROLS } = require('../package/renderer/tab-controls');

const PREFERENCES = [
    ['settings:shift-point-encouragement', 'Shift Encouragement'],
    ['settings:mhd', 'MHD strip'],
    ['settings:spanish', 'Español'],
    ['units:toggle', 'Display units'],
];

function snapshot(language, on, controlFocus, scale = 1, saved = {}) {
    const display = new DisplaySettings({ ...saved, language, diagnosticsEnabled: on, mhdStrip: on, shiftPointEncouragement: on, units: on ? 'sae' : 'metric' });
    const limits = [];
    for (const card of display.view().cards) {
        for (const limit of card.limits) {
            const id = card.key + ':' + limit.key + ':on';
            limits.push(id);
            if (on) assert(display.action(id));
        }
    }
    const grid = new ContentGrid(scale);
    const outlines = [], thumbs = [], labels = [], lines = [];
    const recording = grid.recording;
    const text = recording.text.bind(recording);
    recording.text = (str, x, y, size, color, opts = {}) => {
        const w = text(str, x, y, size, color, opts);
        labels.push({ str, color, font: opts.font || FONT.label,
            left: opts.align === 'center' ? x - w / 2 : opts.align === 'right' ? x - w : x, w, y });
        return w;
    };
    const stroke = recording.strokeRoundRect.bind(recording);
    recording.strokeRoundRect = (x, y, w, h, radius, weight, color) => {
        outlines.push({ x, y, w, h, weight, color });
        return stroke(x, y, w, h, radius, weight, color);
    };
    const circle = recording.circle.bind(recording);
    recording.circle = (x, y, r, color) => { thumbs.push({ x, y, r }); return circle(x, y, r, color); };
    const polyline = recording.polyline.bind(recording);
    recording.polyline = (points, weight, color) => {
        lines.push({ points, weight, color });
        return polyline(points, weight, color);
    };
    const settings = Object.assign(display.view(), { simulate: on });
    grid.update({ page: 'settings', pages: PAGES, content: { settings }, language, controlFocus });
    const canvas = play(recording.words(), new Canvas(SCREEN.w, SCREEN.h));
    const dir = process.env.PP_SHIFT_PREVIEW_DIR;
    if (dir && !controlFocus) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'settings-switches-' + language + '-' + (on ? 'on' : 'off') + '.png'), canvas.png());
    }
    return { targets: grid.targets, limits, labels, outlines, thumbs, lines, canvas };
}

function within(outer, box) {
    return box.x >= outer.x && box.x + box.w <= outer.x + outer.w &&
        box.y >= outer.y && box.y + box.h <= outer.y + outer.h;
}

function target(scene, id) {
    const hits = scene.targets.filter((item) => item.id === id);
    assert.equal(hits.length, 1, id + ' has one hit target');
    return hits[0];
}

function caption(scene, box, str) {
    return scene.labels.find((item) => item.str === str && item.left >= box.x && item.left + item.w <= box.x + box.w &&
        item.y > box.y && item.y < box.y + box.h);
}

function checkSwitch(scene, id, checked, t, words = ['Off', 'On']) {
    const box = target(scene, id);
    const track = scene.outlines.find((shape) => within(box, shape) && shape.w > 1.4 * shape.h && shape.w <= 5 * shape.h);
    assert(track, id + ' has a visible switch track');
    const state = caption(scene, track, t(words[checked ? 1 : 0]));
    assert(state, id + ' has its full localized state inside the switch');
    const thumb = scene.thumbs.find((p) => p.x > track.x && p.x < track.x + track.w && p.y > track.y && p.y < track.y + track.h);
    assert(thumb, id + ' has a thumb');
    assert.equal(thumb.x > track.x + track.w / 2, checked, id + ' thumb indicates state by position');
    assert(checked ? state.left + state.w <= thumb.x - thumb.r : state.left >= thumb.x + thumb.r,
        id + ' state word clears the thumb');
    return track;
}

function colorAt(scene, x, y) {
    const offset = 4 * (Math.floor(y) * scene.canvas.w + Math.floor(x));
    return Array.from(scene.canvas.d.subarray(offset, offset + 3));
}

test('regular Settings shows bordered switches and full localized state labels in both languages', () => {
    for (const language of ['en', 'es']) {
        const t = translator(language);
        const off = snapshot(language, false);
        const on = snapshot(language, true);
        assert(!off.targets.some((box) => box.id.includes('shift:')));
        for (const label of ['Start RPM', 'Optimal shift point RPM']) {
            assert(!off.labels.some((item) => item.str === t(label)));
        }
        for (const [scene, checked] of [[off, false], [on, true]]) {
            const rows = PREFERENCES.map(([id]) => target(scene, id));
            for (const [index, [id, label]] of PREFERENCES.entries()) {
                const row = rows[index];
                assert(within({ x: 0, y: APP.y, w: SCREEN.w, h: APP.h }, row));
                assert.equal(row.x, rows[0].x);
                assert.equal(row.w, rows[0].w);
                assert.equal(row.h, rows[0].h);
                if (index) assert(row.y >= rows[index - 1].y + rows[index - 1].h, 'preference rows are stacked');
                assert(scene.outlines.some((shape) => shape.x === row.x && shape.y === row.y && shape.w === row.w &&
                    shape.h === row.h), id + ' has a permanent border around its entire row');
                const heading = caption(scene, row, t(label));
                assert(heading, 'full preference label fits inside ' + id);
                const pill = checkSwitch(scene, id, id === 'settings:spanish' ? language === 'es' : checked, t,
                    id === 'units:toggle' ? ['Metric', 'SAE'] : undefined);
                assert(pill.x + pill.w <= heading.left, id + ' switch leads its label');
                if (id === 'units:toggle') {
                    assert.deepEqual(colorAt(scene, pill.x + pill.w / 2, pill.y + 5), rgba(PAGE_COLORS.settings).slice(0, 3),
                        'both unit systems have an active cyan rail');
                }
            }
            const diagnostics = target(scene, 'settings:diagnostics');
            assert(within({ x: 0, y: APP.y, w: SCREEN.w, h: APP.h }, diagnostics));
            assert(diagnostics.y === rows[2].y && diagnostics.x > rows[2].x + rows[2].w);
            const diagnosticsLabel = caption(scene, diagnostics, language === 'es' ? 'Diagnóstico' : 'Diagnostics');
            const diagnosticsTrack = checkSwitch(scene, 'settings:diagnostics', checked, t);
            assert(diagnosticsLabel && diagnosticsLabel.left > diagnosticsTrack.x + diagnosticsTrack.w);
            assert(scene.outlines.some(s => s.x === diagnostics.x && s.y === diagnostics.y &&
                s.color === (checked ? METRIC_COLORS.coolant : METRIC_COLORS.oil)));
            const simulation = target(scene, 'settings:simulate');
            assert(within({ x: 0, y: APP.y, w: SCREEN.w, h: APP.h }, simulation));
            assert.equal(simulation.y, rows[0].y);
            assert.equal(simulation.h, rows[0].h);
            assert(simulation.x > rows[0].x + rows[0].w, 'Simulate has a separate target beside Shift Encouragement');
            const simulateWord = language === 'es' ? 'Simular' : 'Simulate';
            const label = caption(scene, simulation, simulateWord);
            const track = checkSwitch(scene, 'settings:simulate', checked, t);
            assert(label && label.left > track.x + track.w, 'localized Simulate label clears the independent switch');
            for (const id of scene.limits) checkSwitch(scene, id, checked, t);
            assert.deepEqual(scene.targets.filter(({ id }) => id.startsWith('units:')).map(({ id }) => id), ['units:toggle']);
            for (const [field, value, unit] of checked ? [['boost', '36', ' psi'], ['oil', '302', ' °F'], ['torque', '516', ' lb-ft']] :
                [['boost', '2.50', ' bar'], ['oil', '150', ' °C'], ['torque', '700', ' Nm']]) {
                const cell = target(scene, 'edit:' + field);
                assert(caption(scene, cell, value) && caption(scene, cell, unit), field + ' displays ' + value + unit);
            }
            const nav = target(scene, 'settings:overlays');
            assert(caption(scene, nav, t('Overlays')) && nav.y > rows[3].y + rows[3].h, 'separate Overlays navigation');
            assert(!scene.thumbs.some((p) => p.x >= nav.x && p.x < nav.x + nav.w && p.y >= nav.y && p.y < nav.y + nav.h));
            const navEdge = scene.outlines.find((s) => s.x === nav.x && s.y === nav.y && s.w === nav.w && s.h === nav.h);
            assert(navEdge && navEdge.weight >= 4 && navEdge.color === COLOR.text, 'navigation has a prominent bright outline');
            const arrow = scene.lines.find(({ points }) => points.length === 3 && points.every(([x, y]) =>
                x > nav.x + nav.w * 0.8 && x < nav.x + nav.w && y > nav.y && y < nav.y + nav.h));
            assert(arrow && arrow.points[1][0] > Math.max(arrow.points[0][0], arrow.points[2][0]), 'Overlays has a right-facing chevron');
            const [tip, middle] = arrow.points[1];
            assert.deepEqual(colorAt(scene, tip - 1, middle), rgba(arrow.color).slice(0, 3), 'the navigation chevron is visible');
        }
        for (const id of ['settings:shift-point-encouragement', 'settings:mhd', 'settings:diagnostics', ...off.limits]) {
            const idle = checkSwitch(off, id, false, t);
            const active = checkSwitch(on, id, true, t);
            // Sample inside the top edge, above the state word and either thumb.
            const idleColor = colorAt(off, idle.x + idle.w / 2, idle.y + 5);
            const activeColor = colorAt(on, active.x + active.w / 2, active.y + 5);
            const border = colorAt(off, idle.x + idle.w / 2, idle.y + 1);
            assert(Math.min(...border) >= Math.max(...idleColor) + 50, id + ' Off outline remains clearly visible');
            assert(Math.max(...activeColor) - Math.max(...idleColor) >= 50, id + ' has a distinctly brighter filled On track');
        }
        for (const id of [PREFERENCES[0][0], 'settings:simulate', 'settings:diagnostics', 'units:toggle', 'settings:overlays']) {
            const focus = snapshot(language, false, id);
            const row = target(focus, id);
            assert(focus.outlines.some((shape) => shape.color === COLOR.tabFocus && within(row, shape) && shape.w > row.w * 0.9),
                'knob focus surrounds the full row for ' + id);
        }
        const warning = snapshot(language, true, 'rpm:warn:on');
        const box = target(warning, 'rpm:warn:on');
        const middle = box.x + box.w / 2;
        assert.deepEqual(colorAt(warning, middle, box.y + 1), rgba(COLOR.tabFocus).slice(0, 3), 'gold warning focus edge');
        assert.deepEqual(colorAt(warning, middle, box.y + 4), rgba(COLOR.background).slice(0, 3), 'dark gap inside focus');
        assert.deepEqual(colorAt(warning, middle, box.y + 9), colorAt(on, middle, box.y + 9),
            'the warning retains its selected fill inside the contrasting ring');
    }
});

test('five-digit shift RPM settings fit in both languages with complete controller mappings', () => {
    for (const language of ['en', 'es']) {
        const t = translator(language);
        for (const [w, h] of [[2880, 960], [1920, 720], [1280, 480]]) {
            const scene = snapshot(language, true, 'edit:shift:optimal', Math.min(w / SCREEN.w, h / SCREEN.h),
                { shiftStartRpm: 10000, shiftOptimalRpm: 11999, shiftDestination: 'dash' });
            const toggle = target(scene, 'settings:shift-point-encouragement');
            const mhd = target(scene, 'settings:mhd');
            for (const [field, label, value] of [['start', 'Start RPM', '10000'], ['optimal', 'Optimal shift point RPM', '11999']]) {
                const id = 'shift:' + field;
                const box = target(scene, 'edit:' + id);
                assert(box.knobOnly && box.field === id);
                assert(box.y >= toggle.y + toggle.h && box.y + box.h <= mhd.y);
                const heading = caption(scene, box, t(label));
                const reading = caption(scene, box, value);
                assert(heading && heading.font === FONT.label && heading.color === METRIC_COLORS.rpm, t(label));
                assert(reading && reading.font === FONT.value && reading.color === COLOR.text && reading.y > heading.y, value);
                for (const symbol of ['-', '+']) {
                    const step = target(scene, id + ':' + symbol);
                    assert(step.repeat && step.adjustment && step.x >= box.x + box.w);
                    assert(within({ x: 0, y: APP.y, w: SCREEN.w, h: APP.h }, step));
                }
            }
            const destination = target(scene, 'shift:destination');
            assert(within({ x: 0, y: APP.y, w: SCREEN.w, h: APP.h }, destination));
            assert(destination.x > mhd.x + mhd.w && destination.y === mhd.y);
            const destinationLabel = caption(scene, destination, t('Shift images'));
            const destinationValue = caption(scene, destination, t('Dash'));
            assert(destinationLabel && destinationValue && destinationLabel.left + destinationLabel.w < destinationValue.left);
            const controls = scene.targets.filter((item) => !item.id.startsWith('page:'));
            for (const filtered of [controls.filter((item) => !item.knobOnly), controls.filter((item) => !item.adjustment)]) {
                assert(filtered.length <= MAX_CONTROLS && filtered.some((item) => item.id.startsWith('torque:') || item.id === 'edit:torque'));
            }
        }
    }
});
