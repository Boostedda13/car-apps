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

function startWidget({ spawn = spawnWorker, open, read = readWidgetSettings, clock = Date.now } = {}) {
    let current, sample, engine, foreground, timer, artwork, selected = false, closed = false;
    let retry = 0, settings = {}, settingsDue = 0, reading = false, visit = 0;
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
    function start() {
        let child;
        try { child = spawn(); } catch (e) { retry = clock() + 10000; return; }
        const session = current = { child, heard: clock() };
        child.on('message', data => {
            if (session !== current || session.retiring || !selected || !data) return;
            session.heard = clock();
            if (Number.isFinite(data.at) && data.at <= session.heard && data.at > session.heard - 1000) sample = data;
        });
        child.on('error', () => { if (current === session && !session.retiring) retire(); });
        child.on('close', () => {
            clearTimeout(session.kill);
            if (session !== current) return;
            current = sample = null;
            if (!session.retiring) retry = clock() + 10000;
        });
    }
    function visibility(active) {
        if (closed || selected === active) return;
        selected = active;
        visit++;
        if (active) {
            settingsDue = retry = 0;
            timer = setInterval(tick, 125);
            tick();
        } else {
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
        if (!reading && (now >= settingsDue || settingsDue - now > 5000)) {
            const generation = visit;
            reading = true;
            settingsDue = now + 5000;
            Promise.resolve().then(read).then(value => {
                if (visit === generation) settings = value;
            }).catch(() => {}).then(() => { reading = false; });
        }
        if (!current && (now >= retry || retry - now > 10000)) start();
        if (current && !current.retiring && (now < current.heard || now - current.heard > 12000)) {
            retry = now + 10000;
            retire();
        }
        const live = sample && now >= sample.at && now - sample.at < 1000 ? sample : {};
        const app = engine && now >= engine.at && now - engine.at < 1200 ? engine.data : null;
        const shift = settings.shiftPointEncouragement && ['both','dash'].includes(settings.shiftDestination);
        if (current && !current.retiring && current.child.connected && !current.writing &&
            (current.active !== !!foreground || now >= current.next || current.next - now > 500)) {
            const session = current;
            session.next = now + 500;
            session.active = !!foreground;
            session.writing = true;
            session.child.send({ shift: !!shift, diagnosticUntil: foreground ? 0 : now + 1000 }, () => { session.writing = false; });
        }
        const frame = shift &&
            now >= live.rpmAt && now - live.rpmAt < 500 ? frameAtRpm(live.rpm, settings.shiftStartRpm, settings.shiftOptimalRpm) : null;
        let picture;
        if (shift) {
            if (!artwork) artwork = createShiftArtwork();
            if (frame !== null) picture = artwork.picture(frame);
            // Warm one image at a time, prioritizing the current RPM.
            const index = frame !== null && picture === undefined ? frame :
                FRAME_FILES.findIndex((_, i) => artwork.picture(i) === undefined);
            if (index >= 0) artwork.load(index);
        }
        if (!shift && artwork) { artwork.close(); artwork = null; }
        const data = app || { background: !Number.isFinite(live.intake), oil: live.oil, boost: live.boost,
            intake: live.intake, heat: live.heat, outside: live.outside, coolant: live.coolant,
            units: settings.units || (live.sae ? 'sae' : 'metric'), language: settings.language, boostMax: settings.boostMax };
        layer.update(data, picture);
    }
    return {
        offer() { if (!closed) layer.offer(); },
        receive(client, message) {
            const d = message.data;
            foreground = client;
            engine = null;
            if (!d || !Number.isFinite(message.at)) return;
            engine = { at: message.at, data: { boost: d.boost, oil: d.oil, heat: d.heat, intake: d.intake,
                boostMax: d.boostMax, language: d.language === 'es' ? 'es' : 'en', units: d.units === 'sae' ? 'sae' : 'metric' } };
        },
        leave(client) { if (foreground === client) foreground = engine = null; },
        close() {
            visibility(false);
            closed = true;
            layer.close();
            foreground = engine = null;
        },
    };
}

module.exports = { startWidget };
