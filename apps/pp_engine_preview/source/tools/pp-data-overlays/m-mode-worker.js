'use strict';

const { loadDatabase, generateConfigs } = require('./navigation-worker');

const DRIVE = 'de.bmw.infotainment.misc.MDrive';
const POWER = 'de.bmw.infrastructure.VehicleCondition';
const CLUSTER = 'de.bmw.infotainment.vehicle.Vehicle2';
const MODE_BUTTON = 4;
const REQUEST_CODES = Object.freeze({ road: 1, sport: 2 });
const PRESS_MS = 500;
const CALL_MS = 450;
const PULSE_REARM_MS = 1000;
const INIT_RETRY_MS = 750;
const HEARTBEAT_MS = 2000;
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
    const snapshot = new Map();
    let ready = false;
    let stopped = false;
    let starting;
    let inFlight;
    let pressReleased = false;
    let lastPulse = -Infinity;
    let lastTick = clock();

    function send(event) {
        if (!stopped) emit(event);
    }

    function report() {
        const drive = endpoints.get(DRIVE);
        const power = endpoints.get(POWER);
        const next = !!(drive && drive.online && drive.operational && power && power.online && power.operational &&
            snapshot.has('vehicle'));
        if (next === ready) return;
        ready = next;
        send({ type: 'availability', ready: next });
        if (next) {
            for (const key of ['vehicle', 'cluster', 'mode', 'setup']) {
                const value = snapshot.get(key);
                if (value) send(value);
            }
        }
    }

    function update(event, key = event.type) {
        const previous = snapshot.get(key);
        if (previous && Object.keys(event).every((field) => previous[field] === event[field])) return;
        snapshot.set(key, event);
        if (ready) send(event);
    }

    function clearDrive() {
        snapshot.delete('setup');
        snapshot.delete('mode');
        pressReleased = false;
        lastPulse = -Infinity;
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

    function read(name, signal, input, initial = false) {
        if (stopped) return;
        const [first, second] = signal.read.map((decoder) => decoder(input));
        let mode;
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
                clearDrive();
                clearCluster();
                for (const service of [DRIVE, CLUSTER]) {
                    const endpoint = endpoints.get(service);
                    if (endpoint) refresh(endpoint);
                }
            }
            report();
        } else if (name === 'statusDisplayKombi') {
            update({ type: 'cluster', standard: first === 1 ? true : first === 2 || first === 3 ? false : null });
        } else if (!snapshot.get('vehicle') || !snapshot.get('vehicle').awake) {
            return;
        } else if (name === 'statusMConfigurationMDrive') {
            if (first !== null && first <= 2) update({ type: 'setup', active: first, split: true });
        } else if (name === 'statusMDriveThree') {
            mode = driverMode(first);
        } else if (name === 'controlDisplayMSystems') {
            mode = first !== null && first >= 1 && first <= 6 ? driverMode(Math.ceil(first / 2)) : null;
            if ([5, 6, 7, 8].includes(second)) {
                const event = { type: 'panel', button: second < 7 ? 1 : 2, active: second === 5 || second === 7 };
                const prior = snapshot.get('setup');
                if (!prior || prior.type !== 'setup') update(event, 'setup');
            }
        } else if (name === 'statusMDriveTwo') {
            if (first === 0) pressReleased = true;
            else if (!initial && first === 1 && second === 1 && pressReleased && clock() - lastPulse >= PULSE_REARM_MS) {
                pressReleased = false;
                lastPulse = clock();
                if (ready) send({ type: 'pulse' });
            }
        }
        if (mode) update({ type: 'mode', mode });
    }

    async function refresh(endpoint) {
        if (inFlight) { endpoint.refreshPending = true; return; }
        if (stopped || !endpoint.online || !endpoint.subscribed || endpoint.refreshing) return;
        endpoint.refreshPending = false;
        endpoint.refreshing = true;
        const connection = endpoint.connection;
        try {
            for (const [name, signal] of Object.entries(endpoint.subscribed)) {
                if (stopped || !endpoint.online || endpoint.connection !== connection) return;
                if (!signal.getter || endpoint.observed.has(name)) continue;
                try {
                    const sample = await run(() => endpoint.proxy.getValue(name, CALL_MS));
                    if (!stopped && endpoint.online && endpoint.connection === connection && !endpoint.observed.has(name)) {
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

    async function attach(name, spec, config) {
        if (!config || Number(config.serviceId) !== SERVICES[name].id || !config.version ||
            Number(config.version.major) !== 1 || idOf((config.instances || {})[spec.instance]) !== 1) return;
        const signals = signalsOf(name, config, spec);
        if (!Object.keys(signals).length) return;
        const proxy = await run(() => native.buildProxy(config, spec.instance));
        const endpoint = { proxy, online: false, operational: false, connection: 0,
            command: commandFor(config, spec), observed: new Set() };
        endpoints.set(name, endpoint);
        if (stopped) return;
        const subscribed = {};
        const changeAvailability = (available) => {
            const online = available === true && !stopped;
            if (online === endpoint.online) return;
            endpoint.online = online;
            endpoint.observed.clear();
            endpoint.connection++;
            if (!online) {
                if (name === DRIVE) clearDrive();
                if (name === POWER) unknownPower();
                if (name === CLUSTER) update({ type: 'cluster', standard: null });
            }
            report();
            if (online) refresh(endpoint);
        };
        await run(() => proxy.init());
        if (typeof proxy.subscribeToAvailability !== 'function') return;
        await run(() => proxy.subscribeToAvailability(changeAvailability));
        for (const [field, signal] of Object.entries(signals)) {
            if (stopped) return;
            try {
                await run(() => proxy.subscribe({ name: field, onReceive(value) {
                    if (stopped || !endpoint.online) return;
                    endpoint.observed.add(field);
                    read(field, signal, value);
                } }));
                subscribed[field] = signal;
            } catch (error) { /* One unsupported field must not prevent another profile from working. */ }
        }
        const known = Object.keys(subscribed);
        const hasSetup = known.some((field) => ['statusMConfigurationMDrive', 'controlDisplayMSystems', 'statusMDriveTwo'].includes(field));
        const hasMode = known.some((field) => ['controlDisplayMSystems', 'statusMDriveThree'].includes(field));
        endpoint.subscribed = subscribed;
        endpoint.operational = name === DRIVE
            ? endpoint.command !== null && typeof proxy[endpoint.command.operation] === 'function' && hasSetup && hasMode
            : known.length > 0;
        report();
        await refresh(endpoint);
    }

    async function initialize() {
        for (const name of [POWER, DRIVE, CLUSTER]) {
            if (stopped) return;
            const spec = serviceSpec(database, name);
            if (!spec) continue;
            let config;
            try {
                const generated = await generate(database, { [name]: spec.rule });
                config = generated && generated[name];
            } catch (error) { continue; }
            for (let attempt = 0; attempt < 2 && !stopped; attempt++) {
                try { await attach(name, spec, config); break; }
                catch (error) {
                    const failed = endpoints.get(name);
                    endpoints.delete(name);
                    if (failed && typeof failed.proxy.shutdown === 'function') {
                        await run(() => failed.proxy.shutdown()).catch(() => {});
                    }
                    if (!stopped && attempt === 0) await wait(INIT_RETRY_MS);
                }
            }
        }
        if (!ready) send({ type: 'availability', ready: false });
    }

    async function pressButton(mode) {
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
            await run(() => {
                if (stopped || !ready || !endpoint.online || endpoint.connection !== connection ||
                    vehicle !== snapshot.get('vehicle') || observed !== snapshot.get('mode') || setup !== snapshot.get('setup')) {
                    throw new Error('BMW M Mode state changed before the button request');
                }
                submitted = true;
                pressedAt = pulseClock();
                return call(command.presses[mode]);
            });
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
        start() {
            if (!starting) starting = initialize();
            return starting;
        },
        command(mode) {
            if (!has(REQUEST_CODES, mode)) return Promise.reject(new Error('Unsupported BMW M Mode request'));
            if (stopped || inFlight || Array.from(endpoints.values()).some((endpoint) => endpoint.refreshing)) {
                return Promise.reject(new Error('BMW M Mode worker is busy or stopped'));
            }
            const request = pressButton(mode);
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
            if (now - lastTick > WAKE_GAP_MS) unknownPower();
            lastTick = now;
        },
        async close() {
            stopped = true;
            if (inFlight) await inFlight.catch(() => {});
            if (starting) await starting.catch(() => {});
            for (const { proxy } of endpoints.values()) {
                if (typeof proxy.shutdown === 'function') await run(() => proxy.shutdown()).catch(() => {});
            }
            endpoints.clear();
        },
    };
}

function main() {
    let runtime;
    let closing = false;
    let sending = false;
    const queue = [];
    let overflow = false;

    function drain() {
        if (sending || closing || !process.connected || !queue.length) return;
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
        if (queue.length >= MAX_MESSAGES) {
            overflow = true;
            queue.length = 0;
            queue.push({ event: { type: 'availability', ready: false } });
        }
        if (!overflow || Number.isSafeInteger(message.id)) queue.push(message);
        drain();
    }

    const heartbeat = setInterval(() => {
        if (runtime) runtime.tick();
        if (!overflow) send({ pulse: true });
    }, HEARTBEAT_MS);

    const load = loadDatabase().then((database) => {
        if (closing) return;
        runtime = createModeWorker(database, require('/usr/lib/someip.node'), (event) => send({ event }));
        return runtime.start();
    }).catch((error) => {
        console.warn('PP DATA M Mode:', error.message);
        send({ event: { type: 'availability', ready: false } });
    });

    process.on('message', (message) => {
        if (!message || !Number.isSafeInteger(message.id) || closing) return;
        const id = message.id;
        if (!runtime || overflow) { send({ id, error: 'BMW M Mode is unavailable' }); return; }
        runtime.command(message.mode).then(() => send({ id, ok: true }), (error) =>
            send({ id, error: String(error.message).slice(0, 180) }));
    });
    function finish() {
        if (closing) return;
        closing = true;
        clearInterval(heartbeat);
        queue.length = 0;
        const close = runtime ? runtime.close() : load;
        close.then(() => process.exit(0), () => process.exit(1));
    }
    process.once('disconnect', finish);
    process.once('SIGTERM', finish);
    process.once('SIGINT', finish);
}

if (require.main === module) main();

module.exports = { createModeWorker };
