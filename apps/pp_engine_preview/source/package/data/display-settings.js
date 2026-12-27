'use strict';

const { displayUnit, toDisplay, fromDisplay, formatBoost } = require('./units');
const { WIDGET_VIEWS } = require('./widget-views');
const { MAX_RPM, shiftPoints, validShiftDestination, nextShiftDestination } = require('./shift-encouragement');

// [label, native unit, default max, min, max, Metric hold step, SAE hold step]
const SCALES = {
    rpm: ['Engine speed', 'rpm', 8000, 5000, 12000, 100, 100],
    boost: ['Boost', 'bar', 2.5, 0.5, 5, 1, 5],
    power: ['Power', 'hp', 500, 200, 1500, 10, 10],
    torque: ['Torque', 'Nm', 700, 300, 1500, 10, 10],
    oil: ['Engine oil', '°C', 150, 100, 180, 5, 10],
    coolant: ['Coolant', '°C', 130, 100, 160, 5, 10],
    intake: ['Intake air', '°C', 80, 40, 120, 5, 10],
    heat: ['Above outside', '°C', 80, 40, 120, 5, 10],
};
const LIMITS = new Set(['rpm', 'boost', 'oil', 'coolant', 'intake', 'heat']);
const LEVELS = ['warn', 'alarm'];
const finite = Number.isFinite;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function display(value, unit, sae, difference = false) {
    if (unit === 'bar') return formatBoost(value, sae);
    return toDisplay(value, unit, sae, difference).toFixed(0) + ' ' + displayUnit(unit, sae);
}

class DisplaySettings {
    constructor(saved) {
        this.scales = {};
        this.thresholds = {};
        for (const [key, [, , fallback, min, max]] of Object.entries(SCALES)) {
            const value = saved.scales && saved.scales[key];
            const initial = key === 'heat' ? this.scales.intake : fallback;
            this.scales[key] = finite(value) && value >= min && value <= max ? value : initial;
        }
        for (const key of LIMITS) {
            const source = saved.thresholds && saved.thresholds[key];
            const max = SCALES[key][4];
            const entry = {};
            for (const level of LEVELS) {
                if (!source || !finite(source[level]) || source[level] < 0 || source[level] > max) continue;
                entry[level] = source[level];
                if (source[level + 'Off'] === true) entry[level + 'Off'] = true;
            }
            if (entry.warn > entry.alarm && !entry.warnOff && !entry.alarmOff) entry.warnOff = true;
            if (Object.keys(entry).length) this.thresholds[key] = entry;
        }
        this.units = saved.units === 'sae' || saved.units === 'metric' ? saved.units : undefined;
        this.language = saved.language === 'es' ? 'es' : 'en';
        this.mhdStrip = saved.mhdStrip === true;
        this.shiftPointEncouragement = saved.shiftPointEncouragement === true;
        this.shiftDestination = validShiftDestination(saved.shiftDestination) ? saved.shiftDestination : 'head-unit';
        Object.assign(this, shiftPoints(saved, this.thresholdValue('rpm', 'alarm')));
        this.sae = this.units === 'sae';
        // Every cluster widget is offered until the driver turns it off. One always stays.
        this.clusterWidgets = {};
        for (const name of WIDGET_VIEWS)
            this.clusterWidgets[name] = !(saved.clusterWidgets && saved.clusterWidgets[name] === false);
        if (!this.enabledWidgets.length) this.clusterWidgets[WIDGET_VIEWS[0]] = true;
    }

    get widgetChoices() { return WIDGET_VIEWS.map((name) => ({ name, on: this.clusterWidgets[name] })); }
    get enabledWidgets() { return WIDGET_VIEWS.filter((name) => this.clusterWidgets[name]); }

    get override() { return this.units === undefined ? undefined : this.units === 'sae'; }
    get shiftOnHeadUnit() { return this.shiftPointEncouragement && this.shiftDestination !== 'dash'; }

    saved() {
        return { scales: this.scales, thresholds: this.thresholds, units: this.units, mhdStrip: this.mhdStrip,
            language: this.language, shiftPointEncouragement: this.shiftPointEncouragement, shiftDestination: this.shiftDestination,
            shiftStartRpm: this.shiftStartRpm, shiftOptimalRpm: this.shiftOptimalRpm, clusterWidgets: this.clusterWidgets };
    }

    move(value, unit, difference, step) {
        const displayValue = toDisplay(value, unit, this.sae, difference);
        return Number(fromDisplay(displayValue + step, unit, this.sae, difference).toFixed(9));
    }

    bounds(key, level) {
        const values = this.thresholds[key] || {};
        const max = this.scales[key];
        if (level === 'warn') return [0, !values.alarmOff && finite(values.alarm) ? Math.min(max, values.alarm) : max];
        const min = !values.warnOff && finite(values.warn) ? values.warn : 0;
        return [min, Math.max(max, min)];
    }

    thresholdValue(key, level) {
        const current = (this.thresholds[key] || {})[level];
        if (finite(current)) return current;
        const [min, max] = this.bounds(key, level);
        const value = this.scales[key] * (level === 'warn' ? 0.75 : 0.9);
        return clamp(Number(value.toFixed(SCALES[key][1] === 'bar' ? 2 : 0)), min, max);
    }

    editThreshold(key, level, direction, held) {
        const limits = this.thresholds[key] || {};
        const existing = limits[level];
        const off = level + 'Off';
        const [min, max] = this.bounds(key, level);
        const [, unit, , , , metricStep, saeStep] = SCALES[key];
        if (direction === 'on') {
            if (finite(existing) && !limits[off]) {
                limits[off] = true;
            } else {
                limits[level] = clamp(this.thresholdValue(key, level), min, max);
                delete limits[off];
                this.thresholds[key] = limits;
            }
            return true;
        }
        if (!finite(existing) || limits[off] || (direction !== '+' && direction !== '-')) return false;
        let step = 1;
        if (held) {
            if (key === 'rpm') step = 100;
            else if (unit === 'bar') step = this.sae ? saeStep : metricStep;
            else step = this.sae ? 10 : 5;
        }
        const value = clamp(this.move(existing, unit, key === 'heat', direction === '+' ? step : -step), min, max);
        if (value === existing) return false;
        limits[level] = value;
        return true;
    }

    action(id, held = false, simulate = false) {
        if (id === 'settings:spanish') {
            this.language = this.language === 'es' ? 'en' : 'es';
            return true;
        }
        if (id === 'settings:mhd') {
            this.mhdStrip = !this.mhdStrip;
            return true;
        }
        if (id === 'settings:shift-point-encouragement') {
            this.shiftPointEncouragement = !this.shiftPointEncouragement;
            return true;
        }
        const [key, control, direction] = id.split(':');
        if (key === 'widget') {
            const on = own(this.clusterWidgets, control) && this.clusterWidgets[control];
            if (!own(this.clusterWidgets, control) || (on && this.enabledWidgets.length === 1)) return false;
            this.clusterWidgets[control] = !on;
            return true;
        }
        if (id === 'shift:destination' && (this.shiftPointEncouragement || simulate)) {
            this.shiftDestination = nextShiftDestination(this.shiftDestination);
            return true;
        }
        if (key === 'shift' && this.shiftPointEncouragement && (control === 'start' || control === 'optimal') &&
            (direction === '+' || direction === '-')) {
            const start = control === 'start';
            const field = start ? 'shiftStartRpm' : 'shiftOptimalRpm';
            const step = (held ? 100 : 1) * (direction === '+' ? 1 : -1);
            const value = clamp(this[field] + step, start ? 1 : this.shiftStartRpm + 1,
                start ? this.shiftOptimalRpm - 1 : MAX_RPM);
            if (this[field] === value) return false;
            this[field] = value;
            return true;
        }
        if (key === 'units') {
            const next = id === 'units:toggle' ? (this.sae ? 'metric' : 'sae') : control;
            if ((next !== 'metric' && next !== 'sae') || this.units === next) return false;
            this.units = next;
            this.sae = next === 'sae';
            return true;
        }
        if (LIMITS.has(key) && LEVELS.includes(control)) return this.editThreshold(key, control, direction, held);
        if (!own(SCALES, key) || (control !== '+' && control !== '-')) return false;
        const [, unit, , min, max, metricStep, saeStep] = SCALES[key];
        const step = held ? (this.sae ? saeStep : metricStep) : 1;
        const existing = this.scales[key];
        const value = clamp(this.move(existing, unit, key === 'heat', control === '+' ? step : -step), min, max);
        if (value === existing) return false;
        this.scales[key] = value;
        return true;
    }

    card(key, label, unit, max) {
        const values = this.thresholds[key] || {};
        const limits = LIMITS.has(key) ? LEVELS.map((level) => {
            const [low, high] = this.bounds(key, level);
            const value = values[level];
            const enabled = finite(value) && !values[level + 'Off'];
            return { key: level, enabled, value: enabled ? display(value, unit, this.sae, key === 'heat') : '',
                canMinus: enabled && value > low, canPlus: enabled && value < high };
        }) : [];
        return { key, label, max, limits };
    }

    view() {
        const cards = Object.entries(SCALES).map(([key, [label, unit, , min, max]]) => {
            const value = this.scales[key];
            return this.card(key, label, unit, { value: display(value, unit, this.sae, key === 'heat'), canMinus: value > min, canPlus: value < max });
        });
        const ordered = cards.filter(({ limits }) => limits.length).concat(cards.filter(({ limits }) => !limits.length));
        const view = { sae: this.sae, cards: ordered, mhdStrip: this.mhdStrip,
            shiftPointEncouragement: this.shiftPointEncouragement };
        if (this.shiftPointEncouragement) {
            const canNarrow = this.shiftStartRpm + 1 < this.shiftOptimalRpm;
            view.shiftDestination = this.shiftDestination;
            view.shiftStartRpm = this.shiftStartRpm;
            view.shiftOptimalRpm = this.shiftOptimalRpm;
            view.shiftRpmControls = {
                start: { canMinus: this.shiftStartRpm > 1, canPlus: canNarrow },
                optimal: { canMinus: canNarrow, canPlus: this.shiftOptimalRpm < MAX_RPM },
            };
        }
        return view;
    }
}

module.exports = DisplaySettings;
