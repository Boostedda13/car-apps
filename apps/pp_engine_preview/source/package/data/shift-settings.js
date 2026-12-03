'use strict';

const DEFAULTS = Object.freeze({ on: false, hud: true, start: 4500, flash: 6500 });
const RPM_LIMITS = {
    start: { min: 2000, max: 9000, step: 100 },
    flash: { min: 3000, max: 10000, step: 100 },
};

function validSetting(key, value) {
    if (key === 'on' || key === 'hud') return typeof value === 'boolean';
    if (key !== 'start' && key !== 'flash') return false;
    const range = RPM_LIMITS[key];
    return Number.isInteger(value) && value >= range.min && value <= range.max && value % range.step === 0;
}

function separateThresholds(settings) {
    settings.start = Math.min(settings.start, settings.flash - 500);
    return settings;
}

function parseSettings(saved) {
    const result = Object.assign({}, DEFAULTS);
    if (saved && typeof saved === 'object') {
        for (const key of Object.keys(DEFAULTS)) {
            if (validSetting(key, saved[key])) result[key] = saved[key];
        }
    }
    return separateThresholds(result);
}

function changeSetting(settings, key, value) {
    if (!validSetting(key, value)) return null;
    const next = separateThresholds(Object.assign({}, settings, { [key]: value }));
    return next[key] === settings[key] ? settings : next;
}

module.exports = { DEFAULTS, RPM_LIMITS, parseSettings, changeSetting };
