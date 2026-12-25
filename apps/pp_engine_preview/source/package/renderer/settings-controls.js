'use strict';

const { COLOR, FONT, METRIC_COLORS, PAGE_COLORS, SIZE } = require('./theme');

const CENTER_VALUE = { font: FONT.value, align: 'center' };
const SHIFT_DESTINATION_LABELS = { 'head-unit': 'Head unit', dash: 'Dash', both: 'Both' };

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

function drawStepButtons(canvas, targets, right, top, field, setting, accent) {
    for (const [symbol, enabled, x] of [['-', setting.canMinus, right - 132], ['+', setting.canPlus, right - 62]]) {
        canvas.strokeRoundRect(x, top, 62, 46, 9, 2, enabled ? accent : COLOR.border);
        canvas.text(symbol, x + 31, top + 33, enabled ? SIZE.label : SIZE.compact,
            enabled ? accent : COLOR.disabled, { align: 'center' });
        if (enabled) targets.push({ id: field + ':' + symbol, x, y: top, w: 62, h: 46, repeat: true, adjustment: true });
    }
}

function drawShiftRpm(canvas, targets, x, y, width, field, label, value, controls) {
    const accent = METRIC_COLORS.rpm;
    canvas.strokeRoundRect(x, y, width, 76, 12, 2, accent);
    canvas.text(label, x + 18, y + 31, SIZE.label, accent);
    canvas.text(String(value), x + 18, y + 64, SIZE.row, COLOR.text, { font: FONT.value });
    if (controls.canMinus || controls.canPlus) {
        targets.push({ id: 'edit:' + field, field, knobOnly: true, x: x + 5, y: y + 4, w: width - 166, h: 68 });
    }
    drawStepButtons(canvas, targets, x + width - 16, y + 15, field, controls, accent);
}

function drawShiftDestination(canvas, targets, x, y, selected, t) {
    const accent = METRIC_COLORS.rpm;
    const box = { id: 'shift:destination', x, y, w: 592, h: 76 };
    canvas.roundRect(x, y, box.w, box.h, 12, accent + '16');
    canvas.strokeRoundRect(x, y, box.w, box.h, 12, 3, accent);
    canvas.text(t('Shift images'), x + 20, y + 48, SIZE.caption, COLOR.text);
    canvas.roundRect(x + 286, y + 16, 286, 44, 8, accent + '38');
    canvas.strokeRoundRect(x + 286, y + 16, 286, 44, 8, 2, accent);
    canvas.text(t(SHIFT_DESTINATION_LABELS[selected]), x + 418, y + 47, SIZE.caption, COLOR.text, CENTER_VALUE);
    canvas.polyline([[x + 544, y + 34], [x + 550, y + 28], [x + 556, y + 34]], 2, COLOR.text);
    canvas.polyline([[x + 544, y + 42], [x + 550, y + 48], [x + 556, y + 42]], 2, COLOR.text);
    targets.push(box);
}

function drawPreferenceRows(canvas, targets, x, y, settings, language, t, editing) {
    const width = 708;
    const simulateWidth = 420;
    const gap = 16;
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
    row(x + width + gap, y, simulateWidth, 'settings:simulate', 'Simulate', settings.simulate, METRIC_COLORS.rpm);
    if (settings.shiftPointEncouragement) {
        y += step;
        const fieldWidth = (width + simulateWidth) / 2;
        drawShiftRpm(canvas, targets, x, y, fieldWidth, 'shift:start', t('Start RPM'),
            settings.shiftStartRpm, settings.shiftRpmControls.start);
        drawShiftRpm(canvas, targets, x + fieldWidth + gap, y, fieldWidth, 'shift:optimal', t('Optimal shift point RPM'),
            settings.shiftOptimalRpm, settings.shiftRpmControls.optimal);
    }
    row(x, y + step, width, 'settings:mhd', 'MHD strip', settings.mhdStrip, METRIC_COLORS.speed);
    if (settings.shiftPointEncouragement || settings.simulate) {
        drawShiftDestination(canvas, targets, x + width + gap, y + step, settings.shiftDestination, t);
    }
    row(x, y + 2 * step, width, 'settings:spanish', 'Español', language === 'es', METRIC_COLORS.intake);
    const diagnostics = settings.diagnosticsEnabled !== false;
    row(x + width + gap, y + 2 * step, 592, 'settings:diagnostics', 'Diagnostics', diagnostics,
        diagnostics ? METRIC_COLORS.coolant : METRIC_COLORS.oil);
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

module.exports = { drawSwitch, drawStepButtons, drawPreferenceRows };
