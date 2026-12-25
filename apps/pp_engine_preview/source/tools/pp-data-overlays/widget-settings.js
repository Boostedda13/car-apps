'use strict';

const { readCurrentDisplaySettings } = require('./settings-recovery');
const DisplaySettings = require('../../package/data/display-settings');

async function readWidgetSettings(options, enabled) {
    const saved = await readCurrentDisplaySettings(options);
    const display = new DisplaySettings(saved || {});
    return {
        diagnosticsEnabled: !!saved && (enabled === undefined ? saved.backgroundDiagnostics === undefined || saved.backgroundDiagnostics === true : enabled === true) &&
            (saved.diagnosticsEnabled === undefined || saved.diagnosticsEnabled === true),
        units: display.units,
        language: display.language,
        boostMax: display.scales.boost,
        shiftDestination: display.shiftDestination,
        shiftPointEncouragement: display.shiftPointEncouragement,
        shiftStartRpm: display.shiftStartRpm,
        shiftOptimalRpm: display.shiftOptimalRpm,
    };
}

module.exports = { readWidgetSettings };
