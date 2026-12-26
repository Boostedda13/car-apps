'use strict';

const { fork } = require('child_process');
const path = require('path');
const { createWidget } = require('./widget-layer');
const { readWidgetSettings } = require('./widget-settings');
const { frameAtRpm, FRAME_FILES } = require('../../package/data/shift-encouragement');
const { createShiftArtwork } = require('../../package/renderer/shift-artwork');

function spawnWorker() {
    const env = Object.assign({}, process.env, { VSOMEIP_APPLICATION_NAME: 'pp-data-widget-' + process.pid });
    return fork(path.join(__dirname, 'widget-worker.js'), [], { env });
}

function spawnDiagnostics() {
    const env = Object.assign({}, process.env, { VSOMEIP_APPLICATION_NAME: 'pp-data-diagnostics-' + process.pid });
    const child = fork('/var/opt/pp-data-diagnostics/current/tools/pp-data-overlays/diagnostic-reader.js', [], { env });
    require('./settings-recovery').installedTasu().then(config => {
        if (child.connected) child.send({ installedTasu: config }, () => {});
    });
    return child;
}

// Children may load the firmware interface generator before their first message.
// Their own 15 second startup limit expires first and reports the reason.
const STARTUP_MS = 20000;
const MAX_RETRY_MS = 30000;
const STEADY_MS = 60000;
const PAUSE_MS = 1000;

// Each start loads the BMW database. Wait longer while a child keeps failing.
function createBackoff(shortest, clock) {
    let delay = shortest, startedAt = 0, until = 0;
    return {
        started() { startedAt = clock(); },
        failed() {
            const now = clock();
            if (now - startedAt >= STEADY_MS) delay = shortest;
            until = now + delay;
            delay = Math.min(delay * 2, MAX_RETRY_MS);
        },
        ready(now) { return now >= until || until - now > MAX_RETRY_MS; },
        clear() { until = 0; delay = shortest; },
    };
}

// Only one child, including during shutdown. A busy IPC channel drops ticks
// rather than queuing expired permissions or delaying foreground takeover.
function diagnosticClient(spawn, clock) {
    const retry = createBackoff(5000, clock);
    let active, latest, lastExit, sampledAt = 0;
    function stop() {
        latest = null;
        const s = active;
        if (!s || s.closing) return;
        s.closing = true;
        s.deadline = setTimeout(() => { if (s.child.exitCode == null) s.child.kill('SIGKILL'); }, 1200);
        if (s.child.connected) s.child.disconnect();
        else s.child.kill();
    }
    function sample(fuel, until, passive) {
        const now = clock();
        // Standby freezes the owner and the reader together. Its silence then proves nothing.
        if (active && now - sampledAt > PAUSE_MS) active.heard = now;
        sampledAt = now;
        if (until <= now) { stop(); return; }
        if (!active && retry.ready(now)) {
            let child;
            retry.started();
            try { child = spawn(); }
            catch (error) { retry.failed(); console.warn('PP DATA Diagnostics:', error.message); return; }
            const s = active = { child, heard: now, fuel, limit: STARTUP_MS };
            child.on('error', () => { if (active === s) stop(); });
            // Node omits 'close' after the owner calls disconnect(). Without 'exit'
            // a stopped reader would hold this slot and block its replacement.
            const ended = (code, signal) => {
                clearTimeout(s.deadline);
                if (active !== s) return;
                latest = active = null;
                if (s.closing) return;
                retry.failed();
                const exit = (s.limit === STARTUP_MS ? 'before' : 'after') + ' its first message (' + (signal || code) + ')';
                if (exit !== lastExit) console.warn('PP DATA Diagnostics exited ' + exit);
                lastExit = exit;
            };
            child.on('exit', ended);
            child.on('close', ended);
            child.on('message', d => {
                const at = clock();
                if (active !== s || s.closing || !d || d.fuel !== s.fuel ||
                    !Number.isFinite(d.at) || d.at > at || at - d.at >= 500) return;
                s.heard = at;
                s.limit = 6000;
                latest = d;
            });
        }
        const s = active;
        if (!s || s.closing) return;
        if (s.fuel !== fuel) { stop(); return; }
        if (now < s.heard || now - s.heard > s.limit) {
            console.warn('PP DATA Diagnostics stopped answering');
            retry.failed();
            stop();
            return;
        }
        if (!s.writing && s.child.connected) {
            s.writing = true;
            const { rpm, rpmAt, outside } = passive;
            s.child.send({fuel, until, rpm, rpmAt, outside}, error => {
                s.writing = false;
                if (error && active === s) stop();
            });
        }
        if (latest && now >= latest.at && now - latest.at < 500) return latest;
    }
    return { stop, sample, clearRetry: retry.clear, starting: () => !!active && !active.closing && active.limit === STARTUP_MS };
}

// Single selected-widget cache. Never feed display carryover into RPM,
// permissions, diagnostics or shift control. Missing samples cannot renew it.
function createContinuity() {
    const seen = new Map();
    function value(key, incoming, at, now, limit) {
        if (Number.isFinite(incoming) && Number.isFinite(at) && at <= now && now - at < limit) {
            seen.set(key, { at, incoming });
            return incoming;
        }
        const last = seen.get(key);
        if (last && now >= last.at && now - last.at < limit) return last.incoming;
        seen.delete(key);
        return null;
    }
    return {
        clear() { seen.clear(); },
        merge(data, at, now, boostAt = at) {
            const keys = data.fuel ? ['rail','railTarget','lambda','lambdaTarget','lowPsi','ethanol'] :
                ['preBoost','retard','heat','ethanol'];
            if (!data.fuel && Number.isFinite(data.boost) && !Number.isFinite(data.preBoost)) seen.delete('preBoost');
            for (const k of keys) data[k] = value(k, data[k], at, now, k === 'preBoost' ? 900 : 1600);
            if (!data.fuel) {
                data.boost = value('boost', data.boost, boostAt, now, 900);
                const angles = data.angles || [];
                data.angles = Array.from({length:6}, (_, i) => value(i, angles[i], at, now, 1600));
            }
            return data;
        },
    };
}

function startWidget({ enabled, spawn = spawnWorker, spawnReader = spawnDiagnostics, open, read = readWidgetSettings, clock = Date.now } = {}) {
    const reader = diagnosticClient(spawnReader, clock);
    const continuity = createContinuity();
    const retry = createBackoff(10000, clock);
    let fuel = false;
    let current, sample, engine, preview, foreground, timer, artwork, selected = false, closed = false;
    let lastApp = 0, settings = {}, settingsDue = 0, reading = false, visit = 0;
    let missingSince, hasDisplay = false;
    function refreshPreferences() {
        visit++;
        settingsDue = 0;
    }
    const layer = createWidget(open, undefined, undefined, visibility);
    function retire() {
        sample = null;
        if (!current || current.retiring) return;
        const session = current;
        session.retiring = true;
        session.kill = setTimeout(() => { if (session.child.exitCode == null) session.child.kill('SIGKILL'); }, 1500);
        if (session.child.connected) session.child.disconnect();
        else session.child.kill();
    }
    // Forking takes time. Stamp the worker with the caller's time, or the same
    // refresh sees a future heartbeat and retires it at once.
    function start(now) {
        let child;
        retry.started();
        try { child = spawn(); } catch (e) { retry.failed(); return; }
        const session = current = { child, heard: now, limit: STARTUP_MS, next: 0 };
        child.on('message', data => {
            if (session !== current || session.retiring || !selected || !data) return;
            session.heard = clock();
            session.limit = 12000;
            if (Number.isFinite(data.at) && data.at <= session.heard && data.at > session.heard - 1000) sample = data;
        });
        child.on('error', () => { if (current === session && !session.retiring) retire(); });
        const ended = () => {
            clearTimeout(session.kill);
            if (session !== current) return;
            current = sample = null;
            if (!session.retiring) retry.failed();
        };
        child.on('exit', ended);
        child.on('close', ended); // Covers a failed spawn.
    }
    function visibility(active, target) {
        if (fuel !== (target === 'ppfuel')) {
            fuel = target === 'ppfuel';
            reader.stop();
            sample = engine = null;
            continuity.clear();
            if (current) current.next = 0;
        }
        if (closed || selected === active) return;
        missingSince = undefined;
        selected = active;
        refreshPreferences();
        if (active) {
            settingsDue = 0;
            retry.clear();
            reader.clearRetry();
            timer = setInterval(tick, 125);
            tick();
        } else {
            preview = null;
            continuity.clear();
            reader.stop();
            clearInterval(timer);
            retire();
            if (artwork) artwork.close();
            artwork = null;
        }
    }
    function tick() {
        try { refresh(); }
        catch (e) {
            console.warn('PP DATA widget:', e.message);
            visibility(false);
            layer.close();
        }
    }
    function refresh() {
        if (!selected) return;
        const now = clock();
        if (!hasDisplay && !reading && (now >= settingsDue || settingsDue - now > 5000)) {
            const generation = visit;
            reading = true;
            settingsDue = now + 5000;
            Promise.resolve().then(() => read()).then(value => {
                if (visit !== generation) return;
                settings = value || {};
            }).catch(() => { if (visit === generation) settings = {}; }).then(() => { reading = false; });
        }
        if (!current && retry.ready(now)) start(now);
        if (current && !current.retiring && (now < current.heard || now - current.heard > current.limit)) {
            retry.failed();
            retire();
        }
        // A suspended app may leave its socket open. Stop honoring a silent publisher.
        if (foreground && (now < lastApp || now - lastApp >= 5000)) {
            foreground = engine = preview = null;
        }
        // PP Widgets owns the persisted opt-in. The app profile supplies display
        // preferences only and must never grant or veto the reader lease.
        const background = enabled !== false && !foreground;
        const passiveData = sample && sample.fuel === fuel && now >= sample.at && now - sample.at < 1000 ? sample : {};
        const until = background ? now + 1000 : 0;
        const diagnostic = reader.sample(fuel, until, passiveData);
        const live = diagnostic ? Object.assign({}, passiveData, diagnostic) : passiveData;
        const app = engine && now >= engine.at && now - engine.at < 1200 ? engine.data : null;
        const shift = settings.shiftPointEncouragement && ['both','dash'].includes(settings.shiftDestination);
        if (current && !current.retiring && current.child.connected && !current.writing &&
            (now >= current.next || current.next - now > 500)) {
            const session = current;
            session.next = now + 500;
            session.writing = true;
            session.child.send({ fuel, shift: !!shift }, () => { session.writing = false; });
        }
        const sim = preview && now >= preview.at && now - preview.at < 500;
        const frame = sim ? preview.frame : shift &&
            now >= live.rpmAt && now - live.rpmAt < 500 ? frameAtRpm(live.rpm, settings.shiftStartRpm, settings.shiftOptimalRpm) : null;
        let picture;
        if (shift || sim) {
            if (!artwork) artwork = createShiftArtwork();
            if (frame !== null) picture = artwork.picture(frame);
            // Warm one image at a time, prioritizing the current RPM.
            const index = frame !== null && picture === undefined ? frame :
                FRAME_FILES.findIndex((_, i) => artwork.picture(i) === undefined);
            if (index >= 0) artwork.load(index);
        }
        if (!shift && !sim && artwork) { artwork.close(); artwork = null; }
        const data = Object.assign({ fuel, language: settings.language },
            app || readings(live));
        // Other app pages do not request the FES signal. Use the companion's
        // fresh passive reading until the selected pressure DIDs arrive.
        const passive = !fuel && !Number.isFinite(data.boost);
        if (passive) data.boost = live.boost;
        const stopped = Number.isFinite(live.rpm) && live.rpm <= 500;
        if (stopped || (foreground && !engine)) continuity.clear();
        else continuity.merge(data, app ? engine.at : live.at, now, passive ? live.at : app ? engine.at : live.at);
        const measured = fuel ? [data.rail, data.lambda, data.lowPsi] :
            [data.preBoost, data.retard].concat(data.angles || []);
        if (foreground || measured.some(Number.isFinite) || picture) missingSince = undefined;
        else if (missingSince === undefined || now < missingSince) missingSince = now;
        else if (now - missingSince >= 4000) {
            data.status = !diagnostic ? reader.starting() ? 'Reader starting' : 'Reader offline' :
                diagnostic.issue || (stopped || !live.rpm ? 'Waiting for RPM' : 'Waiting for DME');
        }
        layer.update(data, picture);
    }
    function readings(d) {
        return { boost: d.boost, preBoost: d.preBoost, heat: d.heat, ethanol: d.ethanol, retard: d.retard,
            angles: Array.isArray(d.angles) ? d.angles.slice(0, 6) : null,
            lowPsi: d.lowPsi, rail: d.rail, railTarget: d.railTarget, lambda: d.lambda, lambdaTarget: d.lambdaTarget };
    }
    return {
        setDisplay(value) {
            if (closed) return;
            hasDisplay = true;
            visit++;
            settings = value;
        },
        setEnabled(value) {
            if (typeof value !== 'boolean' || value === enabled || closed) return;
            enabled = value;
            refreshPreferences();
            continuity.clear();
            if (!value) {
                reader.stop();
                layer.close();
                engine = preview = null;
            } else layer.offer();
        },
        target() { return selected ? (fuel ? 'ppfuel' : 'ppdata') : null; },
        offer() { if (!closed && enabled !== false) layer.offer(); },
        receive(client, message) {
            const d = message.data;
            reader.stop();
            foreground = client;
            lastApp = clock();
            preview = null;
            engine = null;
            if (!selected || !d || !Number.isFinite(message.at)) return;
            if (Object.prototype.hasOwnProperty.call(d, 'preview')) {
                const index = d.preview;
                if (selected && Number.isFinite(message.at) && message.at <= clock() && clock() - message.at < 500) {
                    preview = { at: message.at, frame: Number.isInteger(index) && index >= 0 &&
                        index < FRAME_FILES.length ? index : null };
                }
                return;
            }
            if (fuel !== !!d.fuel) return;
            engine = { at: message.at, data: Object.assign(readings(d), {
                language: d.language === 'es' ? 'es' : 'en' }) };
        },
        leave(client) {
            if (foreground !== client) return;
            foreground = engine = preview = null;
            refreshPreferences();
        },
        close() {
            visibility(false);
            closed = true;
            layer.close();
            foreground = engine = preview = null;
        },
    };
}

module.exports = { startWidget, createContinuity, diagnosticClient };
