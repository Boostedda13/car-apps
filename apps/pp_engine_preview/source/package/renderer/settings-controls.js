'use strict';

const { COLOR, FONT, METRIC_COLORS, SIZE } = require('./theme');

const CENTER_VALUE = { font: FONT.value, align: 'center' };

// Keep the thumb and the state word inside the same track at both control sizes.
function drawSwitch(canvas, x, centerY, width, enabled, accent, t) {
    const height = 36;
    const radius = height / 2;
    const ink = enabled ? COLOR.background : COLOR.text;
    const thumbX = enabled ? x + width - radius : x + radius;
    const textX = x + (width + (enabled ? -32 : 32)) / 2;
    canvas.roundRect(x, centerY - radius, width, height, radius, enabled ? accent : COLOR.track);
    canvas.strokeRoundRect(x, centerY - radius, width, height, radius, 3, enabled ? accent : COLOR.rowBorder);
    canvas.circle(thumbX, centerY, 11, ink);
    canvas.text(t(enabled ? 'On' : 'Off'), textX, centerY + 8, SIZE.caption, ink, CENTER_VALUE);
}

function drawUnitChoice(canvas, targets, box, id, label, selected, accent) {
    const { x, y, w, h } = box;
    canvas.roundRect(x, y, w, h, 9, selected ? accent : COLOR.track);
    canvas.strokeRoundRect(x, y, w, h, 9, 3, selected ? accent : COLOR.rowBorder);
    canvas.text(label, x + w / 2, y + h / 2 + 10, SIZE.label, selected ? COLOR.background : COLOR.text, CENTER_VALUE);
    targets.push(Object.assign({ id, knobGroup: 1, focusAtEdge: true }, box));
}

function drawPreferenceRows(canvas, targets, x, y, settings, language, t, editing) {
    const width = 708;
    const height = 76;
    const rows = [
        ['settings:shift-point-encouragement', 'Shift Point Encouragement', settings.shiftPointEncouragement, METRIC_COLORS.rpm],
        ['settings:mhd', 'MHD strip', settings.mhdStrip, METRIC_COLORS.speed],
        ['settings:spanish', 'Español', language === 'es', METRIC_COLORS.intake],
    ];
    for (const [id, label, enabled, accent] of rows) {
        canvas.roundRect(x, y, width, height, 12, accent + '16');
        canvas.strokeRoundRect(x, y, width, height, 12, 3, accent);
        drawSwitch(canvas, x + 20, y + height / 2, 104, enabled, accent, t);
        canvas.text(t(label), x + 146, y + height / 2 + 11, SIZE.row, COLOR.text);
        targets.push({ id, x, y, w: width, h: height });
        y += height + 12;
    }
    y += 12;
    const navHeight = 62;
    canvas.strokeRoundRect(x, y, width, navHeight, 12, 3, COLOR.rowBorder);
    canvas.text(t('Overlays'), x + 24, y + navHeight / 2 + 11, SIZE.label, COLOR.text);
    const tip = x + width - 24;
    const middle = y + navHeight / 2;
    canvas.polyline([[tip - 10, middle - 10], [tip, middle], [tip - 10, middle + 10]], 3, COLOR.text);
    targets.push({ id: 'settings:overlays', x, y, w: width, h: navHeight });
    if (editing) canvas.text(t('Turn to adjust · Press to save · Left to cancel'), x, y + navHeight + 48, SIZE.compact, COLOR.text);
}

module.exports = { drawSwitch, drawUnitChoice, drawPreferenceRows };
