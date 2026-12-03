'use strict';

const { COLOR, FONT, METRIC_COLORS, PAGE_COLORS, SIZE } = require('./theme');

const CENTER_VALUE = { font: FONT.value, align: 'center' };

// Keep the thumb and the state word inside the same track at both control sizes.
function drawSwitch(canvas, x, centerY, width, thumbRight, accent, label, highlighted = thumbRight) {
    const height = 36;
    const radius = height / 2;
    const ink = highlighted ? COLOR.background : COLOR.text;
    const thumbX = thumbRight ? x + width - radius : x + radius;
    const textX = x + (width + (thumbRight ? -32 : 32)) / 2;
    canvas.roundRect(x, centerY - radius, width, height, radius, highlighted ? accent : COLOR.track);
    canvas.strokeRoundRect(x, centerY - radius, width, height, radius, 3, highlighted ? accent : COLOR.rowBorder);
    canvas.circle(thumbX, centerY, 11, ink);
    canvas.text(label, textX, centerY + 8, SIZE.caption, ink, CENTER_VALUE);
}

function drawPreferenceRows(canvas, targets, x, y, settings, language, t, editing) {
    const width = 708;
    const height = 76;
    const rows = [
        ['settings:shift-point-encouragement', 'Shift Encouragement', settings.shiftPointEncouragement, METRIC_COLORS.rpm],
        ['settings:mhd', 'MHD strip', settings.mhdStrip, METRIC_COLORS.speed],
        ['settings:spanish', 'Español', language === 'es', METRIC_COLORS.intake],
        ['units:toggle', 'Display units', settings.sae, PAGE_COLORS.settings, settings.sae ? 'SAE' : 'Metric'],
    ];
    for (const [id, label, thumbRight, accent, unit] of rows) {
        canvas.roundRect(x, y, width, height, 12, accent + '16');
        canvas.strokeRoundRect(x, y, width, height, 12, 3, accent);
        const state = unit || (thumbRight ? 'On' : 'Off');
        drawSwitch(canvas, x + 20, y + height / 2, 148, thumbRight, accent, t(state), !!unit || thumbRight);
        canvas.text(t(label), x + 190, y + height / 2 + 11, SIZE.row, COLOR.text);
        targets.push({ id, x, y, w: width, h: height });
        y += height + 12;
    }
    y += 12;
    const navHeight = 72;
    canvas.roundRect(x, y, width, navHeight, 12, COLOR.track);
    canvas.strokeRoundRect(x, y, width, navHeight, 12, 4, COLOR.text);
    canvas.text(t('Overlays'), x + 24, y + navHeight / 2 + 12, SIZE.section, COLOR.text);
    const tip = x + width - 32;
    const middle = y + navHeight / 2;
    canvas.polyline([[tip - 18, middle - 16], [tip, middle], [tip - 18, middle + 16]], 6, PAGE_COLORS.settings);
    targets.push({ id: 'settings:overlays', x, y, w: width, h: navHeight });
    if (editing) canvas.text(t('Turn to adjust · Press to save · Left to cancel'), x, y + navHeight + 48, SIZE.compact, COLOR.text);
}

module.exports = { drawSwitch, drawPreferenceRows };
