'use strict';

const { Canvas, withAlpha } = require('./kit/canvas');
const { COLOR, FONT, SIZE, METRIC_COLORS } = require('./theme');
const { translator } = require('../data/language');
const { displayUnit, formatBoost, toDisplay } = require('../data/units');

const WIDGET_WIDTH = 600;
const WIDGET_HEIGHT = 440;
const LEFT = 36;
const RIGHT = WIDGET_WIDTH - LEFT;
const BOOST_TRACK = { y: 128, height: 24, slant: 7 };
const DEFAULT_BOOST_MAX = 2.5;
const MISSING = '—';
const LABEL = { font: FONT.label };
const RIGHT_LABEL = { font: FONT.label, align: 'right' };
const RIGHT_VALUE = { font: FONT.value, align: 'right' };
const TEMPERATURES = [
    { key: 'oil', label: 'Engine oil', baseline: 243 },
    { key: 'intake', label: 'Intake air', baseline: 315 },
    { key: 'heat', label: 'Intake above outside', baseline: 387, difference: true },
];

function text(canvas, value, x, baseline, size, color, style) {
    canvas.text(value, x + 2, baseline + 2, size, COLOR.background, style);
    canvas.text(value, x, baseline, size, color, style);
}

function measurement(canvas, value, unit, baseline, size, color) {
    const unitWidth = unit ? canvas.textWidth(unit, SIZE.unit, RIGHT_LABEL) + 10 : 0;
    const valueWidth = canvas.textWidth(value, size, RIGHT_VALUE);
    const fittedSize = size * Math.min(1, 132 / Math.max(valueWidth, 1));
    text(canvas, value, RIGHT - unitWidth, baseline, fittedSize, COLOR.text, RIGHT_VALUE);
    if (unit) text(canvas, unit, RIGHT, baseline, SIZE.unit, color, RIGHT_LABEL);
}

function boostBar(canvas, fraction, color) {
    const { y, height, slant } = BOOST_TRACK;
    const width = (RIGHT - LEFT - slant - 2) * fraction;
    if (width < 1) return;
    const corners = [[LEFT + slant + 1, y + 1], [LEFT + slant + width + 1, y + 1],
        [LEFT + width + 1, y + height - 1], [LEFT + 1, y + height - 1]];
    canvas.quad(corners, color);
    canvas.polyline(corners.concat([corners[0]]), 2, color);
}

function drawWidget(snapshot) {
    const values = snapshot || {};
    const { boost, boostMax, units, language } = values;
    const canvas = new Canvas(WIDGET_WIDTH, WIDGET_HEIGHT);
    const sae = units === 'sae';
    const t = translator(language);
    const limit = Number.isFinite(boostMax) && boostMax > 0 ? boostMax : DEFAULT_BOOST_MAX;
    const validBoost = Number.isFinite(boost) && Number.isFinite(toDisplay(boost, 'bar', sae));
    const barColor = METRIC_COLORS.boost;
    const [value, unit] = validBoost ? formatBoost(boost, sae).split(' ') : [MISSING, ''];
    text(canvas, t('Boost'), LEFT, 93, SIZE.gaugeLabel, barColor, LABEL);
    measurement(canvas, value, unit, 101, SIZE.smallGauge, barColor);
    boostBar(canvas, 1, COLOR.track);
    if (validBoost) boostBar(canvas, Math.max(0, Math.min(1, boost / limit)), barColor);
    text(canvas, '0', LEFT, 184, SIZE.scaleTick, COLOR.text, LABEL);
    text(canvas, formatBoost(limit, sae), RIGHT, 184, SIZE.scaleTick, COLOR.text, RIGHT_LABEL);

    TEMPERATURES.forEach(({ key, label, baseline, difference }) => {
        const reading = Number.isFinite(values[key]) ? toDisplay(values[key], '°C', sae, difference) : NaN;
        const valid = Number.isFinite(reading);
        const color = METRIC_COLORS[key];
        canvas.fillRect(LEFT, baseline + 20, RIGHT - LEFT, 2, withAlpha(color, 0.45));
        text(canvas, t(label), LEFT, baseline, SIZE.description, color, LABEL);
        measurement(canvas, valid ? reading.toFixed(0) : MISSING, valid ? displayUnit('°C', sae) : '', baseline, SIZE.faultCode, color);
    });

    return Buffer.from(canvas.d.buffer, canvas.d.byteOffset, canvas.d.byteLength);
}

module.exports = { WIDGET_WIDTH, WIDGET_HEIGHT, drawWidget };
