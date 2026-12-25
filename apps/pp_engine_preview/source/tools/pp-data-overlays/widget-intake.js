'use strict';

// Fixed DME measurements only. No session change, keepalive or control requests.
// The foreground app has priority and revokes the short lease when it connects.
const { REQUESTS, IGNITION, splitAngles, decodeCluster, FUEL_REQUESTS, decodeFuel } = require('../../package/data/cluster-signals');
const NAME = 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu';
const INSTANCE = 'SystemFunctionsInternalTasuInst1';
const GAP = 500, TIMEOUT = 2000;

function createIntake(database, native, generate, clock = Date.now) {
    function schedule(list) {
        return list.map(r => Object.assign({ due: 0, failures: 0 }, r));
    }
    const engineEntries = schedule(REQUESTS);
    const fuelEntries = schedule(FUEL_REQUESTS);
    let fuel = false, entries = engineEntries;
    const cylinders = IGNITION.map(id => entries.find(r => r.service === 0x22 && r.id === id));
    let proxy, online = false, allowed = 0, rpmAt = 0, pending = false, next = 0, stopped = false;
    let freshRpm = false;
    const warned = new Set();
    function report(reason) {
        if (warned.has(reason)) return;
        warned.add(reason);
        console.warn('PP DATA widget TASU: ' + reason);
    }
    let waiting, cursor = 1, pressureTurn = true, group = true, generation = 0;
    function active(now) {
        return !stopped && allowed > now && allowed - now <= 1000 && rpmAt && now >= rpmAt && now - rpmAt < 1250;
    }
    function mayRequest(now) {
        return active(now) && freshRpm && now - rpmAt < 500;
    }
    function reset() {
        generation++;
        waiting = null;
        for (const entry of entries) {
            entry.reply = null;
            if (!entry.failures) entry.due = 0;
        }
    }
    function choose(now, outside) {
        if (!fuel && pressureTurn && entries[0].due <= now) return entries[0];
        const start = fuel ? 0 : 1;
        for (let i = start; i < entries.length; i++) {
            const entry = entries[cursor];
            cursor = cursor + 1 === entries.length ? start : cursor + 1;
            if (entry.due > now) continue;
            if (entry.service === 1 && ((entry.id === 0x46 && Number.isFinite(outside)) ||
                (entry.id === 0x52 && !entries.some(r => r.id === 0x550d && r.failures)))) continue;
            return entry;
        }
        return !fuel && entries[0].due <= now ? entries[0] : null;
    }
    function failure(request, now) {
        if (!request || waiting !== request) return;
        waiting = null;
        if (request.items.length > 1) {
            group = false; // Try separate cylinder reads on firmware rejecting multi-DID requests.
            return;
        }
        const entry = request.items[0];
        entry.failures = Math.min(5, entry.failures + 1);
        entry.due = now + Math.min(30000, 1000 * Math.pow(2, entry.failures));
    }
    function receive(event) {
        const now = clock(), request = waiting;
        if (!request || !active(now) || now < request.at || now - request.at >= TIMEOUT || !event ||
            ![undefined, 0, 'NO_ERROR'].includes(event.errorCode)) return;
        const frame = event.udsResponse || event;
        const bytes = frame.data || frame;
        if (!(bytes instanceof Uint8Array || Array.isArray(bytes)) || bytes.length < 12 || bytes.length > 34 ||
            bytes[2] === 0x7f || bytes[6] !== 0x12) return;
        const first = request.items[0];
        if (bytes[9] === 0x7f && bytes[10] === first.service) {
            if (bytes[11] !== 0x78) failure(request, now);
            return;
        }
        if (bytes[9] !== first.service + 0x40) return;
        for (let i = 9; i < bytes.length; i++) {
            if (!Number.isInteger(bytes[i]) || bytes[i] < 0 || bytes[i] > 255) return;
        }
        const payload = Buffer.from(bytes.slice(9));
        let replies;
        if (request.items.length > 1) {
            replies = splitAngles(payload);
            if (!replies) return;
        } else {
            const obd = first.service === 1;
            const length = obd ? 3 : (first.id === 0x550d || first.id === 0x554c ? 4 : 5);
            if (payload.length !== length || (obd ? payload[1] : payload.readUInt16BE(1)) !== first.id) return;
            replies = [payload];
        }
        waiting = null;
        request.items.forEach((item, i) => {
            item.at = now;
            item.reply = replies[i];
            item.failures = 0;
            item.due = request.at + item.interval;
        });
    }
    async function poll(entry) {
        pending = true;
        const epoch = generation;
        let request;
        try {
            if (!proxy) {
                const result = await generate(database, { [NAME]: { instances: [INSTANCE],
                    methods: ['sendTasuRequest'], broadcasts: ['sendTasuResponse'] } });
                const config = result && result[NAME];
                if (stopped) return;
                if (!config || Number(config.serviceId) !== 0xf8a6 || !config.methods || !config.methods.sendTasuRequest) {
                    report('missing request configuration');
                    next = clock() + 30000;
                    return;
                }
                const p = await native.buildProxy(config, INSTANCE);
                try {
                    if (stopped) return;
                    await p.init();
                    await p.subscribeToAvailability(available => {
                        if (online && !available) reset();
                        online = !!available;
                    });
                    await p.subscribe({ name: 'sendTasuResponse', onReceive: receive });
                    if (stopped) return;
                    proxy = p;
                } finally { if (!proxy && p && p.shutdown) await p.shutdown(); }
            }
            if (stopped || !(typeof proxy.isAvailable === 'function' ? await proxy.isAvailable() : online)) {
                next = clock() + 1000;
                return;
            }
            const now = clock();
            if (epoch !== generation || !mayRequest(now)) return;
            const items = group && cylinders.includes(entry) ? cylinders : [entry];
            const payload = [];
            for (const item of items) {
                if (item.service === 0x22) payload.push(item.id >> 8);
                payload.push(item.id & 255);
            }
            pressureTurn = entry !== entries[0];
            next = now + GAP;
            request = waiting = { at: now, items };
            const result = await proxy.callMethod('sendTasuRequest', { sourceAddress: 0xf2, targetAddress: 0x12,
                serviceID: entry.service, subroutineID: 0, udsDataLength: payload.length,
                udsData: Buffer.from(payload), deadlockTime: 0 }, TIMEOUT);
            const status = result && typeof result === 'object' ? result.TasuErrorEnum : result;
            if (![undefined, 0, 1, 'NO_ERROR', 'REQUEST_PENDING'].includes(status)) failure(request, clock());
        } catch (error) {
            report(request ? 'read failed' : 'connection failed');
            if (request) failure(request, clock());
            else next = clock() + 5000;
        } finally { pending = false; }
    }
    return {
        setFuel(enable) {
            if (stopped || typeof enable !== 'boolean' || fuel === enable) return;
            reset();
            fuel = enable;
            entries = fuel ? fuelEntries : engineEntries;
            cursor = fuel ? 0 : 1;
            pressureTurn = true;
        },
        allow(until) {
            if (!until || allowed <= clock()) reset();
            allowed = Number.isFinite(until) ? until : 0;
        },
        sample(data) {
            const now = clock();
            // A missing tick pauses new requests. Keep the last replies through brief
            // scheduling gaps, but clear them immediately on a reported engine stop.
            freshRpm = Number.isFinite(data.rpm) && data.rpm > 500 && Number.isFinite(data.rpmAt);
            if (freshRpm) rpmAt = data.rpmAt;
            else if (Number.isFinite(data.rpm)) rpmAt = 0;
            if (!active(now)) { reset(); return; }
            if (waiting && (now < waiting.at || now - waiting.at >= TIMEOUT)) failure(waiting, now);
            if (!pending && !waiting && mayRequest(now) && (now >= next || next - now > 30000)) {
                const entry = choose(now, data.outside);
                if (entry) poll(entry);
            }
            function reply(service, id, maxAgeMs) {
                const entry = entries.find(e => e.id === id && e.service === service);
                return entry && entry.reply && now >= entry.at && now - entry.at < maxAgeMs ? entry.reply : null;
            }
            Object.assign(data, fuel ? decodeFuel(reply) : decodeCluster(reply, data.outside, data.intake));
        },
        async close() {
            stopped = true;
            reset();
            if (proxy && proxy.shutdown) await proxy.shutdown();
        },
    };
}

module.exports = { createIntake };
