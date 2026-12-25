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
        { key: 'rpm', field: 'statusEngineSpeed2', members: ['actualValueRPMEngineCrankshaft'], id: 25, mode: 'r', poll: 500, fresh: 1500 },
        { key: 'temperature', field: 'statusEngineTemperature', members: ['temperatureEngineOilDrive', 'temperatureEngineDrive'], mode: 'r', poll: 1000, fresh: 3000 },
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
    const instance = Object.keys(aliases).find((name) => id(aliases[name]) === 1);
    if (!wire || !instance || !wire.version) return null;
    const service = id(wire.serviceId);
    const major = Number(wire.version.major);
    if (!(service > 0 && service <= 0xffff && Number.isInteger(service) && Number.isInteger(major) && major >= 0 && major <= 255) ||
        (route.id && service !== route.id)) return null;
    const fields = [];
    for (const request of route.fields) {
        const field = (wire.fields || {})[request.field];
        const member = id(field && (request.mode === 'r' ? field.getter : field.notifier || field.event));
        if (Number.isInteger(member) && member > 0 && member <= 0xffff && (!request.id || member === request.id)) {
            fields.push(Object.assign({ member, due: 0 }, request));
        }
    }
    return fields.length ? { route, instance, service, major, fields, retryAt: 0, generation: 0 } : null;
}

function configuredFields(link, config) {
    const { instance, service, major } = link;
    if (!config || id(config.serviceId) !== service || !config.version || Number(config.version.major) !== major ||
        id((config.instances || {})[instance]) !== 1) return [];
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
    let interval;
    let started = false;
    let stopped = false;
    let shifting = false;
    let nextPublish = 0;
    let pressureRevision = 0;
    let shiftRevision = 0;

    function update(route, result, at) {
        const value = result && typeof result === 'object' ? result : {};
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
            const maxAge = key === 'rpm' && shifting ? 500 : sample.fresh;
            return at - sample.at < maxAge ? sample.value : null;
        }
        const unit = current('unit');
        const rawBoost = byte((current('boost') || {}).displayBoostPressure);
        const boost = rawBoost === null || (!unit && rawBoost !== 0) ? null : unit === 'PSI' ? rawBoost / 10 / PSI_PER_BAR : rawBoost / 100;
        const temperature = current('temperature') || {};
        const oil = byte(temperature.temperatureEngineOilDrive);
        const coolant = byte(temperature.temperatureEngineDrive);
        const outside = byte((current('outside') || {}).temperatureExterior);
        const rpm = (current('rpm') || {}).actualValueRPMEngineCrankshaft;
        // The gated read-only adapter may add intake and delta before IPC.
        send({ boost, rpmAt: rpm == null ? null : samples.rpm.at, oil: oil === null ? null : oil - 48, coolant: coolant === null ? null : coolant - 48,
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
            if (!stopped && (!proxy || link.proxy === proxy)) await detach(link, proxy);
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
                if (request.mode === 's') await detach(link, proxy);
                else request.due = Math.max(request.due, clock() + REQUEST_MS);
            }
        } finally { link.pending = false; }
    }

    function tick() {
        if (stopped) return;
        const now = clock();
        if (now >= nextPublish || nextPublish - now > WIDGET_TICK_MS) {
            nextPublish = now + (shifting ? SHIFT_TICK_MS : WIDGET_TICK_MS);
            publish();
        }
        for (const link of links) {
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
            const spec = {};
            links.forEach(({ route, instance, fields }) => {
                const attributes = {};
                fields.forEach(({ field, mode }) => { attributes[field] = mode; });
                spec[route.name] = { instances: [instance], attributes, methods: [] };
            });
            const configs = links.length ? await generate(database, spec) : {};
            if (stopped) return;
            links.forEach((link) => {
                const config = (configs || {})[link.route.name];
                link.fields = configuredFields(link, config);
                if (link.fields.length) link.config = config;
            });
            tick();
            interval = setInterval(tick, SHIFT_TICK_MS);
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
        if (intake) intake.allow(message.diagnosticUntil);
        shifting = message.shift;
        if (worker) worker.setShift(shifting);
    });
    invoke(async () => {
        const database = await loadDatabase();
        if (closing) return;
        const native = require('/usr/lib/someip.node');
        intake = require('./widget-intake').createIntake(database, native, generateConfigs);
        worker = createWidgetWorker(database, native, sample => {
            intake.sample(sample);
            transmit(sample);
        }, generateConfigs, invoke);
        worker.setShift(shifting);
        await worker.start();
    }, 15000).catch((error) => {
        console.warn('PP DATA widget telemetry:', error.message);
        process.exit(1);
    });
}

module.exports = { createWidgetWorker };
