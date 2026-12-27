'use strict';
/**
 * readonly-diag.js - the head unit's general diagnostic read API and the guarded fault clear.
 *
 * The Diag underneath is private to this module. The general read API validates these
 * requests with check():
 *
 *   0x22 <DID>...   ReadDataByIdentifier, one to MAX_DIDS (8) identifiers, to one control unit
 *   0x22 F1 50      the same to all units at once (functional 0xDF): which units are there,
 *                   and their SGBD index (what BMW's diagnostic tools identify a unit by)
 *   0x19 02 FF      request DTCs matching any supported status bit from all units, on user request
 *   0x01 / 0x09     OBD-II current data / vehicle information, one PID, to one unit
 *
 * The general request API rejects writes, including clearing faults (14). The dedicated
 * clearFaults() path sends only 14 FF FF FF to one ECU after running the caller's safety check.
 * adjustMhd() only permits the named MHD selector and value pairs at the DME.
 * readMhd() sends one fixed MHD or timing memory read, limited to software with a known address.
 * readMhdMap() is a fixed one-byte read after a matching software ID. The general API rejects 23.
 * Other rejected services include sessions (10), resets (11), security access (27), communication control (28), dynamic identifiers (2C),
 * writes (2E), I/O control (2F), routines (31), downloads (34-37), tester present (3E), DTC
 * settings (85), other functional requests, and a physical request to 0xDF.
 *
 * It also paces: one request at a time and at least gapMs between two (25 ms), a 1 s pause after a
 * unit answers busy (NRC 21), and a unit that didn't answer silentAfter requests in a row is skipped
 * until wake(address) (asleep, or not there).
 * stats: requests sent, replies and the time they took (ms / timed), ones without an answer (missed),
 * refused requests (blocked).
 *
 *   const link = new ReadOnlyDiag(ctx.signals, log);
 *   await link.init();
 *   const units = await link.discover();         // Map(address -> SGBD index '0F26E8' or '')
 *   const uds = await link.read(0x12, 0x4A36);   // the unit's reply (62 4A 36 ... / 7F 22 31), null when
 *                                                // it didn't answer, undefined when cancelled before sending
 *   link.readMany(0x12, [0x4402, 0x586F])        // several identifiers in one request: 62 44 02 <data> 58 6F <data>
 *   new DidReader(link, { ecu: 0x12 })           // kit/dids.js works on top of it (physical())
 *   link.cancel()                                // drop queued work and stop collecting fault scan replies
 */
const EventEmitter = require('events');
const { MHD_MODES, mhdMode, TIMING_ID, timingRead, orderTiming } = require('../cluster-signals');
const { Diag, TasuRefusal, hex, NRC, ALL, replyTo } = require('./diag');

const READ = Object.freeze({ 0x22: 'ReadDataByIdentifier', 0x19: 'ReadDTCInformation', 0x01: 'OBD current data', 0x09: 'OBD vehicle information' });
const MAX_DIDS = 8;                   // identifiers in one 22 request
const DISCOVER = Object.freeze([0xF1, 0x50]);
const FAULTS = Object.freeze([0x02, 0xFF]);
const CLEAR_FAULTS = Object.freeze([0xFF, 0xFF, 0xFF]);
const FAULT_SCAN_WINDOW_MS = 25000;
const FAULT_GAP_MS = 500;
const MHD_MAX_VALUE = [undefined, 3, 2, 1];
const MHD_REPLY_WINDOW_MS = 13000;
const MHD_SOFTWARE_DID = Object.freeze([0xF1, 0x01]);
const MHD_MAP_PROGRAMS = new Set(['00005D55', '00005C64']);
const MHD_MAP_READ = Object.freeze([0x24, 0xB0, 0, 0x60, 0xFD, 0, 1]);
const LINKS = new WeakMap();          // ReadOnlyDiag -> its Diag, out of reach of the app

const byte = (b) => Number.isInteger(b) && b >= 0 && b <= 0xFF;
const show = (n) => (Number.isInteger(n) ? hex(n) : String(n));

/** Throws unless the request only reads (see the top of this file). Exported for the tests. */
function check(target, sid, data, functional) {
    if (!Array.isArray(data) || !data.every(byte)) throw new Error('read-only: bad request bytes');
    if (!byte(sid) || !READ[sid]) throw new Error('read-only: service ' + show(sid) + ' is not allowed');
    if (!byte(target)) throw new Error('read-only: bad address ' + show(target));
    if (functional !== (target === ALL)) throw new Error('read-only: 0xDF only as a functional request');
    if (functional) {
        const allowed = sid === 0x22 ? DISCOVER : sid === 0x19 ? FAULTS : null;
        if (!allowed || data.length !== allowed.length || !allowed.every((value, index) => value === data[index])) {
            throw new Error('read-only: only 22 F1 50 and 19 02 FF may go to all units');
        }
        return;
    }
    if (sid === 0x19) throw new Error('read-only: fault scan requires functional addressing');
    if (sid === 0x22 && (data.length < 2 || data.length > 2 * MAX_DIDS || data.length % 2)) throw new Error('read-only: 22 takes 1 to ' + MAX_DIDS + ' identifiers');
    if (sid !== 0x22 && data.length !== 1) throw new Error('read-only: ' + show(sid) + ' takes exactly one PID');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mhdMapProfile(reply, log) {
    const firstEntry = 20, entrySize = 8;
    if (!reply || reply[0] !== 0x62 || reply[1] !== 0xF1 || reply[2] !== 0x01 ||
        reply.length < firstEntry + entrySize) return undefined;
    const programs = new Set();
    for (let at = firstEntry; at + entrySize <= reply.length; at += entrySize) {
        if (reply[at] !== 0x08) continue;
        const program = Array.from(reply.slice(at + 1, at + 5), (value) => hex(value)).join('');
        if (MHD_MAP_PROGRAMS.has(program)) return { supported: true };
        programs.add(program);
    }
    // A verified record suffices for a match. An incomplete list cannot establish a mismatch.
    if (!programs.size || (reply.length - firstEntry) % entrySize) return undefined;
    log.info('MHD map read unavailable for DME program ' + Array.from(programs).join(', '));
    return { supported: false, program: programs.size === 1 ? Array.from(programs)[0] : undefined };
}

class ReadOnlyDiag {
    constructor(signals, log, opts) {
        const diag = new Diag(signals, log);
        diag.quiet = true;            // polling: the requests aren't logged one by one
        // the transport is busy now and then (other apps and BMW's own services use it too): try again
        // soon (100, 200, 300, 400 ms) instead of after seconds, and count it rather than log each one
        diag.busyMs = (opts && opts.busyMs) || 100;
        diag.busyLog = false;
        LINKS.set(this, diag);
        this.log = log;
        this.gapMs = (opts && opts.gapMs) || 25;
        this.silentAfter = (opts && opts.silentAfter) || 5;
        this.misses = {};             // address -> requests in a row without an answer
        this.stats = { sent: 0, replies: 0, missed: 0, silent: 0, blocked: 0, ms: 0, timed: 0 };
        this.chain = Promise.resolve();
        this.next = 0;                // the earliest time the next request may go
        this.gen = 0;                 // cancel() counts it up: older queued requests are dropped
        this.faultSignal = null;
        this.faultScanReadyAt = 0;
        this.mhdActive = null;
        this.mhdReadyAt = 0;
        this.mhdMapActive = null;
        this.mhdMapReadyAt = 0;
        this.mhdMode = undefined;     // known once the DME software list was read
    }

    async init() { await LINKS.get(this).init(); return this; }
    get ready() { return !!LINKS.get(this).p; }
    get available() { return LINKS.get(this).available; }
    get error() { return LINKS.get(this).error; }
    /** how often the transport said busy so far */
    get busy() { return LINKS.get(this).busy; }

    /** Has this unit stopped answering? (skipped until wake()) */
    silent(target) { return (this.misses[target] || 0) >= this.silentAfter; }
    wake(target) { if (target === undefined) this.misses = {}; else delete this.misses[target]; }

    cancel() {
        this.gen++;
        this.cancelMhdMap();
        if (this.mhdActive) {
            const { signal, replyDeadline } = this.mhdActive;
            this.mhdReadyAt = Math.max(this.mhdReadyAt, replyDeadline);
            signal.emit('cancel');
        }
        if (!this.faultSignal) return;
        // A sent request cannot be recalled. Avoid mixing its late replies into another operation.
        this.faultScanReadyAt = Date.now() + FAULT_SCAN_WINDOW_MS;
        this.faultSignal.emit('cancel');
        this.faultSignal = null;
    }

    scanFaults(beforeSend, onReport, onBusy) {
        return this.faultRequest(0x19, FAULTS, beforeSend, onReport, onBusy);
    }

    identifyFaultUnits(beforeSend, onReport, onBusy) {
        return this.faultRequest(0x22, DISCOVER, beforeSend, onReport, onBusy);
    }

    faultRequest(sid, data, beforeSend, onReport, onBusy) {
        try { check(ALL, sid, data, true); } catch (e) { return this.blocked(e); }
        return this.queueFault(beforeSend, async (diag, opts) => {
            opts.collectDtcReports = sid === 0x19;
            opts.onReport = onReport;
            // TASU may still own the discovery broadcast when we request DTCs.
            // End each refused collection before waiting so unrelated replies
            // cannot enter this scan. Never repeat an accepted request or clear.
            const generation = this.gen;
            for (let attempt = 0; generation === this.gen; attempt++) {
                try {
                    return await diag.functional(sid, data, opts);
                } catch (error) {
                    if (generation !== this.gen) return;
                    if (!(error instanceof TasuRefusal) || !error.busy || attempt >= 4) throw error;
                    diag.busy++;
                    if (onBusy) onBusy();
                    await new Promise((resolve) => {
                        const finish = () => {
                            clearTimeout(timer);
                            opts.signal.removeListener('cancel', finish);
                            resolve();
                        };
                        const timer = setTimeout(finish, 1000 * (attempt + 1));
                        opts.signal.once('cancel', finish);
                    });
                }
            }
        });
    }

    clearFaults(target, beforeSend) {
        // The reply's source must be an ECU address, not a broadcast or tester address.
        if (!byte(target) || target === ALL || target >= 0xF0) return this.blocked(new Error('Invalid ECU address for clearing'));
        return this.queueFault(beforeSend, (diag, opts) =>
            diag.physical(target, 0x14, CLEAR_FAULTS, 6000, replyTo(0x14),
                Object.assign({ hardTimeoutMs: FAULT_SCAN_WINDOW_MS }, opts)));
    }

    adjustMhd(selector, value, beforeSend) {
        if (!byte(selector) || !byte(value) || !(value <= MHD_MAX_VALUE[selector]) || typeof beforeSend !== 'function') {
            return this.blocked(new Error('Invalid MHD adjustment'));
        }
        const command = [selector, value];
        return this.queue(async () => {
            if (Date.now() < this.mhdReadyAt) return undefined;
            const signal = new EventEmitter();
            const transaction = { signal, replyDeadline: 0 };
            this.mhdActive = transaction;
            let reply;
            try {
                reply = await LINKS.get(this).physical(0x12, 0x2F, command, 3000, replyTo(0x2F, command), {
                    signal,
                    sendDeadlineMs: 5000,
                    hardTimeoutMs: MHD_REPLY_WINDOW_MS,
                    maxRetries: 0,
                    beforeSend: () => {
                        beforeSend();
                        const now = Date.now();
                        transaction.replyDeadline = now + MHD_REPLY_WINDOW_MS;
                        this.stats.sent++;
                        this.next = Math.max(this.next, now + 500);
                    },
                });
                if (reply) this.stats.replies++;
                return reply;
            } finally {
                this.mhdActive = null;
                // A late 2F reply can match a later tap. Reserve the old reply window for 2F alone.
                if (!reply) this.mhdReadyAt = Math.max(this.mhdReadyAt, transaction.replyDeadline);
            }
        });
    }

    cancelMhdMap() { if (this.mhdMapActive) this.mhdMapActive.emit('cancel'); }

    /** Slot 0–3, null for identified unsupported software/read, undefined for an inconclusive read. */
    readMhdMap(beforeSend, onConnected) {
        if (typeof beforeSend !== 'function') return this.blocked(new Error('MHD map read requires foreground confirmation'));
        return this.queue(async () => {
            if (Date.now() < this.mhdMapReadyAt) return undefined;
            const gen = this.gen;
            const diag = LINKS.get(this);
            const signal = new EventEmitter();
            // Keep silence bounded, but honor a matching ECU response-pending
            // frame long enough for a waking controller to finish its software list.
            const opts = { signal, sendDeadlineMs: 1500, hardTimeoutMs: MHD_REPLY_WINDOW_MS, maxRetries: 0, beforeSend };
            this.mhdMapActive = signal;
            try {
                const software = await diag.physical(0x12, 0x22, MHD_SOFTWARE_DID, 1200,
                    (u) => u[0] === 0x62 && u[1] === 0xF1 && u[2] === 0x01, opts);
                if (gen !== this.gen) return undefined;
                const profile = mhdMapProfile(software, this.log);
                if (software && onConnected) onConnected(profile && profile.program);
                if (!profile) return undefined;
                if (!profile.supported) return null;
                await sleep(this.gapMs);
                if (gen !== this.gen) return undefined;
                // A 63 reply has no address echo. Use a fixed address and reserve
                // the reply window after dispatch, including on timeout or cancellation.
                const reply = await diag.physical(0x12, 0x23, MHD_MAP_READ, 1200,
                    (u) => (u[0] === 0x63 && u.length === 2) || (u[0] === 0x7F && u[1] === 0x23 && u.length === 3),
                    Object.assign({}, opts, { beforeSend: () => {
                        beforeSend();
                        this.mhdMapReadyAt = Date.now() + MHD_REPLY_WINDOW_MS;
                    } }));
                if (gen !== this.gen || !reply) return undefined;
                if (reply[0] === 0x63 && byte(reply[1]) && reply[1] <= MHD_MAX_VALUE[1]) {
                    this.mhdMapReadyAt = 0;
                    return reply[1];
                }
                if (reply[0] === 0x7F && (reply[2] === 0x11 || reply[2] === 0x31)) return null;
            } finally {
                this.mhdMapActive = null;
            }
        });
    }

    /** 63 <bytes> or a refusal, null without an answer, undefined while a memory reply may be late. */
    readMhd(id, timeoutMs) {
        return this.queue(async () => {
            if (Date.now() < this.mhdMapReadyAt) return undefined;
            const gen = this.gen;
            const diag = LINKS.get(this);
            const signal = new EventEmitter();
            const beforeSend = () => { if (gen !== this.gen) throw new Error('Read cancelled'); };
            const opts = { signal, sendDeadlineMs: 1500, hardTimeoutMs: 2 * timeoutMs, maxRetries: 0, beforeSend };
            this.mhdMapActive = signal;
            try {
                if (this.mhdMode === undefined) {
                    const software = await diag.physical(0x12, 0x22, MHD_SOFTWARE_DID, timeoutMs,
                        (u) => u[0] === 0x62 && u[1] === 0xF1 && u[2] === 0x01, opts);
                    if (gen !== this.gen) return undefined;
                    this.mhdMode = mhdMode(software);
                    if (this.mhdMode === undefined) return null;
                    this.timing = timingRead(software);
                    if (this.mhdMode) await sleep(this.gapMs);
                    if (gen !== this.gen) return undefined;
                }
                const angles = id === TIMING_ID && this.timing;
                const mode = id === TIMING_ID ? angles : MHD_MODES[this.mhdMode];
                if (!mode || (!angles && mode.id !== id)) return [0x7F, 0x23, 0x31];
                const size = 1 + mode.bytes[6];
                // Shares the map read's late reply window: a 63 reply names no address.
                const reply = await diag.physical(0x12, 0x23, mode.bytes, timeoutMs,
                    (u) => (u[0] === 0x63 && u.length === size) || (u[0] === 0x7F && u[1] === 0x23 && u.length === 3),
                    Object.assign({}, opts, { beforeSend: () => {
                        beforeSend();
                        this.mhdMapReadyAt = Date.now() + MHD_REPLY_WINDOW_MS;
                    } }));
                if (reply) this.mhdMapReadyAt = 0;
                if (reply && reply[0] === 0x7F && mode.refused && [0x11, 0x12, 0x13, 0x14, 0x31].includes(reply[2])) {
                    this.mhdMode = mode.refused;
                    return null;
                }
                if (gen !== this.gen) return undefined;
                return reply && angles && reply[0] === 0x63 ? orderTiming(reply, angles.order) : reply || null;
            } finally {
                this.mhdMapActive = null;
            }
        });
    }

    queueFault(beforeSend, request) {
        if (typeof beforeSend !== 'function') return this.blocked(new Error('Fault operation requires a safety check'));
        return this.queue(async () => {
            const signal = new EventEmitter();
            this.faultSignal = signal;
            try {
                const replies = await request(LINKS.get(this), {
                    signal, maxMs: FAULT_SCAN_WINDOW_MS, maxRetries: 0,
                    beforeSend: () => {
                        beforeSend();
                        this.stats.sent++;
                        this.next = Math.max(this.next, Date.now() + FAULT_GAP_MS);
                    },
                });
                if (replies) this.stats.replies += replies instanceof Map ? replies.size : 1;
                return replies;
            } finally {
                this.faultSignal = null;
            }
        });
    }

    /** Physical request (kit/dids.js calls this): the unit's reply bytes, or null. */
    physical(target, sid, data, timeoutMs, accept) {
        const d = Array.isArray(data) ? data.slice() : data;          // checked = sent: no change after the check
        try { check(target, sid, d, false); } catch (e) { return this.blocked(e); }
        if (this.silent(target)) return Promise.resolve(null);
        return this.queue(async () => {
            this.stats.sent++;
            const t0 = Date.now();
            // A busy transport can retry after cancel() and a rapid disable/enable.
            // Check the originating generation on every attempt, including retries.
            const generation = this.gen;
            const uds = await LINKS.get(this).physical(target, sid, d, timeoutMs || 1500, accept, {
                beforeSend: () => { if (generation !== this.gen) throw new Error('Read cancelled'); },
            });
            if (uds) { this.stats.ms += Date.now() - t0; this.stats.timed++; }
            if (!uds) {
                this.stats.missed++;
                this.misses[target] = (this.misses[target] || 0) + 1;
                if (this.silent(target)) { this.stats.silent++; this.log.info('unit ' + hex(target) + ': no answer ' + this.silentAfter + ' times in a row - skipped until woken'); }
                return null;
            }
            this.misses[target] = 0;
            this.stats.replies++;
            if (uds[0] === 0x7F && uds[2] === 0x21) this.next = Math.max(this.next, Date.now() + 1000);      // busy: give it a second
            return uds;
        });
    }

    /** One identifier from one unit: its reply (positive 62 or refusal 7F 22), or null. */
    read(target, did, timeoutMs) {
        return this.readMany(target, [did], timeoutMs);
    }

    /**
     * Several identifiers in one request (at most MAX_DIDS): the reply has each answered one with its
     * data, in turn (62 <DID> <data> <DID> <data> ...; kit/sgbd.js split() takes it apart), or a refusal.
     */
    readMany(target, dids, timeoutMs) {
        const data = [];
        dids.forEach((did) => data.push((did >> 8) & 0xFF, did & 0xFF));
        return this.physical(target, 0x22, data, timeoutMs,
            (u) => (u[0] === 0x62 && dids.indexOf((u[1] << 8) | u[2]) >= 0) || (u[0] === 0x7F && u[1] === 0x22));
    }

    /**
     * 22 F1 50 to all units: Map(address -> SGBD index as 6 hex digits, '' when the unit refused).
     * Replies come in until none arrived for idleMs (diag.js functional()).
     */
    discover(opts) {
        const d = DISCOVER.slice();
        try { check(ALL, 0x22, d, true); } catch (e) { return this.blocked(e); }
        return this.queue(async () => {
            this.stats.sent++;
            const replies = await LINKS.get(this).functional(0x22, d, Object.assign({ idleMs: 3000, maxMs: 15000 }, opts));
            const out = new Map();
            replies.forEach((u, addr) => {
                out.set(addr, u[0] === 0x62 && u[1] === 0xF1 && u[2] === 0x50 && u.length >= 6 ? hex(((u[3] << 16) | (u[4] << 8) | u[5]) >>> 0, 6) : '');
            });
            this.stats.replies += out.size;
            return out;
        });
    }

    blocked(e) {
        this.stats.blocked++;
        this.log.error('blocked a diagnostic request: ' + e.message);
        return Promise.reject(e);
    }

    /** Run fn after the requests before it, at least gapMs after the last one ended. */
    queue(fn) {
        const gen = this.gen;
        const run = async () => {
            if (gen !== this.gen) return undefined;
            const wait = Math.max(0, this.next - Date.now());
            if (wait) await sleep(wait);
            if (gen !== this.gen) return undefined;
            try { return await fn(); } finally { this.next = Math.max(this.next, Date.now() + this.gapMs); }
        };
        const p = this.chain.then(run, run);
        this.chain = p.catch(() => {});
        return p;
    }
}

module.exports = { ReadOnlyDiag, check, READ, NRC, MAX_DIDS, FAULTS };
