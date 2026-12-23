'use strict';

const { TasuRefusal } = require('./kit/diag');

const INITIAL_MAP_RETRY_MS = 2000;
const MAX_MAP_RETRY_MS = 30000;
const GROUPS = [
    { name: 'Map', selector: 1, labels: ['1', '2', '3', '4'] },
    { name: 'Exhaust', selector: 2, labels: ['OEM', 'Open', 'Closed'] },
    { name: 'Max Cooling', statusName: 'Cooling', selector: 3, labels: ['Off', 'On'] },
];

function choiceStatus(selector, value, state, nrc) {
    const group = GROUPS[selector - 1];
    const status = { state, selector, name: group.statusName || group.name };
    if (value !== undefined) status.label = group.labels[value];
    if (nrc !== undefined) status.nrc = nrc;
    return status;
}

class Mhd {
    constructor(diagnostics, canAdjust) {
        this.diagnostics = diagnostics;
        this.canAdjust = canAdjust;
        this.selection = [];
        this.mapUnavailable = false;
        this.feedback = { state: 'waiting' };
        this.unsupported = new Set();
        this.pending = null;
        this.checking = null;
        this.nextMapCheckAt = 0;
        this.mapRetryMs = INITIAL_MAP_RETRY_MS;
    }

    cancel() {
        if (this.pending) this.record(this.pending, this.pending.dispatched ? 'uncertain' : 'notSent');
        else if (this.checking) this.feedback = { state: 'waiting' };
        this.pending = null;
        this.checking = null;
    }

    leave() {
        this.cancel();
        this.selection.length = 0;
        this.mapUnavailable = false;
        this.feedback = { state: 'waiting' };
        this.nextMapCheckAt = 0;
        this.mapRetryMs = INITIAL_MAP_RETRY_MS;
    }

    async checkMap() {
        const now = Date.now();
        if (this.checking || this.mapUnavailable || this.selection[1] !== undefined || this.pending || !this.canAdjust(false) ||
            now < this.nextMapCheckAt || now < this.diagnostics.mhdMapReadyAt || now < this.diagnostics.mhdReadyAt) return;
        const check = {};
        this.checking = check;
        this.readStatus(check, 'checking');
        let slot;
        let waiting = 'waiting';
        try {
            slot = await this.diagnostics.readMhdMap(() => {
                if (this.checking !== check || this.pending || !this.canAdjust(false)) throw new Error('Map read cancelled before dispatch');
            }, (program) => {
                if (this.checking !== check) return;
                check.program = program;
                this.readStatus(check, 'connected');
            });
        } catch (error) {
            if (error instanceof TasuRefusal) waiting = 'transportRefused';
            if (this.checking === check && !this.pending && this.canAdjust(false)) console.warn('PP DATA MHD map:', error.message);
        }
        if (this.checking !== check) return;
        if (!this.canAdjust(false)) { this.checking = null; return; }
        if (slot === null) {
            this.record({ selector: 1, program: check.program }, 'readUnavailable');
        } else if (Number.isInteger(slot) && slot >= 0 && slot < GROUPS[0].labels.length) {
            this.record({ selector: 1, value: slot }, 'read');
        } else {
            this.readStatus(check, waiting);
            // The link can still be starting when Engine first becomes visible.
            this.nextMapCheckAt = Date.now() + this.mapRetryMs;
            this.mapRetryMs = Math.min(2 * this.mapRetryMs, MAX_MAP_RETRY_MS);
        }
        this.checking = null;
    }

    view() {
        const canAdjust = this.canAdjust(false);
        const coolingReady = canAdjust && this.canAdjust(true);
        const action = this.pending;
        const ready = canAdjust && !action && Date.now() >= this.diagnostics.mhdReadyAt;
        const groups = GROUPS.map(({ name, selector, labels }) => {
            return {
                name,
                controls: labels.map((label, value) => {
                    const allowed = selector !== 3 || value !== 1 || coolingReady;
                    return {
                        id: 'mhd:' + selector + ':' + value,
                        label,
                        active: allowed && this.selection[selector] === value,
                        pending: !!action && action.selector === selector && action.value === value,
                        enabled: ready && allowed && !this.unsupported.has(selector + ':' + value),
                    };
                }),
            };
        });
        return { groups, status: this.feedback };
    }

    readStatus(check, state) {
        if (this.checking !== check || this.pending || !this.canAdjust(false)) return;
        this.feedback = state === 'connected' || state === 'waiting' ? { state } :
            { state, selector: 1, name: GROUPS[0].name };
    }

    action(id) {
        if (this.pending || Date.now() < this.diagnostics.mhdReadyAt) return;
        const match = /^mhd:([1-3]):([0-3])$/.exec(id);
        if (!match) return;
        const selector = Number(match[1]);
        const value = Number(match[2]);
        const { labels } = GROUPS[selector - 1];
        if (value >= labels.length || this.unsupported.has(selector + ':' + value)) return;
        if (!this.canAdjust(selector === 3 && value === 1)) return;
        if (this.checking) {
            this.checking = null;
            if (this.diagnostics.cancelMhdMap) this.diagnostics.cancelMhdMap();
        }
        return this.send({ selector, value, dispatched: false });
    }

    record({ selector, value, program }, state, nrc) {
        if (selector === 1 && state === 'readUnavailable') this.mapUnavailable = true;
        this.feedback = choiceStatus(selector, value, state, nrc);
        if (state === 'readUnavailable' && typeof program === 'string' && /^[0-9A-F]{8}$/.test(program)) {
            this.feedback.program = program;
        }
        if (state === 'accepted' || state === 'read') this.selection[selector] = value;
        // A request that may have reached the DME can make the previous selection stale.
        if (state === 'uncertain' || state === 'noReply') this.selection[selector] = undefined;
    }

    async send(action) {
        const { selector, value } = action;
        this.pending = action;
        this.feedback = choiceStatus(selector, value, 'pending');
        const coolingOn = selector === 3 && value === 1;
        try {
            const reply = await this.diagnostics.adjustMhd(selector, value, () => {
                if (this.pending !== action || !this.canAdjust(coolingOn)) throw new Error('Adjustment cancelled before dispatch');
                action.dispatched = true;
            });
            if (this.pending !== action) return;
            if (reply && reply[0] === 0x6f && reply[1] === selector && reply[2] === value) {
                this.record(action, 'accepted');
            } else if (reply && reply[0] === 0x7f && reply[1] === 0x2f &&
                Number.isInteger(reply[2]) && reply[2] >= 0 && reply[2] <= 0xff && reply[2] !== 0x78) {
                const nrc = reply[2];
                this.record(action, 'rejected', nrc);
                if (nrc === 0x11 || nrc === 0x31) this.unsupported.add(selector + ':' + value);
            } else {
                this.record(action, action.dispatched ? (reply === null ? 'noReply' : 'uncertain') : 'notSent');
            }
        } catch (error) {
            if (this.pending === action) {
                this.record(action, error instanceof TasuRefusal ? 'transportRefused' : action.dispatched ? 'uncertain' : 'notSent');
                console.warn('PP DATA MHD:', error.message);
            }
        } finally {
            if (this.pending === action) this.pending = null;
        }
    }
}

module.exports = { Mhd };
