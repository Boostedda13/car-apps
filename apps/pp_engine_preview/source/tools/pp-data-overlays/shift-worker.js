'use strict';

const { generateConfigs, loadDatabase } = require('./navigation-worker');

const CDS = 'de.bmw.infotainment.vehicle.CDS';
const MDRIVE = 'de.bmw.infotainment.misc.MDrive';
const RPM = 'statusEngineSpeed2';
const CRANKSHAFT = 'actualValueRPMEngineCrankshaft';
const POLL_MS = 50;
const FRESH_MS = 500;

function identifier(entry) {
    if (entry && typeof entry === 'object') {
        entry = entry.id === undefined ? entry.methodId : entry.id;
    }
    return Number(entry);
}

function rpmDecoder(schema) {
    const field = schema && schema.t === 'Struct' && Array.isArray(schema.e) &&
        schema.e.find((member) => member && member.n === CRANKSHAFT);
    if (!field || field.t !== 'UInt16' || (field.bw !== undefined && Number(field.bw) !== 16)) return null;
    return (sample) => {
        const raw = sample && typeof sample === 'object' ? sample[CRANKSHAFT] : undefined;
        return Number.isInteger(raw) && raw >= 0 && raw < 65535 ? raw / 4 : null;
    };
}

function factoryDecoder(schema) {
    // The two bytes of the MDrive notifier report the segment count and flash state.
    const fields = schema && schema.t === 'Struct' && Array.isArray(schema.e) && schema.e.slice(0, 2);
    if (!fields || fields.length !== 2 || !fields.every((member) => member && typeof member.n === 'string' &&
        (member.t === 'UInt8' || (member.t === 'Enum' && member.w === 1)) &&
        (member.bw === undefined || Number(member.bw) === 8))) return null;
    function byte(sample, member) {
        const raw = sample && typeof sample === 'object' ? sample[member.n] : undefined;
        if (typeof raw === 'string' && member.t === 'Enum' && member.e &&
            Object.prototype.hasOwnProperty.call(member.e, raw)) return member.e[raw];
        return raw;
    }
    return (sample) => {
        const count = byte(sample, fields[0]);
        const flash = byte(sample, fields[1]);
        return Number.isInteger(count) && count >= 0 && count <= 8 &&
            Number.isInteger(flash) && flash >= 0 && flash <= 3;
    };
}

function createShiftWorker(database, native, send, generate = generateConfigs, invoke = (operation) => operation()) {
    const proxies = [];
    let stopped = false;
    let factory = false;
    let interval;
    let factoryRetry;
    let pending = false;
    let lastRpmValid = null;

    function publish(rpm, at) {
        if (stopped || factory || (rpm === null && lastRpmValid === false)) return;
        lastRpmValid = rpm !== null;
        send({ rpm, at });
    }

    async function attach(name, id, isRpm) {
        const descriptor = (database.interfaces || {})[name];
        const instances = (database.instanceIDs || {})[name] || {};
        const instance = Object.keys(instances).find((key) => {
            const value = instances[key];
            return Number(value && typeof value === 'object' ? value.id || value.instanceId : value) === 1;
        });
        if (!descriptor || Number(descriptor.serviceId) !== id ||
            !descriptor.version || Number(descriptor.version.major) !== 1 || !instance) return;
        const fields = descriptor.fields || {};
        const names = Object.keys(fields).filter((key) => {
            const field = fields[key];
            return field && (isRpm ? key === RPM && identifier(field.getter) === 25 :
                identifier(field.notifier || field.event) === 0x8010);
        });
        if (names.length !== 1) return;
        const field = names[0];
        const rule = { instances: [instance], attributes: { [field]: isRpm ? 'r' : 's' }, methods: [] };
        const configs = await generate(database, { [name]: rule });
        const config = configs && configs[name];
        if (stopped || factory || !config || Number(config.serviceId) !== id || !config.version ||
            Number(config.version.major) !== 1 || identifier((config.instances || {})[instance]) !== 1) return;
        const signal = (config.fields || {})[field];
        if (!signal || (isRpm ? identifier(signal.getter) !== 25 :
            identifier(signal.event || signal.notifier) !== 0x8010)) return;
        const decode = isRpm ? rpmDecoder(signal.schema) : factoryDecoder(signal.schema);
        if (!decode) return;
        const proxy = await native.buildProxy(config, instance);
        if (stopped) {
            if (typeof proxy.shutdown === 'function') await proxy.shutdown();
            return;
        }
        proxies.push(proxy);
        let available = false;
        let generation = 0;
        let retryAt = 0;
        let subscription;
        async function poll() {
            const at = Date.now();
            if (!available || stopped || factory || pending || at < retryAt) return;
            const epoch = generation;
            pending = true;
            try {
                const sample = await invoke(() => proxy.getValue(field, FRESH_MS));
                if (available && epoch === generation) {
                    const age = Date.now() - at;
                    publish(age >= 0 && age < FRESH_MS ? decode(sample) : null, at);
                }
            } catch (error) {
                if (available && epoch === generation) {
                    retryAt = Date.now() + FRESH_MS;
                    publish(null, at);
                }
            } finally { pending = false; }
        }
        await proxy.init();
        if (stopped) return;
        function listenForFactory() {
            if (subscription || !available || stopped || factory) return;
            subscription = Promise.resolve().then(() => {
                if (stopped) return;
                return invoke(() => proxy.subscribe({ name: field, onReceive(sample) {
                    if (available && !factory && !stopped && decode(sample)) {
                        factory = true;
                        clearInterval(interval);
                        send({ factory: true });
                    }
                } }));
            }).catch(() => {
                subscription = null;
                if (!stopped && available) factoryRetry = setTimeout(listenForFactory, 2000);
            });
        }
        const onAvailability = (online) => {
            if (stopped || factory || available === (online === true)) return;
            available = online === true;
            generation++;
            if (!isRpm) {
                clearTimeout(factoryRetry);
                if (available) listenForFactory();
                return;
            }
            clearInterval(interval);
            if (available) {
                retryAt = 0;
                interval = setInterval(poll, POLL_MS);
                poll();
            } else publish(null, Date.now());
        };
        await proxy.subscribeToAvailability(onAvailability);
        if (typeof proxy.isAvailable === 'function') onAvailability(proxy.isAvailable());
        // MDrive can be described in the firmware even when the car has no provider.
        if (subscription) await subscription;
    }

    return {
        async start() {
            // A current MDrive report can release both displays before the first RPM read.
            await attach(MDRIVE, 0xb51f, false);
            if (!stopped && !factory) await attach(CDS, 0xb513, true);
        },
        async close() {
            stopped = true;
            clearInterval(interval);
            clearTimeout(factoryRetry);
            await Promise.all(proxies.splice(0).map(async (proxy) => {
                if (typeof proxy.shutdown === 'function') await proxy.shutdown();
            }));
        },
    };
}

if (require.main === module) {
    let worker;
    let sending = false;
    let latest;
    let closing = false;
    function bounded(operation, timeout = 3000) {
        // A stalled native binding must release the worker so its owner can reconnect.
        const deadline = setTimeout(() => process.exit(1), timeout);
        return Promise.resolve().then(operation).then((value) => {
            clearTimeout(deadline);
            return value;
        }, (error) => { clearTimeout(deadline); throw error; });
    }
    function transmit(message) {
        if (closing || !process.connected) return;
        if (sending) {
            // Keep at most one waiting sample. Factory detection takes precedence.
            if (!message.pulse && !(latest && latest.factory)) latest = message;
            return;
        }
        sending = true;
        process.send(message, (error) => {
            sending = false;
            const next = latest;
            latest = null;
            if (!error && next) transmit(next);
        });
    }
    const pulse = setInterval(() => transmit({ pulse: true }), 2000);
    process.once('disconnect', () => {
        closing = true;
        clearInterval(pulse);
        if (worker) worker.close().then(() => process.exit(0), () => process.exit(1));
        else process.exit(0);
    });
    bounded(async () => {
        const database = await loadDatabase();
        if (closing) return;
        worker = createShiftWorker(database, require('/usr/lib/someip.node'), transmit, generateConfigs, bounded);
        await worker.start();
    }, 15000).catch((error) => {
        console.warn('PP DATA shift lights:', error.message);
        process.exit(1);
    });
}

module.exports = { createShiftWorker };
