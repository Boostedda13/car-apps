'use strict';

const DEFAULT_SETTINGS = Object.freeze({ enabled: false, m1: 'sport', m2: 'sport', off: 'road', bootSport: false });
const MODES = ['road', 'sport', 'track'];
const PROVIDER_REASONS = ['power-provider', 'vehicle-condition', 'm-drive', 'm-drive-interface'];
const SETTLE_MS = 300;
const VERIFY_MS = 1200;
const READ_BUSY = 'read-busy';
const READ_RETRY_MS = 100;
const PANEL_PULSE_MS = 250;
const STARTUP_WINDOW_MS = 8000;
// A provider can repeat the last drive's selection right after a start.
const LEFTOVER_MS = 2000;
const MAX_DISPATCH_DELAY_MS = 2500;
const MAX_LOG_LINES = 100;

function settingPatch(key, value) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) return null;
    const valid = typeof DEFAULT_SETTINGS[key] === 'boolean' ? typeof value === 'boolean' : MODES.includes(value);
    return valid ? { [key]: value } : null;
}

function parseSettings(value) {
    const settings = { ...DEFAULT_SETTINGS };
    if (value && typeof value === 'object') {
        for (const key of Object.keys(settings)) {
            if (Object.prototype.hasOwnProperty.call(value, key)) Object.assign(settings, settingPatch(key, value[key]));
        }
    }
    return settings;
}

function createMMode(onState, requestMode, { setTimeout: set = setTimeout, clearTimeout: clear = clearTimeout,
    clock = Date.now, log = () => {} } = {}) {
    let logged = 0;
    // Button presses are rare. The cap keeps a flapping provider out of the journal.
    function note(line) {
        if (logged++ < MAX_LOG_LINES) log(line);
    }
    let settings = parseSettings();
    let ready = null;
    let providerReason = null;
    let awake = null;
    let active = null;
    let mode = null;
    let setupSource = null;
    let split = false;
    let panel = [null, null, null];
    let firstPanelAt = null;
    let neutralPulseAt = null;
    let standard = null;
    let startupAt = null;
    let status = 'checking';
    let closed = false;
    let timer = null;
    let intent = null;
    let inFlight = null;
    let lastSnapshot = null;
    // The car starts every drive with both setups off and the ROAD display. These outlive a lost
    // worker or provider, which must not turn a setup that was already on into a new press.
    let driving = false;
    let lastSetup = null;       // the last setup known in this drive
    let parkedOff = false;      // the last drive ended with both setups confirmed off
    let listeningSince = null;

    function beginDrive() {
        parkedOff = lastSetup === 0;
        lastSetup = null;
        listeningSince = null;
    }

    /** The first selection of a drive is a press, unless it may be left over from the last one. */
    function newThisDrive() {
        if (active !== null || lastSetup > 0 || listeningSince === null) return false;
        return parkedOff || clock() - listeningSince >= LEFTOVER_MS;
    }

    function capability() {
        if (closed || ready === false || awake === false) return 'unavailable';
        if (!ready || active === null) return 'checking';
        return split ? 'split' : 'shared';
    }

    function view() {
        const snapshot = { settings: { ...settings }, capability: capability(), active, mode, status };
        if (status === 'checking' || status === 'unavailable') {
            if (!ready && providerReason) snapshot.reason = providerReason;
            else if (ready && awake !== true) snapshot.reason = awake === false ? 'drive-ready' : 'vehicle-condition';
            else if (ready && active === null) snapshot.reason = 'setup';
            else if (ready && mode === null) snapshot.reason = 'mode';
        }
        return snapshot;
    }

    function publish() {
        if (closed) return;
        const snapshot = view();
        const signature = JSON.stringify(snapshot);
        if (signature !== lastSnapshot) {
            lastSnapshot = signature;
            onState(snapshot);
        }
    }

    function clearIntent() {
        firstPanelAt = null;
        neutralPulseAt = null;
        if (timer !== null) clear(timer);
        timer = null;
        intent = null;
    }

    function hasLiveState() {
        return ready === true && awake === true && mode !== null && setupSource !== null;
    }

    function idleStatus() {
        if (capability() === 'unavailable') return 'unavailable';
        return hasLiveState() ? 'ready' : 'checking';
    }

    function resetObservations() {
        clearIntent();
        active = null;
        mode = null;
        setupSource = null;
        split = false;
        panel = [null, null, null];
        standard = null;
        startupAt = null;
        status = idleStatus();
    }

    function schedule(job, delay, run) {
        if (timer !== null) clear(timer);
        job.due = clock() + delay;
        const handle = set(() => {
            if (intent !== job || timer !== handle) return;
            timer = null;
            run(job);
        }, delay);
        timer = handle;
    }

    function feedbackRemaining(job) {
        const remaining = job ? job.confirmBy - clock() : 0;
        return remaining > 0 && remaining <= MAX_DISPATCH_DELAY_MS ? remaining : 0;
    }

    function finishIntent(nextStatus) {
        clearIntent();
        status = nextStatus;
        publish();
    }

    function completeSuperseded(job, result) {
        if (!intent) return;
        if (intent.previous !== job) {
            if (timer === null) dispatch(intent);
            return;
        }
        // An early display change might be manual. Attribute it to the old press only
        // after the worker confirms submission and while its confirmation window is open.
        const submitted = result !== false && result !== READ_BUSY;
        if (!feedbackRemaining(job) || (intent.observedPrevious && !submitted)) {
            finishIntent(idleStatus());
            return;
        }
        if (result === false && intent.target === job.target) {
            finishIntent('request-failed');
            return;
        }
        if (result === READ_BUSY && intent.target === job.target) intent.attempts--;
        if (!submitted || intent.observedPrevious) intent.previous = null;
        schedule(intent, Math.max(SETTLE_MS, feedbackRemaining(intent.previous)), dispatch);
    }

    function completeRequest(job, result, reason) {
        inFlight = null;
        if (result === false) note(job.target + ' request failed' + (reason ? ': ' + reason : ''));
        job.confirmBy = clock() + Math.min(feedbackRemaining(job), VERIFY_MS);
        if (intent !== job) {
            completeSuperseded(job, result);
            return;
        }
        if (result !== false && !feedbackRemaining(job)) {
            finishIntent(idleStatus());
            return;
        }
        if (result === READ_BUSY) {
            // No button request was submitted. Keep this intent in the controller so
            // configuration changes, newer selections and lost vehicle state can cancel it.
            job.attempts--;
            if (job.readDeadline === null) job.readDeadline = job.due + MAX_DISPATCH_DELAY_MS;
            const remaining = job.readDeadline - clock();
            if (remaining > 0 && remaining <= MAX_DISPATCH_DELAY_MS) {
                schedule(job, Math.min(READ_RETRY_MS, remaining), dispatch);
                return;
            }
            result = false;
        }
        job.readDeadline = null;
        if (result === false) {
            finishIntent('request-failed');
            return;
        }
        schedule(job, VERIFY_MS, dispatch);
    }

    function dispatch(job) {
        if (closed || intent !== job) return;
        if (job.previous && job.previous === inFlight) {
            // The superseded request outlasted its confirmation window.
            finishIntent(idleStatus());
            return;
        }
        job.previous = null;
        if (inFlight) return;
        const missedDeadline = Math.abs(clock() - job.due) > MAX_DISPATCH_DELAY_MS;
        const enabled = job.startup === null ? settings.enabled : settings.bootSport && standard === true &&
            startupWindowOpen(job.startup);
        if (!hasLiveState() || !enabled || missedDeadline) {
            finishIntent(idleStatus());
            return;
        }
        if (job.readDeadline !== null && clock() >= job.readDeadline) {
            completeRequest(job, false);
            return;
        }
        if (mode === job.target) {
            finishIntent('unchanged');
            return;
        }
        if (job.attempts >= 2) {
            finishIntent('request-failed');
            return;
        }
        job.attempts++;
        job.confirmBy = clock() + MAX_DISPATCH_DELAY_MS;
        inFlight = job;
        if (job.readDeadline === null) note('requesting ' + job.target);
        status = 'requested';
        try {
            Promise.resolve(requestMode(job.target)).then(result => completeRequest(job, result),
                error => completeRequest(job, false, String(error && error.message || error).slice(0, 80)));
        } catch (error) {
            completeRequest(job, false);
        }
        publish();
    }

    function plan(target, startup = null) {
        if (intent && intent.waitingForModeAt === undefined && intent.target === target && intent.startup === startup) return;
        const previous = intent && (intent.previous || (intent.attempts > 0 && intent));
        const remaining = feedbackRemaining(previous);
        clearIntent();
        status = idleStatus();
        if (startup === null ? !settings.enabled : !settings.bootSport) return;
        if (!hasLiveState()) {
            // A verified live selection can precede the first display-mode report after wake.
            // The initial restored setup is a baseline and never calls plan().
            if (startup === null && target !== 'track' && ready && awake === true && setupSource && mode === null) {
                intent = { target, startup: null, waitingForModeAt: clock() };
                schedule(intent, MAX_DISPATCH_DELAY_MS, () => finishIntent(idleStatus()));
            }
            return;
        }
        if (target === 'track') status = mode === target ? 'unchanged' : 'use-factory-track';
        else if (target === mode && !remaining) status = 'unchanged';
        else {
            // Let the last submitted button press settle before interpreting its feedback.
            // A later setup mapping can already match the screen while that press is in flight.
            intent = { target, startup, attempts: remaining && previous.target === target ? previous.attempts : 0,
                previous: remaining ? previous : null, readDeadline: null };
            schedule(intent, Math.max(SETTLE_MS, remaining), dispatch);
        }
    }

    function setup(next, separate, source) {
        if (!separate && next === 2) next = 1;
        lastSetup = next;
        if (setupSource === 'panel' && source === 'absolute' && active === next && split === separate) {
            // The authoritative source corroborates the already observed selection.
            setupSource = source;
            firstPanelAt = neutralPulseAt = null;
        } else if (active === null || setupSource !== source || split !== separate) {
            clearIntent();
            active = next;
            split = separate;
            setupSource = source;
            status = idleStatus();
        } else if (active !== next) {
            active = next;
            startupAt = null;
            plan(settings[next === 0 ? 'off' : next === 2 ? 'm2' : 'm1']);
        }
    }

    function panelEvent({ button, active: selected, afterNeutralAt, beforePanelAt }) {
        if (setupSource === 'absolute' || ![1, 2].includes(button) || typeof selected !== 'boolean') return;
        const other = 3 - button;
        const firstSelection = setupSource === null && panel[button] === null && selected;
        const knownActivation = setupSource === null && panel[button] === false && selected;
        const firstOfDrive = selected && newThisDrive();
        const corroborated = beforePanelAt === undefined || (neutralPulseAt !== null && beforePanelAt === neutralPulseAt);
        neutralPulseAt = null;
        firstPanelAt = null;
        panel[button] = selected;
        if (selected) {
            panel[other] = false;
            setup(button, true, 'panel');
            // An explicit inactive→active report for this button establishes its first transition,
            // even on firmware that has never sent the other button's starting state.
            if (knownActivation || firstOfDrive) {
                if (firstOfDrive) note('first M' + button + ' of this drive');
                startupAt = null;
                plan(settings[button === 1 ? 'm1' : 'm2']);
            } else if (firstSelection && corroborated && settings.enabled && hasLiveState() && Number.isFinite(afterNeutralAt)) {
                firstPanelAt = afterNeutralAt;
            } else if (firstSelection) note('M' + button + ' was already selected' + (listeningSince === null ? '' :
                ' ' + (clock() - listeningSince) + ' ms after the start') + ', used as the starting state');
        } else if (panel[other] === false) setup(0, true, 'panel');
    }

    function reportMode(next) {
        if (!MODES.includes(next) || next === mode) return;
        firstPanelAt = null;
        const previous = mode;
        if (previous !== null) neutralPulseAt = null;
        mode = next;
        if (intent && intent.waitingForModeAt !== undefined) {
            const { target, waitingForModeAt } = intent;
            const age = clock() - waitingForModeAt;
            clearIntent();
            status = idleStatus();
            if (age >= 0 && age < MAX_DISPATCH_DELAY_MS && next !== 'track') plan(target);
        } else if (intent && next === intent.target) {
            if (intent.attempts) note(next + ' confirmed');
            status = intent.attempts ? 'ready' : 'unchanged';
            clearIntent();
        } else if (intent && intent.previous && next === intent.previous.target && feedbackRemaining(intent.previous)) {
            // Recheck the latest selection after feedback matching our superseded press.
            if (inFlight === intent.previous) intent.observedPrevious = true;
            else {
                intent.previous = null;
                schedule(intent, SETTLE_MS, dispatch);
            }
        } else if (intent && previous !== null) {
            clearIntent();
            status = idleStatus();
        } else if (status === 'checking' || status === 'request-failed' ||
            (status === 'use-factory-track' && next === 'track')) {
            status = idleStatus();
        }
    }

    function reportCluster(next) {
        if (next !== null && typeof next !== 'boolean') return;
        standard = next;
        if (next === null) startupAt = null;
        if (next !== true && intent && intent.startup !== null) {
            clearIntent();
            status = idleStatus();
        }
    }

    function startupWindowOpen(startedAt) {
        const age = clock() - startedAt;
        return age >= 0 && age <= STARTUP_WINDOW_MS;
    }

    function checkStartup() {
        if (startupAt === null) return;
        if (!startupWindowOpen(startupAt)) startupAt = null;
        if (startupAt === null || !ready || awake !== true || standard !== true || active !== 0 || mode === null) return;
        const startedAt = startupAt;
        startupAt = null;
        if (!intent && !inFlight) plan('sport', startedAt);
    }

    function event(message) {
        if (closed || !message || typeof message !== 'object') return;
        const { type } = message;
        if (type === 'availability' && typeof message.ready === 'boolean') {
            providerReason = !message.ready && PROVIDER_REASONS.includes(message.reason) ? message.reason : null;
            if (ready !== message.ready) {
                ready = message.ready;
                if (!ready) {
                    awake = null;
                    resetObservations();
                }
                status = idleStatus();
            }
        } else if (type === 'vehicle' && typeof message.awake === 'boolean') {
            if (message.awake && !driving) beginDrive();
            driving = message.awake;
            if (awake !== message.awake) {
                const waking = awake === false && message.awake;
                awake = message.awake;
                if (!awake || waking) resetObservations();
                if (waking) startupAt = clock();
                if (status === 'checking') status = idleStatus();
            }
            if (ready && awake && listeningSince === null) listeningSince = clock();
        } else if (ready && awake !== false) {
            if (type === 'setup' && [0, 1, 2].includes(message.active) && typeof message.split === 'boolean') {
                setup(message.active, message.split, 'absolute');
            } else if (type === 'panel') panelEvent(message);
            else if (type === 'mode') reportMode(message.mode);
            else if (type === 'cluster') reportCluster(message.standard);
            else if (type === 'pulse') {
                const before = message.beforePanelAt;
                const age = clock() - before;
                neutralPulseAt = setupSource === null && settings.enabled && awake === true && Number.isFinite(before) &&
                    age >= 0 && age <= PANEL_PULSE_MS ? before : null;
                // Only the first explicit selection can need a physical press to corroborate it.
                const at = firstPanelAt;
                firstPanelAt = null;
                const elapsed = clock() - at;
                if (at !== null && message.afterNeutralAt === at && elapsed >= 0 && elapsed <= PANEL_PULSE_MS &&
                    setupSource === 'panel' && message.button === active) {
                    startupAt = null;
                    plan(settings[active === 1 ? 'm1' : 'm2']);
                } else if (at !== null) note('first M' + active + ' press arrived ' + elapsed + ' ms late, used as the starting state');
            }
        }
        checkStartup();
        publish();
    }

    return {
        configure(value) {
            if (closed) return;
            const next = parseSettings(value);
            if (Object.keys(next).some(key => next[key] !== settings[key])) {
                settings = next;
                clearIntent();
                status = idleStatus();
            }
            publish();
        },
        event,
        /** `slept`: the head unit was suspended, so the car has been parked since. */
        disconnected(slept) {
            if (closed) return;
            if (slept === true) driving = false;
            ready = false;
            providerReason = 'worker';
            awake = null;
            resetObservations();
            publish();
        },
        close() {
            closed = true;
            resetObservations();
        },
        view,
    };
}

module.exports = { DEFAULT_SETTINGS, parseSettings, settingPatch, createMMode, PANEL_PULSE_MS, STARTUP_WINDOW_MS, READ_BUSY };
