'use strict';

const path = require('path');
const SettingsStore = require('./settings-store');
const { Diagnostics, uds, obd, DME, EGS, key } = require('./diagnostics');
const { PAGES, ENGINE_READS, ENGINE_BOOST_READS, FUEL_READS, GEARBOX_ID, EGS_GEAR, EGS_LIVE, EGS_HISTORY,
    DETAIL_PAGES, detailRequests, detailValue } = require('./catalog');
const { READS, PAGE_READS, BOOST_ID, BOOST_SPARE_ID, preThrottle, boostTarget, decodeFuel } = require('./cluster-signals');
const Flow = require('./kit/flow');
const { readGear, decode: decodeEgs, TCC } = require('./egs/egs');
const Faults = require('./faults');
const DisplaySettings = require('./display-settings');
const { ShiftEncouragement, frameAtRpm } = require('./shift-encouragement');
const Overlays = require('./overlays');
const { Mhd } = require('./mhd');
const { displayUnit, toDisplay, fromDisplay, formatBoost } = require('./units');

const PEAKS = ['rpm', 'boost', 'power', 'torque'];
const SAVE_RETRY_MS = 60000;
const HISTORY_SAMPLE_MS = 5000;
const HISTORY_WINDOW_MS = 300000;
const ENGINE_PRESSURE_MAX_AGE_MS = 3000;
const EGS_VARIANTS = { '0F25D0': 'ZF 8HP', '0F21E0': 'ZF 8HP Hybrid' };
const EGS_GEARS = { 0: 'P', 1: 'R', 2: 'N', 3: '1', 4: '2', 5: '3', 6: '4', 7: '5', 8: '6', 9: '7', 16: '8' };
const EGS_POSITIONS = ['P', 'R', 'N', 'D', 'M'];
const SELECTOR_STAGES = { 1: 'P', 2: 'R', 3: 'N', 4: 'D', P: 'P', R: 'R', N: 'N', D: 'D' };
const OPTIONAL_GEARBOX_ID = Object.assign({ optional: true }, GEARBOX_ID);
const OPTIONAL_EGS_GEAR = Object.assign({ optional: true }, EGS_GEAR);
const SHIFT_RPM_REQUEST = Object.assign(obd(0x0c, 5000), { optional: true, successInterval: 1500 });
const INTAKE_READ = ENGINE_READS.find(({ id }) => id === 0x0f);
const finite = Number.isFinite;
const DISPLAY_TOGGLES = { spanish: 'language', mhd: 'mhdStrip', 'shift-point-encouragement': 'shiftPointEncouragement' };
const SHIFT_FIELDS = { start: 'shiftStartRpm', optimal: 'shiftOptimalRpm', destination: 'shiftDestination' };
const n = (value, unit, digits) => finite(value) ? value.toFixed(digits || 0) + (unit ? ' ' + unit : '') : '—';
const text = (value) => value === undefined || value === null ? '—' : String(value);
const u16 = (data, index) => data && data.length > index + 1 ? data[index] * 256 + data[index + 1] : undefined;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function boostSensorPressure(reply) {
    if (!reply) return undefined;
    const a = reply[2] & 2 ? u16(reply, 5) : undefined;
    const b = reply[2] & 8 ? u16(reply, 9) : undefined;
    if (finite(a) && finite(b)) return Math.max(a, b) / 32;
    return finite(a) ? a / 32 : finite(b) ? b / 32 : undefined;
}

function liveGear(raw, speed) {
    const stage = SELECTOR_STAGES[raw.stage];
    if (stage && stage !== 'D') return stage;
    const wire = /^(?:[1-9]|1[0-2])$/.test(String(raw.gear)) ? Number(raw.gear) : 0;
    if (wire >= 3) return 'D' + (wire - 2);
    if (/^G(?:[1-9]|10)$/.test(String(raw.gear))) return 'D' + raw.gear.slice(1);
    if (!stage) {
        if (raw.gear === 'P' || raw.gear === 'N' || raw.gear === 'R') return raw.gear;
        if (wire === 1) return 'R';
        if (raw.gear === 'N_OR_P' || wire === 2) return 'P/N';
    }
    if (speed > 0 && Number.isInteger(raw.displayGear) && raw.displayGear >= 20 && raw.displayGear <= 27) {
        return 'D' + (raw.displayGear - 19);
    }
    return stage;
}

function reading(value, unit, sae, digits, difference = false) {
    return n(toDisplay(value, unit, sae, difference), displayUnit(unit, sae), digits);
}

function temperature(value, sae) { return reading(value, '°C', sae); }
function temperatureDifference(value, sae) { return reading(value, '°C', sae, 0, true); }
function pressure(value, sae, digits) { return reading(value, 'bar', sae, digits); }

/** The requests of a widget or page, with each group the DME still accepts as one request. */
function groupedReads({ requests, groups }, refused) {
    return groups.filter((ids) => !refused.has(ids)).map((ids) => Object.assign({},
        requests.find((r) => r.id === ids[0]), { group: ids })).concat(requests.filter((r) =>
        r.service !== 0x22 || !groups.some((ids) => ids.includes(r.id) && !refused.has(ids))));
}

function widgetActive(state) {
    return !!READS[state.clusterTarget] && state.diagnostics.enabled &&
        ((state.page === 'engine' && !state.simulate) ||
            ['fuel', 'transmission', 'details', 'settings'].includes(state.page));
}

class Features {
    constructor(connect, directory, faultBlockReason = () => ({ text: 'Open the Fault Codes tab', tone: 'warning' }),
        canAdjustMhd = () => false, settingsOptions = {}, onFaultChange) {
        this.diagnostics = new Diagnostics(connect);
        this.faults = new Faults(this.diagnostics, directory, (now, parked) =>
            this.diagnostics.enabled ? faultBlockReason(now, parked) : { text: 'Diagnostics off', tone: 'warning' }, onFaultChange);
        this.faultScanOnEntry = false;
        this.mhd = new Mhd(this.diagnostics, cooling => this.diagnostics.enabled && canAdjustMhd(cooling));
        this.settingsStore = new SettingsStore(path.join(directory, 'pp-settings.json'), settingsOptions,
            (document) => this.adoptSettings(document));
        const saved = this.settingsStore.initialSettings();
        this.display = new DisplaySettings(saved);
        this.shiftEncouragement = new ShiftEncouragement();
        this.simulate = false;
        this.overlays = new Overlays();
        this.flow = new Flow(finite(saved.fuelScale) && saved.fuelScale > 0 ? saved.fuelScale : null);
        this.history = {};
        this.historyAt = 0;
        this.page = 'engine';
        this.offset = 0;
        this.peaks = {};
        this.lastSae = null;
        this.liveBoostSeen = false;
        this.savedAt = 0;
        if (this.settingsStore.document && this.settingsStore.pending) this.flushSettings();
        this.syncDiagnostics();
    }

    syncDiagnostics() {
        const enabled = !!this.settingsStore.resolved;
        if (this.diagnostics.enabled === enabled) return;
        this.diagnostics.setEnabled(enabled);
        this.faultScanOnEntry = enabled && this.page === 'faults';
        if (enabled) return;
        this.mhd.leave();
        this.faults.cancel();
        this.resetFuelFlow();
        this.peaks = {};
        this.liveBoostSeen = false;
    }

    select(page) {
        if (this.page === page || !PAGES.some(([key]) => key === page)) return;
        this.finishDialEdit(false);
        this.flushSettings();
        this.overlays.leave();
        this.faults.cancel();
        this.mhd.leave();
        this.page = page;
        this.faultScanOnEntry = this.diagnostics.enabled && page === 'faults';
        if (this.faultScanOnEntry) this.faults.resetView();
        this.shiftEncouragement.reset();
        this.offset = 0;
        this.diagnostics.reset();
        this.resetFuelFlow();
        if (page === 'engine') {
            this.peaks = {};
            this.liveBoostSeen = false;
        }
    }

    pause(keepDialEdit = false) {
        this.faultScanOnEntry = this.diagnostics.enabled && this.page === 'faults';
        if (this.faultScanOnEntry) this.faults.resetView();
        this.shiftEncouragement.reset();
        if (!keepDialEdit) this.finishDialEdit(false);
        if (this.dialEdit && !this.dialEdit.shift && !this.settingsStore.resolved) this.settingsStore.savePending();
        else this.flushSettings();
        if (!(keepDialEdit && this.dialEdit && this.dialEdit.shift)) this.overlays.suspend();
        this.faults.cancel();
        this.mhd.leave();
        this.diagnostics.reset();
        this.peaks = {};
        this.liveBoostSeen = false;
        this.resetFuelFlow();
    }

    resetFuelFlow() {
        this.flow = new Flow(this.flow.k);
        this.flowAt = 0;
        this.lph = undefined;
    }

    adoptSettings(document) {
        // An edit prepared before the real settings arrived may have different units or bounds.
        if (this.dialEdit && !this.dialEdit.shift) this.finishDialEdit(false);
        const sae = this.display.sae;
        this.display = new DisplaySettings(document);
        if (this.display.override === undefined) this.display.sae = sae;
        this.flow.k = finite(document.fuelScale) && document.fuelScale > 0 ? document.fuelScale : null;
    }

    rememberDisplay(id) {
        const [key, control, direction] = id.split(':');
        const store = this.settingsStore;
        if (key === 'settings' || key === 'units') {
            const field = key === 'units' ? 'units' : DISPLAY_TOGGLES[control];
            store.edit([field], this.display[field]);
        } else if (key === 'widget') {
            store.edit(['clusterWidgets', control], this.display.clusterWidgets[control]);
        } else if (key === 'shift') {
            const field = SHIFT_FIELDS[control];
            store.edit([field], this.display[field]);
        } else if (control === 'alarm' || control === 'warn') {
            const limit = this.display.thresholds[key];
            // Before a restore, turning a limit on should retain its saved numeric value.
            store.edit(['thresholds', key, control], limit[control], direction === 'on' && !store.resolved);
            store.edit(['thresholds', key, control + 'Off'], limit[control + 'Off']);
        } else {
            store.edit(['scales', key], this.display.scales[key]);
        }
    }

    saveSettings(recovered) {
        this.savedAt = Date.now();
        const saved = this.settingsStore.sync(() => this.currentSettings(), recovered);
        this.syncDiagnostics();
        return saved;
    }

    refreshSettings() {
        if (this.settingsStore.resolved) return true;
        const resolved = this.settingsStore.sync(() => this.currentSettings());
        this.syncDiagnostics();
        return resolved;
    }

    currentSettings() {
        return Object.assign({ fuelScale: this.flow.k }, this.display.saved());
    }

    restoreSettings(document) {
        if (this.settingsStore.resolved) return true;
        if (!this.settingsStore.needsRecovery || (document !== null &&
            (!document || typeof document !== 'object' || Array.isArray(document)))) return false;
        return this.saveSettings(document);
    }

    flushSettings() {
        if (this.settingsStore.pending) return this.saveSettings();
        return this.refreshSettings();
    }

    cancelFaultOperation() {
        if (this.faults.operation && this.faults.operation.kind === 'scan') this.faultScanOnEntry = true;
        if (this.faults.cancel()) this.diagnostics.reset();
    }

    cancelMhdOperation() {
        if (this.page !== 'engine' || !this.display.mhdStrip) return;
        const wasPending = this.mhd.pending || this.mhd.checking;
        this.mhd.leave();
        if (wasPending) this.diagnostics.reset();
    }

    action(id, held) {
        if (id.indexOf('page:') === 0) { this.select(id.slice(5)); return; }
        if (this.page === 'faults') {
            this.faults.action(id);
            if (id === 'scan' && this.faults.operation) this.faultScanOnEntry = false;
            return;
        }
        if (this.diagnostics.enabled && this.page === 'engine' && this.display.mhdStrip && id.indexOf('mhd:') === 0) { this.mhd.action(id); return; }
        if (this.page === 'details' && (id === 'previous' || id === 'next')) {
            const offset = clamp(this.offset + (id === 'next' ? 1 : -1), 0, DETAIL_PAGES.length - 1);
            if (offset !== this.offset) {
                this.offset = offset;
                this.diagnostics.reset();
            }
            return;
        }
        if (this.page === 'settings' && id === 'settings:overlays') {
            this.overlays.enter();
            return true;
        }
        if (this.page === 'settings' && this.overlays.open && id.indexOf('widget:') === 0) {
            if (!this.display.action(id)) return;
            this.rememberDisplay(id);
            this.saveSettings();
            return true;
        }
        if (this.page === 'settings' && this.overlays.open && id.indexOf('overlay:') === 0) {
            this.overlays.action(id);
            return true;
        }
        if (this.page === 'settings' && !this.overlays.open && !this.dialEdit && id === 'settings:simulate') {
            this.simulate = !this.simulate;
            this.shiftEncouragement.reset();
            return true;
        }
        if (this.page === 'settings' && !this.overlays.open && this.display.action(id, held, this.simulate)) {
            this.rememberDisplay(id);
            if (!held) this.saveSettings();
            return true;
        }
    }

    startDialEdit(field) {
        if (this.page !== 'settings' || this.dialEdit) return false;
        if (this.overlays.open) {
            const shift = this.overlays.startShiftEdit(field);
            if (!shift) return false;
            this.dialEdit = { field, shift };
            return true;
        }
        const [key, limit] = field.split(':');
        const settings = this.display.view();
        const card = settings.cards.find((item) => item.key === key);
        const value = key === 'shift' ? settings.shiftRpmControls && settings.shiftRpmControls[limit] :
            card && (limit ? card.limits.find((item) => item.key === limit && item.enabled) : card.max);
        if (!value || (!value.canMinus && !value.canPlus)) return false;
        const display = new DisplaySettings(this.display.saved());
        display.sae = this.display.sae;
        this.dialEdit = { field, display, changed: false };
        return true;
    }

    rotateDial(detents) {
        const edit = this.dialEdit;
        if (!edit) return false;
        if (edit.shift) return this.overlays.rotateShiftEdit(edit.shift, detents);
        const action = edit.field + (detents > 0 ? ':+' : ':-');
        let changed = false;
        for (let step = 0; step < Math.abs(detents); step++) {
            if (!edit.display.action(action)) break;
            changed = true;
        }
        edit.changed = edit.changed || changed;
        return changed;
    }

    finishDialEdit(commit) {
        const edit = this.dialEdit;
        this.dialEdit = null;
        if (edit && edit.shift) {
            this.overlays.finishShiftEdit(edit.shift, commit);
            return;
        }
        if (!edit || !commit || !edit.changed) return;
        this.display = edit.display;
        this.rememberDisplay(edit.field + ':+');
        this.saveSettings();
    }

    uds(id, now, age) { return this.diagnostics.reply(uds(id), now, age || 15000); }

    gearbox(now, maxAge = 60000) {
        const reply = this.diagnostics.reply(GEARBOX_ID, now, maxAge);
        if (!reply || reply.length < 6) return undefined;
        return Buffer.from(reply.slice(3, 6)).toString('hex').toUpperCase();
    }

    engineGear(primary, speed, now) {
        if (primary && primary !== 'P/N' && primary !== 'D') return primary;
        if (EGS_VARIANTS[this.gearbox(now, Infinity)]) {
            const [gear, position] = readGear(this.diagnostics.reply(EGS_GEAR, now, 4000));
            const reported = EGS_POSITIONS[position];
            const selector = reported === 'P' && speed > 1 ? undefined : reported;
            const number = Number(EGS_GEARS[gear]);
            if (primary === 'P/N') {
                if (selector === 'P' || selector === 'N') return selector;
            } else if ((!primary && selector) || (primary === 'D' && (selector === 'D' || selector === 'M'))) {
                return (selector === 'D' || selector === 'M') && finite(number) ? selector + number : selector;
            }
        }
        if (primary === 'P/N' || !(speed > 0)) return primary;
        const reply = this.diagnostics.reply(obd(0xa4), now, 5000);
        if (!reply || reply.length < 6 || reply[0] !== 0x41 || reply[1] !== 0xa4 || !(reply[2] & 1)) return primary;
        const gear = reply[3] >> 4;
        // Gear 1 can also denote reverse in this PID, so label it D1 only with a known Drive selector.
        return gear >= (primary === 'D' ? 1 : 2) && gear <= 10 ? 'D' + gear : primary;
    }

    engineGearRequest(primary, now) {
        if (primary && primary !== 'P/N' && primary !== 'D') return undefined;
        if (!this.boostStarted()) return undefined;
        const variant = this.gearbox(now, Infinity);
        if (!variant) return OPTIONAL_GEARBOX_ID;
        return EGS_VARIANTS[variant] ? OPTIONAL_EGS_GEAR : undefined;
    }

    // The first Engine read belongs to boost, unless the car publishes it.
    boostStarted() { return this.liveBoostSeen || this.diagnostics.hasRequested(uds(BOOST_ID)); }

    dmeReply(now) { return (service, id, age) => this.diagnostics.reply({ ecu: DME, service, id }, now, age); }

    /** Boost and its target in bar from the DME's own sensor reading. */
    dmeBoost(now) {
        const reply = this.dmeReply(now);
        return { actual: preThrottle(reply), target: boostTarget(reply) };
    }

    /** Requests of a page or widget. BMW's own boost reading is only asked once MHD's has no value. */
    sharedReads(source, now) {
        const main = this.uds(BOOST_ID, now, 5000);
        const spare = this.diagnostics.hasFinished(uds(BOOST_ID)) && !(u16(main, 3) < 65535);
        return groupedReads(source, this.diagnostics.refusedGroups).filter(({ id }) => id !== BOOST_SPARE_ID || spare);
    }

    /** The boost group of the open page, which shares turns with the selected widget. */
    pageBoost(now) {
        if (!PAGE_READS[this.page] || this.simulate) return [];
        return this.sharedReads(PAGE_READS[this.page], now).filter(({ id }) => id === BOOST_ID || id === BOOST_SPARE_ID);
    }

    /** The DME has been asked for boost and gave none, so the slower OBD pressures stand in. */
    needsObdBoost(now) {
        return this.diagnostics.hasFinished(uds(BOOST_ID)) && !finite(this.dmeBoost(now).actual);
    }

    // The car publishes most Engine values itself. Ask the DME only for the missing ones,
    // so the rest of the queue goes to the readings that have no other source.
    engineReads(now, values, raw) {
        const live = [];
        if ((this.liveBoostSeen && finite(values.boostBar)) || !this.needsObdBoost(now)) live.push(0x33, 0x0b, 0x70, 0x87);
        if (finite(raw.rpm) && raw.rpm < 65535) live.push(0x0c);
        if (finite(raw.speed) && raw.speed < 65535) live.push(0x0d);
        if (values.torque !== '--') live.push(0x62, 0x63);
        if (values.oil !== '--') live.push(0x5c);
        if (values.coolant !== '--') live.push(0x05);
        if (finite(raw.outside) && raw.outside < 255) live.push(0x46);
        if (!this.diagnostics.hasFinished(INTAKE_READ) || finite(this.diagnostics.obdValue(0x0f, now))) live.push(0x580f);
        const gear = liveGear(raw, raw.speed / 64);
        if (gear && gear !== 'D' && gear !== 'P/N') live.push(0xa4);
        return ENGINE_READS.filter(({ id }) => !live.includes(id));
    }

    /** Fuel reads without the OBD stand-ins for what the DME already answers in a group. */
    fuelReads(now) {
        const skip = this.needsObdBoost(now) ? [] : [0x33, 0x0b, 0x70, 0x87];
        const fuel = decodeFuel(this.dmeReply(now)), asked = this.diagnostics.hasFinished(uds(0x5658));
        if (!asked || finite(fuel.rail)) skip.push(0x23);
        return FUEL_READS.filter(({ id }) => !skip.includes(id));
    }

    requests(now, values, raw) {
        let page = [];
        switch (this.page) {
        case 'engine': page = raw ? this.engineReads(now, values, raw) : ENGINE_READS; break;
        case 'fuel': page = this.fuelReads(now); break;
        case 'transmission': {
            const variant = this.gearbox(now);
            page = EGS_VARIANTS[variant] ? [GEARBOX_ID].concat(EGS_LIVE, EGS_HISTORY) : [GEARBOX_ID];
            break;
        }
        case 'details': page = detailRequests(DETAIL_PAGES[this.offset], this.diagnostics, now); break;
        }
        if (PAGE_READS[this.page] && !this.simulate) page = this.sharedReads(PAGE_READS[this.page], now).concat(page);
        if (!widgetActive(this)) return page;

        // Share one queue. Keep the faster interval on overlaps, and let a
        // grouped request satisfy overlapping Details or Fuel page reads.
        const reads = new Map();
        const batched = [];
        for (const r of this.sharedReads(READS[this.clusterTarget], now)) {
            if (r.id === 0x52 && this.uds(0x550d, now, 90000)) continue;
            if (r.group) batched.push(...r.group);
            reads.set(key(r), r);
        }
        for (const r of page) {
            if (r.ecu === 0x12 && r.service === 0x22 && batched.includes(r.id)) continue;
            const id = key(r);
            const shared = reads.get(id);
            reads.set(id, shared && shared.interval < r.interval ? shared : r);
        }
        return Array.from(reads.values());
    }

    widgetData(now, air) {
        const view = this.clusterTarget;
        const data = READS[view].decode(this.dmeReply(now));
        if ('intake' in data && finite(air.intake)) data.intake = air.intake;
        if ('heat' in data && finite(air.heat)) data.heat = air.heat;
        return Object.assign(data, { view, language: this.display.language });
    }

    intake(now) {
        const iat = this.diagnostics.obdValue(0x0f, now);
        if (finite(iat)) return iat;
        const frame = this.uds(0x580f, now);
        return frame && frame[3] !== undefined ? frame[3] * 0.75 - 48 : undefined;
    }

    enginePressure(now, maxAge) {
        for (const request of ENGINE_BOOST_READS) {
            const reply = this.diagnostics.reply(request, now, maxAge);
            if (!reply) continue;
            const absolute = request.id === 0x70 ? boostSensorPressure(reply) :
                request.id === 0x87 ? (reply[2] & 1 ? u16(reply, 3) / 32 : undefined) : reply[2];
            if (finite(absolute)) return { request, absolute };
        }
    }

    engineBoost(values, now) {
        const measured = this.dmeBoost(now).actual;
        if (finite(measured)) return measured;
        // The car's own value is one byte, so it stops at 25 psi or 2.54 bar.
        const live = values.boostBar;
        if (finite(live) && this.liveBoostSeen) return live;
        const sample = this.enginePressure(now, ENGINE_PRESSURE_MAX_AGE_MS);
        const ambient = this.diagnostics.obdValue(0x33, now);
        return sample && finite(ambient) ? (sample.absolute - ambient) / 100 : live;
    }

    fuelBoost(now) {
        const measured = this.dmeBoost(now);
        if (finite(measured.actual)) return measured;
        const diag = this.diagnostics;
        const ambient = diag.obdValue(0x33, now);
        if (!finite(ambient)) return {};
        const pair = diag.reply(obd(0x70), now, 10000);
        const high = diag.reply(obd(0x87), now, 10000);
        const pressures = [diag.obdValue(0x0b, now), boostSensorPressure(pair)];
        if (high && high[2] & 1) pressures.push(u16(high, 3) / 32);
        const valid = pressures.filter(finite);
        let target;
        if (pair && pair[2] & 1) target = u16(pair, 3) / 32;
        if (!finite(target) && pair && pair[2] & 4) target = u16(pair, 7) / 32;
        return { actual: valid.length ? (Math.max(...valid) - ambient) / 100 : undefined,
            target: finite(target) ? (target - ambient) / 100 : undefined };
    }

    sample(key, value, now) {
        const points = this.history[key] || (this.history[key] = []);
        points.push([now, finite(value) ? value : null]);
        while (points.length && points[0][0] < now - HISTORY_WINDOW_MS) points.shift();
    }

    trace(key, now) {
        const points = (this.history[key] || []).filter(([at]) => now - at <= HISTORY_WINDOW_MS);
        if (!points.length) return [];
        const latest = points[points.length - 1][0];
        const slots = Math.round((latest - points[0][0]) / HISTORY_SAMPLE_MS) + 1;
        const values = Array(slots).fill(null);
        for (const [at, value] of points) {
            values[slots - 1 - Math.round((latest - at) / HISTORY_SAMPLE_MS)] = value;
        }
        return values;
    }

    air(now, values, raw, includeTarget) {
        const diag = this.diagnostics;
        const intake = this.intake(now);
        const ambient = finite(raw.outside) && raw.outside < 255 ? raw.outside * 0.5 - 40 : diag.obdValue(0x46, now);
        const pressure = includeTarget ? this.fuelBoost(now) : { actual: this.engineBoost(values, now) };
        const boost = finite(pressure.actual) ? pressure.actual : values.boostBar;
        return { intake, heat: intake - ambient, boost, target: pressure.target };
    }

    fuel(now, air) {
        const diag = this.diagnostics;
        const group = decodeFuel(this.dmeReply(now));
        const low = diag.reply(obd(0x0a), now, 15000);
        const lp = low && low[2] !== undefined ? low[2] * 0.03 : u16(this.uds(0x58f3, now), 3) * 0.001;
        const hp = finite(group.rail) ? fromDisplay(group.rail, 'bar', true) : diag.obdValue(0x23, now);
        return Object.assign({}, air, { lp, hp, timing: diag.obdValue(0x0e, now) });
    }

    fuelFlow(raw, now) {
        const hasInjection = finite(raw.injection) && raw.injection >= 0 && raw.injection < 65535;
        // The counter arrives slower than the page repaints. Time each new count when it
        // shows up, so that repeats do not look like a change in flow.
        if (hasInjection && !(this.flow.last && this.flow.last.raw === raw.injection)) this.flow.feed(raw.injection, now);
        if (this.flowAt && now - this.flowAt < 1000) return this.lph;
        this.flowAt = now;
        const volume = u16(this.uds(0x5656, now, 7000), 3) * 0.00119209 * 3.6;
        const obdFlow = this.diagnostics.obdValue(0x5e, now);
        const mass = u16(this.uds(0x4521, now, 7000), 3) * 0.1 / 0.745;
        const reference = [volume, obdFlow, mass].find((value) => finite(value) && value >= 0 && value < 200);
        if (this.flow.learn(reference, now)) {
            this.settingsStore.edit(['fuelScale'], this.flow.k);
            this.saveSettings();
        }
        const learned = hasInjection ? this.flow.lph(now) : undefined;
        this.lph = finite(learned) ? learned : reference;
        return this.lph;
    }

    motion(raw, now) {
        const rpm = finite(raw.rpm) && raw.rpm < 65535 ? raw.rpm / 4 : this.diagnostics.obdValue(0x0c, now);
        const speed = finite(raw.speed) && raw.speed < 65535 ? raw.speed / 64 : this.diagnostics.obdValue(0x0d, now);
        return { rpm, speed };
    }

    enginePage(values, raw, now, motion = this.motion(raw, now), air = this.air(now, values, raw)) {
        const { rpm, speed } = motion;
        const engine = Object.assign({}, values);
        const sae = values.sae;
        if (finite(rpm) && values.rpm === '--') engine.rpm = n(rpm, 'rpm');
        const torque = values.torque !== '--' ? raw.torque / 2 - 1023.5 :
            this.diagnostics.obdValue(0x62, now) * this.diagnostics.obdValue(0x63, now) / 100;
        if (values.torque === '--' && finite(torque)) engine.torque = reading(torque, 'Nm', sae);
        if (values.power === '--' && finite(torque) && finite(rpm)) engine.power = n(rpm * torque / 9549.3 * 1.341, 'hp');
        if (finite(speed) && values.speed === '--') engine.speed = reading(speed, 'km/h', sae);
        engine.boostBar = air.boost;
        if (finite(air.boost)) engine.boost = formatBoost(air.boost, sae, 1);
        const oil = values.oil === '--' ? this.diagnostics.obdValue(0x5c, now) : raw.oil - 48;
        engine.widget = widgetActive(this) && this.widgetData(now, air);
        if (values.oil === '--') engine.oil = temperature(oil, sae).replace('—', '--');
        if (values.coolant === '--') engine.coolant = temperature(this.diagnostics.obdValue(0x05, now), sae).replace('—', '--');
        engine.intake = temperature(air.intake, sae).replace('—', '--');
        engine.heat = temperatureDifference(air.heat, sae).replace('—', '--');
        const gear = this.engineGear(liveGear(raw, speed), speed, now) || '';
        engine.gear = gear.replace(/^([DM])(\d+)$/, '$2$1');
        if (this.lastSae !== sae) { this.peaks = {}; this.lastSae = sae; }
        if (this.page === 'engine') PEAKS.forEach((key) => {
            const value = key === 'boost' ? toDisplay(air.boost, 'bar', sae) : parseFloat(engine[key]);
            if (finite(value) && (!finite(this.peaks[key]) || value > this.peaks[key])) this.peaks[key] = value;
        });
        engine.peaks = this.peaks;
        engine.scales = this.display.scales;
        engine.thresholds = this.display.thresholds;
        return engine;
    }

    shiftArtwork(state, useMeasuredRpm) {
        if (this.simulate) return this.shiftEncouragement.simulation(state);
        if (!useMeasuredRpm) return null;
        // The ordinary gauge may hold an older OBD value. Use only a current-visit
        // PID 0C response when the foreground crankshaft reading is unavailable.
        const rpm = state.rpm == null && finite(state.since) ?
            this.diagnostics.obdValue(0x0c, state.at, 2000, state.since) : state.rpm;
        if (!finite(rpm) || rpm > 65534 / 4) return null;
        const frame = frameAtRpm(rpm, this.display.shiftStartRpm, this.display.shiftOptimalRpm);
        return frame === null ? null : { frame, rpm };
    }

    update(values, raw, now, shiftState) {
        if (this.settingsStore.resolved && this.settingsStore.pending && !this.dialEdit &&
            Math.abs(now - this.savedAt) >= SAVE_RETRY_MS) this.saveSettings();
        const motion = this.page === 'engine' ? this.motion(raw, now) : undefined;
        const useMeasuredRpm = motion && shiftState && !this.simulate && this.display.shiftOnHeadUnit;
        const rpmRequest = useMeasuredRpm && shiftState.rpm == null && shiftState.at - shiftState.since >= 500 &&
            this.boostStarted() ? SHIFT_RPM_REQUEST : null;
        const gearRequest = motion ? this.engineGearRequest(liveGear(raw, motion.speed), now) : undefined;
        let boostRequest;
        if (motion) {
            if (values.boostBar > 0) this.liveBoostSeen = true;
            if ((!this.liveBoostSeen || !finite(values.boostBar)) && this.needsObdBoost(now)) {
                const sample = this.enginePressure(now, 15000);
                if (sample) boostRequest = sample.request;
            }
        }
        // Startup map detection has its own foreground and retry checks. A
        // missing gauge PID or a backoff on another tab must not gate this read.
        if (this.diagnostics.enabled && this.page === 'engine' && this.display.mhdStrip) this.mhd.checkMap();
        const liveWidget = widgetActive(this);
        if (this.diagnostics.enabled && !this.mhd.pending && !this.mhd.checking) {
            const requests = this.requests(now, values, raw);
            const preferred = [gearRequest, boostRequest].concat(this.pageBoost(now));
            // Page reads can outnumber the queue's capacity. Give the fast widget
            // signals their own turns on every page.
            if (liveWidget) {
                const { requests: [first], groups } = READS[this.clusterTarget];
                preferred.push(...this.sharedReads(READS[this.clusterTarget], now).filter((r) =>
                    r.group || r.id === first.id || r.id === BOOST_SPARE_ID || groups.some((ids) => ids.includes(r.id))));
            }
            // Engine and Fuel show boost, so they read at the pace of a widget.
            this.diagnostics.tick(requests, now, preferred, rpmRequest, liveWidget || (!!PAGE_READS[this.page] && !this.simulate));
        }
        const sae = values.sae;
        this.display.sae = sae;
        const frame = { page: this.page, pages: PAGES, language: this.display.language };
        if (this.page === 'engine') {
            frame.engine = this.enginePage(values, raw, now, motion);
            if (this.diagnostics.enabled && this.display.mhdStrip) {
                frame.engine.mhd = this.mhd.view();
            }
            if (this.simulate && shiftState) frame.engine.simulating = true;
            const sweep = this.shiftArtwork(shiftState, useMeasuredRpm);
            // Only the stationary preview index crosses IPC. Never substitute an RPM.
            const destination = this.display.shiftDestination;
            if (this.simulate) {
                frame.engine.widget = destination === 'head-unit' ? false : { preview: sweep ? sweep.frame : null };
            }
            // Decode the pictures before the first pull needs them.
            frame.engine.shiftImages = !!shiftState && destination !== 'dash' && !!(this.simulate || useMeasuredRpm);
            if (sweep && destination !== 'dash') frame.engine.shiftEncouragement = sweep;
            else if (!sweep && frame.engine.simulating) {
                frame.engine.simulationStatus = shiftState.stationary === false ?
                    'Simulation paused while moving' : 'Waiting for vehicle speed';
            }
        }
        if (this.page === 'fuel') frame.content = this.fuelPage(values, raw, now);
        if (this.page === 'transmission') frame.content = this.transmissionPage(sae, now);
        if (this.page === 'details') frame.content = this.detailsPage(now, raw, sae);
        if (this.page === 'faults') {
            if (this.diagnostics.enabled && this.faultScanOnEntry && this.faults.canStart(now, false)) {
                this.faultScanOnEntry = false;
                this.faults.start();
            }
            frame.content = this.faults.update(now);
        }
        if (this.page === 'settings') {
            const edit = this.dialEdit;
            frame.content = this.overlays.open ? { overlays: Object.assign(this.overlays.view(), { widgets: this.display.widgetChoices }) } :
                { settings: (edit ? edit.display : this.display).view() };
            if (frame.content.settings) {
                frame.content.settings.simulate = this.simulate;
                if (this.simulate) frame.content.settings.shiftDestination = this.display.shiftDestination;
            }
            if (edit) frame.editing = 'edit:' + edit.field;
        }
        frame.widget = frame.engine ? frame.engine.widget : liveWidget && this.widgetData(now, this.air(now, values, raw));
        return frame;
    }

    fuelPage(values, raw, now) {
        const sae = values.sae;
        const fuel = this.fuel(now, this.air(now, values, raw, true));
        if (now - this.historyAt >= HISTORY_SAMPLE_MS) {
            this.historyAt = now;
            Object.keys(fuel).forEach((key) => this.sample(key, fuel[key], now));
        }
        const lph = this.fuelFlow(raw, now);
        const readings = [
            ['Intake air', temperature(fuel.intake, sae), 'intake'], ['Intake above outside', temperatureDifference(fuel.heat, sae), 'heat'],
            ['Fuel rail pressure', pressure(fuel.hp, sae, 0), 'hp'], ['Low-pressure fuel', pressure(fuel.lp, sae, 1), 'lp'],
            ['Ignition advance', n(fuel.timing, '°', 1), 'timing'],
            ['Boost', finite(fuel.boost) ? formatBoost(fuel.boost, sae, 1) : '—', 'boost', 'target'],
        ];
        return { subtitle: '5-minute history', readout: { label: 'Fuel flow', metric: 'flow',
            value: reading(lph, 'L/h', sae, 1) }, cards: readings.map(([title, value, key, other]) => ({ title, value, metric: key,
            trace: this.trace(key, now), trace2: other ? this.trace(other, now) : undefined,
            target: other && finite(fuel.target) ? formatBoost(fuel.target, sae, 1) : undefined })) };
    }

    transmissionPage(sae, now) {
        const variant = this.gearbox(now);
        if (!EGS_VARIANTS[variant]) return { subtitle: 'Gearbox diagnostics', cards: [{ title: 'Transmission',
            rows: [['Variant', variant || '—'], ['Status', variant ? 'Unsupported gearbox variant' : this.diagnostics.status]] }] };
        const value = (id, keep) => {
            const req = uds(parseInt(id, 16), 0, EGS);
            const record = decodeEgs(id, this.diagnostics.reply(req, now, keep ? 600000 : 10000),
                id === '4441' && variant === '0F21E0' ? { raw: true } : undefined);
            return record.ok ? record.values : [];
        };
        const gear = readGear(this.diagnostics.reply(EGS_GEAR, now, 10000));
        const speeds = value('DA2A');
        const engine = value('DA34')[0];
        const times = value('4441', true);
        const total = times.reduce((sum, v) => sum + v, 0);
        const ranges = [['Below 40', 0, 4], ['40 to 70', 4, 6], ['70 to 100', 6, 10], ['100 to 120', 10, 14], ['Above 120', 14, 23]];
        const limit = (label) => sae ? label.replace(/\d+/g, (v) => Math.round(Number(v) * 1.8 + 32)) + ' °F' : label + ' °C';
        const percent = (first, last) => times.slice(first, last).reduce((sum, v) => sum + v, 0) / total * 100;
        const adaptations = ['413A', '4140', '4131', '4130'].map((id) => value(id, true));
        return { subtitle: EGS_VARIANTS[variant] + '   ' + variant, cards: [
            { title: 'Live gearbox', rows: [['Gear', text(EGS_GEARS[gear[0]])], ['Selector', text(EGS_POSITIONS[gear[1]])],
                ['Oil temperature', temperature(value('6000')[0], sae)], ['Input speed', n(speeds[0], 'rpm')], ['Output speed', n(speeds[1], 'rpm')],
                ['Converter slip', variant === '0F21E0' ? 'No converter' : n(engine - speeds[0], 'rpm')], ['Lock-up', text(TCC[value('DA22')[0]])]] },
            { title: 'Clutch adaptations', rows: [].concat(...[0, 1, 2, 3, 4].map((i) => [
                ['Clutch ' + 'ABCDE'[i], pressure(adaptations[0][i] / 1000, sae, 2) + '   ' + n(adaptations[1][i], 'ms')],
                ['Evaluations (P / T)', text(adaptations[2][i]) + ' / ' + text(adaptations[3][i])],
            ])) },
            { title: 'Oil temperature history', rows: ranges.map(([label, first, last]) => [limit(label), n(percent(first, last), '%')])
                .concat([['Operating hours', n(value('6081', true)[0] / 60, 'h')]]) },
        ] };
    }

    detailsPage(now, raw, sae) {
        const cards = DETAIL_PAGES[this.offset].cards.map(({ title, metric, items }) => {
            if (!items) return { title, metric, rows: this.dataLinkRows(raw) };
            const rows = items.map((item) => {
                const value = detailValue(item, this.diagnostics, now);
                return [item.name, finite(value) ? reading(value, item.u, sae, item.d, !!item.minus) : text(value)];
            });
            return { title, metric, rows };
        });
        return { subtitle: 'Engine data   ' + (this.offset + 1) + ' / ' + DETAIL_PAGES.length,
            controls: [{ id: 'previous', label: 'Previous', disabled: this.offset === 0 },
                { id: 'next', label: 'Next', disabled: this.offset === DETAIL_PAGES.length - 1 }], cards };
    }

    dataLinkRows(raw) {
        const stats = this.diagnostics.link && this.diagnostics.link.stats;
        return [['Diagnostic service', this.diagnostics.status],
            ['Vehicle speed (SOME/IP)', finite(raw.speed) ? 'Receiving' : 'Waiting'],
            ['Engine speed (SOME/IP)', finite(raw.rpm) ? 'Receiving' : 'Waiting'],
            ['Vbatt (LevelMonitor)', finite(raw.voltage) ? 'Receiving' : 'Waiting'],
            ['Requests sent', text(stats && stats.sent)], ['Replies', text(stats && stats.replies)],
            ['Timeouts', text(stats && stats.missed)], ['Average reply time', n(stats && stats.timed ? stats.ms / stats.timed : undefined, 'ms')]];
    }

}

module.exports = { Features };
