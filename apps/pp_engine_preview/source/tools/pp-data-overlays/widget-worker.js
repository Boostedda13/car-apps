'use strict';

const { generateConfigs, loadDatabase } = require('./navigation-worker');

const SHIFT_TICK_MS = 125;
const WIDGET_TICK_MS = 250;
const REQUEST_MS = 1000;
const RETRY_MS = 5000;
const PSI_PER_BAR = 14.5037738;
const ROUTES = [
    { name: 'de.bmw.infotainment.vehicle.Vehicle', fields: [
        { key: 'unit', field: 'statusNewCurrentUnitsStatusExt', members: ['unitOfMeasurementAirPressure'], mode: 'r', poll: 2000, fresh: 5000 },
    ] },
    { name: 'de.bmw.infotainment.drivingexcitement.FES', fields: [
        { key: 'boost', field: 'statusSwitchDriveDynamicSport2', members: ['displayBoostPressure'], mode: 'r', poll: WIDGET_TICK_MS, fresh: 1000 },
    ] },
    { name: 'de.bmw.infotainment.vehicle.CDS', id: 0xb513, fields: [
        { key: 'rpm', field: 'statusEngineSpeed2', members: ['actualValueRPMEngineCrankshaft'], id: 25, mode: 'r', poll: 250, fresh: 1500 },
    ] },
    { name: 'de.bmw.infrastructure.EnvironmentalInformation', fields: [
        { key: 'outside', field: 'ExteriorTemperature', members: ['temperatureExterior'], mode: 's', fresh: 60000 },
    ] },
];

function id(entry) {
    return Number(entry && typeof entry === 'object' ? entry.id || entry.methodId || entry.instanceId : entry);
}

function rule(database, route) {
    const wire = (database.interfaces || {})[route.name];
    const aliases = (database.instanceIDs || {})[route.name] || {};
    if (!wire) return null;
    // Prefer the exact manifest instance name, even if it maps to another wire ID.
    const instance = aliases['1'] ? '1' : Object.keys(aliases).find(name => id(aliases[name]) === 1) || '1';
    const instanceId = aliases[instance] === undefined ? 1 : id(aliases[instance]);
    const service = id(wire.serviceId);
    const major = wire.version ? Number(wire.version.major) : undefined;
    if (!Number.isInteger(instanceId) || instanceId <= 0 || instanceId > 65535 ||
        !(service > 0 && service <= 0xffff && Number.isInteger(service)) ||
        (route.id && service !== route.id)) return null;
    const inherited = {};
    for (let base = wire, depth = 0; base && depth <= 20; depth++) {
        for (const name of Object.keys(base.fields || {})) {
            if (!Object.prototype.hasOwnProperty.call(inherited, name)) inherited[name] = base.fields[name];
        }
        base = database.interfaces[base.extends];
    }
    const fields = [];
    for (const request of route.fields) {
        const field = inherited[request.field];
        const member = id(field && (request.mode === 'r' ? field.getter : field.notifier || field.event));
        if (Number.isInteger(member) && member > 0 && member <= 0xffff && (!request.id || member === request.id)) {
            fields.push(Object.assign({ member, due: 0 }, request));
        }
    }
    return fields.length ? { route, instance, instanceId, service, major, fields, retryAt: 0, generation: 0 } : null;
}

function configuredFields(link, config) {
    const { instance, service, major } = link;
    if (!config || id(config.serviceId) !== service || !config.version ||
        !Number.isInteger(Number(config.version.major)) || Number(config.version.major) < 0 ||
        Number(config.version.major) > 255 || (major !== undefined && Number(config.version.major) !== major) ||
        id((config.instances || {})[instance]) !== link.instanceId) return [];
    return link.fields.filter((request) => {
        const field = (config.fields || {})[request.field];
        if (!field || id(request.mode === 'r' ? field.getter : field.event || field.notifier) !== request.member) return false;
        const schema = field.schema;
        const scalar = request.key === 'rpm' ? /^UInt16$/ : /^(?:UInt(?:8|16|32)|Enum)$/;
        return !!(schema && schema.t === 'Struct' && Array.isArray(schema.e) && request.members.some((name) =>
            schema.e.some((item) => item && item.n === name && scalar.test(item.t))));
    });
}

function byte(value) {
    return Number.isInteger(value) && value >= 0 && value < 255 ? value : null;
}

function pressureUnit(value) {
    if (value === 'BAR' || value === 'KPA' || value === 'PSI') return value;
    return Number.isInteger(value) && value >= 1 && value <= 3 ? ['BAR', 'KPA', 'PSI'][value - 1] : null;
}

function createWidgetWorker(database, native, send, generate = generateConfigs, invoke = (fn) => fn(), clock = Date.now) {
    const links = ROUTES.map((route) => rule(database, route)).filter(Boolean);
    const samples = Object.create(null);
    const warnings = new Set();
    function warn(key, reason) {
        if (warnings.has(key)) return;
        warnings.add(key);
        console.warn('PP DATA widget ' + key + ': ' + reason);
    }
    let interval;
    let started = false;
    let stopped = false;
    let fuelOnly = false;
    let shifting = false;
    let nextPublish = 0;
    let pressureRevision = 0;
    let shiftRevision = 0;

    function update(route, result, at) {
        const raw = result && typeof result === 'object' ? result : {};
        const value = raw.value && typeof raw.value === 'object' && raw[route.members[0]] === undefined ?
            raw.value : raw;
        if (route.key === 'unit') {
            const unit = pressureUnit(value[route.members[0]]);
            if (unit !== (samples.unit ? samples.unit.value : null)) {
                pressureRevision++;
                delete samples.boost;
            }
            samples.unit = { value: unit, at, fresh: route.fresh };
        } else samples[route.key] = { value, at, fresh: route.fresh };
    }

    function publish() {
        const at = clock();
        function current(key) {
            const sample = samples[key];
            if (!sample || at < sample.at) return null;
            const maxAge = key === 'rpm' ? 500 : sample.fresh;
            return at - sample.at < maxAge ? sample.value : null;
        }
        const unit = current('unit');
        const rawBoost = byte((current('boost') || {}).displayBoostPressure);
        const boost = rawBoost === null || (!unit && rawBoost !== 0) ? null : unit === 'PSI' ? rawBoost / 10 / PSI_PER_BAR : rawBoost / 100;
        const outside = byte((current('outside') || {}).temperatureExterior);
        const rpm = (current('rpm') || {}).actualValueRPMEngineCrankshaft;
        // The gated read-only adapter may add intake and delta before IPC.
        send({ boost, rpmAt: rpm == null ? null : samples.rpm.at,
            outside: outside === null ? null : outside / 2 - 40, rpm: Number.isInteger(rpm) && rpm >= 0 && rpm < 65535 ? rpm / 4 : null,
            intake: null, heat: null, sae: unit ? unit === 'PSI' : null, at });
    }

    function invalidate(link) {
        link.available = false;
        link.generation++;
        for (const request of link.fields) {
            if (request.key === 'unit') update(request, null, clock());
            else delete samples[request.key];
        }
    }

    async function detach(link, proxy) {
        if (link.proxy === proxy) link.proxy = null;
        invalidate(link);
        link.retryAt = clock() + RETRY_MS;
        if (proxy && typeof proxy.shutdown === 'function') {
            link.retiring = true;
            try { await invoke(() => proxy.shutdown()); }
            catch (error) { /* The child will release native resources on exit. */ }
            finally { link.retiring = false; }
        }
    }

    async function attach(link) {
        const { config, instance } = link;
        link.pending = true;
        let proxy;
        try {
            proxy = await invoke(() => stopped ? null : native.buildProxy(config, instance));
            if (!proxy || stopped) { await detach(link, proxy); return; }
            link.proxy = proxy;
            await invoke(() => stopped ? undefined : proxy.init());
            if (stopped) return;
            let reported = false;
            function availability(online) {
                if (stopped || link.proxy !== proxy || typeof online !== 'boolean') return;
                reported = true;
                if (link.available === online) return;
                if (!online) {
                    // Retiring the proxy also invalidates its callbacks and asks for a fresh initial outside event.
                    if (link.fields.some((request) => request.mode === 's')) detach(link, proxy);
                    else invalidate(link);
                } else {
                    link.available = true;
                    link.fields.forEach((request) => { request.due = 0; });
                }
            }
            await invoke(() => stopped ? undefined : proxy.subscribeToAvailability(availability));
            if (!stopped && !reported && typeof proxy.isAvailable === 'function') {
                const current = await invoke(() => proxy.isAvailable());
                if (!reported) availability(current);
            }
        } catch (error) {
            if (!stopped && (!proxy || link.proxy === proxy)) {
                warn(link.route.name, 'native proxy startup failed');
                await detach(link, proxy);
            }
        } finally { link.pending = false; }
    }

    async function takeSample(link, request, now) {
        const { proxy, generation } = link;
        const pressure = pressureRevision;
        const shift = shiftRevision;
        const current = () => !stopped && link.proxy === proxy && link.generation === generation && link.available;
        link.pending = true;
        request.due = now + (request.key === 'rpm' && shifting ? SHIFT_TICK_MS : request.poll || RETRY_MS);
        try {
            if (request.mode === 's') {
                let subscribed = false;
                let initial;
                await invoke(() => current() ? proxy.subscribe({ name: request.field, onReceive(value) {
                    if (!current()) return;
                    if (subscribed) update(request, value, clock());
                    else initial = { value, at: clock() };
                } }) : undefined);
                if (current()) {
                    subscribed = true;
                    request.due = Infinity;
                    if (initial) update(request, initial.value, initial.at);
                    initial = undefined;
                }
            } else {
                const result = await invoke(() => current() ? proxy.getValue(request.field, REQUEST_MS) : undefined);
                if (current() && clock() >= now && clock() - now < REQUEST_MS &&
                    (request.key !== 'boost' || pressure === pressureRevision) && (request.key !== 'rpm' || shift === shiftRevision)) {
                    update(request, result, now);
                }
            }
        } catch (error) {
            if (current()) {
                warn(request.field, 'native signal read failed');
                if (request.mode === 's') await detach(link, proxy);
                else request.due = Math.max(request.due, clock() + REQUEST_MS);
            }
        } finally { link.pending = false; }
    }

    function tick() {
        if (stopped) return;
        const now = clock();
        if (now >= nextPublish || nextPublish - now > WIDGET_TICK_MS) {
            nextPublish = now + SHIFT_TICK_MS;
            publish();
        }
        for (const link of links) {
            if (fuelOnly && !link.fields.some(field => field.key === 'rpm')) continue;
            if (!link.config || link.pending || link.retiring || now < link.retryAt) continue;
            if (!link.proxy) attach(link);
            else if (link.available) {
                const request = link.fields.reduce((next, field) =>
                    now >= field.due && (!next || field.due < next.due) ? field : next, null);
                if (request) takeSample(link, request, now);
            }
        }
    }

    return {
        async start() {
            if (stopped || started) return;
            started = true;
            for (const route of ROUTES) {
                const link = links.find(candidate => candidate.route === route);
                if (!link) { warn(route.name, 'missing interface or fields'); continue; }
                const attributes = {};
                link.fields.forEach(({ field, mode }) => { attributes[field] = mode; });
                const spec = { instances: [link.instance], attributes, methods: [] };
                try {
                    const configs = await generate(database, { [route.name]: spec });
                    if (stopped) return;
                    const config = (configs || {})[route.name];
                    const fields = configuredFields(link, config);
                    for (const request of link.fields) {
                        if (!fields.includes(request)) warn(request.field, 'incompatible generated field');
                    }
                    link.fields = fields;
                    if (fields.length) link.config = config;
                } catch (error) { warn(route.name, 'configuration unavailable'); }
                if (stopped) return;
            }
            tick();
            interval = setInterval(tick, SHIFT_TICK_MS);
        },
        setFuel(enable) {
            if (fuelOnly === enable) return;
            fuelOnly = enable;
            delete samples.boost;
            pressureRevision++;
        },
        setShift(enable) {
            if (stopped || typeof enable !== 'boolean' || enable === shifting) return;
            shifting = enable;
            shiftRevision++;
            delete samples.rpm;
            nextPublish = 0;
            links.forEach((link) => {
                const rpm = link.fields.find((field) => field.key === 'rpm');
                if (rpm) rpm.due = 0;
            });
        },
        async close() {
            if (stopped) return;
            stopped = true;
            clearInterval(interval);
            await Promise.all(links.map((link) => detach(link, link.proxy)));
        },
    };
}

if (require.main === module) {
    let worker, intake;
    let closing = false;
    let sending = false;
    let waiting;
    let shifting = false;
    let fuel = false;
    function invoke(operation, timeout = 3000) {
        const deadline = setTimeout(() => process.exit(1), timeout);
        return Promise.resolve().then(operation).then((value) => {
            clearTimeout(deadline);
            return value;
        }, (error) => { clearTimeout(deadline); throw error; });
    }
    function transmit(sample) {
        if (closing || !process.connected) return;
        if (sending) { waiting = sample; return; }
        sending = true;
        process.send(sample, (error) => {
            sending = false;
            const next = waiting;
            waiting = undefined;
            if (!error && next) transmit(next);
        });
    }
    function close() {
        if (closing) return;
        closing = true;
        waiting = undefined;
        if (!worker) process.exit(0);
        invoke(() => Promise.all([worker.close(), intake.close()]), 1100).then(() => process.exit(0), () => process.exit(1));
    }
    process.once('disconnect', close);
    process.once('SIGTERM', close);
    process.on('message', (message) => {
        if (!message || typeof message.shift !== 'boolean') return;
        fuel = !!message.fuel;
        if (intake) {
            intake.setFuel(fuel);
            intake.allow(message.diagnosticUntil);
        }
        shifting = message.shift;
        if (worker) { worker.setFuel(fuel); worker.setShift(shifting); }
    });
    invoke(async () => {
        const database = await loadDatabase();
        if (closing) return;
        const native = require('/usr/lib/someip.node');
        intake = require('./widget-intake').createIntake(database, native, generateConfigs, Date.now, invoke);
        intake.setFuel(fuel);
        worker = createWidgetWorker(database, native, sample => {
            sample.fuel = fuel;
            intake.sample(sample);
            transmit(sample);
        }, generateConfigs, invoke);
        worker.setFuel(fuel);
        worker.setShift(shifting);
        await worker.start();
    }, 15000).catch((error) => {
        console.warn('PP DATA widget telemetry:', error.message);
        process.exit(1);
    });
}

module.exports = { createWidgetWorker };
