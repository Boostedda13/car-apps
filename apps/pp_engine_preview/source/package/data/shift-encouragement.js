'use strict';

const FRAME_MS = 500;
// In ascending order from the configured start to the optimal shift RPM.
const FRAME_FILES = [
    '1.rgba.gz', '2.rgba.gz', '3.rgba.gz', '4.rgba.gz',
    '5.rgba.gz', '6.rgba.gz', '7.rgba.gz', '8.rgba.gz',
];
const FRAME_COUNT = FRAME_FILES.length;
const MAX_RPM = 12000;
const DEFAULT_START = 6000;
const DEFAULT_OPTIMAL = 7200;
const SHIFT_DESTINATIONS = ['head-unit', 'dash', 'both'];

function validShiftDestination(value) {
    return SHIFT_DESTINATIONS.includes(value);
}

function nextShiftDestination(value) {
    return SHIFT_DESTINATIONS[(SHIFT_DESTINATIONS.indexOf(value) + 1) % SHIFT_DESTINATIONS.length];
}

function validRpm(value) {
    return Number.isInteger(value) && value >= 1 && value <= MAX_RPM;
}

function shiftPoints(saved, alarm) {
    const start = validRpm(saved.shiftStartRpm) ? saved.shiftStartRpm : DEFAULT_START;
    const legacyOptimal = validRpm(alarm) && alarm > start ? alarm : DEFAULT_OPTIMAL;
    const optimal = validRpm(saved.shiftOptimalRpm) ? saved.shiftOptimalRpm : legacyOptimal;
    return start < optimal ? { shiftStartRpm: start, shiftOptimalRpm: optimal } :
        { shiftStartRpm: DEFAULT_START, shiftOptimalRpm: DEFAULT_OPTIMAL };
}

// The same RPM always crosses the same lower-inclusive boundaries in either direction.
function frameAtRpm(rpm, start, optimal) {
    if (!Number.isFinite(rpm) || !validRpm(start) || !validRpm(optimal) || optimal <= start || rpm < start) return null;
    if (rpm >= optimal) return FRAME_COUNT - 1;
    for (let frame = FRAME_COUNT - 2; frame > 0; frame--) {
        if (rpm >= start + (optimal - start) * frame / (FRAME_COUNT - 1)) return frame;
    }
    return 0;
}

class ShiftEncouragement {
    constructor() { this.reset(); }

    reset() {
        this.simulationStarted = null;
    }

    simulation(state) {
        if (!state || state.stationary !== true || !Number.isFinite(state.at) || !(state.at >= state.since)) {
            this.simulationStarted = null;
            return null;
        }
        if (this.simulationStarted === null || this.simulationStarted < state.since || this.simulationStarted > state.at) {
            this.simulationStarted = state.at;
        }
        // Visit each endpoint once on the way up and back.
        const cycleSteps = 2 * (FRAME_COUNT - 1);
        const step = Math.floor((state.at - this.simulationStarted) / FRAME_MS) % cycleSteps;
        return { frame: Math.min(step, cycleSteps - step) };
    }
}

module.exports = { ShiftEncouragement, frameAtRpm, shiftPoints, validShiftDestination, nextShiftDestination,
    validRpm, MAX_RPM, FRAME_COUNT, FRAME_FILES };
