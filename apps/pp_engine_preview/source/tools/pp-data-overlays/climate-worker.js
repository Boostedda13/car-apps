'use strict';

const { loadDatabase, generateConfigs } = require('./navigation-worker');
const MASTER = 'de.bmw.infotainment.climate.climatemaster.ClimateMaster';
const LEGACY = 'de.bmw.infotainment.climate.Climate';
const BODY = 'de.bmw.body.steeringwheelcomfort.SteeringWheelClimate';
const AUTO_STATUS = 'statusAURAPerso';
const LEGACY_MODES = 'statusACFunctionsAvailibility';
const REFRESH_MS = 30000;
const REREAD_MS = 10000;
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
            [LEGACY_MODES, 0x8031, 49, 'rs'],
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

function memberScalar(record, names, schema) {
    const key = Object.keys(record).find((name) => names.includes(normal(name)));
    if (key === undefined) return null;
    return readScalar(record[key], definitions(schema).find((def) => def.n === key) || schema);
}

function scalar(value, names, schema) {
    for (const record of structures(value)) {
        const parsed = memberScalar(record, names, schema);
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

function freshField(name, entry, now) {
    // AURA has no getter. Its subscription supplies the initial value and subsequent changes for this offer.
    return name === AUTO_STATUS || (now >= entry.at && now - entry.at <= 2 * REFRESH_MS);
}

function field(service, name) {
    const entry = service && service.available && service.values.get(name);
    return entry && freshField(name, entry, Date.now()) ? entry.value : null;
}

function steps(level, max) {
    return Number.isInteger(level) && Number.isInteger(max) && max >= 1 && max <= 4 && level >= 0 && level <= max
        ? { level, max } : null;
}

function masterSeatInterface(service) {
    return service && service.available && service.config.methods.requestSeatClimateSeatHeating &&
        fieldShape(service, 'statusAvailableSeatClimate') && fieldShape(service, 'statusSeatClimateHeating');
}

function heatingZones(service, value) {
    const schema = nestedArraySchema(fieldShape(service, 'statusAvailableSeatClimate'), 3);
    return ordered(value, schema, 2).filter((entry) => entry[0] === 1 && (entry[1] === 1 || entry[1] === 2))
        .map((entry) => entry[1]);
}

function seatMaster(service, zone) {
    const statusField = 'statusSeatClimateHeating';
    const status = field(service, statusField);
    const schema = fieldShape(service, statusField);
    for (const entry of structures(status)) {
        const where = memberScalar(entry, ['operationzone', 'zone'], schema);
        if (where !== zone) continue;
        const level = memberScalar(entry, ['configuredintensitylevel', 'configuredlevel'], schema);
        const maximum = memberScalar(entry, ['maxvalue', 'maximumvalue'], schema);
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
    const automatic = field(service, 'statusModeAirConditioning' + seat);
    const manual = 'statusSeatHeating' + seat;
    const value = field(service, manual);
    if (automatic === null || value === null) return null;
    const manualSchema = fieldShape(service, manual);
    const stage = typeof value === 'object' ? scalar(value, ['statusseatheater' + seat.toLowerCase(), 'statusseatheating' + seat.toLowerCase()], manualSchema) :
        readScalar(value, manualSchema);
    if (!steps(stage, 3) || (automatic !== 0 && automatic !== 1)) return null;
    const setter = automatic ? 'operationAURAPerso' : 'operationStratificationSeatHeating';
    try { legacyValue(fieldShape(service, setter), zone, !!automatic, 1); }
    catch (error) { return null; }
    if (automatic === 0) return steps(stage, 3);
    const status = field(service, AUTO_STATUS);
    const statusSchema = fieldShape(service, AUTO_STATUS);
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

function select(services, key, masterZones) {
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
    if (masterSeatInterface(master)) {
        const availability = field(master, 'statusAvailableSeatClimate');
        if (availability !== null && heatingZones(master, availability).includes(zone)) {
            if (master.waitingForSeatLevel && master.waitingForSeatLevel.has(zone)) return null;
            part = seatMaster(master, zone);
            return part ? { part, service: master, zone, expected: 'statusSeatClimateHeating' } : null;
        }
    }
    if (masterZones && masterZones.has(zone)) return null;
    if ((part = legacySeat(legacy, zone))) {
        return { part, service: legacy, zone, expected: part.max === 4 ? AUTO_STATUS :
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
    const auto = expected === AUTO_STATUS;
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

function createNativeClimate(configs, specs, native, notify, timed, loadConfig, previousMasterZones = []) {
    const services = new Map();
    const retryMs = 5000;
    const providers = Object.keys(specs).map((name) => ({ name, config: configs[name], spec: specs[name],
        retryAt: Infinity, backoff: retryMs, attaching: false }));
    const displayed = new Map();
    const revisions = {};
    // Remember ownership only. A withdrawn or incomplete provider cannot supply a level or receive a tap.
    const masterZones = new Set(previousMasterZones.filter((zone) => zone === 1 || zone === 2));
    let publishedZoneCount = 0;
    let queries = [];
    let queued;
    let writing = false;
    let confirming;
    let schedule;
    let stopped = false;
    let ready = false;

    function publish() {
        if (stopped) return;
        let changed = publishedZoneCount !== masterZones.size;
        const next = unavailable();
        for (const key of KEYS) {
            const route = ready ? select(services, key, masterZones) : null;
            const previous = displayed.get(key);
            if (!displayed.has(key) || !!previous !== !!route || (route && (previous.service !== route.service ||
                previous.expected !== route.expected || previous.part.level !== route.part.level || previous.part.max !== route.part.max))) {
                revisions[key] = (revisions[key] || 0) + 1;
                displayed.set(key, route);
                changed = true;
            }
            if (route) next[key] = route.part;
        }
        if (changed) {
            publishedZoneCount = masterZones.size;
            notify({ snapshot: next, revisions: Object.assign({}, revisions), masterZones: Array.from(masterZones) });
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
        const route = select(services, work.key, masterZones);
        const current = route && route.service.values.get(route.expected);
        const same = sameRoute(route, work.route, work.epoch);
        const matched = same && current && current !== work.baseline && route.part.level === work.level &&
            route.part.max === work.route.part.max && Date.now() <= work.deadline;
        if (matched || !same || Date.now() >= work.deadline) {
            confirming = null;
            if (!matched && same && work.route.expected === AUTO_STATUS && current === work.baseline) {
                offered(work.route.service, false);
            }
            finish(work, !!matched);
        }
    }

    function updateSeatAvailability(service, value) {
        const zones = heatingZones(service, value);
        for (const zone of [1, 2]) {
            const wasAvailable = service.heatingZones.includes(zone);
            const available = zones.includes(zone);
            if (wasAvailable === available) continue;
            service.seatOfferRevision++;
            if (available) masterZones.add(zone);
            else service.waitingForSeatLevel.add(zone);
        }
        service.heatingZones = zones;
    }

    function acceptValue(service, name, value, fromGetter = false) {
        if (stopped || !service.available) return;
        const now = Date.now();
        const previous = service.values.get(name);
        service.values.set(name, { value, at: now });
        let restoredLevel = false;
        if (service.name === MASTER && masterSeatInterface(service)) {
            if (name === 'statusAvailableSeatClimate') {
                if (previous && !freshField(name, previous, now)) updateSeatAvailability(service, null);
                updateSeatAvailability(service, value);
            }
            if (name === 'statusSeatClimateHeating' && field(service, 'statusAvailableSeatClimate') !== null) {
                for (const zone of service.heatingZones) {
                    if (service.waitingForSeatLevel.delete(zone)) restoredLevel = true;
                }
            }
        }
        if (service.name === LEGACY && name === LEGACY_MODES) {
            for (const mode of ['statusModeAirConditioningDR', 'statusModeAirConditioningPS']) {
                const valueForSeat = scalar(value, [normal(mode)], fieldShape(service, name));
                if (valueForSeat === 0 || valueForSeat === 1) service.values.set(mode, { value: valueForSeat, at: now });
                // A 3 in a notification leaves this seat unspecified. Keep its own last explicit timestamp.
                else if (fromGetter || valueForSeat !== 3) service.values.delete(mode);
            }
            publish();
        } else if (restoredLevel || !previous || !freshField(name, previous, now) || JSON.stringify(previous.value) !== JSON.stringify(value)) publish();
        checkConfirmation();
    }

    function offered(service, available) {
        if (stopped || service.retired || services.get(service.name) !== service || service.available === available) return;
        service.available = available;
        service.values.clear();
        service.epoch++;
        if (available) {
            service.offeredAt = Date.now();
        } else {
            // The legacy AUTO level only arrives on subscription. Attach a fresh proxy on
            // the next offer so old callbacks cannot repopulate the cache after a wake.
            service.retired = true;
            service.provider.retriedSilentAuto = false;
            service.provider.retryAt = 0;
        }
        publish();
        checkConfirmation();
    }

    async function subscribeField(service, listener) {
        let subscribed = false;
        let failed = false;
        let initial;
        let received = false;
        try {
            await timed(() => service.proxy.subscribe({ name: listener.name, onReceive(value) {
                if (subscribed) acceptValue(service, listener.name, value);
                else if (!failed) { initial = value; received = true; }
            } }));
            subscribed = true;
            listener.due = Infinity;
            if (received) acceptValue(service, listener.name, initial);
            initial = null;
            if (listener.name === AUTO_STATUS) listener.checkAt = Date.now() + retryMs;
        } catch (error) {
            // Any callback retained from a rejected subscription cannot update the service.
            failed = true;
            initial = null;
            listener.due = Date.now() + listener.backoff;
            listener.backoff = Math.min(listener.backoff * 2, 60000);
            console.warn('PP DATA heat subscription ' + listener.name + ': ' + error.message);
        }
    }

    function recoverSilentAuto(now) {
        const service = services.get(LEGACY);
        if (!service || !service.available || service.provider.retriedSilentAuto || service.values.has(AUTO_STATUS)) return;
        const listener = service.listeners.get(AUTO_STATUS);
        if (!listener || !(listener.checkAt <= now)) return;
        // A notifier-only AUTO level may miss its initial event on wake. Reattach once
        // on an offered AUTO provider. Keep listening if the fresh subscription is silent too.
        if (field(service, 'statusModeAirConditioningDR') === 1 || field(service, 'statusModeAirConditioningPS') === 1) {
            offered(service, false);
            service.provider.retriedSilentAuto = true;
        }
    }

    async function shutdown(service) {
        services.delete(service.name);
        service.available = false;
        service.retired = true;
        service.values.clear();
        queries = queries.filter((item) => item.service !== service);
        if (typeof service.proxy.shutdown === 'function') await timed(() => service.proxy.shutdown()).catch(() => {});
    }

    async function setup(provider, initial) {
        const { name, spec } = provider;
        provider.attaching = true;
        provider.retryAt = Infinity;
        try {
            const previous = services.get(name);
            if (previous) await shutdown(previous);
            if (stopped) return;
            if (!provider.config) provider.config = await timed(() => loadConfig(name, spec), 15000);
            const config = provider.config;
            if (!config) throw new Error('Climate interface configuration unavailable');
            const p = await timed(() => native.buildProxy(config, spec.instances[0]));
            const service = { provider, config, name, proxy: p, available: false, epoch: 0, values: new Map(), listeners: new Map() };
            if (name === MASTER) {
                service.heatingZones = [];
                service.waitingForSeatLevel = new Set();
                service.seatOfferRevision = 0;
            }
            services.set(name, service);
            if (stopped) { await shutdown(service); return; }
            await timed(() => p.init());
            if (typeof p.subscribeToAvailability !== 'function') throw new Error('Climate availability notifications unsupported');
            let reported = false;
            await timed(() => p.subscribeToAvailability((value) => {
                if (typeof value !== 'boolean') return;
                reported = true;
                offered(service, value);
            }));
            if (!reported && typeof p.isAvailable === 'function') {
                const available = await timed(() => p.isAvailable());
                if (!reported) offered(service, available === true);
            }
            provider.backoff = retryMs;
            for (const [fieldName, access] of Object.entries(spec.attributes)) {
                if (stopped || service.retired) break;
                if (!config.fields[fieldName]) continue;
                if (access.includes('r')) queries.push({ service, name: fieldName, due: 0 });
                if (access.includes('s')) {
                    const listener = { name: fieldName, due: 0, backoff: retryMs };
                    service.listeners.set(fieldName, listener);
                    if (initial && service.available) await subscribeField(service, listener);
                }
            }
        } catch (error) {
            const service = services.get(name);
            if (service) await shutdown(service);
            provider.retryAt = Date.now() + provider.backoff;
            provider.backoff = Math.min(provider.backoff * 2, 60000);
            console.warn('PP DATA heat initialization ' + name + ': ' + error.message);
        } finally {
            provider.attaching = false;
        }
    }

    async function query(fieldQuery) {
        const { service, name } = fieldQuery;
        const epoch = service.epoch;
        const seatOfferRevision = service.seatOfferRevision;
        const baseline = service.values.get(name);
        fieldQuery.due = Date.now() + REFRESH_MS;
        try {
            const value = await timed(() => service.proxy.getValue(name, 1250));
            if (name === 'statusSeatClimateHeating' && service.seatOfferRevision !== seatOfferRevision) {
                fieldQuery.due = 0;
                return;
            }
            if (service.epoch === epoch && service.values.get(name) === baseline) acceptValue(service, name, value, true);
        } catch (error) {
            // A cold provider may reject its first read and never notify for an unchanged field.
            // Read a known field again before its value expires and hides the button.
            fieldQuery.due = Date.now() + (baseline ? REREAD_MS : retryMs);
        }
    }

    async function tap(work) {
        const { route, epoch } = work;
        const { level: now, max } = route.part;
        // One tap turns a seat fully on. With any heat on, one tap turns it off. The wheel steps through its levels.
        const next = work.key === 'driver.wheel' ? now + 1 : now ? 0 : max;
        const level = next > max ? 0 : next;
        let baseline;
        try {
            const response = await timed(() => {
                const current = select(services, work.key, masterZones);
                const age = Date.now() - work.at;
                if (stopped || age < 0 || age > 3000 || revisions[work.key] !== work.revision || !sameRoute(current, route, epoch) ||
                    current.part.level !== route.part.level || current.part.max !== route.part.max) {
                    throw new Error('Climate state changed before the request');
                }
                baseline = route.service.values.get(route.expected);
                return activate(route, level);
            });
            if (route.service.name === MASTER && !accepted(response, route.zone)) { finish(work, false); return; }
        } catch (error) {
            console.warn('PP DATA heat request ' + work.key + ': ' + error.message);
            if (baseline && route.expected === AUTO_STATUS && baseline === route.service.values.get(route.expected)) {
                offered(route.service, false);
            }
            finish(work, false);
            return;
        }
        if (stopped) return;
        const poll = queries.find((candidate) => candidate.service === route.service && candidate.name === route.expected);
        confirming = { id: work.id, key: work.key, route, epoch, level, baseline, poll, pollAt: 0, deadline: Date.now() + 2200 };
        checkConfirmation();
    }

    const cycle = async () => {
        schedule = null;
        if (stopped) return;
        const now = Date.now();
        let expired = false;
        for (const service of services.values()) {
            for (const [name, entry] of service.values) {
                if (!freshField(name, entry, now)) {
                    if (service.name === MASTER && name === 'statusAvailableSeatClimate') updateSeatAvailability(service, null);
                    service.values.delete(name);
                    expired = true;
                }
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
        } else if (confirming) {
            if (confirming.poll && confirming.pollAt <= now) {
                confirming.pollAt = now + 400;
                await query(confirming.poll);
            }
        } else {
            recoverSilentAuto(now);
            // Reattach failed providers independently of commands and reads on healthy ones.
            for (const provider of providers) {
                if (provider.retryAt <= now && !provider.attaching) setup(provider, false);
            }
            let target = queries.filter((item) => item.service.available && item.due <= now)
                .sort((a, b) => a.due - b.due)[0];
            let subscribeOn;
            for (const service of services.values()) {
                if (!service.available || service.provider.attaching) continue;
                for (const listener of service.listeners.values()) {
                    if (listener.due <= now && (!target || listener.due < target.due)) {
                        target = listener;
                        subscribeOn = service;
                    }
                }
            }
            if (subscribeOn) await subscribeField(subscribeOn, target);
            else if (target) await query(target);
        }
        if (!stopped) schedule = setTimeout(cycle, queued ? 0 : confirming ? 150 : 300);
    };

    return {
        async start() {
            publish();
            for (const provider of providers) {
                if (stopped) break;
                // Missing or denied providers do not stop the other generations.
                await setup(provider, true);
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
            const route = select(services, work.key, masterZones);
            const now = Date.now();
            const at = work.at;
            const revision = revisions[work.key];
            if (!route || !Number.isSafeInteger(work.revision) || work.revision !== revision ||
                !Number.isFinite(at) || at < route.service.offeredAt || at > now || now - at > 3000 ||
                !work.expected || work.expected.level !== route.part.level || work.expected.max !== route.part.max) {
                finish(work, false);
                return;
            }
            queued = { id: work.id, key: work.key, at, revision, route, epoch: route.service.epoch };
            if (schedule) {
                clearTimeout(schedule);
                schedule = setTimeout(cycle, 0);
            }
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
    function timed(fn, timeout = 2700) {
        const deadline = setTimeout(() => process.exit(1), timeout);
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
    timed(loadDatabase, 15000).then(async (database) => {
        const specs = {};
        for (const name of Object.keys(PROFILES)) {
            const spec = specFor(database, name);
            if (spec && Object.keys(spec.attributes).length) specs[name] = spec;
        }
        if (!Object.keys(specs).length) {
            console.warn('PP DATA heat unavailable for this firmware');
            notify({ snapshot: unavailable() });
            return;
        }
        climate = createNativeClimate({}, specs, require('/usr/lib/someip.node'), notify, timed,
            async (name, spec) => (await generateConfigs(database, { [name]: spec }))[name],
            process.argv.slice(2).map(Number));
        await climate.start();
    }).catch((error) => {
        console.warn('PP DATA heat unavailable:', error.message);
        // The parent clears stale state and retries discovery after a transient startup failure.
        process.exit(1);
    });
}

module.exports = { specFor, legacyValue, select, createNativeClimate };
