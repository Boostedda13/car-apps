'use strict';

const { Canvas, rgba } = require('./kit/canvas');
const { COLOR, FONT } = require('./theme');
const { translator } = require('../data/language');
const { toDisplay } = require('../data/units');

const WIDGET_WIDTH = 600;
const WIDGET_HEIGHT = 440;
const CENTER = WIDGET_WIDTH / 2;
// Both telemetry paths supply bar and Celsius, independent of the head-unit preference.
const CLUSTER_SAE = true;
const MISSING = '—';
const CENTER_LABEL = { font: FONT.label, align: 'center' };
const CENTER_NUMBER = { font: FONT.number, align: 'center' };
const LEFT_LABEL = { font: FONT.label, align: 'left' };
const LEFT_NUMBER = { font: FONT.number, align: 'left' };
const CENTER_VALUE = { font: FONT.value, align: 'center' };
const LEFT_VALUE = { font: FONT.value, align: 'left' };

// Widget palette. The owner wants full, saturated colors. Do not use pastel or faded ones.
const ACCENT = '#8c00ff';
const UNLIT = '#2a0057';
const ICON_COLORS = { turbo: ACCENT, fuel: '#00f050', spark: '#ff9900', air: '#00c8ff',
    highPump: '#ff0080', lowPump: '#0a7bff', exhaust: '#ffd500', target: '#ffffff',
    wastegate: '#0a7bff', oilPressure: '#ff9900', piston: ACCENT, warning: '#ffd500', flag: '#ffffff' };
// The order in which tools/dev/bake-widget-icons.py stores its alpha masks.
const ICONS = ['turbo', 'fuel', 'spark', 'air', 'highPump', 'lowPump', 'exhaust', 'target',
    'wastegate', 'oil', 'coolant', 'gearbox', 'oilPressure', 'piston', 'warning', 'flag'];
const ICON_SIZE = 56;
const SLANT = 0.21;             // digits lean like the logo
const RETARD_ALARM = -3;
const ALARM = '#ff0020';
const CAPTION = '#ffd500';
// Boost climbs leaning slats of 2 psi each, on a fixed 0 to 40 psi scale.
const SLATS = { count: 20, psi: 2, left: 30, pitch: 27.2, width: 21.2, base: 322, low: 34, rise: 184, lean: 0.126 };

function fit(canvas, value, size, width, style) {
    return size * Math.min(1, width / Math.max(1, canvas.textWidth(value, size, style)));
}

let wordmark;
function drawWordmark(canvas) {
    if (!wordmark) wordmark = require('./wordmark').logo();
    canvas.image(wordmark, 24, 20, 214, 46);
}

let icons;
function drawIcon(canvas, name, x, y, color = ICON_COLORS[name]) {
    const pixels = ICON_SIZE * ICON_SIZE;
    if (!icons) icons = require('zlib').gunzipSync(require('fs').readFileSync(__dirname + '/widget-icons.gz'));
    const c = rgba(color), start = ICONS.indexOf(name) * pixels;
    for (let i = 0; i < pixels; i++) {
        const alpha = icons[start + i];
        if (alpha) canvas._blend(x + i % ICON_SIZE, y + Math.floor(i / ICON_SIZE), c, alpha / 255);
    }
}

let scratch;
/** Text leaned to the right around its baseline. The bundled digits are upright. */
function slanted(canvas, value, x, baseline, size, color, style) {
    if (!scratch) scratch = new Canvas(WIDGET_WIDTH, 320);
    scratch.d.fill(0);
    const width = canvas.textWidth(value, size, style);
    const ground = Math.ceil(size * 0.8), rows = Math.min(scratch.h, Math.ceil(size));
    scratch.text(value, x, ground, size, COLOR.text, style);
    const left = Math.floor(style.align === 'center' ? x - width / 2 : x) - 2;
    const right = Math.ceil(left + width) + 4, c = rgba(color);
    for (let row = 0; row < rows; row++) {
        const shift = (ground - row) * SLANT, whole = Math.floor(shift), part = shift - whole;
        const line = row * WIDGET_WIDTH * 4 + 3;
        const at = (column) => column >= 0 && column < WIDGET_WIDTH ? scratch.d[line + column * 4] : 0;
        for (let column = left; column <= right; column++) {
            const alpha = at(column) * (1 - part) + at(column - 1) * part;
            if (alpha) canvas._blend(column + whole, baseline - ground + row, c, alpha / 255);
        }
    }
    return width;
}

function psi(bar) { return Number.isFinite(bar) ? toDisplay(bar, 'bar', CLUSTER_SAE) : NaN; }

function fixed(value, digits) {
    if (!Number.isFinite(value)) return MISSING;
    const text = value.toFixed(digits);
    return Number(text) === 0 ? text.replace('-', '') : text;
}

/** The reading and its unit, or a bare dash. */
function withUnit(value, digits, unit) {
    const text = fixed(value, digits);
    return text === MISSING ? text : text + unit;
}

function celsius(value, difference) {
    return Number.isFinite(value) ? toDisplay(value, '°C', CLUSTER_SAE, difference) : NaN;
}

function signed(value, digits) {
    const text = fixed(value, digits);
    return Number(text) > 0 ? '+' + text : text;
}

function retardReading(value) { return Number.isFinite(value) ? signed(value, 1) + '°' : MISSING; }

/** Intake temperature with its difference from outside. */
function intakeReading(values) {
    const known = Number.isFinite(values.intake) && Number.isFinite(values.heat);
    const heat = known ? fixed(celsius(values.heat, true), 0) : '';
    return { intake: withUnit(celsius(values.intake), 0, '°'), heat: known && heat[0] !== '-' ? '+' + heat : heat };
}

// Each reader returns everything its widget paints, so an unchanged picture is never sent twice.
function dataReadings(values) {
    const map = Number.isInteger(values.map) && !values.status ? values.map : null;
    return Object.assign({
        boost: fixed(psi(values.preBoost), 1), peak: fixed(psi(values.peak), 1), map, changed: map !== null && values.mapChanged === true,
        ethanol: Number.isFinite(values.ethanol) ? 'E' + fixed(values.ethanol, 0) : MISSING,
        retard: retardReading(values.retard), alarm: values.retard <= RETARD_ALARM,
    }, intakeReading(values));
}

// Slats follow the printed values, so equal readings always draw the same picture.
function slatsTo(text, from, step, count) {
    const level = (Number(text) - from) / step;
    return Math.min(count, Math.max(0, Math.round(level * 1000) / 1000 || 0));
}

/** The slat a level ends in, or -1 when there is none. */
function lastSlat(level) { return Math.ceil(level) - 1; }

function drawSlat(width, part, color, fill) {
    const lit = Math.min(width, Math.round(width * Math.max(0, part)));
    if (lit < width - 1) fill(width, UNLIT);
    if (lit > 1) fill(lit, color);
}

function boostSlats(text) { return slatsTo(text, 0, SLATS.psi, SLATS.count); }

/** Rising boost slats. The marked slat is white. */
function drawSlats(canvas, level, marked) {
    const top = (x) => SLATS.base - SLATS.low - SLATS.rise * Math.pow((x - SLATS.left) / (SLATS.count * SLATS.pitch), 1.7);
    for (let i = 0; i < SLATS.count; i++) {
        const left = SLATS.left + i * SLATS.pitch;
        drawSlat(SLATS.width, i === marked ? 1 : level - i, i === marked ? COLOR.text : ACCENT, (width, color) => {
            const right = left + width, y0 = top(left), y1 = top(right);
            canvas.convex([[left, SLATS.base], [right, SLATS.base],
                [right + (SLATS.base - y1) * SLATS.lean, y1], [left + (SLATS.base - y0) * SLATS.lean, y0]], color);
        });
        if (i % 5 === 0) scaleMark(canvas, i);
    }
    scaleMark(canvas, SLATS.count);
}

function scaleMark(canvas, slat) {
    canvas.text(String(slat * SLATS.psi), SLATS.left + slat * SLATS.pitch - 3, 347, 22, COLOR.text, CENTER_LABEL);
}

/** A large number with psi after it. */
function drawPressure(canvas, value, baseline, size, width) {
    const end = slanted(canvas, value, 24, baseline, fit(canvas, value, size, width, LEFT_NUMBER), COLOR.text, LEFT_NUMBER);
    if (value !== MISSING) canvas.text('psi', 24 + end + size * 0.135, baseline + 4, 28, COLOR.text, LEFT_LABEL);
}

function divide(canvas, y = 356) { canvas.fillRect(24, y, 564, 2, ACCENT); }

const TAG_TEXT = 94, TAG_WIDEST = 170;

/** The corner tag. It grows to the left for a longer caption. */
function drawTag(canvas, caption) {
    const width = Math.min(TAG_WIDEST, Math.max(TAG_TEXT, canvas.textWidth(caption, 31, CENTER_LABEL)));
    const left = 465 + TAG_TEXT - width;
    canvas.convex([[left, 18], [576, 18], [565, 66], [left - 11, 66]], ACCENT);
    canvas.text(caption, 515 + (TAG_TEXT - width) / 2, 53, fit(canvas, caption, 31, width, CENTER_LABEL), COLOR.text, CENTER_LABEL);
}

function drawMapChange(canvas, map, t) {
    const caption = t('Map');
    canvas.text(caption, 30, 250, fit(canvas, caption, 104, 235, LEFT_LABEL), COLOR.text, LEFT_LABEL);
    slanted(canvas, String(map), 410, 344, 392, ACCENT, CENTER_NUMBER);
}

/** An icon and its value on the bottom row. Returns where the value ends. */
function rowValue(canvas, icon, x, value, width, color) {
    drawIcon(canvas, icon, x, 368, color);
    return x + 57 + slanted(canvas, value, x + 57, 415, fit(canvas, value, 44, width, LEFT_VALUE), COLOR.text, LEFT_VALUE);
}

function drawIntake(canvas, x, reading) {
    const edge = rowValue(canvas, 'air', x, reading.intake, 86);
    if (reading.heat) canvas.text(reading.heat, edge + 10, 415, fit(canvas, reading.heat, 27, 52, LEFT_VALUE), ICON_COLORS.air, LEFT_VALUE);
}

function drawRow(canvas, icon, value, reading) {
    rowValue(canvas, icon, 22, value, 104);
    rowValue(canvas, 'spark', 196, reading.retard, 122, reading.alarm ? ALARM : undefined);
    drawIntake(canvas, 384, reading);
}

function drawData(canvas, reading, t) {
    if (reading.changed) drawMapChange(canvas, reading.map, t);
    else {
        // The peak of the last pull shows once boost has left its slat.
        const level = boostSlats(reading.boost), peak = lastSlat(boostSlats(reading.peak));
        drawSlats(canvas, level, peak > lastSlat(level) ? peak : -1);
        if (reading.map !== null) drawTag(canvas, t('Map') + ' ' + reading.map);
        drawPressure(canvas, reading.boost, 178, 124, 305);
        drawIcon(canvas, 'turbo', 30, 190);
        canvas.text(t('Peak').toLowerCase() + ' ' + reading.peak, 98, 228, 28, COLOR.text, LEFT_LABEL);
    }
    divide(canvas);
    drawRow(canvas, 'fuel', reading.ethanol, reading);
}

function boostReadings(values) {
    return Object.assign({ boost: fixed(psi(values.preBoost), 1), target: fixed(psi(values.boostTarget), 1),
        wastegate: withUnit(values.wastegate, 0, '%'),
        retard: retardReading(values.retard), alarm: values.retard <= RETARD_ALARM }, intakeReading(values));
}

function drawBoost(canvas, reading) {
    drawSlats(canvas, boostSlats(reading.boost), lastSlat(boostSlats(reading.target)));
    drawPressure(canvas, reading.boost, 178, 124, 305);
    drawIcon(canvas, 'target', 30, 190);
    slanted(canvas, reading.target, 96, 234, fit(canvas, reading.target, 46, 110, LEFT_VALUE), COLOR.text, LEFT_VALUE);
    divide(canvas);
    drawRow(canvas, 'wastegate', reading.wastegate, reading);
}

/** Leaning slats of equal height. The marked slat is white. */
function drawBar(canvas, bar, y, color, level, marked) {
    const { count, left, pitch, width, height } = bar;
    for (let i = 0; i < count; i++) {
        const x = left + i * pitch;
        drawSlat(width, i === marked ? 1 : level - i, i === marked ? COLOR.text : color, (part, paint) => canvas.convex(
            [[x, y + height], [x + part, y + height], [x + part + height * SLANT, y], [x + height * SLANT, y]], paint));
    }
}

const FUEL_ROWS = [
    { icon: 'highPump', top: 84, actual: 'rail', target: 'railTarget', decimals: 0, from: 0, step: 500 },
    { icon: 'exhaust', top: 214, actual: 'lambda', target: 'lambdaTarget', decimals: 2, from: 0.6, step: 0.05 },
];
const FUEL_BAR = { count: 12, left: 356, pitch: 18.8, width: 13.8, height: 46 };

function fuelReadings(values) {
    const ethanol = fixed(values.ethanol, 0);
    return { rows: FUEL_ROWS.map((row) => [fixed(values[row.actual], row.decimals), fixed(values[row.target], row.decimals)]),
        low: fixed(values.lowPsi, 0), ethanol: ethanol === MISSING ? ethanol : 'E' + ethanol };
}

function drawFuel(canvas, reading) {
    FUEL_ROWS.forEach(({ icon, top, from, step }, i) => {
        const [actual, target] = reading.rows[i];
        drawIcon(canvas, icon, 24, top + 19);
        slanted(canvas, actual, 100, top + 82, fit(canvas, actual, 94, 236, LEFT_NUMBER), COLOR.text, LEFT_NUMBER);
        // The white slat is the target.
        drawBar(canvas, FUEL_BAR, top + 26, ICON_COLORS[icon], slatsTo(actual, from, step, FUEL_BAR.count),
            lastSlat(slatsTo(target, from, step, FUEL_BAR.count)));
        drawIcon(canvas, 'target', 352, top + 72);
        slanted(canvas, target, 410, top + 114, fit(canvas, target, 38, 160, LEFT_VALUE), COLOR.text, LEFT_VALUE);
    });
    divide(canvas);
    rowPressure(canvas, 'lowPump', reading.low);
    rowValue(canvas, 'fuel', 330, reading.ethanol, 150);
}

/** A pressure with its unit in the first place of a two-value bottom row. */
function rowPressure(canvas, icon, value) {
    const edge = rowValue(canvas, icon, 22, value, 120);
    if (value !== MISSING) canvas.text('psi', edge + 14, 415, 24, COLOR.text, LEFT_LABEL);
}

// Celsius. Below ready is cold. From hot the row is red.
const HEAT_ROWS = [
    { key: 'oil', ready: 70, hot: 125 },
    { key: 'coolant', ready: 70, hot: 115 },
    { key: 'gearbox', ready: 50, hot: 115 },
];
const COLD = '#0a7bff', READY = '#00f050';
// 60 to 270 °F.
const HEAT_BAR = { count: 14, left: 300, pitch: 20.1, width: 15, height: 46, from: 60, step: 15 };

function heatReadings(values) {
    return Object.assign({ pressure: fixed(psi(values.oilPressure), 0), rows: HEAT_ROWS.map(({ key, ready, hot }) => {
        const value = values[key];
        return [fixed(celsius(value), 0), !Number.isFinite(value) ? ACCENT : value >= hot ? ALARM : value >= ready ? READY : COLD];
    }) }, intakeReading(values));
}

function drawHeat(canvas, reading) {
    reading.rows.forEach(([text, color], i) => {
        const top = 84 + i * 89;
        drawIcon(canvas, HEAT_ROWS[i].key, 24, top + 4, color);
        const width = slanted(canvas, text, 98, top + 60, fit(canvas, text, 74, 144, LEFT_NUMBER), COLOR.text, LEFT_NUMBER);
        if (text !== MISSING) slanted(canvas, '°', 100 + width, top + 60, 60, COLOR.text, LEFT_VALUE);
        drawBar(canvas, HEAT_BAR, top + 12, color, slatsTo(text, HEAT_BAR.from, HEAT_BAR.step, HEAT_BAR.count), -1);
    });
    divide(canvas);
    rowPressure(canvas, 'oilPressure', reading.pressure);
    drawIntake(canvas, 330, reading);
}

const CYLINDERS = 6;
// Each column hangs from the top. A full column is 5 degrees pulled.
const KNOCK = { left: 30, pitch: 93, width: 66, top: 146, height: 108, lean: 0.12, full: 5 };

function knockReadings(values) {
    const angles = Array.isArray(values.cylinders) ? values.cylinders : [];
    const cylinder = Number.isInteger(values.worstCylinder) && Number.isFinite(values.worst) ? '#' + values.worstCylinder : '';
    return { angles: Array.from({ length: CYLINDERS }, (_, i) => Number.isFinite(angles[i]) ? signed(angles[i], 1) : MISSING),
        boost: fixed(psi(values.preBoost), 1), retard: retardReading(values.retard), alarm: values.retard <= RETARD_ALARM,
        worst: retardReading(values.worst), worstAlarm: values.worst <= RETARD_ALARM, cylinder };
}

function drawKnock(canvas, reading) {
    const { left, pitch, width, top, height, lean, full } = KNOCK;
    const bottom = top + height;
    reading.angles.forEach((text, i) => {
        const x = left + i * pitch, alarm = Number(text) <= RETARD_ALARM, middle = x + width / 2;
        const depth = Math.round(height * Math.min(1, Math.max(0, -Number(text) / full || 0)));
        const column = (from, to, color) => canvas.convex([[x + (bottom - to) * lean, to], [x + width + (bottom - to) * lean, to],
            [x + width + (bottom - from) * lean, from], [x + (bottom - from) * lean, from]], color);
        drawIcon(canvas, 'piston', Math.round(middle + height * lean - 21), 82, alarm ? ALARM : undefined);
        column(top, bottom, UNLIT);
        if (depth) column(top, top + depth, alarm ? ALARM : ACCENT);
        const size = fit(canvas, text, 32, 74, CENTER_VALUE);
        slanted(canvas, text, middle - 2, 290, size, alarm ? ALARM : COLOR.text, CENTER_VALUE);
        canvas.text(String(i + 1), middle, 338, 26, COLOR.text, CENTER_LABEL);
    });
    divide(canvas);
    rowValue(canvas, 'turbo', 22, reading.boost, 104);
    rowValue(canvas, 'spark', 196, reading.retard, 112, reading.alarm ? ALARM : undefined);
    const edge = rowValue(canvas, 'warning', 374, reading.worst, 104, reading.worstAlarm ? ALARM : undefined);
    if (reading.cylinder) canvas.text(reading.cylinder, edge + 12, 415, 27, reading.worstAlarm ? ALARM : ICON_COLORS.warning, LEFT_VALUE);
}

const PULL_RPM_STEP = 50;

function pullReadings(values) {
    const pull = values.pull;
    if (!pull) return null;
    const known = Number.isFinite(pull.from) && Number.isFinite(pull.to);
    const rpm = (value) => Math.round(value / PULL_RPM_STEP) * PULL_RPM_STEP;
    const rise = fixed(celsius(pull.intakeRise, true), 0);
    return { peak: fixed(psi(pull.peak), 1), rpm: known ? rpm(pull.from) + ' to ' + rpm(pull.to) + ' rpm' : MISSING,
        retard: retardReading(pull.retard), alarm: pull.retard <= RETARD_ALARM, rail: fixed(pull.railDrop, 0),
        lambda: fixed(pull.lambda, 2), rise: rise === MISSING ? rise : (rise[0] === '-' ? '' : '+') + rise + '°' };
}

function drawPull(canvas, reading, t) {
    if (!reading) {
        drawIcon(canvas, 'flag', 30, 178);
        const caption = t('No pull yet'), hint = t('Starts above 10 psi');
        canvas.text(caption, 104, 226, fit(canvas, caption, 56, 470, LEFT_LABEL), COLOR.text, LEFT_LABEL);
        canvas.text(hint, 104, 274, fit(canvas, hint, 30, 470, LEFT_LABEL), ICON_COLORS.air, LEFT_LABEL);
        return;
    }
    drawPressure(canvas, reading.peak, 196, 138, 340);
    drawIcon(canvas, 'turbo', 486, 104);
    canvas.text(t('Peak').toLowerCase(), 512, 196, 28, COLOR.text, CENTER_LABEL);
    drawIcon(canvas, 'flag', 26, 226);
    canvas.text(t(reading.rpm), 98, 265, 31, COLOR.text, LEFT_LABEL);
    divide(canvas, 300);
    [['spark', reading.retard, 'avg', reading.alarm ? ALARM : ICON_COLORS.spark], ['highPump', reading.rail, 'psi'],
        ['exhaust', reading.lambda, 'lean'], ['air', reading.rise, 'IAT']].forEach(([icon, value, caption, color], i) => {
        const x = 24 + i * 143, paint = color || ICON_COLORS[icon], label = t(caption);
        drawIcon(canvas, icon, x, 314, paint);
        canvas.text(label, x + 62, 352, fit(canvas, label, 24, 72, LEFT_LABEL), paint, LEFT_LABEL);
        slanted(canvas, value, x + 2, 418, fit(canvas, value, 46, 118, LEFT_VALUE), COLOR.text, LEFT_VALUE);
    });
}

// PP DATA draws its own tag: the active map.
const VIEWS = new Map([
    ['ppdata', { read: dataReadings, draw: drawData }],
    ['ppfuel', { read: fuelReadings, draw: drawFuel, tag: 'Fuel' }],
    ['ppboost', { read: boostReadings, draw: drawBoost, tag: 'Boost' }],
    ['ppheat', { read: heatReadings, draw: drawHeat, tag: 'Heat' }],
    ['ppknock', { read: knockReadings, draw: drawKnock, tag: 'Knock' }],
    ['pppull', { read: pullReadings, draw: drawPull, tag: 'Last pull' }],
]);

function viewOf(values) { return VIEWS.get(values.view) || VIEWS.get('ppdata'); }

/** Equal for any two snapshots that drawWidget paints the same way. */
function widgetSignature(snapshot) {
    const values = snapshot || {}, view = viewOf(values);
    return JSON.stringify([view.tag, values.language, values.status, view.read(values)]);
}

function drawWidget(snapshot, canvas = new Canvas(WIDGET_WIDTH, WIDGET_HEIGHT)) {
    const values = snapshot || {}, view = viewOf(values);
    canvas.d.fill(0);
    const t = translator(values.language);
    if (values.status) {
        const caption = t(values.status);
        canvas.text(caption, CENTER, 50, fit(canvas, caption, 27, 500, CENTER_LABEL), CAPTION, CENTER_LABEL);
    } else {
        drawWordmark(canvas);
        if (view.tag) drawTag(canvas, t(view.tag));
    }
    view.draw(canvas, view.read(values), t);
    return Buffer.from(canvas.d.buffer, canvas.d.byteOffset, canvas.d.byteLength);
}

module.exports = { WIDGET_WIDTH, WIDGET_HEIGHT, drawWidget, widgetSignature };
