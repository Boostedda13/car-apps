'use strict';

const { COLOR, FONT, SIZE, METRIC_COLORS, THRESHOLD_COLORS, OVERLAY_COLORS } = require('./theme');
const { positions } = require('../data/shortcut-layout');
const { drawShortcutIcon } = require('./shortcut-icons');

const LEFT = 56;
const RIGHT = 2824;
const CLIMATE_X = 1524;
const SHORTCUT_W = 1440;
const BODY_X = LEFT + 24;
const BODY_W = SHORTCUT_W - 48;
const TOP = 216;
const HEADER_H = 68;
const PICKER_TOP = 448;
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
const M_MODE_LABEL = { road: 'ROAD', sport: 'SPORT', track: 'TRACK' };
const M_MODE_STATUS = {
    checking: 'Checking vehicle support',
    unavailable: 'M Mode unavailable',
    unchanged: 'M Mode unchanged',
    requested: 'Waiting for M Mode confirmation',
    'use-factory-track': 'Select TRACK in BMW M Mode',
    'request-failed': 'M Mode request failed',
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

function drawOverlays(canvas, view, targets, t) {
    const { panel, busy, slots, climateRows, items } = view;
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
    const button = (id, label, x, y, w, { selected = false, enabled = true, icon, h = 50, accent = SHORTCUT_COLOR } = {}) => {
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
        if (enabled) targets.push({ id: 'overlay:' + id, x, y, w, h });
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
    const mModeCard = (mode) => {
        const x = CLIMATE_X + 24;
        const right = RIGHT - 24;
        const w = right - x;
        const y = 500;
        const accent = OVERLAY_COLORS.sections.mMode;
        const shared = mode.capability === 'shared';
        const rows = shared ? [['m1', 'M1 / M2 on'], ['off', 'M1 / M2 off']] :
            [['m1', 'M1 on'], ['m2', 'M2 on'], ['off', 'M1 / M2 off']];
        const active = mode.active ? (shared ? 'M1 / M2 active' : (mode.active === 2 ? 'M2 active' : 'M1 active')) :
            mode.active === 0 ? 'M1 / M2 off' : '';
        const context = [active, M_MODE_LABEL[mode.mode], M_MODE_STATUS[mode.status]].filter(Boolean).join(' · ');
        const statusColor = mode.status === 'request-failed' ? THRESHOLD_COLORS.alarm :
            (mode.status === 'ready' || mode.status === 'unchanged') ? COLOR.text : THRESHOLD_COLORS.warn;
        card(CLIMATE_X, y, RIGHT - CLIMATE_X, mode.hasSettings ? 160 + rows.length * 52 : HEADER_H, accent);
        section('M Mode', x, y + 53, 245, accent);
        text(context || 'Ready', right, y + 51, w - 260, SIZE.compact, statusColor, RIGHT_VALUE);
        if (!mode.hasSettings) return;

        const column = w / 2;
        const enabled = !busy;
        const toggle = (key, label, left, width) => {
            const selected = mode.settings[key];
            text(label, left, y + 109, width - 155, SIZE.label);
            button('m-mode:' + key + ':toggle', selected ? 'On' : 'Off', left + width - 136, y + 76, 136,
                { selected, enabled, accent, h: 48 });
        };
        toggle('enabled', 'Link to M1 / M2', x, column - 12);
        toggle('bootSport', 'Start in SPORT', x + column + 12, column - 12);

        rows.forEach(([key, label], index) => {
            const top = y + 130 + index * 52;
            text(label, x, top + 34, 530, SIZE.label);
            Object.entries(M_MODE_LABEL).forEach(([value, name], choice) => {
                button('m-mode:' + key + ':' + value, name, right - 640 + choice * 218, top, 204,
                    { selected: mode.settings[key] === value, enabled, accent, h: 48 });
            });
        });
        text('SPORT can change driver assistance. Select TRACK in BMW M Mode.', x, y + 150 + rows.length * 52, w, SIZE.compact);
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

    const status = busy ? (view.applyingCount ? 'Applying shortcut count' : 'Waiting for PP DATA Overlays') :
        view.notice || RENDER_STATUS[view.render] || (view.navigation === 'unavailable' ? 'Shortcut navigation unavailable' : '');
    const healthy = !status || status === 'Shortcut saved';
    text(status || 'PP DATA Overlays connected', 2478, 178, 1480, SIZE.compact,
        healthy ? METRIC_COLORS.coolant : THRESHOLD_COLORS.warn, RIGHT_VALUE);

    const expanded = ['targets', 'icons', 'keyboard'].includes(panel);
    card(LEFT, TOP, SHORTCUT_W, expanded ? 602 : 364, SHORTCUT_COLOR);
    section('Shortcuts', BODY_X, 269, BODY_W, SHORTCUT_COLOR);
    text('Shortcut count', BODY_X, 324, 350, SIZE.label);
    for (let count = 0; count <= 4; count++) {
        button('count:' + count, String(count), BODY_X + 370 + count * 88, 290, 72,
            { selected: count === view.shortcutCount, enabled: !busy && panel === 'settings' });
    }
    if (panel === 'settings') button('reset-ask', 'Reset shortcuts', BODY_X + BODY_W - 300, 290, 300, { enabled: !busy });
    text('Shortcut slots', BODY_X, 377, 350, SIZE.label);
    text('Climate Menu', BODY_X + 696, 420, 370, SIZE.compact, METRIC_COLORS.boost, CENTER);
    positions([0, 274, 856, 1130], view.shortcutCount).forEach((offset, index) => {
        const slot = slots[index];
        button('slot:' + index, slot.empty ? 'Empty' : slot.title || 'Shortcut', BODY_X + offset, 387, 262, {
            selected: expanded && view.slot === index,
            enabled: !busy && (panel === 'settings' || panel === 'targets'),
            icon: slot,
        });
    });
    canvas.fillRect(BODY_X, PICKER_TOP, BODY_W, 2, SHORTCUT_COLOR + TINT.divider);

    const climateW = RIGHT - CLIMATE_X;
    const climateColor = OVERLAY_COLORS.sections.Climate;
    card(CLIMATE_X, TOP, climateW, 263, climateColor);
    section('Climate', CLIMATE_X + 24, 269, climateW - 48, climateColor);
    climateRows.forEach((row, index) => {
        const x = CLIMATE_X + 24;
        const y = 287 + index * 57;
        const w = climateW - 48;
        canvas.roundRect(x, y, w, 48, 8, climateColor + TINT.row);
        canvas.strokeRoundRect(x, y, w, 48, 8, 2, climateColor + TINT.border);
        canvas.roundRect(x + 9, y + 11, 4, 26, 2, OVERLAY_COLORS.settings[row.key]);
        const unavailable = row.status === 'Unavailable' || row.status === 'Checking availability';
        text(row.label, x + 28, y + 34, w - 430, SIZE.label);
        text(row.status, x + w - 24, y + 34, 380, SIZE.compact, unavailable ? COLOR.disabled : COLOR.text, RIGHT_VALUE);
    });
    if (panel === 'settings') {
        if (view.mMode) mModeCard(view.mMode);
        const hint = view.shortcutCount ? 'Tap a slot to choose a destination.' : 'Choose a shortcut count to show slots.';
        text(hint, BODY_X, 497, BODY_W, SIZE.compact);
        if (view.shortcutCount) {
            text('Hold a shortcut on the strip to save the current screen.', BODY_X, 540, BODY_W, SIZE.compact);
        }
        return;
    }
    if (panel === 'reset') {
        text('Restore all four default shortcuts?', BODY_X, 492, BODY_W, SIZE.label);
        button('reset', 'Restore defaults', BODY_X, 512, 290, { selected: true, enabled: !busy, h: 47 });
        button('all-slots', 'Cancel', BODY_X + 310, 512, 200, { h: 47 });
        return;
    }

    const slot = slots[view.slot];
    const title = slot.empty ? 'Empty' : slot.missing ? 'App unavailable' : slot.title;
    const heading = t('Shortcut') + ' ' + (view.slot + 1) + ' · ' + t(title || 'Shortcut');
    iconCaption(heading, slot, BODY_X, 495, panel === 'targets' ? 555 : 610, { size: SIZE.row, font: FONT.value });

    if (panel === 'targets') {
        const actionsX = BODY_X + BODY_W - 785;
        button('pick-icon', 'Icon', actionsX, 461, 156, { enabled: !busy });
        button('default-icon', 'Default icon', actionsX + 173, 461, 207, { enabled: !busy && !!slot.icon });
        button('clear-slot', 'Clear shortcut', actionsX + 397, 461, 222, { enabled: !busy && !slot.empty });
        button('all-slots', 'Close', actionsX + 636, 461, 149);
    } else {
        button('back-to-targets', 'Back to shortcut', BODY_X + BODY_W - 314, 461, 314, { enabled: !busy });
        if (panel === 'keyboard') {
            text(view.query || 'Search icons by name', BODY_X + 624, 495, 410, SIZE.compact, COLOR.text, VALUE);
            KEY_ROWS.forEach((row, index) => Array.from(row).forEach((key, j) => {
                button('key:' + key, key, BODY_X + j * 126, 522 + index * 56, 112, { h: 48 });
            }));
            [['space', 'Space'], ['delete', 'Delete'], ['clear', 'Clear'], ['done', 'Search']].forEach(([key, name], j) =>
                button('key:' + key, name, BODY_X + j * 255, 750, 232, { selected: key === 'done' }));
            return;
        }
        button('search', view.query || 'Search icons', BODY_X + 624, 461, 430, { enabled: !busy });
    }

    const columns = panel === 'targets' ? 3 : 6;
    const gap = 12;
    const w = (BODY_W - (columns - 1) * gap) / columns;
    items.forEach((item, index) => {
        const x = BODY_X + index % columns * (w + gap);
        const y = 523 + Math.floor(index / columns) * 57;
        button('select:' + index, item.label, x, y, w, { enabled: !busy, icon: item });
    });
    if (!items.length && !busy) text('No results', BODY_X, 566, BODY_W, SIZE.compact, THRESHOLD_COLORS.warn);
    if (view.pages > 1) {
        button('page:previous', 'Previous', BODY_X, 764, 194, { enabled: !busy && view.page > 0, h: 42 });
        text((view.page + 1) + ' / ' + view.pages, BODY_X + 271, 795, 115, SIZE.compact, COLOR.text, CENTER);
        button('page:next', 'Next', BODY_X + 345, 764, 194, { enabled: !busy && view.page + 1 < view.pages, h: 42 });
    }
}

module.exports = { drawOverlays };
