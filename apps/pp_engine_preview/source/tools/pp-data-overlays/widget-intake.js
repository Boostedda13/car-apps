'use strict';

// Fixed DME intake-temperature read only. The foreground app takes priority.
// No diagnostic session change, keepalive, fault handling or control methods.
const NAME = 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu';
const INSTANCE = 'SystemFunctionsInternalTasuInst1';
function createIntake(database, native, generate, clock = Date.now) {
    let proxy, online = false, allowed = 0, rpmAt = 0, pending = false, next = 0, stopped = false;
    let value, measured = 0, requestAt = 0, waiting = false;
    function active(now) {
        return !stopped && allowed > now && allowed - now <= 1000 && rpmAt && now >= rpmAt && now - rpmAt < 500;
    }
    function receive(event) {
        const now = clock();
        if (!waiting || !active(now) || now < requestAt || now - requestAt > 3000 || !event ||
            ![undefined, 0, 'NO_ERROR'].includes(event.errorCode)) return;
        const bytes = event.udsResponse;
        if (!(bytes instanceof Uint8Array || Array.isArray(bytes)) || bytes.length < 12 ||
            bytes[2] === 0x7f || bytes[6] !== 0x12 || bytes[9] !== 0x41 || bytes[10] !== 0x0f ||
            !Number.isInteger(bytes[11]) || bytes[11] < 0 || bytes[11] >= 255) return;
        waiting = false;
        measured = now;
        value = bytes[11] - 40;
        next = requestAt + 5000;
    }
    async function poll() {
        pending = true;
        waiting = false;
        next = clock() + 30000;
        try {
            if (!proxy) {
                const result = await generate(database, { [NAME]: { instances: [INSTANCE],
                    methods: ['sendTasuRequest'], broadcasts: ['sendTasuResponse'] } });
                const config = result && result[NAME];
                if (stopped || !config || Number(config.serviceId) !== 0xf8a6 ||
                    !config.methods || !config.methods.sendTasuRequest) return;
                const p = native.buildProxy(config, INSTANCE);
                try {
                    await p.init();
                    await p.subscribeToAvailability(available => { online = !!available; });
                    await p.subscribe({ name: 'sendTasuResponse', onReceive: receive });
                    if (stopped) return;
                    proxy = p;
                } finally { if (!proxy && p.shutdown) await p.shutdown(); }
            }
            if (stopped || !(typeof proxy.isAvailable === 'function' ? await proxy.isAvailable() : online) || !active(clock())) return;
            requestAt = clock();
            waiting = true;
            await proxy.callMethod('sendTasuRequest', { sourceAddress: 0xf2, targetAddress: 0x12,
                serviceID: 1, subroutineID: 0, udsDataLength: 1, udsData: Buffer.from([15]), deadlockTime: 0 }, 2000);
        } catch (error) { waiting = false; }
        finally { pending = false; }
    }
    return {
        allow(until) {
            allowed = Number.isFinite(until) ? until : 0;
            if (!allowed) { waiting = false; value = undefined; }
        },
        sample(data) {
            const now = clock();
            rpmAt = Number.isFinite(data.rpm) && data.rpm > 500 ? data.rpmAt : 0;
            if (!active(now)) { value = undefined; waiting = false; return; }
            if (!pending && (now >= next || next - now > 30000)) poll();
            if (Number.isFinite(value) && now >= measured && now - measured < 8000) {
                data.intake = value;
                if (Number.isFinite(data.outside)) data.heat = value - data.outside;
            }
        },
        async close() {
            stopped = true;
            if (proxy && proxy.shutdown) await proxy.shutdown();
        },
    };
}

module.exports = { createIntake };
