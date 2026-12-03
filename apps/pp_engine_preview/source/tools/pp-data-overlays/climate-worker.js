'use strict';

const { loadDatabase, generateConfigs } = require('./navigation-worker');
const MASTER = 'de.bmw.infotainment.climate.climatemaster.ClimateMaster';
const LEGACY = 'de.bmw.infotainment.climate.Climate';
const BODY = 'de.bmw.body.steeringwheelcomfort.SteeringWheelClimate';
const KEYS = ['driver.heat', 'passenger.heat', 'driver.wheel'];
const unavailable = () => KEYS.reduce((out, name) => Object.assign(out, { [name]: null }), {});
const PROFILES = {
    [MASTER]: {
        id: 0xb09a,
        fields: [
            ['statusAvailableSeatClimate', 0x8036, 54, 'rs'],
            ['statusSeatClimateHeating', 0x802a, 42, 'rs'],
            ['statusAvailableSteeringWheelHeating', 0x8049, 73, 'rs'],
            ['statusSteeringWheelHeating', 0x8046, 70, 'rs'],
        ],
        methods: [['requestSeatClimateSeatHeating', 41], ['requestSteeringWheelHeating', 69]],
    },
    [LEGACY]: {
        id: 0xb511,
        fields: [
            ['statusSeatHeatingDR', 0x8013, 19, 'rs'],
            ['statusSeatHeatingPS', 0x8015, 21, 'rs'],
            ['statusACFunctionsAvailibility', 0x8031, 49, 'rs'],
            ['statusAURAPerso', 0x802b, 0, 's'],
            ['operationStratificationSeatHeating', 0, 3, 'w'],
            ['operationAURAPerso', 0, 2, 'w'],
        ],
        methods: [],
    },
    [BODY]: {
        id: 0x5002,
        fields: [['heatingState', 0x8001, 1, 'rs']],
        methods: [['requestHeating', 2]],
    },
};

const records = (v) => v && typeof v === 'object' && !Array.isArray(v);
const normal = (n) => String(n).replace(/[^a-z0-9]/gi, '').toLowerCase();
const step = (fn) => new Promise((resolve, reject) => setImmediate(() => Promise.resolve().then(fn).then(resolve, reject)));
const ident = (v) => Number(records(v) ? (v.id === undefined ? v.methodId : v.id) : v);

function specFor(database, name) {
    const known = database.interfaces && database.interfaces[name];
    const requested = PROFILES[name];
    if (!known || Number(known.serviceId) !== requested.id ||
        (known.version && Number(known.version.major) !== 1)) return null;
    const instances = (database.instanceIDs || {})[name];
    const instance = (records(instances) ? Object.keys(instances) : []).find((alias) =>
        Number(records(instances[alias]) ? instances[alias].id || instances[alias].instanceId : instances[alias]) === 1) || '1';
    const attributes = {};
    for (const [field, event, rpc, access] of requested.fields) {
        const knownField = (known.fields || {})[field];
        if (!knownField) continue;
        if (event && ident(knownField.notifier || knownField.event) !== event) continue;
        if (rpc && ident(access === 'w' ? knownField.setter : knownField.getter) !== rpc) continue;
        attributes[field] = access;
    }
    const methods = requested.methods.filter(([method, id]) => ident((known.methods || {})[method]) === id)
        .map(([method]) => method);
    return { instances: [instance], attributes, methods };
}

function structures(value, out = [], depth = 0) {
    if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || depth > 6 || out.length >= 32) return out;
    if (records(value)) out.push(value);
    for (const item of Object.values(value)) {
        if (out.length >= 32) break;
        structures(item, out, depth + 1);
    }
    return out;
}

function definitions(schema, out = [], depth = 0) {
    if (!schema || depth > 7 || out.length >= 96 || typeof schema !== 'object') return out;
    if (schema.n) out.push(schema);
    for (const sub of Object.values(schema)) {
        if (out.length >= 96) break;
        definitions(sub, out, depth + 1);
    }
    return out;
}

function scalar(value, names, schema) {
    for (const record of structures(value)) {
        const key = Object.keys(record).find((name) => names.includes(normal(name)));
        if (key === undefined) continue;
        const parsed = readScalar(record[key], definitions(schema).find((def) => def.n === key) || schema);
        if (parsed !== null) return parsed;
    }
    return null;
}

function readScalar(value, def) {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (Number.isInteger(value)) return value;
    if (typeof value !== 'string') return null;
    const enumValue = def && def.t === 'Enum' && def.e ? def.e[value] : undefined;
    if (Number.isInteger(enumValue)) return enumValue;
    if (/^(?:STUFE_|LEVEL_)[0-4]$/.test(value)) return Number(value.slice(-1));
    if (/^(?:AUS|OFF|FALSE)$/i.test(value)) return 0;
    if (/^(?:EIN|ON|TRUE)$/i.test(value)) return 1;
    return null;
}

function schemaMembers(schema) {
    return schema && schema.t === 'Struct' && Array.isArray(schema.e) ? schema.e : [];
}

function ordered(value, schema, minimum) {
    const fields = schemaMembers(schema);
    if (fields.length < minimum) return [];
    return structures(value).filter((entry) =>
        fields.slice(0, minimum).every((field) => Object.prototype.hasOwnProperty.call(entry, field.n)))
        .map((entry) => fields.map((field) => readScalar(entry[field.n], field)));
}

function nestedArraySchema(node, width, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) return null;
    if (node.t === 'Struct' && schemaMembers(node).length === width) return node;
    for (const child of Object.values(node)) {
        const found = nestedArraySchema(child, width, depth + 1);
        if (found) return found;
    }
    return null;
}

function fieldShape(service, name) {
    return service.config.fields[name] && service.config.fields[name].schema;
}

function field(service, name) {
    const entry = service && service.available && service.values.get(name);
    return entry ? entry.value : null;
}

function steps(level, max) {
    return Number.isInteger(level) && Number.isInteger(max) && max >= 1 && max <= 4 && level >= 0 && level <= max
        ? { level, max } : null;
}

function seatMaster(service, zone) {
    const availableField = 'statusAvailableSeatClimate';
    const statusField = 'statusSeatClimateHeating';
    const ready = field(service, availableField);
    const status = field(service, statusField);
    if (ready === null || status === null || !service.config.methods.requestSeatClimateSeatHeating) return null;
    const availability = nestedArraySchema(fieldShape(service, availableField), 3);
    const available = ordered(ready, availability, 2).some((v) => v[0] === 1 && v[1] === zone);
    if (!available) return null;
    for (const entry of structures(status)) {
        const where = scalar(entry, ['operationzone', 'zone'], fieldShape(service, statusField));
        if (where !== zone) continue;
        const level = scalar(entry, ['configuredintensitylevel', 'configuredlevel'], fieldShape(service, statusField));
        const maximum = scalar(entry, ['maxvalue', 'maximumvalue'], fieldShape(service, statusField));
        const current = steps(level, maximum);
        if (current) return current;
    }
    return null;
}

function wheelMaster(service) {
    const available = field(service, 'statusAvailableSteeringWheelHeating');
    const status = field(service, 'statusSteeringWheelHeating');
    if (available === null || status === null || !service.config.methods.requestSteeringWheelHeating) return null;
    if (scalar(available, ['steeringwheelheatingavailable'], fieldShape(service, 'statusAvailableSteeringWheelHeating')) !== 1) return null;
    const schema = fieldShape(service, 'statusSteeringWheelHeating');
    return steps(scalar(status, ['configuredintensitylevel'], schema), scalar(status, ['maxvalue', 'maximumvalue'], schema));
}

function wheelBody(service) {
    const name = 'heatingState';
    const state = field(service, name);
    if (state === null || !service.config.methods.requestHeating) return null;
    const schema = fieldShape(service, name);
    if (scalar(state, ['functionalitycoded'], schema) !== 1 || scalar(state, ['availability'], schema) !== 1) return null;
    return steps(scalar(state, ['heating'], schema), 1);
}

function legacySeat(service, zone) {
    const seat = zone === 1 ? 'DR' : 'PS';
    const modeName = 'statusACFunctionsAvailibility';
    const mode = field(service, modeName);
    const manual = 'statusSeatHeating' + seat;
    const value = field(service, manual);
    if (mode === null || value === null) return null;
    const modeSchema = fieldShape(service, modeName);
    const automatic = scalar(mode, ['statusmodeairconditioning' + seat.toLowerCase()], modeSchema);
    const manualSchema = fieldShape(service, manual);
    const stage = typeof value === 'object' ? scalar(value, ['statusseatheater' + seat.toLowerCase(), 'statusseatheating' + seat.toLowerCase()], manualSchema) :
        readScalar(value, manualSchema);
    if (!steps(stage, 3) || (automatic !== 0 && automatic !== 1)) return null;
    const setter = automatic ? 'operationAURAPerso' : 'operationStratificationSeatHeating';
    try { legacyValue(fieldShape(service, setter), zone, !!automatic, 1); }
    catch (error) { return null; }
    if (automatic === 0) return steps(stage, 3);
    const status = field(service, 'statusAURAPerso');
    const statusSchema = fieldShape(service, 'statusAURAPerso');
    const members = schemaMembers(statusSchema);
    const member = members[zone - 1];
    if (!member || !/seat|sitz/i.test(member.n) || !/heat|heiz/i.test(member.n)) return null;
    const level = scalar(status, [normal(member.n)], statusSchema);
    return steps(level === 5 ? 4 : level, 4);
}

function encodedNumber(def, value) {
    if (def.t === 'Enum') {
        const name = Object.keys(def.e || {}).find((key) => def.e[key] === value);
        if (!name) throw new Error('Climate enum is missing a required value');
        return name;
    }
    if (def.t !== 'UInt8') throw new Error('Unexpected climate setter member type');
    return value;
}

function legacyValue(schema, zone, auto, level) {
    const fields = schemaMembers(schema);
    const width = auto ? 15 : 17;
    if (fields.length !== width) throw new Error('Unknown legacy climate setter layout');
    const which = auto ? zone - 1 : 2 + 2 * zone;
    if (!/seat|sitz/i.test(fields[which].n) || !/heat|heiz/i.test(fields[which].n)) {
        throw new Error('Cannot verify legacy seat selector');
    }
    const values = auto
        ? [15, 15, 15, 15, 15, 15, 3, 3, 3, 3, 3, 3, 3, 3, 3]
        : [31, 31, 31, 31, 4, 4, 4, 4, 4, 4, 4, 4, 0, 0, 0, 0, 0];
    values[which] = level;
    return fields.reduce((out, item, i) => Object.assign(out, { [item.n]: encodedNumber(item, values[i]) }), {});
}

function select(services, key) {
    const master = services.get(MASTER);
    const legacy = services.get(LEGACY);
    const body = services.get(BODY);
    let part;
    if (key === 'driver.wheel') {
        if ((part = wheelMaster(master))) return { part, service: master, expected: 'statusSteeringWheelHeating' };
        if ((part = wheelBody(body))) return { part, service: body, expected: 'heatingState' };
        return null;
    }
    const zone = key === 'driver.heat' ? 1 : 2;
    if ((part = seatMaster(master, zone))) return { part, service: master, zone, expected: 'statusSeatClimateHeating' };
    if ((part = legacySeat(legacy, zone))) {
        return { part, service: legacy, zone, expected: part.max === 4 ? 'statusAURAPerso' :
            'statusSeatHeating' + (zone === 1 ? 'DR' : 'PS') };
    }
    return null;
}

async function activate(route, level) {
    const { service, zone, expected } = route;
    const p = service.proxy;
    if (service.name === BODY) {
        return p.callMethod('requestHeating', { requestor: [0, 0, 0, 0, 0], heating: level !== 0 }, 1500);
    }
    if (service.name === MASTER) {
        const args = zone
            ? { clientGroupId: 4, seatClimateHeating: [{ configuredIntensityLevel: level, operationZone: zone, saveLUM: true }] }
            : { clientGroupId: 4, steeringWheelHeating: level, saveLUM: true };
        return p.callMethod(zone ? 'requestSeatClimateSeatHeating' : 'requestSteeringWheelHeating', args, 1500);
    }
    const auto = expected === 'statusAURAPerso';
    const fieldName = auto ? 'operationAURAPerso' : 'operationStratificationSeatHeating';
    return p.setValue(fieldName, legacyValue(fieldShape(service, fieldName), zone, auto, level), 1500);
}

function accepted(value, zone) {
    for (const entry of structures(value)) {
        const keys = Object.keys(entry);
        const field = keys.find((key) => /accepted$/i.test(key));
        if (!field) continue;
        const raw = entry[field];
        const where = keys.find((key) => /zone$/i.test(key));
        if (zone && where && typeof entry[where] === 'number' && entry[where] !== zone) continue;
        return raw === 0 || raw === 1 || raw === 'NO_CHANGES' || raw === 'IS_ACCEPTED';
    }
    if (typeof value === 'number') return value === 0 || value === 1;
    if (typeof value === 'string') return ['NO_CHANGES', 'IS_ACCEPTED'].includes(value);
    return true; // confirmation still requires the car's observed level
}

function createNativeClimate(configs, specs, native, notify, timed) {
    const services = new Map();
    let queries = [];
    let queued;
    let writing = false;
    let confirming;
    let requestedPoll;
    let snapshot = '';
    let schedule;
    let stopped = false;
    let ready = false;
    const refreshMs = 30000;

    function publish() {
        if (stopped) return;
        const next = ready ? KEYS.reduce((out, key) => {
            const route = select(services, key);
            out[key] = route ? route.part : null;
            return out;
        }, {}) : unavailable();
        const encoded = JSON.stringify(next);
        if (encoded !== snapshot) {
            snapshot = encoded;
            notify({ snapshot: next });
        }
    }

    function finish(work, success) {
        if (!stopped) notify({ done: work.id, success });
    }

    function sameRoute(current, route, epoch) {
        return current && current.service === route.service && current.expected === route.expected && current.service.epoch === epoch;
    }

    function checkConfirmation() {
        if (!confirming) return;
        const work = confirming;
        const route = select(services, work.key);
        const current = route && route.service.values.get(route.expected);
        const same = sameRoute(route, work.route, work.epoch);
        const matched = same && current && current.at >= work.started && route.part.level === work.level;
        if (matched || !same || Date.now() >= work.deadline) {
            confirming = null;
            requestedPoll = null;
            finish(work, !!matched);
        }
    }

    function acceptValue(service, name, value) {
        if (stopped || !service.available) return;
        const previous = service.values.get(name);
        service.values.set(name, { value, at: Date.now() });
        if (!previous || JSON.stringify(previous.value) !== JSON.stringify(value)) publish();
        checkConfirmation();
    }

    function offered(service, available) {
        if (stopped || services.get(service.name) !== service || service.available === available) return;
        service.available = available;
        service.values.clear();
        service.epoch++;
        for (const query of queries) if (query.service === service) query.due = 0;
        publish();
        checkConfirmation();
    }

    async function setup(name, config, spec) {
        const instance = spec.instances[0];
        const p = await timed(() => native.buildProxy(config, instance));
        const service = { config, name, proxy: p, available: false, epoch: 0, values: new Map() };
        try {
            await timed(() => p.init());
            services.set(name, service);
            if (typeof p.subscribeToAvailability !== 'function') throw new Error('Climate availability notifications unsupported');
            await timed(() => p.subscribeToAvailability((value) => offered(service, value === true)));
            for (const [fieldName, access] of Object.entries(spec.attributes)) {
                if (!config.fields[fieldName]) continue;
                if (access.includes('r')) queries.push({ service, name: fieldName, due: 0 });
                if (access.includes('s')) {
                    try { await timed(() => p.subscribe({ name: fieldName, onReceive: (value) => acceptValue(service, fieldName, value) })); }
                    catch (error) { console.warn('PP DATA heat subscription ' + fieldName + ': ' + error.message); }
                }
            }
            if (typeof p.isAvailable === 'function') offered(service, p.isAvailable() === true);
        } catch (error) {
            services.delete(name);
            service.available = false;
            service.values.clear();
            service.epoch++;
            queries = queries.filter((item) => item.service !== service);
            if (typeof p.shutdown === 'function') await timed(() => p.shutdown()).catch(() => {});
            throw error;
        }
    }

    async function query(fieldQuery) {
        const { service, name } = fieldQuery;
        const epoch = service.epoch;
        const baseline = service.values.get(name);
        fieldQuery.due = Date.now() + refreshMs;
        try {
            const value = await timed(() => service.proxy.getValue(name, 1250));
            if (service.epoch === epoch && service.values.get(name) === baseline) acceptValue(service, name, value);
        } catch (error) {
            // Provider events plus a finite freshness window determine whether it stays available.
        }
    }

    async function tap(work) {
        const route = select(services, work.key);
        if (!route) { finish(work, false); return; }
        const freshness = route.service.values.get(route.expected);
        if (route.expected !== 'statusAURAPerso' && (!freshness || Date.now() - freshness.at > refreshMs * 2)) {
            finish(work, false);
            return;
        }
        const level = route.part.level >= route.part.max ? 0 : route.part.level + 1;
        const started = Date.now();
        const epoch = route.service.epoch;
        try {
            const response = await timed(() => {
                const current = select(services, work.key);
                if (stopped || !sameRoute(current, route, epoch) || current.part.level !== route.part.level ||
                    current.part.max !== route.part.max) throw new Error('Climate state changed before the request');
                return activate(route, level);
            });
            if (route.service.name === MASTER && !accepted(response, route.zone)) { finish(work, false); return; }
        } catch (error) {
            console.warn('PP DATA heat request ' + work.key + ': ' + error.message);
            finish(work, false);
            return;
        }
        if (stopped) return;
        confirming = { id: work.id, key: work.key, route, epoch, level, started, deadline: Date.now() + 2200 };
        requestedPoll = queries.find((candidate) => candidate.service === route.service && candidate.name === route.expected) || null;
        checkConfirmation();
    }

    const cycle = async () => {
        if (stopped) return;
        const now = Date.now();
        let expired = false;
        for (const { service, name } of queries) {
            const prior = service.values.get(name);
            if (prior && now - prior.at > refreshMs * 2) {
                service.values.delete(name);
                expired = true;
            }
        }
        if (expired) publish();
        checkConfirmation();
        if (queued) {
            const work = queued;
            queued = null;
            writing = true;
            try { await tap(work); }
            finally { writing = false; }
        } else {
            const target = requestedPoll || queries.find((candidate) => candidate.due <= now && candidate.service.available);
            requestedPoll = null;
            if (target && target.service.available) await query(target);
        }
        if (!stopped) schedule = setTimeout(cycle, confirming || queued ? 150 : 300);
    };

    return {
        async start() {
            publish();
            for (const [name, cfg] of Object.entries(configs)) {
                if (stopped) break;
                if (!specs[name]) continue;
                // Missing or denied providers do not stop the other generations.
                try { await setup(name, cfg, specs[name]); }
                catch (error) { console.warn('PP DATA heat initialization ' + name + ': ' + error.message); }
            }
            if (!stopped) {
                ready = true;
                schedule = setTimeout(cycle, 0);
                publish();
            }
        },
        enqueue(work) {
            if (stopped || !ready || queued || writing || confirming || !work || !KEYS.includes(work.key)) {
                finish(work || {}, false);
                return;
            }
            queued = work;
        },
        close() {
            stopped = true;
            clearTimeout(schedule);
        },
    };
}

if (require.main === module) {
    let snapshot;
    let completed;
    let sending = false;
    function send(message) {
        sending = true;
        process.send(message, (error) => {
            sending = false;
            if (!error) flush();
        });
    }
    function flush() {
        if (sending || !process.connected) return;
        const next = snapshot || completed;
        if (!next) return;
        if (snapshot) snapshot = null;
        else completed = null;
        send(next);
    }
    function notify(message) {
        if (!process.connected) return;
        if (message.pulse) {
            if (!sending && !snapshot && !completed) send(message);
        } else {
            // The parent sends one request at a time. States can be coalesced while IPC drains.
            if (message.snapshot) snapshot = message;
            else completed = message;
            flush();
        }
    }
    // Isolate the firmware binding. If it stops settling calls, discard the worker
    // so the strip remains responsive and can release its claims.
    function timed(fn) {
        const deadline = setTimeout(() => process.exit(1), 2700);
        return step(fn).then((value) => {
            clearTimeout(deadline);
            return value;
        }, (error) => {
            clearTimeout(deadline);
            throw error;
        });
    }
    let climate;
    const heartbeat = setInterval(() => notify({ pulse: true }), 1500);
    process.once('disconnect', () => {
        clearInterval(heartbeat);
        if (climate) climate.close();
        process.exit(0);
    });
    process.on('message', (work) => {
        if (!work || !Number.isSafeInteger(work.id)) return;
        if (climate) climate.enqueue(work);
        else notify({ done: work.id, success: false });
    });
    loadDatabase().then(async (database) => {
        const specs = {};
        for (const name of Object.keys(PROFILES)) {
            const spec = specFor(database, name);
            if (spec && Object.keys(spec.attributes).length) specs[name] = spec;
        }
        const configs = {};
        for (const [name, spec] of Object.entries(specs)) {
            try { Object.assign(configs, await generateConfigs(database, { [name]: spec })); }
            catch (error) { console.warn('PP DATA heat configuration ' + name + ': ' + error.message); }
        }
        if (!Object.keys(configs).length) {
            console.warn('PP DATA heat unavailable for this firmware');
            notify({ snapshot: unavailable() });
            return;
        }
        climate = createNativeClimate(configs, specs, require('/usr/lib/someip.node'), notify, timed);
        await climate.start();
    }).catch((error) => {
        console.warn('PP DATA heat unavailable:', error.message);
        notify({ snapshot: unavailable() });
    });
}

module.exports = { specFor, legacyValue, select, createNativeClimate };
