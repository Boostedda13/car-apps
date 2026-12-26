'use strict';

// Fixed DME measurements only. No session change, keepalive or control requests.
// The foreground app has priority and revokes the short lease when it connects.
const { REQUESTS, IGNITION, splitWords, decodeCluster, FUEL_REQUESTS, decodeFuel,
    DME_SOFTWARE, MHD_ETHANOL_READ, hasMhdEthanol } = require('../../package/data/cluster-signals');
const TASU = 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu';
const INSTANCE = 'SystemFunctionsInternalTasuInst1';
const TASU_SPEC = { instances: [INSTANCE], methods: ['sendTasuRequest'], broadcasts: ['sendTasuResponse'] };
const GAP = 125, TIMEOUT = 2000;
// The owner's ticks set the pace. One that lands slightly early must not cost a whole tick.
const EARLY_MS = 10;
// Engine-off checks while CDS is missing. Slow enough to leave the bus alone.
const STOPPED_MS = 5000;

function createIntake(config, native, clock = Date.now, invoke = fn => fn()) {
    function schedule(list) {
        return list.map(r => Object.assign({ due: 0, failures: 0 }, r));
    }
    // One software check decides whether the MHD ethanol address is known.
    const software = { ecu: 0x12, service: 0x22, id: DME_SOFTWARE, interval: Infinity };
    const engineEntries = schedule(REQUESTS.concat(software));
    const fuelEntries = schedule(FUEL_REQUESTS.concat(software));
    let mhdEthanol;
    const fuelGroup = fuelEntries.filter(item => item.service === 0x22 && item.id !== 0x550d && item.id !== DME_SOFTWARE);
    let batchFuel = true;
    let fuel = false, entries = engineEntries;
    const cylinders = IGNITION.map(id => entries.find(r => r.service === 0x22 && r.id === id));
    let session, allowed = 0, rpmAt = 0, pending = false, next = 0, stopped = false;
    // When the firmware has no usable CDS getter, qualify the engine with
    // OBD PID 0C on this same queue. Never infer RPM from an app snapshot.
    const speed = { service: 1, id: 0x0c, due: 0, failures: 0 };
    let missingSince, fallbackAt, fallbackRpm, stoppedEngine = false;
    let freshRpm = false;
    let issue;
    const warned = new Set();
    function report(reason) {
        issue = ({
            'missing request configuration': 'TASU config',
            'connection failed': 'TASU connection',
            'waiting for TASU availability': 'Waiting for TASU',
            'gateway refused request': 'TASU refused',
            'request declined': 'TASU refused',
            'response timeout': 'DME timeout',
            'read failed': 'TASU read failed',
        })[reason];
        if (warned.has(reason)) return;
        warned.add(reason);
        console.warn('PP DATA widget TASU: ' + reason);
    }
    let waiting, cursor = 1, pressureTurn = true, group = true, generation = 0;
    function leased(now) {
        return !stopped && allowed > now && allowed - now <= 1000;
    }
    function runningOnObd(now) {
        return fallbackRpm > 500 && now >= fallbackAt && now - fallbackAt < 2500;
    }
    function active(now) {
        return leased(now) && (runningOnObd(now) || (rpmAt && now >= rpmAt && now - rpmAt < 1250));
    }
    function mayRequest(now) {
        return active(now) && (runningOnObd(now) || (freshRpm && now - rpmAt < 500));
    }
    function reset() {
        generation++;
        fallbackAt = fallbackRpm = undefined;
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
            if (entry.id === DME_SOFTWARE ? mhdEthanol !== undefined : entry.service === 0x23 && !mhdEthanol) continue;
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
            // Disable only the rejected group for this worker.
            if (request.items === fuelGroup) { batchFuel = false; cursor = 0; }
            else group = false;
            return;
        }
        const entry = request.items[0];
        entry.failures = Math.min(5, entry.failures + 1);
        entry.due = now + Math.min(30000, 1000 * Math.pow(2, entry.failures));
        if ((entry.id === DME_SOFTWARE || entry.service === 0x23) && entry.failures >= 3) mhdEthanol = false;
    }
    function receive(event) {
        const now = clock(), request = waiting;
        const probe = request && request.items[0] === speed;
        if (event && event.value && event.udsResponse === undefined && event.value.udsResponse) event = event.value;
        if (!request || !(probe ? leased(now) : active(now)) || now < request.at || now - request.at >= TIMEOUT || !event) return;
        function refused() {
            report('gateway refused request');
            session.timeouts = 0;
            next = now + 1000;
            failure(request, now);
        }
        if (![undefined, 0, '0', 'NO_ERROR'].includes(event.errorCode)) return refused();
        const listing = request.items[0].id === DME_SOFTWARE, limit = listing ? 1024 : 34;
        const frame = event.udsResponse || event;
        let bytes = frame.data || frame;
        if (bytes && bytes.data) bytes = bytes.data;
        if (bytes && typeof bytes === 'object' && Number.isInteger(bytes.length) && bytes.length <= limit &&
            bytes.length >= 5 && !Array.isArray(bytes) && !(bytes instanceof Uint8Array)) {
            bytes = Array.prototype.slice.call(bytes);
        }
        if (!(bytes instanceof Uint8Array || Array.isArray(bytes)) || bytes.length > limit) return;
        if (bytes.length >= 5 && bytes[2] === 0x7f) return refused();
        const first = request.items[0], memory = first.service === 0x23;
        if (bytes.length < (memory ? 11 : 12) || bytes[6] !== 0x12) return;
        if (bytes[9] === 0x7f && bytes[10] === first.service) {
            session.timeouts = 0;
            if (bytes[11] === 0x21) next = now + 1000;
            if (memory && [0x11, 0x31].includes(bytes[11])) mhdEthanol = false;
            if (bytes[11] !== 0x78) failure(request, now);
            return;
        }
        if (bytes[9] !== first.service + 0x40) return;
        for (let i = 9; i < bytes.length; i++) {
            if (!Number.isInteger(bytes[i]) || bytes[i] < 0 || bytes[i] > 255) return;
        }
        const payload = Buffer.from(bytes.slice(9));
        if (probe) {
            if (payload.length !== 4 || payload[1] !== speed.id || payload.readUInt16BE(2) === 65535) return;
            waiting = null;
            session.timeouts = 0;
            speed.failures = 0;
            fallbackRpm = payload.readUInt16BE(2) / 4;
            fallbackAt = now;
            stoppedEngine = fallbackRpm <= 500;
            speed.due = now + (stoppedEngine ? STOPPED_MS : 1500);
            if (stoppedEngine) reset();
            else report('OBD RPM confirmed');
            return;
        }
        if (listing) {
            if (payload.readUInt16BE(1) !== DME_SOFTWARE) return;
            session.timeouts = 0;
            mhdEthanol = hasMhdEthanol(payload);
            if (mhdEthanol === undefined) failure(request, now);
            else waiting = null;
            return;
        }
        let replies;
        if (request.items.length > 1) {
            replies = splitWords(payload, request.items.map(item => item.id));
            if (!replies) return;
        } else if (memory) {
            if (payload.length !== 2) return;
            replies = [payload];
        } else {
            const obd = first.service === 1;
            const length = obd ? 3 : (first.id === 0x550d || first.id === 0x554c ? 4 : 5);
            if (payload.length !== length || (obd ? payload[1] : payload.readUInt16BE(1)) !== first.id) return;
            replies = [payload];
        }
        waiting = null;
        session.timeouts = 0;
        report('DME measurement received');
        request.items.forEach((item, i) => {
            item.at = now;
            item.reply = replies[i];
            item.failures = 0;
            item.due = request.at + item.interval - EARLY_MS;
        });
    }
    // TASU replies are selective. Subscribe on the same offered proxy used
    // for requests, and discard callbacks from a retired subscription.
    function current(link) {
        return !stopped && session === link && !link.retired;
    }
    function retire(link) {
        if (!current(link)) return;
        link.retired = true;
        reset();
        next = clock() + 1000;
    }
    async function release() {
        const link = session;
        session = null;
        if (link && link.proxy.shutdown) await invoke(() => link.proxy.shutdown());
    }
    async function connect(epoch) {
        if (session && session.retired) await release();
        if (stopped || epoch !== generation) return;
        if (!session) {
            if (!config || Number(config.serviceId) !== 0xf8a6 || !config.methods || !config.methods.sendTasuRequest) {
                report('missing request configuration');
                next = clock() + 30000;
                return;
            }
            const proxy = await invoke(() => native.buildProxy(config, INSTANCE));
            if (stopped) {
                if (proxy && proxy.shutdown) await invoke(() => proxy.shutdown());
                return;
            }
            const link = session = { proxy, online: false, timeouts: 0 };
            await invoke(() => proxy.init());
            if (!current(link)) return;
            if (typeof proxy.subscribeToAvailability === 'function') await invoke(() => proxy.subscribeToAvailability(available => {
                if (!current(link)) return;
                if (link.online && !available) retire(link);
                link.online = !!available;
            }));
            if (!current(link)) return;
        }
        const link = session;
        if (!link.online && typeof link.proxy.isAvailable === 'function') {
            const available = await invoke(() => link.proxy.isAvailable());
            if (!current(link)) return;
            if (available) link.online = true;
        }
        if (!link.online) {
            report('waiting for TASU availability');
            next = clock() + 1000;
            return;
        }
        if (!link.subscribed) {
            await invoke(() => link.proxy.subscribe({ name: 'sendTasuResponse', onReceive(event) {
                if (current(link)) receive(event);
            } }));
            if (!current(link)) return;
            link.subscribed = true;
        }
        return link;
    }
    async function poll(entry) {
        pending = true;
        const epoch = generation;
        let request;
        try {
            const link = await connect(epoch);
            if (!link || !current(link) || epoch !== generation) return;
            const items = group && cylinders.includes(entry) ? cylinders :
                batchFuel && fuelGroup.includes(entry) ? fuelGroup : [entry];
            const payload = [];
            for (const item of items) {
                if (item.service === 0x23) { payload.push(...MHD_ETHANOL_READ); continue; }
                if (item.service === 0x22) payload.push(item.id >> 8);
                payload.push(item.id & 255);
            }
            const result = await invoke(() => {
                const now = clock();
                if (!current(link) || epoch !== generation ||
                    !(entry === speed ? leased(now) && !freshRpm : mayRequest(now))) return;
                if (entry !== speed) pressureTurn = entry !== entries[0];
                next = now + GAP - EARLY_MS;
                request = waiting = { at: now, items };
                return link.proxy.callMethod('sendTasuRequest', { sourceAddress: 0xf2, targetAddress: 0x12,
                    serviceID: entry.service, subroutineID: 0, udsDataLength: payload.length,
                    udsData: Buffer.from(payload), deadlockTime: 0 }, TIMEOUT);
            });
            if (!request || waiting !== request) return;
            const status = result && typeof result === 'object' ? result.TasuErrorEnum : result;
            if (![undefined, 0, 1, '0', '1', 'NO_ERROR', 'REQUEST_PENDING'].includes(status)) {
                next = clock() + 1000;
                report('request declined');
                failure(request, clock());
            }
        } catch (error) {
            report(request ? 'read failed' : 'connection failed');
            if (request) failure(request, clock());
            else {
                if (session) retire(session);
                next = clock() + 5000;
            }
        } finally { pending = false; }
    }
    return {
        setFuel(enable) {
            if (stopped || typeof enable !== 'boolean' || fuel === enable) return;
            if (waiting) next = Math.max(next, waiting.at + 500);
            reset();
            fuel = enable;
            entries = fuel ? fuelEntries : engineEntries;
            cursor = fuel ? 0 : 1;
            pressureTurn = true;
        },
        allow(until) {
            // Only an explicit handoff skips the RPM probe's backoff. A
            // delayed heartbeat must not restart it at full speed.
            if (until === 0 && allowed > 0) speed.failures = speed.due = 0;
            if (!until || allowed <= clock()) {
                reset();
                missingSince = undefined;
                stoppedEngine = false;
                rpmAt = 0;
            }
            allowed = Number.isFinite(until) ? until : 0;
        },
        sample(data) {
            const now = clock();
            // A missing tick pauses new requests. Keep the last replies through brief
            // scheduling gaps, but clear them immediately on a reported engine stop.
            if (!leased(now)) return;
            if (issue) data.issue = issue;
            freshRpm = Number.isFinite(data.rpm) && Number.isFinite(data.rpmAt) &&
                now >= data.rpmAt && now - data.rpmAt < 500;
            if (freshRpm) {
                missingSince = undefined;
                speed.failures = 0;
                if (waiting && waiting.items[0] === speed) waiting = null;
                fallbackAt = fallbackRpm = undefined;
                stoppedEngine = data.rpm <= 500;
                rpmAt = stoppedEngine ? 0 : data.rpmAt;
                if (stoppedEngine) speed.due = now + STOPPED_MS;
            } else if (missingSince === undefined || now < missingSince) missingSince = now;
            // Keep checking for an engine start when CDS cannot report one.
            const probing = pending || (waiting && waiting.items[0] === speed);
            if (stoppedEngine && (freshRpm || (!probing && now < speed.due))) { reset(); return; }
            if (waiting && (now < waiting.at || now - waiting.at >= TIMEOUT)) {
                report('response timeout');
                failure(waiting, now);
                if (++session.timeouts >= 2) retire(session);
            }
            const probe = !freshRpm && now - missingSince >= 1250 && now >= speed.due;
            if (!active(now) && !(waiting && waiting.items[0] === speed) && !pending) reset();
            if (!pending && !waiting && (now >= next || next - now > 30000)) {
                const entry = probe ? speed : mayRequest(now) && choose(now, data.outside);
                if (entry === speed) report('CDS RPM missing, checking OBD RPM');
                if (entry) poll(entry);
            }
            if (!active(now)) return;
            if (runningOnObd(now) && now - fallbackAt < 500) {
                data.rpm = fallbackRpm;
                data.rpmAt = fallbackAt;
            }
            function reply(service, id, maxAgeMs) {
                const entry = entries.find(e => e.id === id && e.service === service);
                return entry && entry.reply && now >= entry.at && now - entry.at < maxAgeMs ? entry.reply : null;
            }
            Object.assign(data, fuel ? decodeFuel(reply) : decodeCluster(reply, data.outside));
        },
        async close() {
            stopped = true;
            reset();
            await release();
        },
    };
}

module.exports = { createIntake, TASU, TASU_SPEC };
