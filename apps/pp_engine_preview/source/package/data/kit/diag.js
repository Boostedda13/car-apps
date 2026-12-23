'use strict';
/**
 * UDS over TASU - the head unit's own diagnostic transport, used the same way
 * BMW's ts_diagnostic_service does (its tasuHandler / DTC read controllers):
 *
 *   request : sendTasuRequest{ sourceAddress 0xF2, targetAddress (0xDF = all ECUs),
 *             serviceID, subroutineID 0, udsData = the bytes after the service id }
 *   reply   : event sendTasuResponse{ udsResponse, errorCode }. The frame has a
 *             9-byte header: [2] 0x7F = rejected by the transport (code in [4]),
 *             [6] = address of the ECU that answered, UDS reply from [9] on.
 *
 * A functional (0xDF) request gets one reply per ECU; BMW collects them until
 * nothing arrives for a while. 0x7F xx 0x78 = "response pending" (wait longer).
 */
const EventEmitter = require('events');

const IFACE = 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu';
const INSTANCE = 'SystemFunctionsInternalTasuInst1';
const TESTER = 0xF2;
const ALL = 0xDF;

function toBytes(b) {
    if (!b) return [];
    if (Buffer.isBuffer(b) || b instanceof Uint8Array) return Array.prototype.slice.call(b);
    if (Array.isArray(b)) return b.slice();
    if (b.data) return toBytes(b.data);
    if (typeof b === 'object' && typeof b.length === 'number') return Array.prototype.slice.call(b);
    return [];
}
const hex = (n, w) => n.toString(16).toUpperCase().padStart(w || 2, '0');

const NRC = {
    0x10: 'general reject', 0x11: 'service not supported', 0x12: 'sub-function not supported', 0x13: 'bad length',
    0x21: 'busy', 0x22: 'conditions not correct', 0x31: 'out of range', 0x33: 'security access denied',
    0x72: 'programming failure', 0x78: 'pending', 0x7E: 'not supported in session', 0x7F: 'not supported in session',
};

function transportBusy(verdict) {
    return /TEMPORARILY_NOT_ACCEPTED|BUSY/i.test(verdict);
}

class TasuRefusal extends Error {
    constructor(verdict) {
        super('transport refused: ' + verdict);
        this.busy = transportBusy(verdict);
    }
}

class Diag extends EventEmitter {
    constructor(signals, log) {
        super();
        this.signals = signals; this.log = log;
        this.p = null; this.available = false; this.error = null;
        this.quiet = false;           // true: don't log every request (apps that poll)
        this.busyMs = 1000;           // pause before a retry when the transport is busy (x 1, 2, 3, 4)
        this.busyLog = true;          // log each busy verdict (false: only count them in .busy)
        this.busy = 0;
    }

    async init() {
        try {
            this.p = await this.signals.proxy(IFACE, INSTANCE);
            await this.signals.on(this.p, 'sendTasuResponse', (v) => this._onResponse(v), this.log);
            await this.signals.onAvailable(this.p, (a) => { this.available = a; this.emit('available', a); });
            this.log.info('TASU proxy ready (available=' + this.available + ')');
        } catch (e) {
            this.error = String(e);
            this.log.warn('TASU: ' + e);
        }
        return this;
    }

    _onResponse(v) {
        const err = v && v.errorCode;
        if (err !== undefined && err !== 'NO_ERROR' && err !== 0) { this.emit('tasError', String(err)); return; }
        const b = toBytes(v && (v.udsResponse !== undefined ? v.udsResponse : v));
        if (b.length >= 5 && b[2] === 0x7F) { this.emit('tasReject', b[4]); return; }
        if (b.length < 10) { this.log.warn('short TASU frame ' + b.map((x) => hex(x)).join('')); return; }
        this.emit('frame', { ecu: b[6], uds: b.slice(9) });
    }

    /**
     * Send one request; resolves with the transport's verdict ('NO_ERROR', 'REQUEST_PENDING', ...).
     * The transport turns requests away while it is still busy with an earlier one (e.g. a second
     * functional request a few seconds after the first: APP_REQUEST_TEMPORARILY_NOT_ACCEPTED), so
     * such a verdict is retried a few times with a growing pause (busyMs x 1, 2, 3, 4: 1, 2, 3, 4 s).
     */
    async send(target, sid, data, opts) {
        if (!this.p) throw new Error(this.error || 'no diagnostic link');
        const d = data || [];
        const maxRetries = opts && opts.maxRetries != null ? opts.maxRetries : 4;
        const callTimeoutMs = opts && opts.callTimeoutMs || 8000;
        const retryBaseMs = opts && opts.retryBaseMs || this.busyMs;
        if (!this.quiet) this.log.info('UDS -> ' + hex(target) + ': ' + hex(sid) + ' ' + d.map((x) => hex(x)).join(' '));
        for (let attempt = 0; ; attempt++) {
            if (opts && opts.beforeSend) opts.beforeSend();
            const r = await this.signals.call(this.p, 'sendTasuRequest', {
                sourceAddress: TESTER, targetAddress: target, serviceID: sid, subroutineID: 0,
                udsDataLength: d.length, udsData: Buffer.from(d), deadlockTime: 0,
            }, callTimeoutMs);
            const v = r && typeof r === 'object' ? (r.TasuErrorEnum || Object.keys(r).map((k) => r[k]).find((x) => typeof x === 'string')) : r;
            const verdict = v === undefined ? 'NO_ERROR' : String(v);
            if (!transportBusy(verdict) || attempt >= maxRetries) return verdict;
            this.busy++;
            if (this.busyLog) this.log.info('transport busy (' + verdict + '), retrying');
            await new Promise((res) => setTimeout(res, retryBaseMs * (attempt + 1)));
        }
    }

    _check(verdict) {
        if (verdict !== 'NO_ERROR' && verdict !== 'REQUEST_PENDING' && verdict !== '0' && verdict !== '1') throw new TasuRefusal(verdict);
    }

    /**
     * Functional request to all ECUs. Returns their final reply bytes unless the fault scan
     * opts into collecting all DTCs per ECU. Ends when replies stop for idleMs or maxMs elapses.
     */
    async functional(sid, data, opts = {}) {
        const idleMs = opts.idleMs || 4000, maxMs = opts.maxMs || 25000;
        const replies = new Map();
        let idle, hard, onFrame, onErr, finish, kick, cancel;
        let settled = false;
        const done = new Promise((resolve) => {
            finish = (value) => {
                if (settled) return;
                settled = true;
                clearTimeout(idle);
                clearTimeout(hard);
                this.removeListener('frame', onFrame);
                this.removeListener('tasError', onErr);
                if (opts.signal) opts.signal.removeListener('cancel', cancel);
                resolve(value);
            };
            cancel = () => finish(undefined);
            kick = (ms) => { clearTimeout(idle); idle = setTimeout(() => finish(replies), ms); };
            onFrame = (f) => {
                // every app gets every frame: only this service's answer (or refusal) is a reply
                if (f.uds[0] !== sid + 0x40 && !(f.uds[0] === 0x7F && f.uds[1] === sid)) return;
                if (sid === 0x19 && f.uds[0] === 0x59 && f.uds[1] !== (data || [])[0]) return;   // 0x19 echoes its sub-function
                // 0x22 echoes its identifier: another app's read of the same unit (62 F4 70 ..) isn't this scan's answer,
                // and a refusal, which names no identifier (maybe another app's), never replaces an answer
                if (sid === 0x22 && f.uds[0] === 0x62 && (f.uds[1] !== (data || [])[0] || f.uds[2] !== (data || [])[1])) return;
                const previous = replies.get(f.ecu);
                if (f.uds[0] === 0x7F && previous && (previous[0] === sid + 0x40 || previous.positive)) return;
                const pending = f.uds[0] === 0x7F && f.uds[2] === 0x78;
                if (opts.collectDtcReports) replies.set(f.ecu, mergeDtcReport(f.uds, data, previous));
                else if (!pending || !previous) replies.set(f.ecu, f.uds);
                if (opts.onReport) opts.onReport(f.ecu, replies.get(f.ecu));
                if (opts.onReply && !pending) opts.onReply(f.ecu, replies.size);
                kick(pending ? 10000 : idleMs);
            };
            onErr = (e) => this.log.warn('TASU error during scan: ' + e);
            this.on('frame', onFrame); this.on('tasError', onErr);
            if (opts.signal) opts.signal.once('cancel', cancel);
        });
        try { this._check(await this.send(ALL, sid, data, opts)); } catch (e) { finish(undefined); throw e; }
        if (settled) return done;
        // timers from when the transport took the request (send() may have waited for it)
        if (!idle) kick(idleMs + 2000);          // first replies can take a moment
        hard = setTimeout(() => finish(replies), maxMs);
        return done;
    }

    /**
     * Physical request to one ECU; resolves with its UDS reply (null on timeout).
     * accept(uds) (optional) skips replies that aren't ours - another app may be
     * talking to the same ECU at the same time.
     */
    async physical(target, sid, data, timeoutMs, accept, opts = {}) {
        let t, hardTimer, onFrame, finish, cancel, done = false;
        const got = new Promise((resolve) => {
            finish = (v) => {
                if (done) return;
                done = true;
                clearTimeout(t); clearTimeout(hardTimer);
                this.removeListener('frame', onFrame);
                if (opts.signal) opts.signal.removeListener('cancel', cancel);
                resolve(v);
            };
            cancel = () => finish(undefined);
            onFrame = (f) => {
                if (f.ecu !== target) return;
                if (f.uds[0] === 0x7F && f.uds[2] === 0x78) {      // response pending: never the reply itself
                    if (f.uds[1] !== sid) return;                       // another request's (another app's) 78
                    clearTimeout(t);
                    t = setTimeout(() => finish(null), opts && opts.pendingTimeoutMs || 10000);
                    return;
                }
                if (accept && !accept(f.uds)) return;
                finish(f.uds);
            };
            this.on('frame', onFrame);
            if (opts.signal) opts.signal.once('cancel', cancel);
            if (opts && opts.hardTimeoutMs) hardTimer = setTimeout(() => finish(null), opts.hardTimeoutMs);
        });
        let sendTimer;
        try {
            const sending = this.send(target, sid, data, opts);
            const verdict = opts.sendDeadlineMs ? await Promise.race([sending, new Promise((resolve, reject) => {
                sendTimer = setTimeout(() => reject(new Error('TASU method did not acknowledge the request')), opts.sendDeadlineMs);
            })]) : await sending;
            this._check(verdict);
        } catch (e) {
            finish(null);
            throw e;
        } finally {
            clearTimeout(sendTimer);
        }
        if (!done && !t) t = setTimeout(() => finish(null), timeoutMs || 4000); // from when the transport took it
        return got;
    }
}

// Request bytes a positive reply echoes after sid + 0x40: sub-function (10 / 11 / 27), DID (22 / 2E), DID + control
// parameter (2F: 6F 60FD 03 .. is OPEN's answer, not OEM's 6F 60FD 00), sub-function + RID (31).
const ECHO = { 0x10: 1, 0x11: 1, 0x27: 1, 0x22: 2, 0x2E: 2, 0x2F: 3, 0x31: 3 };
/** accept(uds) for physical(): every app gets every frame from the ECU (car_vitals polls the DME), so
 * only this request's positive reply with its echo, or a refusal of this service, is the answer. */
function replyTo(sid, data) {
    const echo = (data || []).slice(0, ECHO[sid] || 0);
    return (u) => (u[0] === sid + 0x40 && echo.every((b, i) => u[i + 1] === b)) || (u[0] === 0x7F && u[1] === sid);
}

/**
 * Parse a reportDTCByStatusMask reply (59 02 <availability> <3-byte DTC><status> ...).
 */
function parseDtcReply(uds, params) {
    if (!uds || !uds.length) return { ok: false, nrc: null, dtcs: [] };
    if (uds[0] === 0x7F) return { ok: false, nrc: uds[2], dtcs: [] };
    if (uds.length < 3 || uds[0] !== 0x59 || uds[1] !== params[0]) return { ok: false, nrc: null, dtcs: [] };
    const out = [];
    for (let i = 3; i + 3 <= uds.length; i += 4) {
        out.push({ code: hex((uds[i] << 16) | (uds[i + 1] << 8) | uds[i + 2], 6),
            status: i + 3 < uds.length ? uds[i + 3] : null, availability: uds[2] });
    }
    return { ok: true, nrc: null, dtcs: out, incomplete: (uds.length - 3) % 4 !== 0 };
}

// One manual scan can receive several positive reports from the same address. Each record's
// raw status and availability belong to its source reply. A short repeat cannot erase a known status.
function mergeDtcReport(uds, params, report = { positive: false, incomplete: false, dtcs: new Map() }) {
    const parsed = parseDtcReply(uds, params);
    if (parsed.ok) {
        report.positive = true;
        report.incomplete = report.incomplete || parsed.incomplete;
        for (const record of parsed.dtcs) {
            if (record.status !== null || !report.dtcs.has(record.code)) report.dtcs.set(record.code, record);
        }
    } else if (parsed.nrc != null && !report.positive && (parsed.nrc !== 0x78 || report.nrc == null)) report.nrc = parsed.nrc;
    else if (uds && uds[0] === 0x59 && uds[1] === params[0]) report.incomplete = true;
    return report;
}

/** ISO 14229 supported status bits, ordered by the strongest reported state. */
function statusInfo(b) {
    if (b & 0x01) return { label: 'ACTIVE', sev: 'crit', state: 'active fault' };
    if (b & 0x80) return { label: 'WARNING LAMP', sev: 'crit', state: 'warning lamp requested' };
    if (b & 0x04) return { label: 'PENDING', sev: 'warn', state: 'pending fault' };
    if (b & 0x08) return { label: 'STORED', sev: 'warn', state: 'confirmed fault' };
    if (b & 0x02) return { label: 'CYCLE FAIL', sev: 'warn', state: 'failed this cycle' };
    if (b & 0x20) return { label: 'HISTORY', sev: 'dim', state: 'failed since clearing' };
    if (b & 0x10) return { label: 'INCOMPLETE', sev: 'dim', state: 'test incomplete since clearing' };
    if (b & 0x40) return { label: 'INCOMPLETE', sev: 'dim', state: 'test incomplete this cycle' };
    return { label: 'NO FLAGS', sev: 'dim', state: 'no supported status flags' };
}

module.exports = { Diag, TasuRefusal, parseDtcReply, mergeDtcReport, statusInfo, toBytes, hex, NRC, ALL, replyTo };
