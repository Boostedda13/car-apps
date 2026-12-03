'use strict';

const FRAME_MS = 500;
const FRAME_COUNT = 8;
const START_RPM = 6000;
const RAMP_MS = (FRAME_COUNT - 1) * FRAME_MS;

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
        this.started = null;
        this.finished = false;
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

    update(state, egsPark, alarm) {
        if (this.finished) return null;
        const parked = state && (state.park === true || egsPark === true) && state.park !== false && egsPark !== false;
        if (!parked || state.stopped !== true || !Number.isFinite(state.at) || !(state.at >= state.since)) {
            if (this.started !== null) this.finished = true;
            return null;
        }
        if (this.started === null) this.started = state.at;
        const elapsed = state.at - this.started;
        const end = 2 * RAMP_MS + FRAME_MS;
        if (elapsed < 0 || elapsed > end) {
            this.finished = true;
            return null;
        }
        // Parked playback holds the top for one frame and retraces the same simulated RPMs.
        const step = Math.min(elapsed, RAMP_MS, end - elapsed) / FRAME_MS;
        const rpm = step === FRAME_COUNT - 1 ? alarm : START_RPM + (alarm - START_RPM) * step / (FRAME_COUNT - 1);
        const frame = frameAtRpm(rpm, alarm);
        return frame === null ? null : { frame, rpm };
    }
}

module.exports = { ShiftEncouragement, START_RPM, frameAtRpm };
