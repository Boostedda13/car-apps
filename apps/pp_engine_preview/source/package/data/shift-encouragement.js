'use strict';

const FRAME_MS = 500;
const FRAME_COUNT = 8;
const START_RPM = 6000;

// The same RPM always crosses the same lower-inclusive boundaries in either direction.
function frameAtRpm(rpm, alarm) {
    if (!Number.isFinite(rpm) || !Number.isFinite(alarm) || alarm <= START_RPM || rpm < START_RPM) return null;
    if (rpm >= alarm) return FRAME_COUNT - 1;
    for (let frame = FRAME_COUNT - 2; frame > 0; frame--) {
        if (rpm >= START_RPM + (alarm - START_RPM) * frame / (FRAME_COUNT - 1)) return frame;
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
        // Fourteen steps visit each endpoint once on the way up and back.
        const cycleSteps = 2 * (FRAME_COUNT - 1);
        const step = Math.floor((state.at - this.simulationStarted) / FRAME_MS) % cycleSteps;
        return { frame: Math.min(step, cycleSteps - step) };
    }
}

module.exports = { ShiftEncouragement, START_RPM, frameAtRpm };
