'use strict';

const { Canvas, rgba, withAlpha } = require('./kit/canvas');
const { COLOR, FONT, METRIC_COLORS } = require('./theme');
const { translator } = require('../data/language');
const { displayUnit, formatBoost, toDisplay } = require('../data/units');

const WIDGET_WIDTH = 600;
const WIDGET_HEIGHT = 440;
const CENTER = WIDGET_WIDTH / 2;
const LEFT = 36;
const RIGHT = WIDGET_WIDTH - LEFT;
const BOOST_COLOR = METRIC_COLORS.boost;
const RAIL = withAlpha(BOOST_COLOR, 0.53);
// Both telemetry paths supply bar and Celsius, independent of the head-unit preference.
const CLUSTER_SAE = true;
const MISSING = '—';
const CENTER_LABEL = { font: FONT.label, align: 'center' };
const CENTER_NUMBER = { font: FONT.number, align: 'center' };
const CENTER_VALUE = { font: FONT.value, align: 'center' };

const IGNITION = METRIC_COLORS.speed;
const BAR_TRACK = withAlpha(IGNITION, 0.21);

const METRICS = [
    { key: 'retard', label: 'Avg pull', unit: '°', accent: COLOR.tabFocus, center: 110, width: 140 },
    { key: 'ethanol', label: 'Ethanol', unit: '%', accent: METRIC_COLORS.flow, center: 261, width: 140 },
    { key: 'heat', label: 'IAT diff', unit: displayUnit('°C', CLUSTER_SAE),
        accent: METRIC_COLORS.intake, center: 450, width: 210 },
];

function fit(canvas, value, size, width, style) {
    return size * Math.min(1, width / Math.max(1, canvas.textWidth(value, size, style)));
}

let wordmark;
function drawWordmark(canvas) {
    if (!wordmark) {
        const masks = require('zlib').gunzipSync(require('fs').readFileSync(__dirname + '/wordmark.gz'));
        const violet = rgba(COLOR.shortcutViolet);
        const data = Buffer.alloc(230 * 49 * 4);
        for (let i = 0; i < data.length; i += 4) {
            const mix = masks[i / 2 + 1] / 255;
            for (let channel = 0; channel < 3; channel++)
                data[i + channel] = Math.round(255 + mix * (violet[channel] - 255));
            data[i + 3] = masks[i / 2];
        }
        wordmark = { w: 230, h: 49, data };
    }
    canvas.image(wordmark, CENTER - 115, 16, 230, 49);
}

function boostReading(values) {
    const boost = Number.isFinite(values.preBoost) ? values.preBoost : values.boost;
    const valid = Number.isFinite(boost) && Number.isFinite(toDisplay(boost, 'bar', CLUSTER_SAE));
    return valid ? formatBoost(boost, CLUSTER_SAE).split(' ')[0] : MISSING;
}

let turbo;
function drawBoost(canvas, values) {
    const reading = boostReading(values);
    if (!turbo) {
        const data = require('zlib').gunzipSync(require('fs').readFileSync(__dirname + '/turbo.gz'));
        turbo = { w: 116, h: 88, data };
    }
    canvas.image(turbo, 140, 70, 116, 88);
    const size = fit(canvas, reading, 94, 182, CENTER_NUMBER);
    const center = 357;
    canvas.text(reading, center, 149, size, COLOR.text, CENTER_NUMBER);
    if (reading !== MISSING) {
        const edge = center + canvas.textWidth(reading, size, CENTER_NUMBER) / 2;
        canvas.text('psi', edge + 10, 148, 26, BOOST_COLOR, { font: FONT.label });
    }
    canvas.fillRect(LEFT, 166, RIGHT - LEFT, 2, RAIL);
}

function signed(value) {
    const fixed = value.toFixed(1);
    return Number(fixed) > 0 ? '+' + fixed : Number(fixed) === 0 ? '0.0' : fixed;
}

// The signed text and bar of each cylinder. A bar is negative when timing is retarded.
function ignitionReadings(values) {
    return Array.from({ length: 6 }, (_, i) => {
        const angle = Array.isArray(values.angles) ? values.angles[i] : null;
        if (!Number.isFinite(angle)) return { text: MISSING, bar: 0 };
        const height = angle && Math.max(1, Math.round(Math.min(30, Math.abs(angle)) * 58 / 30));
        return { text: signed(angle), bar: angle < 0 ? -height : height };
    });
}

function drawIgnition(canvas, values, t) {
    const caption = t('Ignition °');
    canvas.text(caption, CENTER, 204, 26, IGNITION, CENTER_LABEL);
    // Magnitude rises from a common baseline. Color and signed digits show direction.
    const bottom = 274;
    for (const [i, { text, bar }] of ignitionReadings(values).entries()) {
        const center = LEFT + 44 + i * 88;
        canvas.roundRect(center - 20, 216, 40, 58, 4, BAR_TRACK);
        if (bar) {
            const h = Math.abs(bar);
            canvas.roundRect(center - 20, bottom - h, 40, h, Math.min(4, h / 2),
                bar > 0 ? IGNITION : METRIC_COLORS.oil);
        }
        canvas.text(text, center, 313, fit(canvas, text, 32, 72, CENTER_VALUE), COLOR.text, CENTER_VALUE);
    }
}

function metricReading(values, { key, unit }) {
    const raw = values[key];
    const value = key === 'heat' && Number.isFinite(raw) ? toDisplay(raw, '°C', CLUSTER_SAE, true) : raw;
    return !Number.isFinite(value) ? MISSING : (key === 'retard' ? signed(value) : value.toFixed(0)) + unit;
}

function drawMetrics(canvas, values, t) {
    canvas.fillRect(LEFT, 330, RIGHT - LEFT, 1, RAIL);
    for (const x of [185, 336]) canvas.fillRect(x, 344, 1, 77, RAIL);
    for (const metric of METRICS) {
        const { label, accent, center, width } = metric;
        const caption = t(label);
        canvas.text(caption, center, 363, fit(canvas, caption, 25, width, CENTER_LABEL), accent, CENTER_LABEL);
        const text = metricReading(values, metric);
        canvas.text(text, center, 415, fit(canvas, text, 50, width, CENTER_VALUE), COLOR.text, CENTER_VALUE);
    }
}

const FUEL_COLUMNS = [
    { center: 164, accent: BOOST_COLOR, label: 'HPFP',
        actual: 'rail', target: 'railTarget', decimals: 0, lower: 'LPFP', lowerKey: 'lowPsi', lowerColor: METRIC_COLORS.speed },
    { center: 436, accent: COLOR.tabFocus, label: 'Lambda',
        actual: 'lambda', target: 'lambdaTarget', decimals: 2, lower: 'Ethanol', lowerKey: 'ethanol', lowerColor: METRIC_COLORS.flow },
];

function fuelReadings(values, { actual, target, decimals, lowerKey }) {
    const reading = (key, places) => Number.isFinite(values[key]) ? values[key].toFixed(places) : MISSING;
    const lower = reading(lowerKey, 0);
    return { actual: reading(actual, decimals), target: reading(target, decimals),
        lower: lower !== MISSING && lowerKey === 'ethanol' ? lower + '%' : lower };
}

function drawFuel(canvas, values, t) {
    canvas.fillRect(LEFT, 222, RIGHT - LEFT, 1, RAIL);
    canvas.text(t('Target'), CENTER, 284, 25, COLOR.text, CENTER_LABEL);
    canvas.fillRect(LEFT, 330, RIGHT - LEFT, 1, RAIL);
    canvas.fillRect(CENTER, 344, 1, 77, RAIL);
    for (const col of FUEL_COLUMNS) {
        const { center } = col;
        const heading = t(col.label);
        const lower = t(col.lower);
        const { actual, target, lower: value } = fuelReadings(values, col);
        canvas.text(heading, center, 106, fit(canvas, heading, 33, 244, CENTER_LABEL), col.accent, CENTER_LABEL);
        canvas.text(actual, center, 197, fit(canvas, actual, 83, 242, CENTER_NUMBER), COLOR.text, CENTER_NUMBER);
        canvas.text(target, center, 297, fit(canvas, target, 58, 148, CENTER_NUMBER), COLOR.text, CENTER_NUMBER);
        canvas.text(lower, center, 363, fit(canvas, lower, 27, 245, CENTER_LABEL), col.lowerColor, CENTER_LABEL);
        canvas.text(value, center, 415, fit(canvas, value, 50, 240, CENTER_VALUE), COLOR.text, CENTER_VALUE);
    }
}

/** Equal for any two snapshots that drawWidget paints the same way. */
function widgetSignature(snapshot) {
    const values = snapshot || {};
    return JSON.stringify([values.language, values.status, values.fuel === true ? FUEL_COLUMNS.map((col) => fuelReadings(values, col)) :
        [boostReading(values), ignitionReadings(values), METRICS.map((metric) => metricReading(values, metric))]]);
}

function drawWidget(snapshot, canvas = new Canvas(WIDGET_WIDTH, WIDGET_HEIGHT)) {
    const values = snapshot || {};
    canvas.d.fill(0);
    const t = translator(values.language);
    if (values.status) {
        const caption = t(values.status);
        canvas.text(caption, CENTER, 50, fit(canvas, caption, 27, 500, CENTER_LABEL), COLOR.tabFocus, CENTER_LABEL);
    } else drawWordmark(canvas);
    if (values.fuel === true) drawFuel(canvas, values, t);
    else {
        drawBoost(canvas, values);
        drawIgnition(canvas, values, t);
        drawMetrics(canvas, values, t);
    }
    return Buffer.from(canvas.d.buffer, canvas.d.byteOffset, canvas.d.byteLength);
}

module.exports = { WIDGET_WIDTH, WIDGET_HEIGHT, drawWidget, widgetSignature };
