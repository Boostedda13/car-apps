'use strict';

const { Canvas, withAlpha } = require('./kit/canvas');
const { COLOR, FONT, METRIC_COLORS } = require('./theme');
const { translator } = require('../data/language');
const { displayUnit, formatBoost, toDisplay } = require('../data/units');

const WIDGET_WIDTH = 600;
const WIDGET_HEIGHT = 440;
const CENTER = WIDGET_WIDTH / 2;
const LEFT = 36;
const RIGHT = WIDGET_WIDTH - LEFT;
const BOOST_COLOR = METRIC_COLORS.boost;
const TRACK = withAlpha(BOOST_COLOR, 0.18);
const RAIL = withAlpha(BOOST_COLOR, 0.53);
const DEFAULT_BOOST_MAX = 2.5;
const MISSING = '—';
const LABEL = { font: FONT.label };
const CENTER_LABEL = { font: FONT.label, align: 'center' };
const RIGHT_LABEL = { font: FONT.label, align: 'right' };
const CENTER_NUMBER = { font: FONT.number, align: 'center' };
const RIGHT_VALUE = { font: FONT.value, align: 'right' };

const OIL = { key: 'oil', label: 'Engine oil' };
const INTAKE = { key: 'intake', label: 'Intake air' };
const HEAT = { key: 'heat', label: 'Intake above outside', difference: true };
const COOLANT = { key: 'coolant', label: 'Coolant' };
const OUTSIDE = { key: 'outside', label: 'Outside', color: METRIC_COLORS.heat };

function mirror(points) {
    return points.map(([x, y]) => [WIDGET_WIDTH - x, y]);
}

// Both wings share one left-to-right scale. The moving edge is clipped to
// its current segment, so the reading stays continuous between the ticks.
const leftWing = Array.from({ length: 7 }, (_, index) => {
    const x = 36 + index * 20;
    const top = 116 + index * 8;
    const bottom = 178 + index * 4;
    return [[x, top], [x + 14, top + 5], [x + 22, bottom + 3], [x + 8, bottom]];
});
const rightWing = leftWing.map((segment) => {
    const [topRight, topLeft, bottomLeft, bottomRight] = mirror(segment);
    return [topLeft, topRight, bottomRight, bottomLeft];
}).reverse();
const segments = leftWing.concat(rightWing);
const upperRail = [[31, 103], [154, 150], [177, 158]];
const lowerRail = [[43, 190], [164, 214], [187, 214]];
const meterRails = [upperRail, lowerRail, mirror(upperRail), mirror(lowerRail)];

function interpolate(a, b, amount) {
    return [a[0] + (b[0] - a[0]) * amount, a[1] + (b[1] - a[1]) * amount];
}

function drawMeter(canvas, fraction) {
    const filled = fraction * segments.length;
    for (const rail of meterRails) canvas.polyline(rail, 2, RAIL);
    segments.forEach((segment, index) => {
        const amount = filled - index;
        canvas.quad(segment, amount >= 1 ? BOOST_COLOR : TRACK);
        if (amount > 0 && amount < 1) {
            const [topLeft, topRight, bottomRight, bottomLeft] = segment;
            canvas.quad([topLeft, interpolate(topLeft, topRight, amount),
                interpolate(bottomLeft, bottomRight, amount), bottomLeft], BOOST_COLOR);
        }
    });
}

function fit(canvas, value, size, width, style) {
    return size * Math.min(1, width / Math.max(1, canvas.textWidth(value, size, style)));
}

function drawWordmark(canvas) {
    const size = 42;
    const mark = 'PP';
    const name = 'TUNED';
    const gap = 10;
    const markWidth = canvas.textWidth(mark, size, LABEL);
    const left = CENTER - (markWidth + gap + canvas.textWidth(name, size, LABEL)) / 2;
    canvas.text(mark, left, 58, size, COLOR.selected, LABEL);
    canvas.text(name, left + markWidth + gap, 58, size, COLOR.text, LABEL);
    const accent = withAlpha(COLOR.selected, 0.72);
    const end = [[LEFT, 54], [106, 54], [116, 43]];
    canvas.polyline(end, 2, accent);
    canvas.polyline(mirror(end), 2, accent);
}

function drawBoost(canvas, values, t, sae) {
    const { boost, boostMax } = values;
    const limit = Number.isFinite(boostMax) && boostMax > 0 && Number.isFinite(toDisplay(boostMax, 'bar', sae))
        ? boostMax : DEFAULT_BOOST_MAX;
    const valid = Number.isFinite(boost) && Number.isFinite(toDisplay(boost, 'bar', sae));
    const reading = valid ? formatBoost(boost, sae).split(' ')[0] : MISSING;
    drawMeter(canvas, valid ? Math.max(0, Math.min(1, boost / limit)) : 0);
    canvas.text(t('Boost'), CENTER, 107, 27, BOOST_COLOR, CENTER_LABEL);
    canvas.text(reading, CENTER, 192, fit(canvas, reading, 100, 216, CENTER_NUMBER), COLOR.text, CENTER_NUMBER);
    canvas.text(displayUnit('bar', sae), CENTER, 227, 27, BOOST_COLOR, CENTER_LABEL);

    canvas.fillRect(LEFT, 245, RIGHT - LEFT, 1, RAIL);
    for (const [index, x] of [LEFT, 168, CENTER, 432, RIGHT].entries()) {
        canvas.fillRect(x - 1, index % 2 ? 243 : 240, 2, index % 2 ? 5 : 10, BOOST_COLOR);
    }
    const half = formatBoost(limit / 2, sae).split(' ')[0];
    const max = formatBoost(limit, sae).split(' ')[0];
    canvas.text('0', LEFT, 275, 23, COLOR.text, LABEL);
    canvas.text(half, CENTER, 275, fit(canvas, half, 23, 128, CENTER_LABEL), COLOR.text, CENTER_LABEL);
    canvas.text(max, RIGHT, 275, fit(canvas, max, 23, 128, RIGHT_LABEL), COLOR.text, RIGHT_LABEL);
}

function temperatureRows(values) {
    return [OIL,
        values.background && !Number.isFinite(values.intake) ? COOLANT : INTAKE,
        values.background && !Number.isFinite(values.heat) ? OUTSIDE : HEAT];
}

function drawTemperatures(canvas, values, t, sae) {
    temperatureRows(values).forEach(({ key, label, difference, color }, index) => {
        const reading = Number.isFinite(values[key]) ? toDisplay(values[key], '°C', sae, difference) : NaN;
        const valid = Number.isFinite(reading);
        const accent = color || METRIC_COLORS[key];
        const baseline = 325 + index * 44;
        const caption = t(label);
        const value = valid ? reading.toFixed(0) : MISSING;
        const unit = displayUnit('°C', sae);
        const unitWidth = canvas.textWidth(unit, 25, RIGHT_LABEL) + 11;
        const markerTop = baseline - 23;
        canvas.quad([[LEFT + 5, markerTop], [LEFT + 11, markerTop],
            [LEFT + 6, baseline - 1], [LEFT, baseline - 1]], accent);
        canvas.fillRect(LEFT, baseline + 9, RIGHT - LEFT, 1, withAlpha(accent, 0.33));
        canvas.text(caption, LEFT + 23, baseline - 3, fit(canvas, caption, 29, 323, LABEL), accent, LABEL);
        canvas.text(value, RIGHT - unitWidth, baseline, fit(canvas, value, 40, 118, RIGHT_VALUE), COLOR.text, RIGHT_VALUE);
        if (valid) canvas.text(unit, RIGHT, baseline - 2, 25, accent, RIGHT_LABEL);
    });
}

function drawWidget(snapshot, canvas = new Canvas(WIDGET_WIDTH, WIDGET_HEIGHT)) {
    const values = snapshot || {};
    canvas.d.fill(0);
    const sae = values.units === 'sae';
    const t = translator(values.language);
    drawWordmark(canvas);
    drawBoost(canvas, values, t, sae);
    drawTemperatures(canvas, values, t, sae);
    return Buffer.from(canvas.d.buffer, canvas.d.byteOffset, canvas.d.byteLength);
}

module.exports = { WIDGET_WIDTH, WIDGET_HEIGHT, drawWidget };
