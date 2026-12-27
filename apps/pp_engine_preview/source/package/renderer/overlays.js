'use strict';

const { COLOR, FONT, SIZE, METRIC_COLORS, THRESHOLD_COLORS, OVERLAY_COLORS } = require('./theme');
const { positions } = require('../data/shortcut-layout');
const { drawMMode } = require('./m-mode-settings');
const { drawShortcutIcon } = require('./shortcut-icons');
const { drawShiftLights } = require('./shift-light-settings');

const LEFT = 56;
const RIGHT = 2824;
const TOP = 216;
const GAP = 28;
const CARD_W = (RIGHT - LEFT - GAP * 2) / 3;
const CARD_H = 528;
const HEADER_H = 62;
const PAD = 20;
const INNER_W = CARD_W - 2 * PAD;
const M_X = LEFT + CARD_W + GAP;
const SHIFT_X = M_X + CARD_W + GAP;
const VALUE = { font: FONT.value };
const RIGHT_VALUE = { font: FONT.value, align: 'right' };
const CENTER = { align: 'center' };
const SHORTCUT_COLOR = OVERLAY_COLORS.sections.Shortcuts;
const TINT = { panel: '20', header: '4d', row: '28', border: 'a6', divider: '91',
    control: '20', selected: '72', disabled: '46' };
const ICON_SIZE = 34;
const KEY_ROWS = ['1234567890', 'QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];
const RENDER_STATUS = {
    connecting: 'Connecting to the renderer',
    unsupported: 'Renderer does not support the shortcut strip',
    unavailable: 'Shortcut renderer unavailable',
    'restart-needed': 'Restart the renderer to show the shortcut strip',
};
function fitText(canvas, text, width, size, options) {
    if (canvas.textWidth(text, size, options) <= width) return text;
    const chars = Array.from(text);
    let first = 0;
    let last = chars.length;
    while (first < last) {
        const middle = Math.ceil((first + last) / 2);
        const shortened = chars.slice(0, middle).join('') + '…';
        if (canvas.textWidth(shortened, size, options) <= width) first = middle;
        else last = middle - 1;
    }
    return chars.slice(0, first).join('').replace(/\s+$/, '') + '…';
}

const DASH_COLOR = OVERLAY_COLORS.sections.dashWidgets;
const DASH_ROW = { y: TOP + CARD_H + 16, h: 64 };

/** One row under the cards chooses the widgets the cluster lists. The last one stays on. */
function drawDashRow(canvas, widgets, targets, t) {
    const { y, h } = DASH_ROW, gap = 12;
    const title = t('Dash widgets');
    canvas.text(title, LEFT, y + h / 2 + 12, SIZE.label, COLOR.text);
    const from = LEFT + Math.ceil(canvas.textWidth(title, SIZE.label)) + 24;
    const w = (RIGHT - from + gap) / widgets.length - gap;
    const only = widgets.filter(({ on }) => on).length === 1;
    widgets.forEach(({ name, on }, i) => {
        const x = from + i * (w + gap);
        canvas.roundRect(x, y, w, h, 10, on ? DASH_COLOR : COLOR.track);
        canvas.strokeRoundRect(x, y, w, h, 10, 3, on ? DASH_COLOR : COLOR.rowBorder);
        canvas.text('PP ' + name.slice(2).toUpperCase(), x + w / 2, y + h / 2 + 11, SIZE.label, on ? COLOR.text : COLOR.disabled,
            { font: FONT.value, align: 'center' });
        if (!(on && only)) targets.push({ id: 'widget:' + name, x, y, w, h, knobGroup: 3 });
    });
}

function drawOverlays(canvas, view, targets, t) {
    const { panel, busy, slots, items } = view;
    const iconCaption = (label, icon, x, y, w, { centered = false, shade = COLOR.text, size = SIZE.compact, font = FONT.label } = {}) => {
        const type = { font };
        const paren = { font: FONT.value };
        const bracketWidth = canvas.textWidth('(', size, paren);
        const iconWidth = ICON_SIZE + 2 * bracketWidth + 13;
        const name = t(label);
        const allowed = w - iconWidth;
        const labelSize = Math.max(SIZE.caption, Math.min(size, size * allowed / Math.max(1, canvas.textWidth(name, size, type))));
        const shortened = fitText(canvas, name, allowed, labelSize, type);
        const nameWidth = canvas.textWidth(shortened, labelSize, type);
        const left = centered ? x + (w - nameWidth - iconWidth) / 2 : x;
        const iconStart = left + nameWidth + 9;
        const centerX = iconStart + bracketWidth + 2 + ICON_SIZE / 2;
        const centerY = y - size * 0.33;
        canvas.text(shortened, left, y, labelSize, shade, type);
        canvas.text('(', iconStart, y, size, shade, paren);
        canvas.text(')', iconStart + bracketWidth + ICON_SIZE + 4, y, size, shade, paren);
        const picture = icon.previewId && view.previews && view.previews.get(icon.previewId);
        if (picture) {
            const scale = ICON_SIZE / Math.max(picture.w, picture.h);
            const width = picture.w * scale, height = picture.h * scale;
            canvas.image(picture, centerX - width / 2, centerY - height / 2, width, height);
        } else {
            drawShortcutIcon(canvas, icon.symbol, centerX, centerY, shade, 0.76);
        }
    };
    const button = (id, label, x, y, w, { selected = false, enabled = true, icon, h = 50, accent = SHORTCUT_COLOR, adjustment = false } = {}) => {
        if (selected || enabled) canvas.roundRect(x, y, w, h, 8, accent + (selected ? TINT.selected : TINT.control));
        const outline = selected ? accent : accent + (enabled ? TINT.border : TINT.disabled);
        canvas.strokeRoundRect(x, y, w, h, 8, selected ? 4 : 2, outline);
        const shade = enabled || selected ? COLOR.text : COLOR.disabled;
        if (icon) {
            iconCaption(label, icon, x + 10, y + h / 2 + 10, w - 20, { centered: true, shade });
        } else {
            const font = { font: FONT.label, align: 'center' };
            const text = fitText(canvas, t(label), w - 20, SIZE.compact, font);
            canvas.text(text, x + w / 2, y + h / 2 + 10, SIZE.compact, shade, font);
        }
        if (enabled) {
            const target = { id: 'overlay:' + id, x, y, w, h };
            if (adjustment) { target.adjustment = true; target.repeat = true; }
            targets.push(target);
        }
    };
    const text = (label, x, y, width, size, shade = COLOR.text, font) =>
        canvas.text(fitText(canvas, t(label), width, size, font), x, y, size, shade, font);
    const section = (title, x, y, width, accent, size = SIZE.section) => {
        canvas.roundRect(x, y - 26, 5, 26, 2, accent);
        text(title, x + 15, y, width - 15, size);
    };
    const card = (x, y, w, h, accent) => {
        canvas.roundRect(x, y, w, h, 12, accent + TINT.panel);
        canvas.roundRect(x + 2, y + 2, w - 4, HEADER_H - 2, 10, accent + TINT.header);
        canvas.strokeRoundRect(x, y, w, h, 12, 4, accent);
    };
    const afterLabel = (label, x, size = SIZE.label) => x + Math.ceil(canvas.textWidth(t(label), size)) + 18;
    const labelGroup = (labels, left) => {
        const width = Math.ceil(Math.max(...labels.map((label) => canvas.textWidth(t(label), SIZE.label))));
        const right = left + width;
        return {
            controlX: right + 18,
            label: (label, y) => text(label, right, y, width, SIZE.label, COLOR.text, { align: 'right' }),
        };
    };
    const wrap = (label, x, y, width, size, shade = COLOR.text, font) => {
        const words = t(label).split(' ');
        let line = '';
        for (const word of words) {
            const next = line ? line + ' ' + word : word;
            if (line && canvas.textWidth(next, size, font) > width) {
                canvas.text(line, x, y, size, shade, font);
                y += size + 5;
                line = word;
            } else line = next;
        }
        if (line) canvas.text(line, x, y, size, shade, font);
        return y;
    };
    const divider = (x, y, w, accent) => canvas.fillRect(x, y, w, 2, accent + TINT.divider);
    const cardHeader = (x, title, accent) => {
        card(x, TOP, CARD_W, CARD_H, accent);
        section(title, x + PAD, TOP + 44, INNER_W, accent);
    };

    section('Settings / Overlays', LEFT, 178, 800, SHORTCUT_COLOR);
    button('back', 'Back to Settings', RIGHT - 292, 141, 292, { accent: COLOR.rowBorder });
    if (!slots) {
        text(view.status || 'Connecting to PP DATA Overlays', LEFT, 280, 2000, SIZE.row, THRESHOLD_COLORS.warn);
        if (view.status !== 'Connecting to PP DATA Overlays') {
            text('Retrying while this page is open.', LEFT, 342, 2000, SIZE.label);
            button('retry', 'Retry', LEFT, 375, 230);
        }
        return;
    }

    const overview = panel === 'settings';
    const status = busy ? (view.applyingCount ? 'Applying shortcut count' : 'Waiting for PP DATA Overlays') :
        view.notice || view.iterioSeatResult || RENDER_STATUS[view.render] || (view.navigation === 'unavailable' ? 'Shortcut navigation unavailable' : '');
    const healthy = !status || status === 'Shortcut saved' || status === view.iterioSeatResult;
    text(status || 'PP DATA Overlays connected', 2478, 178, overview ? 1160 : 1480, SIZE.compact,
        healthy ? METRIC_COLORS.coolant : THRESHOLD_COLORS.warn, RIGHT_VALUE);

    const choosing = ['targets', 'icons', 'keyboard'].includes(panel);
    cardHeader(LEFT, 'Shortcuts', SHORTCUT_COLOR);
    const bodyX = LEFT + PAD;
    text('Shortcut count', bodyX, TOP + 112, 360, SIZE.label);
    const countX = afterLabel('Shortcut count', bodyX);
    for (let count = 0; count <= 4; count++) {
        button('count:' + count, String(count), countX + count * 70, TOP + 78, 58,
            { selected: count === view.shortcutCount, enabled: !busy && overview });
    }
    divider(bodyX, TOP + 147, INNER_W, SHORTCUT_COLOR);
    const sideWidth = (INNER_W - 20) / 2;
    const slotIds = positions([0, 1, 2, 3], view.shortcutCount);
    // Preserve the two sides of the factory Climate Menu while giving long app names room.
    const sides = [[], []];
    slotIds.forEach((spot, index) => sides[spot < 2 ? 0 : 1].push(index));
    sides.forEach((indices, side) => {
        if (!indices.length) return;
        const x = bodyX + side * (sideWidth + 20);
        text(side ? 'Right of Climate Menu' : 'Left of Climate Menu', x, TOP + 189, sideWidth, SIZE.compact, METRIC_COLORS.boost);
        indices.forEach((index, row) => {
            const slot = slots[index];
            button('slot:' + index, slot.empty ? 'Empty' : slot.title || 'Shortcut', x, TOP + 206 + row * 62, sideWidth, {
                selected: choosing && view.slot === index, enabled: !busy && (overview || panel === 'targets'), icon: slot,
            });
        });
    });
    if (!view.shortcutCount) wrap('Choose a shortcut count to show slots.', bodyX, TOP + 193, INNER_W, SIZE.compact);
    const slotRows = Math.max(sides[0].length, sides[1].length);
    const footer = TOP + 220 + slotRows * 62;
    if (overview) {
        button('hide-iterio-seat-buttons', 'Hide IterioDev seat buttons', 630, 141, 650, { enabled: !busy });
        button('reset-ask', 'Reset shortcuts', bodyX, footer, afterLabel('Reset shortcuts', 0, SIZE.compact) + 18, { enabled: !busy });
        if (view.shortcutCount) wrap('Hold a shortcut on the strip to save the current screen.', bodyX, footer + 94, INNER_W, SIZE.compact);
        const ui = { text, button, wrap, afterLabel, labelGroup, divider, targets, canvas };
        cardHeader(M_X, 'M Mode', OVERLAY_COLORS.sections.mMode);
        const modeStart = targets.length;
        drawMMode(view.mMode, busy, M_X + PAD, TOP, INNER_W, ui);
        for (let i = modeStart; i < targets.length; i++) targets[i].knobGroup = 1;
        cardHeader(SHIFT_X, 'Shift lights', OVERLAY_COLORS.sections.shiftLights);
        const shiftStart = targets.length;
        drawShiftLights(view.shift, busy, SHIFT_X + PAD, TOP, INNER_W, ui);
        for (let i = shiftStart; i < targets.length; i++) targets[i].knobGroup = 2;
        if (view.widgets) drawDashRow(canvas, view.widgets, targets, t);
        return;
    }
    if (panel === 'reset') {
        const lastLine = wrap('Restore all four default shortcuts?', bodyX, footer + 25, INNER_W, SIZE.label);
        button('reset', 'Restore defaults', bodyX, lastLine + 16, 290, { selected: true, enabled: !busy });
        button('all-slots', 'Cancel', bodyX + 304, lastLine + 16, 200);
        return;
    }

    const editorX = M_X + PAD;
    const editorW = RIGHT - PAD - editorX;
    card(M_X, TOP, RIGHT - M_X, CARD_H, SHORTCUT_COLOR);
    const slot = slots[view.slot];
    const title = slot.empty ? 'Empty' : slot.missing ? 'App unavailable' : slot.title;
    const heading = t('Shortcut') + ' ' + (view.slot + 1) + ' · ' + t(title || 'Shortcut');
    iconCaption(heading, slot, editorX, TOP + 44, editorW - 350, { size: SIZE.row, font: FONT.value });
    if (panel === 'targets') {
        button('all-slots', 'Close', RIGHT - PAD - 149, TOP + 7, 149);
        button('pick-icon', 'Icon', editorX, TOP + 78, 156, { enabled: !busy });
        button('default-icon', 'Default icon', editorX + 168, TOP + 78, 207, { enabled: !busy && !!slot.icon });
        button('clear-slot', 'Clear shortcut', editorX + 387, TOP + 78, 222, { enabled: !busy && !slot.empty });
    } else {
        button('back-to-targets', 'Back to shortcut', RIGHT - PAD - 314, TOP + 7, 314, { enabled: !busy });
        if (panel === 'keyboard') {
            text(view.query || 'Search icons by name', editorX, TOP + 115, editorW, SIZE.compact, COLOR.text, VALUE);
            KEY_ROWS.forEach((row, index) => Array.from(row).forEach((key, j) => {
                button('key:' + key, key, editorX + j * 112, TOP + 146 + index * 60, 98);
            }));
            [['space', 'Space'], ['delete', 'Delete'], ['clear', 'Clear'], ['done', 'Search']].forEach(([key, name], j) =>
                button('key:' + key, name, editorX + j * 234, TOP + 390, 220, { selected: key === 'done' }));
            return;
        }
        button('search', view.query || 'Search icons', editorX, TOP + 78, 430, { enabled: !busy });
    }

    const columns = panel === 'targets' ? 3 : 6;
    const gap = 12;
    const w = (editorW - (columns - 1) * gap) / columns;
    items.forEach((item, index) => {
        const x = editorX + index % columns * (w + gap);
        const y = TOP + 150 + Math.floor(index / columns) * 62;
        button('select:' + index, item.label, x, y, w, { enabled: !busy, icon: item });
    });
    if (!items.length && !busy) text('No results', editorX, TOP + 186, editorW, SIZE.compact, THRESHOLD_COLORS.warn);
    if (view.pages > 1) {
        const y = TOP + 418;
        button('page:previous', 'Previous', editorX, y, 194, { enabled: !busy && view.page > 0 });
        text((view.page + 1) + ' / ' + view.pages, editorX + 266, y + 35, 115, SIZE.compact, COLOR.text, CENTER);
        button('page:next', 'Next', editorX + 339, y, 194, { enabled: !busy && view.page + 1 < view.pages });
    }
}

module.exports = { drawOverlays };
