'use strict';

const { readCurrentDisplaySettings } = require('./settings-recovery');
const DisplaySettings = require('../../package/data/display-settings');

async function readWidgetSettings(options) {
    const saved = await readCurrentDisplaySettings(options);
    const display = new DisplaySettings(saved || {});
    return {
        language: display.language,
        shiftDestination: display.shiftDestination,
        shiftPointEncouragement: display.shiftPointEncouragement,
        shiftStartRpm: display.shiftStartRpm,
        shiftOptimalRpm: display.shiftOptimalRpm,
        widgets: display.enabledWidgets,
    };
}

module.exports = { readWidgetSettings };
