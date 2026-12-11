'use strict';

const net = require('net');
const { validCount, PREVIEW_SIZE, PREVIEW_LIMIT } = require('./shortcut-layout');
const { parseSettings: parseShift, changeSetting, RPM_LIMITS } = require('./shift-settings');
const { makeImage, dropImage } = require('../renderer/kit/record');

const SERVICE = '/run/pp-data-overlays/ctl.sock';
const REPLY_TIMEOUT = 4000;
const SEAT_SETUP_TIMEOUT = 15000;
const FIRST_RETRY = 1000;
const MAX_RETRY = 8000;
const MAX_REPLY = 512 * 1024;
const TARGET_PAGE = PREVIEW_LIMIT - 4;
const SHIFT_RENDERERS = ['off', 'missing', 'connecting', 'connected', 'disconnected'];
const SHIFT_LAYERS = ['hidden', 'waiting', 'shown', 'suspended', 'stalled', 'error', 'factory'];
const M_MODES = ['road', 'sport', 'track'];
const M_CAPABILITIES = ['checking', 'unavailable', 'shared', 'split'];
const M_STATUS = ['ready', 'checking', 'unavailable', 'unchanged', 'requested', 'use-factory-track', 'request-failed'];

const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
const caption = (v) => typeof v === 'string' ? v.slice(0, 120) : '';
const previewId = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(value) ? value : '';

function bothSeatsOff(climate) {
    return object(climate) && ['driver.heat', 'passenger.heat'].every((key) => {
        const seat = climate[key];
        return seat && Number.isInteger(seat.max) && seat.max >= 1 && seat.max <= 4 && seat.level === 0;
    });
}

function connectStatus(error) {
    return error && (error.code === 'EACCES' || error.code === 'EPERM')
        ? 'PP DATA Overlays access denied' : 'PP DATA Overlays service unavailable';
}

function shiftState(value) {
    const state = object(value) ? value : {};
    const settings = parseShift(state.settings);
    return {
        settings,
        hasSettings: !!object(state.settings) && Object.keys(settings).every((key) => settings[key] === state.settings[key]),
        own: state.own === true,
        renderer: SHIFT_RENDERERS.includes(state.renderer) ? state.renderer : 'unavailable',
        layer: SHIFT_LAYERS.includes(state.layer) ? state.layer : 'hidden',
    };
}

function stepShift(settings, key, steps) {
    const { min, max, step } = RPM_LIMITS[key];
    const value = Math.max(min, Math.min(max, settings[key] + steps * step));
    return changeSetting(settings, key, value);
}

function mModeState(state) {
    const current = object(state) ? state : {};
    const settings = object(current.settings) ? current.settings : {};
    const capability = M_CAPABILITIES.includes(current.capability) ? current.capability : 'unavailable';
    const supported = capability === 'shared' || capability === 'split';
    return {
        capability, hasSettings: object(current.settings),
        active: [0, 1, 2].includes(current.active) ? current.active : null,
        mode: M_MODES.includes(current.mode) ? current.mode : null,
        status: M_STATUS.includes(current.status) ? current.status : supported ? 'ready' : capability,
        reason: typeof current.reason === 'string' ? current.reason : undefined,
        settings: {
            enabled: settings.enabled === true,
            bootSport: settings.bootSport === true,
            m1: M_MODES.includes(settings.m1) ? settings.m1 : 'sport',
            m2: M_MODES.includes(settings.m2) ? settings.m2 : 'sport',
            off: M_MODES.includes(settings.off) ? settings.off : 'road',
        },
    };
}

function targetList(data) {
    const bmw = Array.isArray(data.bmw) ? data.bmw : [];
    const apps = Array.isArray(data.apps) ? data.apps : [];
    const screens = bmw.filter((x) => object(x) && Number.isInteger(x.state) && Number.isInteger(x.applet))
        .map(({ title, state, applet, symbol }) => ({ label: caption(title), symbol: caption(symbol) || 'screen', target: { state, applet } }));
    const installed = apps.filter((x) => object(x) && typeof x.id === 'string' && Number.isInteger(x.state) && Number.isInteger(x.offset))
        .map(({ title, id, state, offset }) => ({ label: caption(title) || caption(id), previewId: previewId(id),
            symbol: 'apps', target: { app: id, state, offset } }));
    return screens.concat(installed).slice(0, 500);
}

class Overlays {
    constructor(connect = () => net.createConnection(SERVICE)) {
        this.connect = connect;
        this.open = false;
        this.panel = 'settings';
        this.status = '';
        this.query = '';
        this.page = 0;
        this.icons = null;
        this.targets = [];
        this.notice = '';
        this.error = '';
        this.expectedCount = null;
        this.previews = new Map();
        this.previewWanted = new Set();
        this.previewSeq = 0;
        this.previewRevision = 0;
        this.retryTimer = null;
        this.retryDelay = FIRST_RETRY;
    }

    enter() {
        this.open = true;
        this.panel = 'settings';
        this.resume();
    }

    resume() {
        if (this.open && !this.socket && !this.retryTimer) this.attach();
    }

    suspend() {
        this.disconnect();
        this.status = '';
        this.notice = '';
        this.error = '';
        this.resetPicker();
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.retryDelay = FIRST_RETRY;
    }

    resetPicker() {
        this.panel = 'settings';
        this.seatResult = '';
        this.seatNote = '';
        this.slot = 0;
        this.page = 0;
        this.query = '';
        this.icons = null;
        this.targets = [];
    }

    leave() {
        this.open = false;
        this.suspend();
    }

    disconnect() {
        this.clearPending();
        this.shiftEdit = null;
        const socket = this.socket;
        this.socket = null;
        this.current = null;
        for (const picture of this.previews.values()) if (picture) dropImage(picture);
        if (this.previews.size) this.previewRevision++;
        this.previews.clear();
        this.previewWanted.clear();
        if (socket) socket.destroy();
    }

    syncPreviews() {
        if (!this.socket || this.socket.destroyed || !this.current || this.current.iconPreviews !== true) return;
        const ids = this.current.slots.slice(0, this.current.count).map((slot) => previewId(slot.previewId));
        if (this.panel === 'targets') this.items().forEach((item) => ids.push(item.previewId));
        const wanted = new Set(ids.filter(Boolean));
        if (wanted.size === this.previewWanted.size && Array.from(wanted).every((id) => this.previewWanted.has(id))) return;
        this.previewWanted = wanted;
        for (const [id, picture] of this.previews) {
            if (wanted.has(id)) continue;
            if (picture) { dropImage(picture); this.previewRevision++; }
            this.previews.delete(id);
        }
        const missing = Array.from(wanted).filter((id) => !this.previews.has(id));
        this.socket.write(JSON.stringify({ op: 'previews', seq: ++this.previewSeq, ids: missing }) + '\n');
    }

    receivePreview(preview) {
        const { seq, id, image } = preview;
        if (seq !== this.previewSeq || !this.previewWanted.has(id) || this.previews.has(id)) return;
        let picture = null;
        if (object(image)) {
            const { w, h, rgba } = image;
            if (Number.isInteger(w) && w > 0 && w <= PREVIEW_SIZE && Number.isInteger(h) && h > 0 && h <= PREVIEW_SIZE &&
                typeof rgba === 'string' && rgba.length === 4 * Math.ceil(w * h * 4 / 3)) {
                const bytes = Buffer.from(rgba, 'base64');
                if (bytes.length === w * h * 4) picture = makeImage(w, h, bytes);
            }
        }
        this.previews.set(id, picture);
        if (picture) this.previewRevision++;
    }

    clearPending() {
        clearTimeout(this.deadline);
        this.deadline = null;
        this.pending = null;
        this.expectedCount = null;
    }

    waitFor(kind) {
        this.pending = kind;
        this.deadline = setTimeout(() => {
            this.connectionFailed('PP DATA Overlays did not respond');
        }, kind === 'seat-trim' ? SEAT_SETUP_TIMEOUT : REPLY_TIMEOUT);
    }

    connectionFailed(status) {
        this.disconnect();
        // Results belong to the socket that requested them. After reconnect, a
        // slot tap must ask the new companion for a fresh destination list.
        this.resetPicker();
        this.status = status;
        this.retryTimer = setTimeout(() => { this.retryTimer = null; }, this.retryDelay);
        this.retryTimer.unref();
        this.retryDelay = Math.min(MAX_RETRY, this.retryDelay * 2);
    }

    attach() {
        this.disconnect();
        this.error = '';
        this.notice = '';
        this.status = 'Connecting to PP DATA Overlays';
        let socket;
        try { socket = this.connect(); } catch (error) { this.connectionFailed(connectStatus(error)); return; }
        this.socket = socket;
        this.waitFor('state');
        socket.setEncoding('utf8');
        let rest = '';
        socket.on('data', (part) => {
            if (this.socket !== socket) return;
            rest += part;
            if (rest.length > MAX_REPLY) {
                this.connectionFailed('PP DATA Overlays reply too large');
                return;
            }
            let newline;
            while (this.socket === socket && (newline = rest.indexOf('\n')) !== -1) {
                const line = rest.slice(0, newline);
                rest = rest.slice(newline + 1);
                try {
                    this.receive(JSON.parse(line));
                    this.syncPreviews();
                } catch (error) {
                    this.connectionFailed('Invalid PP DATA Overlays reply');
                }
            }
        });
        const closed = (error) => {
            if (this.socket !== socket) return;
            this.connectionFailed(connectStatus(error));
        };
        socket.on('error', closed);
        socket.on('close', closed);
    }

    receive(msg) {
        if (!object(msg)) return;
        const { state, targets, icons, error, update, preview } = msg;
        if (object(preview)) { this.receivePreview(preview); return; }
        if (typeof error === 'string') {
            if (!this.current) {
                this.connectionFailed(caption(error) || connectStatus());
                return;
            }
            if (this.pending === 'seat-trim') this.seatNote = caption(msg.seatNote);
            this.clearPending();
            this.error = caption(error);
            return;
        }
        if (object(state) && validCount(state.count) && Array.isArray(state.slots) && state.slots.length === 4 && state.slots.every(object)) {
            const shift = shiftState(state.shift);
            if (this.shiftEdit && (!shift.hasSettings || this.current.shift.own !== shift.own ||
                Object.keys(shift.settings).some((key) => shift.settings[key] !== this.current.shift.settings[key]))) {
                this.shiftEdit = null;
            }
            this.current = Object.assign({}, state, { shift });
            this.status = '';
            this.retryDelay = FIRST_RETRY;
            this.notice = caption(state.notice);
            if (this.slot >= state.count && ['targets', 'icons', 'keyboard'].includes(this.panel)) {
                this.panel = 'settings';
                this.targets = [];
                this.icons = null;
            }
            if (this.pending === 'seat-trim' && update !== true) {
                if (this.notice === 'Seat LED background saved' ||
                    this.notice === 'Seat background saved. Turn off the seat buttons in IterioDev Overlays') {
                    this.seatResult = this.notice;
                } else {
                    this.error = 'Seat LED background could not be confirmed';
                }
                this.clearPending();
            } else if (this.pending === 'state' && update !== true) {
                if (this.expectedCount !== null && this.expectedCount !== state.count) {
                    this.error = this.notice || 'Shortcut count could not be confirmed';
                }
                this.clearPending();
            }
        } else if (object(targets) && this.pending === 'targets') {
            this.targets = this.panel === 'targets' ? targetList(targets) : [];
            this.clearPending();
        } else if (object(icons) && Array.isArray(icons.items) && this.pending === 'icons') {
            const items = icons.items.slice(0, 24).filter((item) => object(item) && typeof item.id === 'string');
            this.icons = {
                items: items.map((item) => ({ id: item.id, label: caption(item.name) || caption(item.id), symbol: caption(item.id) })),
                pages: Math.max(1, Number.isInteger(icons.pages) ? icons.pages : 1),
            };
            this.page = Number.isInteger(icons.page) ? Math.max(0, Math.min(this.icons.pages - 1, icons.page)) : 0;
            this.clearPending();
        }
    }

    send(message, response = 'state') {
        if (!this.socket || !this.current || this.pending || this.socket.destroyed) return false;
        this.expectedCount = message.op === 'count' ? message.count : null;
        this.error = '';
        this.notice = '';
        this.waitFor(response);
        this.socket.write(JSON.stringify(message) + '\n');
        return true;
    }

    items() {
        if (this.panel === 'targets') return this.targets.slice(this.page * TARGET_PAGE, (this.page + 1) * TARGET_PAGE);
        return this.icons ? this.icons.items : [];
    }

    pageCount() {
        return this.panel === 'targets' ? Math.max(1, Math.ceil(this.targets.length / TARGET_PAGE)) : this.icons ? this.icons.pages : 1;
    }

    iconPage(page) {
        if (!this.send({ op: 'icons', q: this.query, page }, 'icons')) return;
        this.icons = null;
    }

    action(id) {
        this.applyAction(id);
        this.syncPreviews();
    }

    changeMMode(key, choice) {
        const mode = mModeState(this.current.mMode);
        if (!mode.hasSettings) return;
        let value;
        if ((key === 'enabled' || key === 'bootSport') && choice === 'toggle') {
            value = !mode.settings[key];
        } else if ((key === 'm1' || key === 'off' || (key === 'm2' && mode.capability !== 'shared')) && M_MODES.includes(choice)) {
            value = choice;
        } else return;
        if (mode.settings[key] !== value) this.send({ op: 'm-mode', key, value });
    }

    changeShift(key, choice) {
        const { hasSettings, settings, own } = this.current.shift;
        if (!hasSettings) return;
        if ((key === 'on' || (key === 'hud' && !own)) && choice === 'toggle') {
            this.send({ op: 'shift', key, value: !settings[key] });
        } else if ((key === 'start' || key === 'flash') && (choice === '+' || choice === '-')) {
            const next = stepShift(settings, key, choice === '+' ? 1 : -1);
            if (next && next[key] !== settings[key]) this.send({ op: 'shift', key, value: next[key] });
        }
    }

    startShiftEdit(field) {
        if (!this.open || this.panel !== 'settings' || !this.current || !this.current.shift.hasSettings ||
            this.pending || this.shiftEdit || (field !== 'overlay:shift:start' && field !== 'overlay:shift:flash')) return null;
        this.shiftEdit = { key: field.slice('overlay:shift:'.length), draft: this.current.shift.settings };
        return this.shiftEdit;
    }

    rotateShiftEdit(edit, steps) {
        if (edit !== this.shiftEdit || !Number.isInteger(steps) || !steps) return false;
        const key = edit.key;
        const next = stepShift(edit.draft, key, steps);
        if (!next || next[key] === edit.draft[key]) return false;
        // Preview both thresholds as a single edit relative to the last confirmed settings.
        edit.draft = changeSetting(this.current.shift.settings, key, next[key]);
        return true;
    }

    finishShiftEdit(edit, commit) {
        if (edit !== this.shiftEdit) return;
        this.shiftEdit = null;
        const { key, draft } = edit;
        if (commit && draft[key] !== this.current.shift.settings[key]) this.send({ op: 'shift', key, value: draft[key] });
    }

    applyAction(id) {
        if (id === 'overlay:back') { this.leave(); return; }
        if (id === 'overlay:retry') {
            this.suspend();
            this.attach();
            return;
        }
        if (id === 'overlay:all-slots') {
            if (this.panel === 'seat-setup' && this.pending) return;
            if (this.panel === 'seat-setup') {
                this.seatNote = '';
                this.error = '';
            }
            this.panel = 'settings';
            this.targets = [];
            this.icons = null;
            return;
        }
        if (!this.current || this.pending) return;
        const [, command, a, b] = id.split(':');
        const number = Number(a);
        if (command === 'seat-setup' && this.panel === 'settings') {
            this.panel = 'seat-setup';
            this.seatResult = '';
            this.seatNote = '';
            this.error = '';
        } else if (command === 'seat-save' && this.panel === 'seat-setup' && !this.seatResult && bothSeatsOff(this.current.climate)) {
            this.seatNote = '';
            this.send({ op: 'seat-trim' }, 'seat-trim');
        } else if (command === 'shift' && this.panel === 'settings') {
            this.changeShift(a, b);
        } else if (command === 'm-mode' && this.panel === 'settings') {
            this.changeMMode(a, b);
        } else if (command === 'count' && this.panel === 'settings' && validCount(number)) {
            if (number !== this.current.count) this.send({ op: 'count', count: number });
        } else if (command === 'slot' && (this.panel === 'settings' || this.panel === 'targets') &&
            Number.isInteger(number) && number >= 0 && number < this.current.count) {
            if (this.panel === 'settings' && !this.send({ op: 'targets' }, 'targets')) return;
            this.slot = number;
            this.page = 0;
            this.panel = 'targets';
        } else if (command === 'back-to-targets' && (this.panel === 'icons' || this.panel === 'keyboard')) {
            this.panel = 'targets';
            this.page = 0;
            this.icons = null;
        } else if (command === 'reset-ask' && this.panel === 'settings') {
            this.panel = 'reset';
        } else if (command === 'reset' && this.panel === 'reset') {
            if (this.send({ op: 'reset' })) this.panel = 'settings';
        } else if (command === 'pick-icon' && this.panel === 'targets') {
            this.panel = 'icons';
            this.query = '';
            this.iconPage(0);
        } else if (command === 'default-icon' && this.panel === 'targets') {
            this.send({ op: 'icon', i: this.slot, icon: null });
        } else if (command === 'clear-slot' && this.panel === 'targets' && !this.current.slots[this.slot].empty) {
            this.send({ op: 'slot', i: this.slot, target: null });
        } else if (command === 'select' && (this.panel === 'targets' || this.panel === 'icons')) {
            const item = this.items()[number];
            if (!item) return;
            const assigning = this.panel === 'targets';
            const msg = assigning ? { op: 'slot', i: this.slot, target: item.target } :
                { op: 'icon', i: this.slot, icon: item.id };
            if (this.send(msg)) {
                this.panel = assigning ? 'settings' : 'targets';
                if (assigning) this.targets = [];
                this.page = 0;
                this.icons = null;
            }
        } else if (command === 'page' && (this.panel === 'targets' || this.panel === 'icons')) {
            const page = this.page + (a === 'next' ? 1 : -1);
            if (page < 0 || page >= this.pageCount()) return;
            if (this.panel === 'targets') this.page = page;
            else this.iconPage(page);
        } else if (command === 'search' && this.panel === 'icons') {
            this.panel = 'keyboard';
        } else if (command === 'key' && this.panel === 'keyboard') {
            if (a === 'done') { this.panel = 'icons'; this.iconPage(0); }
            else if (a === 'delete') this.query = this.query.slice(0, -1);
            else if (a === 'clear') this.query = '';
            else if (this.query.length < 40 && (/^[A-Z0-9]$/.test(a) || a === 'space')) this.query += a === 'space' ? ' ' : a;
        }
    }

    view() {
        const state = this.current;
        const view = { panel: this.panel, status: this.status,
            busy: !!this.pending, applyingCount: this.expectedCount !== null,
            slot: this.slot, page: this.page, pages: this.pageCount(), query: this.query };
        if (!state) return view;
        view.shortcutCount = state.count;
        view.navigation = state.navigation === 'ready' || state.navigation === 'unavailable' ? state.navigation : '';
        view.render = caption(state.render);
        view.notice = this.error || this.notice;
        if (this.panel === 'seat-setup') {
            view.seatsOff = !!bothSeatsOff(state.climate);
            view.seatResult = this.seatResult;
            view.seatNote = this.seatNote;
            view.seatError = this.error;
        }
        view.slots = state.slots.map((slot) => ({
            title: caption(slot.title), icon: caption(slot.iconName),
            missing: slot.missing === true, empty: slot.empty === true,
            symbol: slot.empty ? 'add' : caption(slot.symbol) || 'apps', previewId: previewId(slot.previewId),
        }));
        const settings = this.shiftEdit ? this.shiftEdit.draft : state.shift.settings;
        const controls = {};
        for (const key of ['start', 'flash']) {
            controls[key] = {
                canMinus: state.shift.hasSettings && stepShift(settings, key, -1)[key] !== settings[key],
                canPlus: state.shift.hasSettings && stepShift(settings, key, 1)[key] !== settings[key],
            };
        }
        view.shift = Object.assign({}, state.shift, { settings, controls, editing: this.shiftEdit ? this.shiftEdit.key : null });
        view.mMode = mModeState(state.mMode);
        view.items = this.items().map((item) => ({ label: item.label, symbol: item.symbol, previewId: item.previewId }));
        view.previewRevision = this.previewRevision;
        Object.defineProperty(view, 'previews', { value: this.previews });
        return view;
    }
}

module.exports = Overlays;
