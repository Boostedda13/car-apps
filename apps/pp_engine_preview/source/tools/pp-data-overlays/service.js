'use strict';

const fs = require('fs');
const net = require('net');
const { promisify } = require('util');
const { validCount, PREVIEW_SIZE, PREVIEW_LIMIT } = require('../../package/data/shortcut-layout');
const { parseSettings: parseShift, changeSetting: changeShift } = require('../../package/data/shift-settings');
const record = require('../../package/renderer/kit/record');
const { Canvas } = require('../../package/renderer/kit/canvas');
const { APP_ROOT, APP_ID, SCREENS, ICONS, index, iconFor, target, resetSlots, shortcutArtwork,
    describe, registryUid, registeredApp, installedApps, load, save } = require('./config');
const navigation = require('./navigation');
const { createMMode, parseSettings: parseMMode, settingPatch: mModePatch } = require('./m-mode');
const createMModeTransport = require('./m-mode-transport');
const { createShiftLights } = require('./shift-lights');
const { APP, startStrip } = require('./strip');
const { scan: scanHeatIcons, makeIcons, dropIcons } = require('./oe-icons');
const { loadIcon, createAppIcons } = require('./app-icons');
const { recoverDisplaySettings } = require('./settings-recovery');
const seatTrimStore = require('./seat-trim-store');
const { captureSeatTrim } = require('./seat-trim-source');
const { hideIterioSeatButtons } = require('./iterio-seats');

const SOCKET = '/run/pp-data-overlays/ctl.sock';
const SETTINGS = '/var/opt/pp-data-overlays/settings.json';
const SEAT_TRIM_FILE = '/var/opt/pp-data-overlays/seat-background.bin';
const SEATS = ['driver.heat', 'passenger.heat'];
const RENDERER = '/var/opt/mgu-render/current/mgu_render_client.js';
const chmod = promisify(fs.chmod);
const chown = promisify(fs.chown);
const unlink = promisify(fs.unlink);
const CAT_MAX_AGE = 20000;
const APP_START_SETTLE_MS = 2000;
const APP_SWITCH_SETTLE_MS = 300;
const HEAT_KEYS = ['driver.heat', 'passenger.heat', 'driver.wheel'];
const ICON_RETRY_MS = 5000;
const SEAT_CAPTURE_ERRORS = new Map([
    ['SEAT_CAPTURE_IDENTITY', 'BMW screen capture account is unavailable'],
    ['SEAT_CAPTURE_TOOL_MISSING', 'BMW screen grabber is missing'],
    ['SEAT_CAPTURE_UNAVAILABLE', 'Center display capture is unavailable'],
    ['SEAT_CAPTURE_TIMEOUT', 'Center display capture timed out'],
    ['SEAT_CAPTURE_LAYOUT', 'Center display layout is unsupported'],
    ['SEAT_CAPTURE_ICONS', 'Could not identify the climate bar on the center display'],
    ['SEAT_CAPTURE_OBSCURED', 'Seat background is still obscured'],
    ['SEAT_CAPTURE_STORAGE', 'Temporary display storage is unavailable'],
    ['SEAT_CAPTURE_CHANGED', 'Seat display changed. Try setup again'],
]);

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

function createController(initial, write, scan, hmi, changed, clock = Date.now, resolveApp, requestMode = () => false,
    shiftFactory = createShiftLights) {
    let state = Object.assign({}, initial, { mMode: parseMMode(initial.mMode), shift: parseShift(initial.shift) });
    let ready = false;
    let stopped = false;
    let pendingSettings = null;
    let gesturing = false;
    let settling;
    let apps = [];
    let appStamp = -Infinity;
    let appJob = null;
    let notice = '';
    let renderStatus = 'connecting';
    let navigationStatus = 'unknown';
    let climate = {};
    const shift = shiftFactory(publish);
    const mMode = createMMode((snapshot) => {
        if (snapshot.capability === 'shared' || snapshot.capability === 'split') shift.setFactory(true);
        publish();
    }, (mode) => !stopped && !(pendingSettings && pendingSettings.mMode) && requestMode(mode));
    mMode.configure(state.mMode);

    function iconSource(id) {
        return shortcutArtwork(id, apps.find((item) => item.id === id));
    }

    function publish() {
        if (!ready || stopped) return;
        const sources = state.slots.slice(0, state.count).map((slot) => {
            if (slot.icon || !slot.target || !slot.target.app) return null;
            return iconSource(slot.target.app) || null;
        });
        const destinations = state.slots.slice(0, state.count).map((slot) => JSON.stringify(slot.target));
        changed(view(), sources, destinations);
    }

    function view() {
        return { count: state.count, iconPreviews: true, slots: state.slots.map((slot) => describe(slot, apps)),
            render: renderStatus, navigation: navigationStatus, notice, climate, mMode: mMode.view(),
            shift: Object.assign({}, shift.view(), { settings: Object.assign({}, state.shift) }) };
    }

    async function catalog(refresh = false) {
        if (stopped) return [];
        if (!refresh && clock() - appStamp < CAT_MAX_AGE) return apps;
        // A scan already in progress may have enumerated the registry before the new owner appeared.
        if (refresh && appJob) await appJob.catch(() => {});
        if (stopped) return [];
        if (!appJob) {
            appJob = Promise.resolve().then(scan).then((items) => {
                if (stopped) return [];
                apps = items;
                appStamp = clock();
                publish();
                return apps;
            }).then((result) => { appJob = null; return result; }, (error) => { appJob = null; throw error; });
        }
        return appJob;
    }

    function finishSettle(shouldOpen) {
        if (!settling) return;
        const current = settling;
        settling = null;
        clearTimeout(current.timer);
        current.resolve(shouldOpen);
    }

    function waitForNavigation(delay) {
        return new Promise((resolve) => {
            const timer = setTimeout(() => finishSettle(true), delay);
            settling = { resolve, timer };
        });
    }

    async function openAppRoutes(app, stored, current) {
        let failure;
        let verificationError;
        const matches = (visible) => visible && visible.state === stored.state &&
            (visible.applet === app.applet || visible.applet === app.applet + 3000);
        // BMW's SDKs register the app's screen at its assigned applet ID or at that ID plus 3000.
        for (const offset of [stored.offset, stored.offset === 0 ? 3000 : 0]) {
            if (!current()) return;
            const route = { state: stored.state, applet: app.applet + offset };
            try {
                await hmi.open(route);
            } catch (error) {
                failure = error;
                continue;
            }
            if (!current()) return;
            try {
                if (matches(await hmi.current())) return true;
                if (!current() || !await waitForNavigation(APP_SWITCH_SETTLE_MS) || !current()) return;
                if (matches(await hmi.current())) return true;
                failure = new Error('iDrive acknowledged the request without opening the screen');
            } catch (error) { verificationError = error; }
        }
        if (!current()) return;
        if (verificationError) {
            console.warn('PP DATA shortcut: iDrive screen confirmation unavailable for ' + app.id + ': ' + verificationError.message);
            return false;
        }
        throw failure;
    }

    async function writeChange(previous, next) {
        if (stopped || pendingSettings || state !== previous) return { error: 'Overlays is busy' };
        pendingSettings = next;
        // A replacement shortcut supersedes any delayed launch from the old settings.
        if (next.slots) finishSettle(false);
        const merged = Object.assign({}, previous, next);
        try {
            await write(merged);
            state = merged;
            notice = '';
        } catch (error) {
            console.warn('PP DATA settings:', error.message);
            return { error: 'Could not save Overlays settings' };
        } finally { pendingSettings = null; }
        if (stopped) return { error: 'PP DATA Overlays service unavailable' };
        if (next.mMode !== undefined) mMode.configure(merged.mMode);
        else {
            if (next.shift && ready) shift.configure(next.shift);
            publish();
        }
        return { state: view() };
    }

    async function command(message) {
        if (stopped) return { error: 'PP DATA Overlays service unavailable' };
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
        if (op === 'shift') {
            const settings = changeShift(before.shift, message.key, message.value);
            if (!settings) return { error: 'Invalid shift light setting' };
            if (settings === before.shift) return { state: view() };
            return writeChange(before, { shift: settings });
        }
        if (op === 'm-mode') {
            const patch = mModePatch(message.key, message.value);
            if (!patch) return { error: 'Invalid M Mode setting' };
            if (before.mMode[message.key] === message.value) return { state: view() };
            return writeChange(before, { mMode: Object.assign({}, before.mMode, patch) });
        }
        if (op === 'count' && validCount(message.count)) {
            if (message.count === before.count) return { state: view() };
            return writeChange(before, { count: message.count, slots: before.slots });
        }
        if (op === 'reset') return writeChange(before, { count: before.count, slots: resetSlots() });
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
        if (stopped || gesturing || (pendingSettings && pendingSettings.slots) || !index(i) || i >= state.count) return;
        gesturing = true;
        const before = state;
        const current = () => !stopped && !(pendingSettings && pendingSettings.slots) &&
            state.count === before.count && state.slots === before.slots;
        let confirmed = true;
        try {
            if (held) {
                const screen = await hmi.current();
                if (!current()) return;
                const matching = (await catalog()).find((item) => item.applet === screen.applet || item.applet + 3000 === screen.applet);
                if (!current()) return;
                const keep = matching ? { app: matching.id, state: screen.state, offset: screen.applet - matching.applet } : screen;
                const clean = target(keep);
                if (!clean) throw new Error('Current screen is invalid');
                const slots = before.slots.slice();
                slots[i] = { target: clean, icon: null };
                const result = await writeChange(state, { count: before.count, slots });
                if (result.error) return;
            } else {
                const stored = before.slots[i].target;
                if (!stored) return;
                if (!stored.app) await hmi.open(stored);
                else {
                    let app = resolveApp ? await resolveApp(stored.app).catch(() => null) :
                        (await catalog()).find((item) => item.id === stored.app);
                    if (!app && current()) app = (await catalog(true)).find((item) => item.id === stored.app);
                    if (!current()) return;
                    if (!app) throw new Error('Assigned app is unavailable: ' + stored.app);
                    console.info('PP DATA shortcut ' + (i + 1) + ': opening ' + app.id);
                    let openError;
                    try { confirmed = await openAppRoutes(app, stored, current); }
                    catch (error) { confirmed = false; openError = error; }
                    if (!current()) return;
                    if (!confirmed && hmi.start) {
                        // AppStart acknowledges the request before the app registers its screen.
                        try { await hmi.start(app.id); }
                        catch (error) { if (current()) console.warn('PP DATA shortcut: AppStart: ' + error.message); }
                        if (!current() || !await waitForNavigation(APP_START_SETTLE_MS) || !current()) return;
                        confirmed = await openAppRoutes(app, stored, current);
                    } else if (openError) throw openError;
                }
            }
            if (stopped || (!held && !current())) return;
            notice = held ? 'Shortcut saved' : '';
            navigationStatus = confirmed ? 'ready' : 'unknown';
            publish();
        } catch (error) {
            if (!current()) return;
            console.warn('PP DATA shortcut:', error.message);
            navigationStatus = 'unavailable';
            notice = held ? 'Could not save the current screen' : 'Could not open shortcut';
            publish();
        } finally { gesturing = false; }
    }

    return {
        view, command, gesture, catalog,
        needsApp(id) {
            return state.slots.slice(0, state.count).some((slot) => slot.target && slot.target.app === id) &&
                !apps.some((app) => app.id === id);
        },
        iconSource,
        start() { shift.configure(state.shift); ready = true; publish(); },
        status(value) { renderStatus = value; publish(); },
        climate(value) { climate = value; publish(); },
        mModeEvent(event) { mMode.event(event); },
        mModeDisconnected() { mMode.disconnected(); },
        close() {
            stopped = true;
            finishSettle(false);
            shift.close();
            mMode.close();
        },
    };
}

async function run() {
    const initial = await load(SETTINGS);
    let seatTrim = await seatTrimStore.load(SEAT_TRIM_FILE).catch(error => {
        console.warn('PP DATA seat background:', error.message);
        return null;
    });
    let sampling = false;
    let heatGeneration = 0;
    const createClimate = require('./climate');
    const hmi = navigation();
    const clients = new Set();
    let strip;
    let rendererRetry;
    let geometry = '';
    let stopping = false;
    let owner = null;
    let ownerCheck = false;
    let lastOwnerError = '';
    const heatIcons = {};
    const delayedIcons = new Set();
    let scanningIcons = false;
    let iconRetry;
    let iconDelay = ICON_RETRY_MS;
    const send = (client, value) => {
        if (client.destroyed) return;
        if (client.bufferSize > 65536) client.destroy();
        else client.write(JSON.stringify(value) + '\n');
    };
    const appIcons = createAppIcons((source) => loadIcon(source, APP_ROOT), (pictures) => {
        if (strip) strip.setAppIcons(pictures);
    }, (picture) => {
        if (strip) strip.dropImage(picture);
        record.dropImage(picture);
    });
    const mModeTransport = createMModeTransport((event) => controller.mModeEvent(event), () => controller.mModeDisconnected());
    const controller = createController(initial, (next) => save(SETTINGS, next), installedApps, hmi, (view, sources, destinations) => {
        if (stopping) return;
        const key = JSON.stringify([view.count, view.slots, view.climate, sources, destinations]);
        if (strip && key !== geometry) {
            geometry = key;
            try {
                strip.replace(view.count, view.slots, view.climate, appIcons.replace(sources), destinations);
            } catch (error) {
                console.warn('PP DATA Overlays frame:', error.message);
                controller.status('unavailable');
                // Keep the nested status publication from retrying the failing frame immediately.
                geometry = '';
                return;
            }
        }
        clients.forEach((client) => send(client, { update: true, state: view }));
    }, Date.now, registeredApp, mModeTransport.request);
    let confirmedHeat = {};
    function publishHeat() {
        if (stopping) return;
        const supported = {};
        for (const key of HEAT_KEYS) {
            supported[key] = heatIcons[key] ? confirmedHeat[key] || null : null;
        }
        controller.climate(supported);
    }

    async function discoverIcons() {
        if (stopping || scanningIcons) return;
        const keys = HEAT_KEYS.filter((key) => confirmedHeat[key] && !heatIcons[key] && !delayedIcons.has(key));
        if (!keys.length) return;
        scanningIcons = true;
        try {
            await scanHeatIcons(undefined, () => stopping, keys, (key, alpha) => {
                if (stopping) return;
                Object.assign(heatIcons, makeIcons({ [key]: alpha }));
                if (strip) strip.setHeatIcons(heatIcons);
                publishHeat();
            });
        } catch (error) {
            console.warn('PP DATA heat icons:', error.message);
        } finally { scanningIcons = false; }
        if (stopping) return;
        for (const key of keys) if (!heatIcons[key]) delayedIcons.add(key);
        // A missing firmware glyph backs off. Newly supported seats can still load immediately.
        if (delayedIcons.size && !iconRetry) {
            iconRetry = setTimeout(() => {
                iconRetry = null;
                delayedIcons.clear();
                discoverIcons();
            }, iconDelay);
            iconDelay = Math.min(iconDelay * 2, 300000);
        } else if (!delayedIcons.size) iconDelay = ICON_RETRY_MS;
        discoverIcons();
    }

    const climate = createClimate((state) => {
        if (SEATS.some(key => {
            const previous = confirmedHeat[key], next = state[key];
            return !!previous !== !!next || (next && (previous.level !== next.level || previous.max !== next.max));
        })) heatGeneration++;
        confirmedHeat = state;
        publishHeat();
        discoverIcons();
    });

    function startRenderer() {
        if (stopping || strip) return;
        let RenderClient;
        try {
            RenderClient = require(RENDERER).RenderClient;
            if (typeof RenderClient !== 'function') throw new Error('Renderer client unavailable');
        } catch (error) {
            if (!rendererRetry) console.warn('PP DATA Overlays renderer:', error.message);
            controller.status('unavailable');
            rendererRetry = setTimeout(startRenderer, 5000);
            return;
        }
        rendererRetry = null;
        strip = startStrip(() => new RenderClient(APP, console, { mode: 'layer', kit: record, socket: '/run/mgu-render/render.sock' }), (key, held) => {
            if (typeof key === 'number') controller.gesture(key, held);
            else climate.tap(key);
        }, controller.status, Date.now, climate.revision);
        strip.setHeatIcons(heatIcons);
        if (seatTrim) SEATS.forEach(key => strip.setSeatTrim(key, seatTrim[key]));
        controller.status('connecting');
    }

    async function setupSeats(client, uid) {
        if (sampling) return { error: 'Seat LED setup is busy' };
        const generation = heatGeneration;
        const revisions = SEATS.map(key => climate.revision(key));
        const authorized = () => !stopping && !client.destroyed && owner === uid;
        const valid = () => authorized() && strip && generation === heatGeneration && SEATS.every((key, i) =>
            heatIcons[key] && confirmedHeat[key] && confirmedHeat[key].level === 0 &&
            Number.isSafeInteger(revisions[i]) && revisions[i] === climate.revision(key) && strip.canSampleSeatTrim(key));
        if (!valid()) return { error: 'Turn both seat heaters off and wait for the icons to settle' };
        sampling = true;
        try {
            let notice = 'Seat LED background saved';
            let seatNote;
            function failure(error) {
                return seatNote ? { error, seatNote } : { error };
            }
            try {
                const result = await hideIterioSeatButtons(SEATS, { isReady: valid });
                if (result.changed.length) {
                    seatNote = 'Iterio seat buttons hidden';
                    // Its preference response precedes its compositor swap. Let the prior seat bitmap retire.
                    await new Promise(resolve => setTimeout(resolve, 160));
                }
            } catch (error) {
                console.warn('PP DATA seat button setup:', error.message);
                notice = 'Seat background saved. Turn off the seat buttons in IterioDev Overlays';
                seatNote = 'Check the seat buttons in IterioDev Overlays';
            }
            if (!valid()) return failure('Seat display changed. Try setup again');
            let sample;
            try {
                sample = await captureSeatTrim(SEATS, valid, heatIcons);
            } catch (error) {
                console.warn('PP DATA seat capture:', error.message);
                return failure(valid() ? SEAT_CAPTURE_ERRORS.get(error.code) || 'Could not read the center display' :
                    'Seat display changed. Try setup again');
            }
            if (!valid()) return failure('Seat display changed. Try setup again');
            try { await seatTrimStore.save(SEAT_TRIM_FILE, sample); }
            catch (error) {
                console.warn('PP DATA seat background:', error.message);
                return failure('Could not save the seat background');
            }
            // The accepted scene is now durable. A heat change after capture can use it immediately.
            seatTrim = sample;
            if (strip && !stopping) SEATS.forEach(key => strip.setSeatTrim(key, sample[key]));
            return { state: Object.assign(controller.view(), { notice }) };
        } finally { sampling = false; }
    }

    const server = net.createServer((client) => {
        if (!owner || clients.size >= 2 || stopping) { client.destroy(); return; }
        const authorizedUid = owner;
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
            try {
                if (message && message.op === 'recover-display-settings') {
                    if (Object.keys(message).length !== 1) { send(client, { error: 'Unexpected settings recovery arguments' }); return; }
                    const settingsRecovery = await recoverDisplaySettings(authorizedUid);
                    if (!stopping && owner === authorizedUid) send(client, { settingsRecovery });
                } else if (message && message.op === 'seat-trim') {
                    if (Object.keys(message).length !== 1) { send(client, { error: 'Unexpected seat setup arguments' }); return; }
                    const reply = await setupSeats(client, authorizedUid);
                    if (!stopping && owner === authorizedUid) send(client, reply);
                } else send(client, await controller.command(message));
            }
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
            let next = null;
            try {
                next = await registryUid(APP_ID);
                lastOwnerError = '';
            } catch (error) {
                const issue = error.code === 'ENOENT' ? 'Waiting for the PP DATA app registry entry' : error.message;
                if (issue !== lastOwnerError) console.warn('PP DATA Overlays authorization:', issue);
                lastOwnerError = issue;
            }
            if (stopping) return;
            if (next === owner) {
                if (owner && controller.needsApp(APP_ID)) controller.catalog().catch(() => {});
                return;
            }
            clients.forEach((client) => client.destroy());
            owner = null;
            await chown(SOCKET, next || 0, 0);
            owner = next;
            if (owner) {
                console.info('PP DATA Overlays control socket ready for app UID ' + owner);
                // The Store can start the companion before it registers PP DATA.
                controller.catalog(true).catch(() => {});
            }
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
    controller.start();
    startRenderer();
    climate.start();
    mModeTransport.start();
    // Leave the strip independent of the app. The socket remains root-only until PP DATA is installed.
    const owners = setInterval(updateOwner, 5000);
    updateOwner().then(() => controller.catalog()).catch(() => {});

    function stop() {
        if (stopping) return;
        stopping = true;
        clearInterval(owners);
        clearTimeout(rendererRetry);
        clearTimeout(iconRetry);
        clients.forEach((client) => client.destroy());
        server.close();
        controller.close();
        hmi.close();
        climate.close();
        mModeTransport.close();
        appIcons.close();
        if (strip) strip.close();
        dropIcons(heatIcons);
    }
    server.on('error', (error) => { console.error(error); stop(); process.exitCode = 1; });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
}

if (require.main === module) {
    run().catch((error) => { console.error('PP DATA Overlays:', error.message); process.exit(1); });
}

module.exports = { createController, createPreviewQueue, encodePreview };
