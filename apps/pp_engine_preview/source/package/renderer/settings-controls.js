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
    const step = height + 12;
    function row(left, top, w, id, label, thumbRight, accent, unit) {
        canvas.roundRect(left, top, w, height, 12, accent + '16');
        canvas.strokeRoundRect(left, top, w, height, 12, 3, accent);
        const state = unit || (thumbRight ? 'On' : 'Off');
        drawSwitch(canvas, left + 20, top + height / 2, 148, thumbRight, accent, t(state), !!unit || thumbRight);
        canvas.text(t(label), left + 190, top + height / 2 + 11, SIZE.row, COLOR.text);
        targets.push({ id, x: left, y: top, w, h: height });
    }
    row(x, y, width, 'settings:shift-point-encouragement', 'Shift Encouragement', settings.shiftPointEncouragement, METRIC_COLORS.rpm);
    row(x + width + 16, y, 420, 'settings:simulate', 'Simulate', settings.simulate, METRIC_COLORS.rpm);
    row(x, y + step, width, 'settings:mhd', 'MHD strip', settings.mhdStrip, METRIC_COLORS.speed);
    row(x, y + 2 * step, width, 'settings:spanish', 'Español', language === 'es', METRIC_COLORS.intake);
    row(x, y + 3 * step, width, 'units:toggle', 'Display units', settings.sae, PAGE_COLORS.settings, settings.sae ? 'SAE' : 'Metric');
    y += 4 * step + 12;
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
