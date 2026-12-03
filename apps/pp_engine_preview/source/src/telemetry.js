'use strict';

const { sources } = require('./engine-config.js');
const { displayUnit, toDisplay, fromDisplay, formatBoost } = require('./units.js');

const REFRESH_MS = 500;
const ENGINE_REFRESH_MS = 100;
const STALE_MS = 5000;
const ENGINE_BOOST_SAMPLE_MAX_AGE_MS = 1000;
const RETRY_MS = 15000;
const FAULT_SAMPLE_MAX_AGE_MS = 2000;
const PARK_SELECTOR_MAX_AGE_MS = 5000;

function numberIn(value, lower, upper) {
    return Number.isFinite(value) && value >= lower && value <= upper;
}

function currentFaultValue(sample, now) {
    return sample && now >= sample.at && now - sample.at <= FAULT_SAMPLE_MAX_AGE_MS && numberIn(sample.value, 0, 65534)
        ? sample.value : undefined;
}

function selectorPark(value) {
    if (!value || typeof value !== 'object') return false;
    const stage = value.statusActualStageDrive;
    const gear = value.statusActualGearDrive;
    // The wire gear value 2 means Neutral or Park. Only the selector disambiguates it.
    const ambiguousGear = gear === 'N_OR_P' || gear === 2 || gear === '2';
    if (stage === 1 || stage === 'P') return gear == null || gear === 'P' || ambiguousGear;
    if (stage != null) return false;
    if (gear === 'P') return true;
    return ambiguousGear ? null : false;
}

function pressureUnit(raw) {
    if (raw === 'BAR' || raw === 'KPA' || raw === 'PSI') return raw;
    if (raw === 1 || raw === 2 || raw === 3) return ['BAR', 'KPA', 'PSI'][raw - 1];
    return undefined;
}

function voltage(raw) {
    if (!numberIn(raw, 6, 18000)) return undefined;
    const scaled = raw >= 5000 ? raw / 1000 : raw >= 500 ? raw / 100 : raw >= 50 ? raw / 10 : raw;
    return numberIn(scaled, 6, 18) ? scaled : undefined;
}

// Vehicle signal fields and scales follow the MIT-licensed iDrive App Kit.
function readings(raw, page = 'engine', saeOverride) {
    const unit = pressureUnit(raw.pressureUnit);
    const sae = saeOverride === undefined ? unit === 'PSI' : saeOverride;
    if (page !== 'engine' && page !== 'fuel') return { sae };
    const format = (value, digits, suffix) => value === undefined ? '--' : value.toFixed(digits) + ' ' + suffix;
    const boostBar = (unit || raw.boost === 0) && numberIn(raw.boost, 0, 254)
        ? fromDisplay(raw.boost * (unit === 'PSI' ? 0.1 : 0.01), 'bar', unit === 'PSI') : undefined;
    const inUnits = (value, unit, digits) =>
        format(value === undefined ? value : toDisplay(value, unit, sae), digits, displayUnit(unit, sae));
    const boost = boostBar === undefined ? '--' : formatBoost(boostBar, sae);
    if (page === 'fuel') return { sae, boost, boostBar };
    const rpm = numberIn(raw.rpm, 0, 65534) ? raw.rpm / 4 : undefined;
    const torque = numberIn(raw.torque, 0, 4095) ? raw.torque / 2 - 1023.5 : undefined;
    const temperature = (value) => inUnits(numberIn(value, 0, 254) ? value - 48 : undefined, '°C', 0);
    return {
        rpm: format(rpm, 0, 'rpm'),
        boost,
        boostBar,
        power: format(rpm === undefined || torque === undefined ? undefined : rpm * torque / 9549.3 * 1.341, 0, 'hp'),
        torque: inUnits(torque, 'Nm', 0),
        speed: inUnits(numberIn(raw.speed, 0, 65534) ? raw.speed / 64 : undefined, 'km/h', 0),
        oil: temperature(raw.oil),
        coolant: temperature(raw.coolant),
        voltage: format(voltage(raw.voltage), 1, 'V'),
        sae,
    };
}

class Telemetry {
    constructor(connect, onReadings) {
        this.connect = connect;
        this.onReadings = onReadings;
        this.links = sources.map((source) => ({
            source, attributes: Object.keys(source.attributes), proxy: null, pending: false, due: {}, retryAt: 0,
            events: {}, subscriptions: new Set(),
        }));
        this.session = null;
        this.pressureUnit = undefined;
    }

    show(page = 'engine') {
        const rate = page === 'engine' ? ENGINE_REFRESH_MS : REFRESH_MS;
        let session = this.session;
        if (!session) {
            session = { raw: {}, timer: null, page: null, rate: 0 };
            this.session = session;
            this.links.forEach((link) => { link.due = {}; link.retryAt = 0; });
        }
        if (session.page === page) return;
        session.shiftPreview = null;
        if (page === 'faults') {
            delete session.raw.rpm;
            delete session.raw.speed;
        }
        session.page = page;
        if (session.rate !== rate) {
            clearInterval(session.timer);
            session.rate = rate;
            session.timer = setInterval(() => this.refresh(session), rate);
        }
        this.refresh(session);
    }

    hide() {
        if (!this.session) return;
        clearInterval(this.session.timer);
        this.session = null;
    }

    freshEngineRpm(now) {
        const session = this.session;
        const sample = session && session.page === 'engine' && session.raw.rpm;
        if (sample && now >= sample.at && now - sample.at < STALE_MS && numberIn(sample.value, 0, 65534)) {
            return sample.value / 4;
        }
    }

    shiftPreviewState(enabled, now) {
        const session = this.session;
        if (!session) return null;
        if (!enabled || session.page !== 'engine') {
            session.shiftPreview = null;
            return null;
        }
        const visit = session.shiftPreview || (session.shiftPreview = { since: now });
        const selector = visit.selector;
        const park = selector && now >= selector.at && now - selector.at <= PARK_SELECTOR_MAX_AGE_MS
            ? selector.park : null;
        const speed = currentFaultValue(visit.speed, now);
        const stationary = Number.isInteger(speed) ? speed === 0 : null;
        const stopped = stationary === true && currentFaultValue(visit.rpm, now) === 0;
        return { since: visit.since, at: now, park, stationary, stopped };
    }

    faultBlockReason(now = Date.now()) {
        const session = this.session;
        if (!session || session.page !== 'faults') return { text: 'Open the Fault Codes tab', tone: 'warning' };
        const speed = currentFaultValue(session.raw.speed, now);
        const rpm = currentFaultValue(session.raw.rpm, now);
        if (speed === undefined || rpm === undefined) return { text: 'Waiting for live speed and RPM before clearing', tone: 'warning' };
        if (speed / 64 >= 1) return { text: 'Stop the vehicle to clear faults', tone: 'error' };
        if (rpm / 4 >= 50) return { text: 'Switch the engine off to clear faults', tone: 'error' };
        return null;
    }

    refresh(session) {
        const now = Date.now();
        const raw = {};
        for (const key of Object.keys(session.raw)) {
            const sample = session.raw[key];
            const maxAge = key === 'boost' && session.page === 'engine' ? ENGINE_BOOST_SAMPLE_MAX_AGE_MS : STALE_MS;
            if (now - sample.at < maxAge) raw[key] = sample.value;
        }
        for (const link of this.links) {
            if (link.source.pages.includes(session.page)) Object.assign(raw, link.events);
        }
        this.pressureUnit = pressureUnit(raw.pressureUnit) || this.pressureUnit;
        raw.pressureUnit = this.pressureUnit;
        this.onReadings(raw, now);
        if (this.session !== session) return;
        for (const link of this.links) {
            const { source } = link;
            if (link.pending || now < link.retryAt || !source.pages.includes(session.page)) continue;
            const attributes = link.attributes.filter((name) => {
                const pages = source.fieldPages && source.fieldPages[name];
                return !link.subscriptions.has(name) && now >= (link.due[name] || 0) && (!pages || pages.includes(session.page));
            });
            if (attributes.length) this.poll(link, session, attributes, now);
        }
    }

    async poll(link, session, attributes, now) {
        link.pending = true;
        const source = link.source;
        const page = session.page;
        for (const name of attributes) {
            const fast = session.rate === ENGINE_REFRESH_MS && source.fast && source.fast.includes(name);
            link.due[name] = now + (fast ? ENGINE_REFRESH_MS : source.intervalMs);
        }
        try {
            if (!link.proxy) {
                link.proxy = await this.connect(source.interface, source.instance, { timeoutMs: 5000 });
            }
            if (source.subscribeOnly) {
                await Promise.all(attributes.map(async (name) => {
                    const property = link.proxy[name];
                    if (!property || typeof property.subscribe !== 'function') return;
                    try {
                        await property.subscribe((value) => {
                            // The stock selector is notifier-only. An old dashboard gear label
                            // cannot confirm Park on a new visit to the Engine page.
                            const active = this.session && this.session.shiftPreview;
                            if (active && name === 'statusGearboxDrive') {
                                active.selector = { park: selectorPark(value), at: Date.now() };
                            }
                            if (!value) return;
                            const columns = source.attributes[name];
                            for (const key of Object.keys(columns)) link.events[key] = value[columns[key]];
                        });
                        link.subscriptions.add(name);
                    } catch (error) {
                        // Retry this attribute on its next due time while its page is open.
                    }
                }));
                return;
            }
            if (this.session !== session || session.page !== page) return;
            await Promise.all(attributes.map(async (name) => {
                const property = link.proxy[name];
                if (!property || typeof property.getValue !== 'function') return;
                const shiftPreview = session.shiftPreview;
                // A cold proxy may take seconds to connect. Date the actual vehicle
                // request and accept its reply only in the visit that issued it.
                const requestedAt = shiftPreview ? Date.now() : 0;
                try {
                    const result = await property.getValue();
                    if (this.session !== session || session.page !== page) return;
                    const columns = source.attributes[name];
                    const at = page === 'faults' ? now : Date.now();
                    for (const key of Object.keys(columns)) {
                        session.raw[key] = { value: result && result[columns[key]], at };
                        if (shiftPreview && shiftPreview === session.shiftPreview && (key === 'rpm' || key === 'speed')) {
                            const value = result && typeof result === 'object' ? result[columns[key]] : undefined;
                            shiftPreview[key] = { value, at: requestedAt };
                        }
                    }
                } catch (error) {
                    // A single missing getter does not prevent other attributes from updating.
                    if (page === 'faults' && this.session === session && session.page === page) {
                        for (const key of Object.keys(source.attributes[name])) delete session.raw[key];
                    }
                    if (shiftPreview && shiftPreview === session.shiftPreview) {
                        for (const key of Object.keys(source.attributes[name])) delete shiftPreview[key];
                    }
                }
            }));
        } catch (error) {
            link.proxy = null;
            link.retryAt = Date.now() + RETRY_MS;
        } finally {
            link.pending = false;
        }
    }
}

module.exports = { Telemetry, readings };
