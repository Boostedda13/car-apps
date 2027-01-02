'use strict';

const { ReadOnlyDiag } = require('./kit/readonly-diag');
const { OBD, ENUMS } = require('./kit/std');
const { decode } = require('./kit/sgbd');

const { splitReply, GROUPS } = require('./cluster-signals');
const DME = 0x12;
const EGS = 0x18;
const MIN_READ_INTERVAL_MS = 500;
// Same pace as the standalone widget reader, measured from send to send.
const WIDGET_READ_INTERVAL_MS = 125;
const WIDGET_RUN_MS = 400;
const LINK_GAP_MS = 150;
const WIDGET_LINK_GAP_MS = 25;
const MAX_UNANSWERED_MS = 60000;
const SILENT_ECU_MS = 10000;
const IRREVERSIBLE_REFUSALS = [0x11, 0x12, 0x31];

function uds(id, interval, ecu) { return { id, interval, ecu: ecu || DME, service: 0x22 }; }
function obd(id, interval) { return { id, interval, ecu: DME, service: 0x01 }; }
function key({ ecu, service, id }) { return [ecu, service, id].join('/'); }

class Diagnostics {
    constructor(connect) {
        this.connect = connect;
        this.enabled = true;
        this.records = new Map();
        this.generation = 0;
        this.pending = false;
        this.retryAt = 0;
        this.next = 0;
        this.ordinaryNext = 0;
        this.status = 'Not queried';
        this.preferredRuns = 0;
        this.heardAt = {};
        this.quietUntil = {};
        this.refusedGroups = new Set(); // read one by one from then on
    }

    setEnabled(enabled) {
        if (this.enabled === enabled) return;
        this.enabled = enabled;
        this.reset();
        this.records.clear();
        this.retryAt = 0;
        this.heardAt = {};
        this.quietUntil = {};
        this.status = enabled ? 'Not queried' : 'Diagnostics off';
    }

    reset() {
        this.stopRun();
        this.generation++;
        this.preferredRuns = 0;
        if (this.link) {
            this.link.cancel();
            this.link.wake();
        }
    }

    async getLink() {
        if (!this.enabled) return undefined;
        if (this.link) return this.link;
        if (this.connecting) return this.connecting;
        this.connecting = this.initialize();
        try {
            return await this.connecting;
        } finally {
            this.connecting = null;
        }
    }

    async initialize() {
        let subscribed = false;
        const signals = {
            proxy: (name, instance) => this.connect(name, instance, { timeoutMs: 5000 }),
            on: async (proxy, event, receive) => {
                await proxy[event].subscribe(receive);
                subscribed = true;
            },
            onAvailable: (proxy, report) => report(subscribed),
            call: (proxy, method, args) => {
                if (!this.enabled) throw new Error('Diagnostics off');
                return proxy[method](args);
            },
        };
        const link = new ReadOnlyDiag(signals, console, { gapMs: LINK_GAP_MS, silentAfter: 3 });
        await link.init();
        if (!subscribed) throw new Error('TASU response subscription unavailable');
        this.link = link;
        return link;
    }

    get faultScanReadyAt() { return this.link ? this.link.faultScanReadyAt : 0; }

    get mhdReadyAt() { return this.link ? this.link.mhdReadyAt : 0; }

    get mhdMapReadyAt() { return this.link ? this.link.mhdMapReadyAt : 0; }

    scanFaults(beforeSend, onReport, onBusy) { return this.operation((link) => link.scanFaults(beforeSend, onReport, onBusy)); }

    identifyFaultUnits(beforeSend, onReport, onBusy) { return this.operation((link) => link.identifyFaultUnits(beforeSend, onReport, onBusy)); }

    clearFaults(target, beforeSend) { return this.operation((link) => link.clearFaults(target, beforeSend)); }

    adjustMhd(selector, value, beforeSend) {
        return this.operation((link) => link.adjustMhd(selector, value, beforeSend));
    }

    readMhdMap(beforeSend, onConnected) { return this.operation((link) => link.readMhdMap(beforeSend, onConnected)); }

    cancelMhdMap() { if (this.link) this.link.cancelMhdMap(); }

    async operation(request) {
        if (!this.enabled) return undefined;
        this.stopRun();
        const generation = this.generation;
        const link = await this.getLink();
        if (generation !== this.generation) return undefined;
        return request(link);
    }

    hasRequested(request) { return this.records.has(key(request)); }

    /** An attempt has ended, with or without a value. */
    hasFinished(request) {
        const record = this.records.get(key(request));
        return !!record && !!record.finished;
    }

    stopRun() {
        clearTimeout(this.runTimer);
        this.run = this.runTimer = null;
    }

    // The page repaints slower than the queue may read. Send the next widget
    // read when it is due, as long as the page keeps confirming the selection.
    continueRun(at = this.next) {
        clearTimeout(this.runTimer);
        if (!this.run || at === Infinity) return;
        this.runTimer = setTimeout(() => {
            const run = this.run;
            if (run && Date.now() < run.until) this.advance(...run.reads);
        }, Math.max(0, at - Date.now() + 1)); // Node 8 can run a timer 1 ms early.
        if (this.runTimer.unref) this.runTimer.unref();
    }

    tick(requests, now, preferred = [], rpmFallback, widget = false) {
        if (widget) this.run = { until: now + WIDGET_RUN_MS, reads: [requests, preferred, rpmFallback] };
        else this.stopRun();
        this.select(requests, now, preferred, rpmFallback, widget);
    }

    advance(requests, preferred, rpmFallback) {
        this.select(requests, Date.now(), preferred, rpmFallback, true);
    }

    select(requests, now, preferred, rpmFallback, widget) {
        if (!this.enabled || (!widget && now < this.ordinaryNext)) return;
        if (this.pending || now < this.retryAt || now < this.next || !requests.length) return;
        const candidates = rpmFallback ? [rpmFallback].concat(preferred) : preferred;
        let priority;
        let oldest = Infinity;
        for (const request of candidates) {
            if (!request || now < this.quietUntil[request.ecu]) continue;
            const record = this.records.get(key(request));
            let due = record ? record.next : 0;
            if (record && record.reply && record.at >= record.startedAt && due !== Infinity) {
                due = Math.min(due, record.startedAt + (request.successInterval || request.interval));
            }
            if (due <= now && due < oldest) {
                priority = request;
                oldest = due;
                if (!rpmFallback && !widget) break; // Ordinary Engine mode retains its gear/boost order.
            }
        }
        // With RPM, gear and boost competing, reserve every fourth opportunity
        // for another due field and serve the oldest due preferred request first.
        // Selected widget signals take two turns, then the page takes one.
        // The page keeps at least the share it had at the slower pace.
        const reserve = widget ? this.preferredRuns >= 2 : rpmFallback && this.preferredRuns >= 3;
        if (priority && !reserve) {
            this.preferredRuns = widget || rpmFallback ? this.preferredRuns + 1 : 0;
            this.poll(priority, this.generation, now, widget);
            return;
        }
        let due;
        let earliest = Infinity;
        for (const request of requests) {
            if (now < this.quietUntil[request.ecu]) continue;
            const id = key(request);
            if (reserve && candidates.some((candidate) => candidate && key(candidate) === id)) continue;
            const record = this.records.get(id);
            const at = record ? record.next : 0;
            if (at <= now && at < earliest) { earliest = at; due = request; }
        }
        if (due) {
            this.preferredRuns = 0;
            this.poll(due, this.generation, now, widget);
        } else if (priority) {
            this.poll(priority, this.generation, now, widget);
        } else if (widget) {
            // Nothing is due yet. Wake for the first read that will be.
            this.continueRun(Math.min(...requests.map((request) => {
                const record = this.records.get(key(request));
                return Math.max(record ? record.next : 0, this.quietUntil[request.ecu] || 0);
            })));
        }
    }

    rejectGroup(request, record, now) {
        if (!GROUPS.includes(request.group)) return false;
        this.refusedGroups.add(request.group);
        // The group shares its key with the first single read. A refused
        // batch must not suppress that DID or erase the last good sample.
        record.next = now;
        this.stopRun(); // The page supplies the single reads on its next update.
        return true;
    }

    async poll(request, generation, now, widget = false) {
        if (!this.enabled || generation !== this.generation) return;
        this.pending = true;
        const id = key(request);
        const record = this.records.get(id) || {};
        record.startedAt = now;
        record.next = now + request.interval;
        this.records.set(id, record);
        try {
            if (!this.link) {
                this.status = 'Connecting';
                await this.getLink();
            }
            if (generation !== this.generation) return;
            this.link.gapMs = widget ? WIDGET_LINK_GAP_MS : LINK_GAP_MS;
            const { ecu, service, id: identifier } = request;
            if (this.link.silent(ecu)) this.link.wake(ecu);
            const group = request.group;
            if (GROUPS.includes(group) && ecu === DME && service === 0x22) {
                const result = await this.link.readMany(DME, group, 1000);
                if (generation !== this.generation) return;
                const parts = splitReply(result, group);
                if (!parts) {
                    this.rejectGroup(request, record, now);
                    return;
                }
                const at = Date.now();
                this.heard(DME);
                group.forEach((did, i) => this.records.set(key(uds(did)), {
                    startedAt: now, next: now + request.interval, reply: parts[i], at,
                    replyStartedAt: now, replyGeneration: generation, finished: true,
                }));
                return;
            }
            const reply = service === 0x23 ? await this.link.readMhd(identifier, 1000)
                : service === 0x22 ? await this.link.read(ecu, identifier, 1000)
                : await this.link.physical(ecu, 0x01, [identifier], 1000,
                    (data) => (data[0] === 0x41 && data[1] === identifier) || (data[0] === 0x7f && data[1] === 1));
            if (generation !== this.generation) return;
            // A failed read invalidates its current-visit sample. The gauge
            // can still display the last successful value within its own cache window.
            record.replyGeneration = undefined;
            if (!reply) {
                this.status = 'Waiting for ECU';
                // Each unanswered read holds the queue for a second. Ask less often for
                // a field this ECU has never supplied while it answers others. A sleeping
                // ECU says nothing about which fields it has.
                const awake = Date.now() - this.heardAt[ecu] < SILENT_ECU_MS;
                if (!record.reply && awake) {
                    record.unanswered = (record.unanswered || 0) + 1;
                    record.next = now + Math.min(MAX_UNANSWERED_MS, request.interval * Math.pow(2, record.unanswered));
                }
                if (this.link.silent(ecu) || (ecu !== DME && this.quietUntil[ecu])) {
                    const retryAt = Date.now() + SILENT_ECU_MS;
                    if (request.optional) record.next = Math.max(record.next, retryAt);
                    // Fields this ECU lacks, or a silent gearbox, must not pause the readings that work.
                    else if (!awake && ecu !== DME) this.quietUntil[ecu] = retryAt;
                    else if (!awake) this.retryAt = retryAt;
                }
            } else if (reply[0] === 0x7f) {
                this.heard(ecu);
                if (IRREVERSIBLE_REFUSALS.includes(reply[2])) {
                    record.reply = undefined;
                    record.next = Infinity;
                }
            } else {
                this.heard(ecu);
                record.reply = reply;
                record.at = Date.now();
                record.replyStartedAt = now;
                record.replyGeneration = generation;
            }
        } catch (error) {
            if (generation !== this.generation) return;
            record.replyGeneration = undefined;
            this.status = 'Diagnostic service unavailable';
            if (this.link && this.rejectGroup(request, record, now)) return;
            if (request.optional && this.link) record.next = Math.max(record.next, Date.now() + 15000);
            else this.retryAt = Date.now() + 15000;
        } finally {
            this.pending = false;
            // A refused group says nothing about its first reading, which is asked alone next.
            record.finished = !(request.group && this.refusedGroups.has(request.group));
            this.ordinaryNext = now + MIN_READ_INTERVAL_MS;
            this.next = widget ? now + WIDGET_READ_INTERVAL_MS : Math.max(now + MIN_READ_INTERVAL_MS, Date.now() + 150);
            if (widget && generation === this.generation) this.continueRun();
        }
    }

    heard(ecu) {
        this.status = 'ECU connected';
        this.heardAt[ecu] = Date.now();
        delete this.quietUntil[ecu];
    }

    reply(request, now, maxAge, since) {
        const record = this.records.get(key(request));
        if (since !== undefined) {
            if (!record || record.replyGeneration !== this.generation ||
                !(record.replyStartedAt >= since && record.at >= record.replyStartedAt && now >= record.at) ||
                now - record.replyStartedAt > maxAge) return undefined;
            return record.reply;
        }
        return record && now - record.at < maxAge ? record.reply : undefined;
    }

    obdValue(pid, now, maxAge = 15000, since) {
        const definition = OBD['OBD ' + pid.toString(16).toUpperCase().padStart(2, '0')];
        const reply = this.reply(obd(pid), now, maxAge, since);
        if (!reply || reply[0] !== 0x41 || reply[1] !== pid) return undefined;
        const values = definition && decode(definition, reply, ENUMS);
        return values && values[0] ? values[0].value : undefined;
    }
}

module.exports = { Diagnostics, uds, obd, DME, EGS, key };
