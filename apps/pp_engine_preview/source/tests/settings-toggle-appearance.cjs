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
const { COLOR } = require('../package/renderer/theme');

const PREFERENCES = [
    ['settings:shift-point-encouragement', 'Shift Point Encouragement'],
    ['settings:mhd', 'MHD strip'],
    ['settings:spanish', 'Español'],
];

function snapshot(language, on, controlFocus) {
    const display = new DisplaySettings({ language, mhdStrip: on, shiftPointEncouragement: on, units: on ? 'sae' : 'metric' });
    const limits = [];
    for (const card of display.view().cards) {
        for (const limit of card.limits) {
            const id = card.key + ':' + limit.key + ':on';
            limits.push(id);
            if (on) assert(display.action(id));
        }
    }
    const grid = new ContentGrid(1);
    const outlines = [], thumbs = [], labels = [];
    const recording = grid.recording;
    const text = recording.text.bind(recording);
    recording.text = (str, x, y, size, color, opts = {}) => {
        const w = text(str, x, y, size, color, opts);
        labels.push({ str, left: opts.align === 'center' ? x - w / 2 : opts.align === 'right' ? x - w : x, w, y });
        return w;
    };
    const stroke = recording.strokeRoundRect.bind(recording);
    recording.strokeRoundRect = (x, y, w, h, radius, weight, color) => {
        outlines.push({ x, y, w, h, color });
        return stroke(x, y, w, h, radius, weight, color);
    };
    const circle = recording.circle.bind(recording);
    recording.circle = (x, y, r, color) => { thumbs.push({ x, y, r }); return circle(x, y, r, color); };
    grid.update({ page: 'settings', pages: PAGES, content: { settings: display.view() }, language, controlFocus });
    const canvas = play(recording.words(), new Canvas(SCREEN.w, SCREEN.h));
    const dir = process.env.PP_SHIFT_PREVIEW_DIR;
    if (dir && !controlFocus) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'settings-switches-' + language + '-' + (on ? 'on' : 'off') + '.png'), canvas.png());
    }
    return { targets: grid.targets, limits, labels, outlines, thumbs, canvas };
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

function checkSwitch(scene, id, checked, t) {
    const box = target(scene, id);
    const track = scene.outlines.find((shape) => within(box, shape) && shape.w > 1.4 * shape.h && shape.w <= 4 * shape.h);
    assert(track, id + ' has a visible switch track');
    const state = caption(scene, track, t(checked ? 'On' : 'Off'));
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
                const pill = checkSwitch(scene, id, id === 'settings:spanish' ? language === 'es' : checked, t);
                assert(pill.x + pill.w <= heading.left, id + ' switch leads its label');
            }
            for (const id of scene.limits) checkSwitch(scene, id, checked, t);
            const metric = target(scene, 'units:metric');
            const sae = target(scene, 'units:sae');
            const unitFill = (box) => Math.max(...colorAt(scene, box.x + 10, box.y + 8));
            assert.equal(unitFill(sae) > unitFill(metric) + 50, checked, 'SAE has the brighter fill when selected');
            assert.equal(unitFill(metric) > unitFill(sae) + 50, !checked, 'Metric has the brighter fill when selected');
            const nav = target(scene, 'settings:overlays');
            assert(caption(scene, nav, t('Overlays')) && nav.y >= rows[2].y + rows[2].h, 'separate Overlays navigation');
            assert(!scene.thumbs.some((p) => p.x >= nav.x && p.x < nav.x + nav.w && p.y >= nav.y && p.y < nav.y + nav.h));
        }
        for (const id of ['settings:shift-point-encouragement', 'settings:mhd', ...off.limits]) {
            const idle = checkSwitch(off, id, false, t);
            const active = checkSwitch(on, id, true, t);
            // Sample inside the top edge, above the state word and either thumb.
            const idleColor = colorAt(off, idle.x + idle.w / 2, idle.y + 5);
            const activeColor = colorAt(on, active.x + active.w / 2, active.y + 5);
            const border = colorAt(off, idle.x + idle.w / 2, idle.y + 1);
            assert(Math.min(...border) >= Math.max(...idleColor) + 50, id + ' Off outline remains clearly visible');
            assert(Math.max(...activeColor) - Math.max(...idleColor) >= 50, id + ' has a distinctly brighter filled On track');
        }
        const focus = snapshot(language, false, PREFERENCES[0][0]);
        const row = target(focus, PREFERENCES[0][0]);
        assert(focus.outlines.some((shape) => shape.color === COLOR.tabFocus && within(row, shape) && shape.w > row.w * 0.9),
            'knob focus surrounds the full preference row');
        for (const id of ['rpm:warn:on', 'units:sae']) {
            const focused = snapshot(language, true, id);
            const box = target(focused, id);
            const middle = box.x + box.w / 2;
            assert.deepEqual(colorAt(focused, middle, box.y + 1), rgba(COLOR.tabFocus).slice(0, 3), id + ' gold focus edge');
            assert.deepEqual(colorAt(focused, middle, box.y + 4), rgba(COLOR.background).slice(0, 3), id + ' dark gap inside focus');
            assert.deepEqual(colorAt(focused, middle, box.y + 9), colorAt(on, middle, box.y + 9),
                id + ' keeps the selected fill inside the contrasting ring');
        }
    }
});
