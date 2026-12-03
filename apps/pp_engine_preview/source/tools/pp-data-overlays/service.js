'use strict';

const fs = require('fs');
const net = require('net');
const { promisify } = require('util');
const { validCount, PREVIEW_SIZE, PREVIEW_LIMIT } = require('../../package/data/shortcut-layout');
const record = require('../../package/renderer/kit/record');
const { Canvas } = require('../../package/renderer/kit/canvas');
const { APP_ROOT, APP_ID, SCREENS, ICONS, index, iconFor, target, defaults, describe, registryUid, installedApps, load, save } = require('./config');
const navigation = require('./navigation');
const { APP, startStrip } = require('./strip');
const { scan: scanHeatIcons, makeIcons, dropIcons } = require('./oe-icons');
const { loadIcon, createAppIcons } = require('./app-icons');

const SOCKET = '/run/pp-data-overlays/ctl.sock';
const SETTINGS = '/var/opt/pp-data-overlays/settings.json';
const RENDERER = '/var/opt/mgu-render/current/mgu_render_client.js';
const chmod = promisify(fs.chmod);
const chown = promisify(fs.chown);
const unlink = promisify(fs.unlink);
const CAT_MAX_AGE = 20000;
const APP_START_SETTLE_MS = 1500;

function createPreviewQueue(load, send) {
    let request = null;
    let running = false;
    let closed = false;

    async function drain() {
        if (running) return;
        running = true;
        try {
            while (!closed && request && request.ids.length) {
                const next = request;
                const id = next.ids.shift();
                const image = await Promise.resolve().then(() => load(id)).catch(() => null);
                if (!closed && next === request) send({ preview: { seq: next.seq, id, image } });
            }
        } finally { running = false; }
    }

    return {
        replace(message) {
            if (closed || !Number.isSafeInteger(message.seq) || !Array.isArray(message.ids)) return;
            const ids = message.ids.slice(0, PREVIEW_LIMIT).filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 80);
            request = { seq: message.seq, ids: Array.from(new Set(ids)) };
            drain();
        },
        close() { closed = true; request = null; },
    };
}

function encodePreview(picture) {
    const scale = Math.min(1, PREVIEW_SIZE / Math.max(picture.w, picture.h));
    const w = Math.max(1, Math.round(picture.w * scale));
    const h = Math.max(1, Math.round(picture.h * scale));
    if (scale === 1) return { w, h, rgba: Buffer.from(picture.data).toString('base64') };
    const canvas = new Canvas(w, h);
    canvas.image(picture, 0, 0, w, h, 0);
    return { w, h, rgba: Buffer.from(canvas.d).toString('base64') };
}

function createController(initial, write, scan, hmi, changed, clock = Date.now) {
    let state = initial;
    let ready = false;
    let updating = false;
    let gesturing = false;
    let apps = [];
    let appStamp = -Infinity;
    let appJob = null;
    let notice = '';
    let renderStatus = 'connecting';
    let navigationStatus = 'unknown';
    let climate = {};

    function publish() {
        if (!ready) return;
        const sources = state.slots.slice(0, state.count).map((slot) => {
            if (slot.icon || !slot.target || !slot.target.app) return null;
            const app = apps.find((item) => item.id === slot.target.app);
            return app ? app.iconSource : null;
        });
        changed(view(), sources);
    }

    function view() {
        return { settings: {}, count: state.count, iconPreviews: true, slots: state.slots.map((slot) => describe(slot, apps)),
            render: renderStatus, navigation: navigationStatus, notice, climate };
    }

    async function catalog() {
        if (clock() - appStamp < CAT_MAX_AGE) return apps;
        if (!appJob) {
            appJob = Promise.resolve().then(scan).then((items) => {
                apps = items;
                appStamp = clock();
                publish();
                return apps;
            }).then((result) => { appJob = null; return result; }, (error) => { appJob = null; throw error; });
        }
        return appJob;
    }

    async function writeChange(previous, next) {
        if (updating || state !== previous) return { error: 'Overlays is busy' };
        updating = true;
        try {
            await write(next);
            state = next;
            notice = '';
            publish();
            return { state: view() };
        } catch (error) {
            console.warn('PP DATA settings:', error.message);
            return { error: 'Could not save Overlays settings' };
        } finally { updating = false; }
    }

    async function command(message) {
        if (!message || typeof message !== 'object') return { error: 'Invalid Overlays request' };
        const { op, i } = message;
        if (op === 'targets') {
            return { targets: { bmw: SCREENS.map(({ title, state, applet, icon }) => ({ title, state, applet, symbol: icon })),
                apps: (await catalog()).map(({ id, state, title, offset }) => ({ id, state, title, offset })) } };
        }
        if (op === 'icons') {
            const query = typeof message.q === 'string' ? message.q.slice(0, 40).toLowerCase() : '';
            return { icons: { items: ICONS.filter(({ name }) => name.toLowerCase().includes(query)), pages: 1, page: 0 } };
        }
        const before = state;
        if (op === 'count' && validCount(message.count)) {
            if (message.count === before.count) return { state: view() };
            return writeChange(before, { count: message.count, slots: before.slots });
        }
        if (op === 'reset') return writeChange(before, { count: before.count, slots: defaults().slots });
        if (op === 'slot' && index(i) && i < before.count) {
            const nextTarget = target(message.target);
            if (message.target !== null) {
                if (!nextTarget) return { error: 'Invalid shortcut destination' };
                if (nextTarget.app) {
                    const installed = (await catalog()).find((app) => app.id === nextTarget.app && app.state === nextTarget.state);
                    if (!installed || nextTarget.offset !== installed.offset) return { error: 'Shortcut destination unavailable' };
                } else if (!SCREENS.some((item) => item.state === nextTarget.state && item.applet === nextTarget.applet)) {
                    return { error: 'Shortcut destination unavailable' };
                }
            }
            const slots = before.slots.slice();
            slots[i] = { target: nextTarget, icon: null };
            return writeChange(before, { count: before.count, slots });
        }
        if (op === 'icon' && index(i) && i < before.count && (message.icon === null || iconFor(message.icon))) {
            const slots = before.slots.slice();
            slots[i] = { target: slots[i].target, icon: message.icon };
            return writeChange(before, { count: before.count, slots });
        }
        return { error: 'Invalid Overlays request' };
    }

    async function gesture(i, held) {
        if (gesturing || updating || !index(i) || i >= state.count) return;
        gesturing = true;
        const before = state;
        try {
            if (held) {
                const current = await hmi.current();
                const matching = (await catalog()).find((item) => item.applet === current.applet || item.applet + 3000 === current.applet);
                const keep = matching ? { app: matching.id, state: current.state, offset: current.applet - matching.applet } : current;
                const clean = target(keep);
                if (!clean) throw new Error('Current screen is invalid');
                const slots = before.slots.slice();
                slots[i] = { target: clean, icon: null };
                const result = await writeChange(before, { count: before.count, slots });
                if (result.error) return;
            } else {
                const stored = before.slots[i].target;
                if (!stored) return;
                const app = stored.app ? (await catalog()).find((item) => item.id === stored.app) : null;
                if (stored.app && !app) throw new Error('Assigned app is unavailable');
                if (state !== before) return;
                const route = app ? { state: stored.state, applet: app.applet + stored.offset } : stored;
                try { await hmi.open(route); }
                catch (error) {
                    if (!app || state !== before || !hmi.start) throw error;
                    // The registered app may have stopped when its window closed.
                    await hmi.start(app.id);
                    // AppStart acknowledges the request before the app registers its screen.
                    await new Promise((resolve) => setTimeout(resolve, APP_START_SETTLE_MS));
                    if (state === before) await hmi.open(route);
                }
            }
            notice = held ? 'Shortcut saved' : '';
            navigationStatus = 'ready';
            publish();
        } catch (error) {
            if (state !== before) return;
            console.warn('PP DATA shortcut:', error.message);
            navigationStatus = 'unavailable';
            notice = held ? 'Could not save the current screen' : 'Could not open shortcut';
            publish();
        } finally { gesturing = false; }
    }

    return {
        view, command, gesture, catalog,
        iconSource(id) {
            const app = apps.find((item) => item.id === id);
            return app && app.iconSource;
        },
        start() { ready = true; publish(); },
        status(value) { renderStatus = value; publish(); },
        climate(value) { climate = value; publish(); },
    };
}

async function run() {
    const initial = await load(SETTINGS);
    const { RenderClient } = require(RENDERER);
    const createClimate = require('./climate');
    const createRenderer = () => new RenderClient(APP, console, { mode: 'layer', kit: record, socket: '/run/mgu-render/render.sock' });
    const hmi = navigation();
    const clients = new Set();
    let strip;
    let geometry = '';
    let stopping = false;
    let owner = null;
    let ownerCheck = false;
    let heatIcons = null;
    const send = (client, value) => {
        if (client.destroyed) return;
        if (client.bufferSize > 65536) client.destroy();
        else client.write(JSON.stringify(value) + '\n');
    };
    const appIcons = createAppIcons((source) => loadIcon(source, APP_ROOT), (pictures) => strip.setAppIcons(pictures), (picture) => {
        if (strip) strip.dropImage(picture);
        record.dropImage(picture);
    });
    const controller = createController(initial, (next) => save(SETTINGS, next), installedApps, hmi, (view, sources) => {
        if (stopping) return;
        const key = JSON.stringify([view.count, view.slots, view.climate, sources]);
        if (key !== geometry) {
            geometry = key;
            strip.replace(view.count, view.slots, view.climate, appIcons.replace(sources));
        }
        clients.forEach((client) => send(client, { update: true, state: view }));
    });
    let confirmedHeat = {};
    function publishHeat() {
        if (!heatIcons || stopping) return;
        const supported = {};
        for (const key of ['driver.heat', 'passenger.heat', 'driver.wheel']) {
            supported[key] = heatIcons[key] ? confirmedHeat[key] || null : null;
        }
        controller.climate(supported);
    }
    const climate = createClimate((state) => { confirmedHeat = state; publishHeat(); });

    const server = net.createServer((client) => {
        if (!owner || clients.size >= 2 || stopping) { client.destroy(); return; }
        clients.add(client);
        let fragment = '';
        let pending = false;
        let deadline;
        const previews = createPreviewQueue(async (id) => {
            const source = controller.iconSource(id);
            const picture = source && await loadIcon(source, APP_ROOT);
            if (!picture) return null;
            try { return encodePreview(picture); }
            finally { record.dropImage(picture); }
        }, (message) => send(client, message));
        client.setEncoding('utf8');
        client.on('error', () => client.destroy());
        client.on('close', () => {
            clearTimeout(deadline);
            previews.close();
            clients.delete(client);
        });
        send(client, { state: controller.view() });
        async function command(message) {
            pending = true;
            try { send(client, await controller.command(message)); }
            catch (error) { send(client, { error: 'Overlays request failed' }); }
            finally { pending = false; }
        }
        client.on('data', (text) => {
            clearTimeout(deadline);
            fragment += text;
            if (fragment.length > 8192) { client.destroy(); return; }
            let end;
            while ((end = fragment.indexOf('\n')) >= 0) {
                if (end > 2048) { client.destroy(); return; }
                let message;
                try { message = JSON.parse(fragment.slice(0, end)); }
                catch (error) { client.destroy(); return; }
                fragment = fragment.slice(end + 1);
                if (message && message.op === 'previews') previews.replace(message);
                else if (pending) { client.destroy(); return; }
                else command(message);
            }
            if (fragment.length > 2048) client.destroy();
            else if (fragment.length) deadline = setTimeout(() => client.destroy(), 1200);
        });
    });

    async function updateOwner() {
        if (ownerCheck || stopping) return;
        ownerCheck = true;
        try {
            const next = await registryUid(APP_ID).catch(() => null);
            if (next === owner || stopping) return;
            clients.forEach((client) => client.destroy());
            owner = null;
            await chown(SOCKET, next || 0, 0);
            owner = next;
        } catch (error) {
            console.warn('PP DATA overlay socket:', error.message);
        } finally { ownerCheck = false; }
    }

    // systemd owns the socket directory. Reclaim a socket left by a killed service.
    await unlink(SOCKET).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(SOCKET, () => { server.removeListener('error', reject); resolve(); });
    });
    await chmod(SOCKET, 0o600);
    strip = startStrip(createRenderer, (key, held) => {
        if (typeof key === 'number') controller.gesture(key, held);
        else climate.tap(key);
    }, controller.status);
    controller.start();
    climate.start();
    scanHeatIcons(undefined, () => stopping).then((planes) => {
        if (stopping) return;
        heatIcons = makeIcons(planes);
        if (Object.keys(planes).length !== 3) console.warn('PP DATA: some matching factory heat icons were unavailable');
        strip.setHeatIcons(heatIcons);
        publishHeat();
    }).catch((error) => console.warn('PP DATA heat icons:', error.message));
    // Leave the strip independent of the app. The socket remains root-only until PP DATA is installed.
    const owners = setInterval(updateOwner, 5000);
    updateOwner();
    controller.catalog().catch(() => {});

    function stop() {
        if (stopping) return;
        stopping = true;
        clearInterval(owners);
        clients.forEach((client) => client.destroy());
        server.close();
        hmi.close();
        climate.close();
        appIcons.close();
        strip.close();
        if (heatIcons) dropIcons(heatIcons);
    }
    server.on('error', (error) => { console.error(error); stop(); process.exitCode = 1; });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
}

if (require.main === module) {
    run().catch((error) => { console.error('PP DATA Overlays:', error.message); process.exit(1); });
}

module.exports = { createController, createPreviewQueue, encodePreview };
