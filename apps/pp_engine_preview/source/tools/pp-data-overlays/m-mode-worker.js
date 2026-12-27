'use strict';

const { loadDatabase, generateConfigs } = require('./navigation-worker');
const { PANEL_PULSE_MS, STARTUP_WINDOW_MS, READ_BUSY } = require('./m-mode');

const DRIVE = 'de.bmw.infotainment.misc.MDrive';
const POWER = 'de.bmw.infrastructure.VehicleCondition';
const CLUSTER = 'de.bmw.infotainment.vehicle.Vehicle2';
const MODE_BUTTON = 4;
const REQUEST_CODES = Object.freeze({ road: 1, sport: 2 });
const PRESS_MS = 500;
const CALL_MS = 450;
const PULSE_REARM_MS = 1000;
// A provider reports what is already selected right after a wake or subscription.
const SELECTION_QUIET_MS = 2000;
const INIT_RETRY_MS = 750;
const HEARTBEAT_MS = 2000;
const BASELINE_RETRY_MS = 5000;
const MAX_SUBSCRIPTION_RETRY_MS = 60000;
const READ_STALL_MS = 8000;
const WAKE_GAP_MS = 15000;
const MAX_MESSAGES = 16;
const PARKED_CONDITIONS = [1, 2, 3, 5];

const SERVICES = {
    [DRIVE]: {
        id: 0xb51f,
        fields: { statusMConfigurationMDrive: 0x8018, controlDisplayMSystems: 0x8007,
            statusMDriveThree: 0x8005, statusMDriveTwo: 0x8001 },
    },
    [POWER]: { id: 0x1531, fields: { vehicleConditionNoCrc: 0x8002 } },
    [CLUSTER]: { id: 0xb519, fields: { statusDisplayKombi: 0x807c } },
};

const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const has = (record, key) => record && Object.prototype.hasOwnProperty.call(record, key);
const idOf = (entry) => Number(object(entry) ? (entry.id === undefined ? entry.methodId : entry.id) : entry);
const step = (run) => new Promise((resolve, reject) => setImmediate(() => Promise.resolve().then(run).then(resolve, reject)));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const safeName = (name) => typeof name === 'string' && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) &&
    !['constructor', 'prototype'].includes(name.toLowerCase());

function monotonic() {
    const [seconds, nanos] = process.hrtime();
    return seconds * 1000 + nanos / 1000000;
}

function serviceSpec(database, name) {
    const wanted = SERVICES[name];
    const entry = database.interfaces && database.interfaces[name];
    if (!entry || Number(entry.serviceId) !== wanted.id || !entry.version || Number(entry.version.major) !== 1) return null;
    const instances = (database.instanceIDs || {})[name] || {};
    const instance = Object.keys(instances).find((alias) => {
        const value = instances[alias];
        return Number(object(value) ? value.id || value.instanceId : value) === 1;
    });
    if (!instance) return null;
    const attributes = {};
    for (const field of Object.keys(wanted.fields)) {
        const actual = (entry.fields || {})[field];
        if (!actual || idOf(actual.notifier || actual.event) !== wanted.fields[field]) continue;
        const getter = idOf(actual.getter);
        attributes[field] = Number.isInteger(getter) && getter > 0 ? 'rs' : 's';
    }
    const commands = [];
    if (name === DRIVE) {
        for (const [field, properties] of Object.entries(entry.fields || {})) {
            if (safeName(field) && properties && idOf(properties.setter) === MODE_BUTTON) {
                commands.push({ operation: 'setValue', name: field });
            }
        }
        for (const [method, properties] of Object.entries(entry.methods || {})) {
            if (safeName(method) && idOf(properties) === MODE_BUTTON) commands.push({ operation: 'callMethod', name: method });
        }
    }
    const command = commands.length === 1 ? commands[0] : null;
    const methods = [];
    if (command) {
        if (command.operation === 'setValue') attributes[command.name] = 'w';
        else methods.push(command.name);
    }
    if (!Object.keys(attributes).length && !methods.length) return null;
    return { instance, rule: { instances: [instance], attributes, methods }, command };
}

function integerWidth(field) {
    if (!field) return 0;
    if (field.t === 'Enum') return [1, 2, 4].includes(field.w || 4) ? field.w || 4 : 0;
    if (field.t === 'Bool' || field.t === 'Boolean') return 1;
    const width = /^(?:U?Int)(8|16|32)$/.exec(field.t);
    return width ? Number(width[1]) / 8 : 0;
}

function mayUseWidth(field, width) {
    return width > 0 && (field.bw === undefined || Number(field.bw) === width * 8);
}

function modeArguments(schema, code) {
    const source = [3].concat(new Array(12).fill(0), code);
    let next = 0;
    function walk(field, depth) {
        if (!field || depth > 6 || next >= source.length) throw new Error('Unknown BMW M Mode button layout');
        if (field.t === 'Struct' && Array.isArray(field.e) && field.e.length) {
            const fields = {};
            for (const member of field.e) {
                if (!member || !safeName(member.n) || has(fields, member.n)) throw new Error('Invalid BMW M Mode button field');
                fields[member.n] = walk(member, depth + 1);
            }
            return fields;
        }
        if (field.t === 'ArrayF' && Number.isInteger(field.l) && field.l > 0 && field.l <= source.length - next) {
            return Array.from({ length: field.l }, () => walk(field.e, depth + 1));
        }
        if (integerWidth(field) !== 1 || !mayUseWidth(field, 1)) throw new Error('Unexpected BMW M Mode button field width');
        const raw = source[next++];
        if (field.t === 'Enum') {
            const item = Object.keys(field.e || {}).find((name) => field.e[name] === raw);
            if (!item) throw new Error('BMW M Mode button enum is incomplete');
            return item;
        }
        if (field.t === 'Bool' || field.t === 'Boolean') {
            if (raw > 1) throw new Error('BMW M Mode button needs an integer or enum');
            return raw === 1;
        }
        return raw;
    }
    if (!schema || schema.t !== 'Struct') throw new Error('BMW M Mode button needs a typed structure');
    const result = walk(schema, 0);
    if (next !== source.length) throw new Error('BMW M Mode button layout does not match this firmware');
    return result;
}

function commandFor(config, spec) {
    const command = spec.command;
    if (!command) return null;
    const method = command.operation === 'callMethod';
    const descriptor = (method ? config.methods : config.fields) || {};
    const schema = descriptor[command.name];
    if (!schema || idOf(method ? schema : schema.setter) !== MODE_BUTTON) return null;
    try {
        return Object.assign({}, command, {
            presses: { road: modeArguments(schema.schema, REQUEST_CODES.road), sport: modeArguments(schema.schema, REQUEST_CODES.sport) },
            release: modeArguments(schema.schema, 0),
        });
    } catch (error) { return null; }
}

// Resolve a known byte position against BMW's own wire layout before decoding its enum.
// Unknown-width members cannot shift a subsequent field into a known position.
function signalByte(schema, offset) {
    let position = 0;
    function walk(field, path, depth) {
        if (!field || depth > 6) throw new Error('Malformed BMW signal layout');
        if (field.t === 'Struct' && Array.isArray(field.e) && field.e.length) {
            for (const member of field.e) {
                if (!member || !safeName(member.n)) throw new Error('Malformed BMW signal field');
                const result = walk(member, path.concat(member.n), depth + 1);
                if (result) return result;
            }
            return null;
        }
        if (field.t === 'ArrayF' && Number.isInteger(field.l) && field.l > 0 && field.l <= 32) {
            for (let index = 0; index < field.l; index++) {
                const result = walk(field.e, path.concat(index), depth + 1);
                if (result) return result;
            }
            return null;
        }
        const width = integerWidth(field);
        if (!mayUseWidth(field, width) || (position === offset && width !== 1)) throw new Error('Unexpected BMW signal field width');
        if (position === offset) return { path, field };
        position += width;
        if (position > offset) throw new Error('BMW signal offset is not a field boundary');
        return null;
    }
    try {
        const located = walk(schema, [], 0);
        if (!located) return null;
        return (input) => {
            const at = (value) => located.path.reduce((raw, key) => raw == null ? raw : raw[key], value);
            let value = at(input);
            if (value === undefined && has(input, 'value')) value = at(input.value);
            if (located.path.length === 0 && object(value) && has(value, 'value')) value = value.value;
            if (typeof value === 'string' && located.field.t === 'Enum' && has(located.field.e, value)) value = located.field.e[value];
            if (typeof value === 'boolean') value = value ? 1 : 0;
            if (Number.isInteger(value) && value >= 0 && value <= 255) return value;
            return null;
        };
    } catch (error) { return null; }
}

function vehicleQualifier(schema) {
    function field(node, path, depth) {
        if (!node || depth > 6) return null;
        if (node.n === 'qualifierStatusConditionVehicle') return { node, path };
        if (node.t !== 'Struct' || !Array.isArray(node.e)) return null;
        for (const member of node.e) {
            if (!member || !safeName(member.n)) continue;
            const match = field(member, path.concat(member.n), depth + 1);
            if (match) return match;
        }
        return null;
    }
    const qualifier = field(schema, [], 0);
    const valid = ['SIGNALWERT_GUELTIG', 'VALID'];
    if (!qualifier) return () => false;
    return (input) => {
        const at = (value) => qualifier.path.reduce((record, key) => record == null ? record : record[key], value);
        let raw = at(input);
        if (raw === undefined && has(input, 'value')) raw = at(input.value);
        return valid.includes(raw) || (Number.isInteger(raw) && qualifier.node.t === 'Enum' &&
            valid.some((name) => has(qualifier.node.e, name) && qualifier.node.e[name] === raw));
    };
}

function signalsOf(name, config, spec) {
    const signals = {};
    for (const [field, event] of Object.entries(SERVICES[name].fields)) {
        const info = config.fields && config.fields[field];
        if (!info || !spec.rule.attributes[field] || idOf(info.event || info.notifier) !== event) continue;
        const offsets = field === 'controlDisplayMSystems' ? [1, 5] :
            field === 'statusMDriveTwo' ? [0, 1] : field === 'statusMDriveThree' ? [1] :
                field === 'vehicleConditionNoCrc' ? [5] : [0];
        const read = offsets.map((offset) => signalByte(info.schema, offset));
        if (read.every((decode) => decode !== null)) {
            signals[field] = { read, getter: spec.rule.attributes[field] === 'rs' && !!info.getter };
            if (field === 'vehicleConditionNoCrc') signals[field].valid = vehicleQualifier(info.schema);
        }
    }
    return signals;
}

function driverMode(code) {
    return code === 1 ? 'road' : code === 2 ? 'sport' : code === 3 ? 'track' : null;
}

function createModeWorker(database, native, emit, options = {}) {
    const generate = options.generate || generateConfigs;
    const run = options.run || step;
    const wait = options.delay || delay;
    const clock = options.clock || Date.now;
    const pulseClock = options.pulseClock || monotonic;
    const endpoints = new Map();
    const repairs = new Map();
    const repairing = new Map();
    const quietRetries = new Map();
    const snapshot = new Map();
    const panelState = [null, null, null];
    const reading = new Set();
    let ready = false;
    let scanned = false;
    let unavailableReason = '';
    let incompatibleDrive = false;
    let stopped = false;
    let starting;
    let inFlight;
    let pressReleased = null;
    let lastPanel = null;
    let panelPress = null;
    let beforePanelAt = null;
    let quietSince = clock();
    let retrySetupRead = false;
    let lastPulse = -Infinity;
    let lastTick = clock();
    let nextBaselineRead = lastTick + BASELINE_RETRY_MS;
    let wokeAt = null;

    // Discovery and read-only native calls can stall while the JS heartbeat still runs.
    async function monitor(operation) {
        const call = { started: clock() };
        reading.add(call);
        try {
            call.done = Promise.resolve(operation());
            return await call.done;
        } finally { reading.delete(call); }
    }

    function send(event) {
        if (!stopped) emit(event);
    }

    function replay() {
        if (!ready) {
            if (unavailableReason) send({ type: 'availability', ready: false, reason: unavailableReason });
            return;
        }
        send({ type: 'availability', ready: true });
        for (const key of ['vehicle', 'cluster', 'mode', 'setup']) {
            const value = snapshot.get(key);
            if (!value) continue;
            if (value.type !== 'panel') send(value);
            else {
                // Two inactive reports establish Off. A selected button alone establishes M1/M2.
                const selected = panelState.indexOf(true);
                for (const button of [1, 2]) {
                    if (panelState[button] !== null && (selected < 0 || selected === button)) {
                        send({ type: 'panel', button, active: panelState[button] });
                    }
                }
            }
        }
    }

    function report() {
        const drive = endpoints.get(DRIVE);
        const power = endpoints.get(POWER);
        let reason;
        if (!power || !power.online) reason = 'power-provider';
        else if (!power.operational || !snapshot.has('vehicle')) reason = 'vehicle-condition';
        else if (incompatibleDrive) reason = 'm-drive-interface';
        else if (!drive || !drive.online || !drive.operational) reason = 'm-drive';
        const next = !reason;
        if (!next && !scanned && !ready) return;
        if (next === ready && (next || reason === unavailableReason)) return;
        ready = next;
        unavailableReason = reason;
        if (next) replay();
        else send({ type: 'availability', ready: false, reason });
    }

    function update(event, key = event.type, liveEvent = event) {
        const previous = snapshot.get(key);
        if (previous && Object.keys(event).every((field) => previous[field] === event[field])) return;
        snapshot.set(key, event);
        if (event.type === 'panel') {
            panelState[event.button] = event.active;
            if (event.active) panelState[3 - event.button] = false;
        }
        if (ready) send(liveEvent);
    }

    function clearDrive() {
        retrySetupRead = false;
        snapshot.delete('setup');
        snapshot.delete('mode');
        panelState.fill(null);
        lastPanel = panelPress = beforePanelAt = null;
        pressReleased = null;
        lastPulse = -Infinity;
        quietSince = clock();
        const endpoint = endpoints.get(DRIVE);
        if (endpoint) {
            endpoint.connection++;
            endpoint.observed.clear();
        }
    }

    function clearCluster() {
        snapshot.delete('cluster');
        const endpoint = endpoints.get(CLUSTER);
        if (endpoint) {
            endpoint.connection++;
            endpoint.observed.clear();
        }
    }

    function unknownPower() {
        snapshot.delete('vehicle');
        clearCluster();
        clearDrive();
        report();
    }

    function recent(at, now) {
        return Number.isFinite(at) && now >= at && now - at <= PANEL_PULSE_MS;
    }

    // Without any panel report since the wake, a selection that comes this late is new, not left over.
    // It still needs the physical press beside it before it requests a mode.
    function silentSinceWake(now) {
        return lastPanel === null && now - quietSince >= SELECTION_QUIET_MS;
    }

    function modeReport(mode, initial) {
        const old = snapshot.get('mode');
        if (!mode || (initial && old)) return;
        if (old && old.mode !== mode) panelPress = beforePanelAt = null;
        update({ type: 'mode', mode });
    }

    function panelReport(first, code, initial) {
        const mode = first >= 1 && first <= 6 ? driverMode(Math.ceil(first / 2)) : null;
        const known = snapshot.get('mode');
        const firstPress = !initial && silentSinceWake(clock()) && (!known || known.mode === mode);
        // The mode and M-button panel belong to one report. Resolve the mode first.
        modeReport(mode, initial);
        const previous = lastPanel;
        if (!initial || lastPanel === null) lastPanel = code;
        // An idle panel can arrive immediately after the selected panel and before the physical signal.
        if (initial || !mode || (code !== 0 && code !== previous)) panelPress = null;
        if (initial || !mode || ![0, 5, 7].includes(code)) beforePanelAt = null;
        if (![5, 6, 7, 8].includes(code)) return;

        const prior = snapshot.get('setup');
        if (prior && (initial || prior.type === 'setup')) return;
        const event = { type: 'panel', button: code < 7 ? 1 : 2, active: code === 5 || code === 7 };
        if (prior && prior.button === event.button && prior.active === event.active) {
            beforePanelAt = null;
            return;
        }
        const afterNeutral = !initial && ready && (previous === 0 || firstPress) && event.active && mode !== null;
        if (afterNeutral) {
            const now = clock();
            const leading = recent(beforePanelAt, now);
            panelPress = { button: event.button, afterNeutralAt: leading ? beforePanelAt : now };
            const live = Object.assign({}, event, panelPress);
            if (leading) live.beforePanelAt = beforePanelAt;
            // Cached state replay must never carry a previous press.
            update(event, 'setup', live);
            if (leading) {
                send(Object.assign({ type: 'pulse' }, panelPress));
                panelPress = null;
            }
        } else update(event, 'setup');
        beforePanelAt = null;
    }

    function pulseReport(first, qualifier, initial) {
        if (first === 0) { pressReleased = true; return; }
        if (initial || first !== 1 || qualifier !== 1) {
            if (initial && first === 1) pressReleased = false;
            panelPress = beforePanelAt = null;
            return;
        }
        if (pressReleased === false) return;
        // Firmware can send its first qualified high without ever publishing the idle low.
        // That high needs an identified live panel transition. Once seen, it stays held until low.
        const released = pressReleased === true;
        pressReleased = false;
        if (!ready) return;
        const now = clock();
        const setup = snapshot.get('setup');
        if (panelPress && recent(panelPress.afterNeutralAt, now)) {
            send(Object.assign({ type: 'pulse' }, panelPress));
        } else if (((lastPanel === 0 && snapshot.has('mode')) || silentSinceWake(now)) && (!setup || setup.type === 'panel')) {
            // The two notifiers can arrive in either order. This marker alone identifies no button.
            beforePanelAt = now;
            send({ type: 'pulse', beforePanelAt });
        } else if (released && now - lastPulse >= PULSE_REARM_MS) {
            send({ type: 'pulse' });
        } else if (!released) return;
        lastPulse = now;
        panelPress = null;
    }

    function read(name, signal, input, initial = false) {
        if (stopped) return;
        const [first, second] = signal.read.map((decoder) => decoder(input));
        if (name === 'vehicleConditionNoCrc') {
            if (!signal.valid(input) || (first !== 10 && !PARKED_CONDITIONS.includes(first))) {
                unknownPower();
                return;
            }
            const old = snapshot.get('vehicle');
            const awake = first === 10;
            if (old && old.awake && !awake) {
                clearDrive();
                clearCluster();
            }
            update({ type: 'vehicle', awake });
            if (awake && (!old || !old.awake)) {
                wokeAt = old ? clock() : null;
                clearDrive();
                clearCluster();
                for (const service of [DRIVE, CLUSTER]) {
                    const endpoint = endpoints.get(service);
                    if (endpoint) {
                        endpoint.checkBaselineAt = clock() + 2 * BASELINE_RETRY_MS;
                        refresh(endpoint);
                    }
                }
            }
            report();
        } else if (name === 'statusDisplayKombi') {
            update({ type: 'cluster', standard: first === 1 ? true : first === 2 || first === 3 ? false : null });
        } else if (!snapshot.get('vehicle') || !snapshot.get('vehicle').awake) {
            return;
        } else if (name === 'statusMConfigurationMDrive') {
            if (first !== null && first <= 2) {
                retrySetupRead = false;
                panelPress = beforePanelAt = null;
                update({ type: 'setup', active: first, split: true });
            }
        } else if (name === 'statusMDriveThree') {
            modeReport(driverMode(first), initial);
        } else if (name === 'controlDisplayMSystems') {
            panelReport(first, second, initial);
        } else if (name === 'statusMDriveTwo') {
            pulseReport(first, second, initial);
        }
    }

    function needsBaseline(name) {
        const vehicle = snapshot.get('vehicle');
        if (name === 'vehicleConditionNoCrc') return !vehicle;
        if (!vehicle || !vehicle.awake) return false;
        if (name === 'statusDisplayKombi') {
            const cluster = snapshot.get('cluster');
            const elapsed = clock() - wokeAt;
            return wokeAt !== null && elapsed >= 0 && elapsed <= STARTUP_WINDOW_MS && (!cluster || cluster.standard === null);
        }
        if (name === 'statusMConfigurationMDrive') return retrySetupRead || !snapshot.has('setup');
        if (name === 'statusMDriveThree') return !snapshot.has('mode');
        return name === 'controlDisplayMSystems' && (!snapshot.has('mode') || !snapshot.has('setup'));
    }

    async function refresh(endpoint, missingOnly = false) {
        if (inFlight) { endpoint.refreshPending = true; return; }
        if (stopped || !endpoint.online || !endpoint.subscribed || endpoint.refreshing) return;
        endpoint.refreshPending = false;
        endpoint.refreshing = true;
        const connection = endpoint.connection;
        try {
            for (const [name, signal] of Object.entries(endpoint.subscribed)) {
                if (stopped || !endpoint.online || endpoint.connection !== connection) return;
                if (!signal.getter || (missingOnly ? !needsBaseline(name) : endpoint.observed.has(name))) continue;
                const revision = endpoint.observed.get(name);
                const absolute = name === 'statusMConfigurationMDrive';
                const previousSetup = absolute && snapshot.get('setup');
                if (absolute) retrySetupRead = false;
                try {
                    const sample = await monitor(() => run(() => endpoint.proxy.getValue(name, CALL_MS)));
                    if (stopped || !endpoint.online || endpoint.connection !== connection || endpoint.observed.get(name) !== revision) continue;
                    if (absolute && previousSetup !== snapshot.get('setup')) {
                        // A panel notification changed the selected setup while this separate getter was outstanding.
                        retrySetupRead = true;
                    } else if (!missingOnly || absolute || needsBaseline(name)) {
                        read(name, signal, sample, true);
                    }
                } catch (error) { /* A live notifier can still supply this read-only field. */ }
            }
        } finally {
            endpoint.refreshing = false;
            if (endpoint.connection !== connection) {
                // An old read finishing must not suppress the first read of the new connection.
                refresh(endpoint);
            }
        }
    }

    async function subscribeFields(endpoint) {
        if (stopped || !endpoint.online || endpoint.subscribing) return;
        endpoint.subscribing = true;
        const { name, proxy, signals } = endpoint;
        const subscribed = endpoint.subscribed || {};
        try {
            for (const [field, signal] of Object.entries(signals)) {
                if (stopped || !endpoint.online || endpoints.get(name) !== endpoint) return;
                if (subscribed[field]) continue;
                let accepted = false;
                let initial;
                const receive = (value, baseline) => {
                    if (stopped || !endpoint.online || endpoints.get(name) !== endpoint) return;
                    endpoint.observed.set(field, (endpoint.observed.get(field) || 0) + 1);
                    read(field, signal, value, baseline);
                };
                try {
                    await monitor(() => run(() => proxy.subscribe({ name: field, onReceive(value) {
                        if (accepted) receive(value, false);
                        else initial = value;
                    } })));
                    accepted = true;
                    subscribed[field] = signal;
                    if (field === 'controlDisplayMSystems') quietSince = clock();
                    if (initial !== undefined) receive(initial, true);
                } catch (error) { /* Retry rejected registrations on this offer. */ }
            }
            const known = Object.keys(subscribed);
            const hasSetup = known.some((field) => ['statusMConfigurationMDrive', 'controlDisplayMSystems'].includes(field));
            const hasMode = known.some((field) => ['controlDisplayMSystems', 'statusMDriveThree'].includes(field));
            endpoint.subscribed = subscribed;
            endpoint.operational = name === DRIVE
                ? endpoint.command !== null && typeof proxy[endpoint.command.operation] === 'function' && hasSetup && hasMode
                : known.length > 0;
            endpoint.subscribeAt = known.length === Object.keys(signals).length ? Infinity : clock() + endpoint.backoff;
            endpoint.backoff = Math.min(MAX_SUBSCRIPTION_RETRY_MS, endpoint.backoff * 2);
            report();
        } finally { endpoint.subscribing = false; }
    }

    function retire(endpoint) {
        if (!endpoint || endpoints.get(endpoint.name) !== endpoint) return;
        endpoints.delete(endpoint.name);
        endpoint.online = false;
        endpoint.connection++;
        repairs.set(endpoint.name, { endpoint, at: clock(), backoff: BASELINE_RETRY_MS });
        if (endpoint.name === POWER) unknownPower();
        if (endpoint.name === DRIVE) clearDrive();
        if (endpoint.name === CLUSTER) {
            clearCluster();
            update({ type: 'cluster', standard: null });
        }
        report();
    }

    async function shutdown(endpoint) {
        if (endpoint.closed) return;
        endpoint.closed = true;
        if (typeof endpoint.proxy.shutdown === 'function') {
            await monitor(() => run(() => endpoint.proxy.shutdown())).catch(() => {});
        }
    }

    async function repair(job) {
        const { name, spec, config } = job.endpoint;
        try {
            await shutdown(job.endpoint);
            if (!stopped) await attach(name, spec, config);
            if (repairs.get(name) === job) repairs.delete(name);
        } catch (error) {
            const failed = endpoints.get(name);
            if (failed) { retire(failed); await shutdown(failed); }
            job.at = clock() + job.backoff;
            job.backoff = Math.min(MAX_SUBSCRIPTION_RETRY_MS, job.backoff * 2);
            repairs.set(name, job);
        } finally { repairing.delete(name); }
    }

    function probeAvailability(endpoint) {
        if (endpoint.probing || typeof endpoint.proxy.isAvailable !== 'function') return;
        endpoint.probing = true;
        const revision = endpoint.availabilityRevision;
        monitor(() => run(() => endpoint.proxy.isAvailable())).then((online) => {
            if (revision === endpoint.availabilityRevision) endpoint.availability(online);
        }).catch(() => {}).then(() => { endpoint.probing = false; });
    }

    function recoverMissingNotifier(endpoint, now) {
        if (!endpoint.operational || now < endpoint.checkBaselineAt) return false;
        const vehicle = snapshot.get('vehicle');
        const missing = endpoint.name === POWER ? !vehicle : endpoint.name === DRIVE && vehicle && vehicle.awake &&
            (!snapshot.has('mode') || (!snapshot.has('setup') && lastPanel === null));
        if (!missing) return false;
        // A provider may acknowledge subscribe() without sending its initial notification.
        // A real proxy replacement requests the event groups again, including on notifier-only firmware.
        const backoff = quietRetries.get(endpoint.name) || BASELINE_RETRY_MS;
        quietRetries.set(endpoint.name, Math.min(MAX_SUBSCRIPTION_RETRY_MS, backoff * 2));
        retire(endpoint);
        return true;
    }

    async function attach(name, spec, config) {
        if (!config || Number(config.serviceId) !== SERVICES[name].id || !config.version ||
            Number(config.version.major) !== 1 || idOf((config.instances || {})[spec.instance]) !== 1) {
            if (name === DRIVE) incompatibleDrive = true;
            return;
        }
        const signals = signalsOf(name, config, spec);
        if (!Object.keys(signals).length) {
            if (name === DRIVE) incompatibleDrive = true;
            return;
        }
        const proxy = await monitor(() => run(() => native.buildProxy(config, spec.instance)));
        const endpoint = { name, spec, config, proxy, signals, online: false, operational: false, connection: 0,
            subscribeAt: Infinity, backoff: BASELINE_RETRY_MS, availabilityRevision: 0, initialized: false,
            command: commandFor(config, spec), observed: new Map() };
        if (name === DRIVE) incompatibleDrive = !endpoint.command || typeof proxy[endpoint.command.operation] !== 'function' ||
            !(signals.statusMConfigurationMDrive || signals.controlDisplayMSystems) ||
            !(signals.statusMDriveThree || signals.controlDisplayMSystems);
        endpoints.set(name, endpoint);
        if (stopped) return;
        let availabilityReported = false;
        const changeAvailability = (available) => {
            if (endpoints.get(name) !== endpoint || typeof available !== 'boolean') return;
            availabilityReported = true;
            endpoint.availabilityRevision++;
            if (stopped) return;
            const online = available;
            if (online === endpoint.online) return;
            if (!online) {
                quietRetries.delete(name);
                retire(endpoint);
                return;
            }
            endpoint.online = true;
            endpoint.checkBaselineAt = clock() + (quietRetries.get(name) || 2 * BASELINE_RETRY_MS);
            endpoint.connection++;
            report();
            if (endpoint.initialized) subscribeFields(endpoint).then(() => refresh(endpoint));
        };
        endpoint.availability = changeAvailability;
        endpoint.attaching = true;
        try {
            await monitor(() => run(() => proxy.init()));
            if (typeof proxy.subscribeToAvailability !== 'function') return;
            await monitor(() => run(() => proxy.subscribeToAvailability(changeAvailability)));
            // Some bindings notify only future changes. Read an already-offered provider on attachment.
            if (!availabilityReported && typeof proxy.isAvailable === 'function') {
                const offered = await monitor(() => run(() => proxy.isAvailable())).catch(() => undefined);
                if (!availabilityReported) changeAvailability(offered);
            }
            endpoint.initialized = true;
            await subscribeFields(endpoint);
            await refresh(endpoint);
        } finally { endpoint.attaching = false; }
    }

    async function initialize() {
        for (const name of [POWER, DRIVE, CLUSTER]) {
            if (stopped) return;
            const spec = serviceSpec(database, name);
            if (!spec) {
                if (name === DRIVE) incompatibleDrive = true;
                continue;
            }
            let config;
            try {
                const generated = await monitor(() => generate(database, { [name]: spec.rule }));
                config = generated && generated[name];
            } catch (error) {
                if (name !== CLUSTER) throw error;
                continue;
            }
            for (let attempt = 0; attempt < 2 && !stopped; attempt++) {
                try { await attach(name, spec, config); break; }
                catch (error) {
                    const failed = endpoints.get(name);
                    endpoints.delete(name);
                    if (failed && typeof failed.proxy.shutdown === 'function') {
                        await monitor(() => run(() => failed.proxy.shutdown())).catch(() => {});
                    }
                    if (!stopped && attempt === 0) await wait(INIT_RETRY_MS);
                    else if (!stopped && name !== CLUSTER) throw error;
                }
            }
        }
        scanned = true;
        report();
    }

    async function pressButton(mode, isCurrent) {
        const endpoint = endpoints.get(DRIVE);
        const vehicle = snapshot.get('vehicle');
        const observed = snapshot.get('mode');
        const setup = snapshot.get('setup');
        if (!ready || !endpoint || !endpoint.online || !vehicle || !vehicle.awake || !observed || !setup) {
            throw new Error('BMW M Mode is unavailable or the vehicle is not drive-ready');
        }
        if (observed.mode === mode) return;
        const connection = endpoint.connection;
        const command = endpoint.command;
        const call = (args) => endpoint.proxy[command.operation](command.name, args, CALL_MS);
        let submitted = false;
        let pressedAt = 0;
        let requestError;
        try {
            const result = await run(() => {
                if (stopped || !ready || !endpoint.online || endpoint.connection !== connection ||
                    vehicle !== snapshot.get('vehicle')) {
                    throw new Error('BMW M Mode state changed before the button request');
                }
                if (observed !== snapshot.get('mode') || setup !== snapshot.get('setup') || (isCurrent && !isCurrent())) {
                    return READ_BUSY;
                }
                submitted = true;
                pressedAt = pulseClock();
                return call(command.presses[mode]);
            });
            if (!submitted) return result;
        }
        catch (error) { requestError = error; }
        finally {
            // A timeout does not prove the first request was dropped. Always release it.
            if (submitted) {
                const remaining = Math.max(0, PRESS_MS - (pulseClock() - pressedAt));
                try { if (remaining) await wait(remaining); }
                finally { await run(() => call(command.release)); }
            }
        }
        if (requestError) throw requestError;
    }

    return {
        replay,
        start() {
            if (!starting) starting = initialize();
            return starting;
        },
        command(mode, isCurrent) {
            if (!has(REQUEST_CODES, mode)) return Promise.reject(new Error('Unsupported BMW M Mode request'));
            if (stopped || inFlight) {
                return Promise.reject(new Error('BMW M Mode worker is busy or stopped'));
            }
            if (Array.from(endpoints.values()).some((endpoint) => endpoint.refreshing)) return Promise.resolve(READ_BUSY);
            const request = pressButton(mode, isCurrent);
            inFlight = request;
            const clear = () => {
                if (inFlight !== request) return;
                inFlight = null;
                for (const endpoint of endpoints.values()) {
                    if (endpoint.refreshPending) refresh(endpoint);
                }
            };
            request.then(clear, clear);
            return request;
        },
        tick() {
            const now = clock();
            for (const call of reading) {
                if (now - call.started >= READ_STALL_MS || now < call.started) return false;
            }
            if (now < lastTick || now - lastTick > WAKE_GAP_MS) {
                for (const job of repairs.values()) job.at = now;
                for (const endpoint of endpoints.values()) retire(endpoint);
                nextBaselineRead = now;
            }
            lastTick = now;
            if (!stopped && !inFlight) {
                for (const [name, job] of repairs) {
                    const old = job.endpoint;
                    if (old.attaching || old.subscribing || old.refreshing || old.probing) continue;
                    if (now >= job.at && !repairing.has(name)) repairing.set(name, repair(job));
                }
            }
            if (!stopped && !inFlight && now >= nextBaselineRead) {
                nextBaselineRead = now + BASELINE_RETRY_MS;
                for (const endpoint of endpoints.values()) {
                    if (!endpoint.initialized || endpoint.subscribing || endpoint.refreshing) continue;
                    if (!endpoint.online) { probeAvailability(endpoint); continue; }
                    if (recoverMissingNotifier(endpoint, now)) continue;
                    if (now >= endpoint.subscribeAt) {
                        subscribeFields(endpoint).then(() => refresh(endpoint, true));
                    } else if (endpoint.operational) refresh(endpoint, true);
                }
            }
            return true;
        },
        async close() {
            stopped = true;
            if (inFlight) await inFlight.catch(() => {});
            if (starting) await starting.catch(() => {});
            await Promise.all(Array.from(repairing.values()));
            await Promise.all(Array.from(reading, (call) => call.done.catch(() => {})));
            for (const job of repairs.values()) await shutdown(job.endpoint);
            for (const endpoint of endpoints.values()) await shutdown(endpoint);
            repairs.clear();
            endpoints.clear();
        },
    };
}

function main() {
    let runtime;
    let closing = false;
    let sending = false;
    let revision = 0;
    const queue = [];
    let overflow = false;

    function drain() {
        if (sending || closing || !process.connected) return;
        if (!queue.length) {
            if (overflow && runtime) {
                overflow = false;
                runtime.replay();
            }
            return;
        }
        sending = true;
        process.send(queue.shift(), (error) => {
            sending = false;
            if (error) return;
            drain();
        });
    }

    function send(message) {
        if (closing || !process.connected) return;
        if (message.pulse && (sending || queue.length)) return;
        if (!overflow && queue.length >= MAX_MESSAGES) {
            overflow = true;
            // Drop intermediate edges and keep any reply to the parent's one outstanding request.
            const replies = queue.filter((entry) => Number.isSafeInteger(entry.id));
            queue.length = 0;
            queue.push({ event: { type: 'availability', ready: false }, revision: ++revision }, ...replies);
        }
        if (!overflow || Number.isSafeInteger(message.id)) queue.push(message);
        drain();
    }

    const started = Date.now();
    const heartbeat = setInterval(() => {
        if (runtime ? !runtime.tick() : Date.now() - started >= READ_STALL_MS) {
            console.warn('PP DATA M Mode: firmware discovery or read stalled');
            finish(1);
            return;
        }
        if (!overflow) send({ pulse: true });
    }, HEARTBEAT_MS);

    const load = loadDatabase().then((database) => {
        if (closing) return;
        runtime = createModeWorker(database, require('/usr/lib/someip.node'), (event) => {
            // A pulse corroborates a setup. The other events change the state used to choose a mapping.
            if (event.type !== 'pulse') revision++;
            send({ event, revision });
        });
        return runtime.start();
    }).catch((error) => {
        console.warn('PP DATA M Mode:', error.message);
        send({ event: { type: 'availability', ready: false } });
        finish(1);
    });

    process.on('message', (message) => {
        if (!message || !Number.isSafeInteger(message.id) || closing) return;
        const id = message.id;
        if (!runtime || overflow) { send({ id, error: 'BMW M Mode is unavailable' }); return; }
        // This worker can observe the next M selection before the parent receives it.
        // Its new observations are ahead of this reply in the queue. Re-evaluate there.
        const isCurrent = () => message.revision === revision;
        if (!isCurrent()) { send({ id, result: READ_BUSY }); return; }
        runtime.command(message.mode, isCurrent).then(
            (result) => send(result === READ_BUSY ? { id, result } : { id, ok: true }),
            (error) => send({ id, error: String(error.message).slice(0, 180) }));
    });
    function finish(code = 0) {
        if (closing) return;
        closing = true;
        clearInterval(heartbeat);
        queue.length = 0;
        const close = runtime ? runtime.close() : load;
        close.then(() => process.exit(code), () => process.exit(1));
    }
    process.once('disconnect', () => finish());
    process.once('SIGTERM', () => finish());
    process.once('SIGINT', () => finish());
}

if (require.main === module) main();

module.exports = { createModeWorker };
