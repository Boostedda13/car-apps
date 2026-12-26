'use strict';

const fs = require('fs');
const { promisify } = require('util');
const { validCount } = require('../../package/data/shortcut-layout');
const { parseSettings: parseShift } = require('../../package/data/shift-settings');
const { PP_DATA_ICON, iconSource } = require('./app-icons');
const { parseSettings: parseMMode } = require('./m-mode');

const open = promisify(fs.open);
const close = promisify(fs.close);
const fstat = promisify(fs.fstat);
const readBytes = promisify(fs.read);
const rename = promisify(fs.rename);
const unlink = promisify(fs.unlink);
const APP_ID = 'pp_engine_preview';
const ENGINE_STATE = 1;
const APP_ROOT = '/var/opt/public/oap';
const MANAGER_UID = 12201;
const REGISTRY = APP_ROOT + '/oap_' + MANAGER_UID + '/data/apps';
const MANAGER_WRITERS = [0, MANAGER_UID];
const MAX_APPS = 150;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const ICONS = [
    { id: 'music', name: 'Media', mark: 'M' },
    { id: 'navigation', name: 'Navigation', mark: 'N' },
    { id: 'phone', name: 'Phone', mark: 'P' },
    { id: 'apps', name: 'All apps', mark: 'A' },
    { id: 'home', name: 'Home', mark: 'H' },
    { id: 'climate', name: 'Climate', mark: 'C' },
    { id: 'screen', name: 'Screen', mark: 'S' },
];
const SCREENS = [
    { title: 'Media', state: 2, applet: 23, icon: 'music' },
    { title: 'Navigation', state: 1, applet: 32, icon: 'navigation' },
    { title: 'Phone', state: 24, applet: 34, icon: 'phone' },
    { title: 'All apps', state: 20, applet: 4, icon: 'apps' },
    { title: 'Home', state: 20000, applet: 4, icon: 'home' },
    { title: 'Climate', state: 3, applet: 517, icon: 'climate' },
];

const index = (value) => Number.isInteger(value) && value >= 0 && value < 4;
const address = (value) => Number.isInteger(value) && value >= 0 && value <= 0x7fffffff;
const iconFor = (id) => ICONS.find((icon) => icon.id === id);
const label = (value) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 60) : '';
const appLabel = (id) => id === APP_ID ? 'PP DATA' : id;

function target(value) {
    if (!value || !address(value.state)) return null;
    if (typeof value.app === 'string' && ID.test(value.app) && [0, 3000].includes(value.offset)) {
        return { app: value.app, state: value.state, offset: value.offset };
    }
    if (address(value.applet)) return { state: value.state, applet: value.applet };
    return null;
}

function resetSlots() {
    return SCREENS.slice(0, 4).map((item) => ({ target: target(item), icon: null }));
}

function defaults() {
    const slots = resetSlots();
    // PP DATA's ENGINE entry state is stable. Its applet ID comes from the installed registry.
    slots[0] = { target: { app: APP_ID, state: ENGINE_STATE, offset: 0 }, icon: null };
    return { count: 1, slots, mMode: parseMMode(), shift: parseShift() };
}

function config(value) {
    if (!value || !validCount(value.count) || !Array.isArray(value.slots) || value.slots.length !== 4) {
        throw new Error('Invalid saved settings');
    }
    return { count: value.count, mMode: parseMMode(value.mMode), shift: parseShift(value.shift), slots: value.slots.map((item) => ({
        target: target(item && item.target), icon: item && iconFor(item.icon) ? item.icon : null,
    })) };
}

function shortcutArtwork(id, app) {
    return id === APP_ID ? PP_DATA_ICON : app && app.iconSource;
}

function describe(slot, apps) {
    const t = slot.target;
    const app = t && t.app ? apps.find((item) => item.id === t.app) : null;
    const screen = t && !t.app ? SCREENS.find((item) => item.applet === t.applet && item.state === t.state) : null;
    const title = !t ? '' : (app && app.title) || (screen && screen.title) || appLabel(t.app) || 'Saved screen';
    const icon = iconFor(slot.icon || (screen && screen.icon) || (t && t.app ? 'apps' : 'screen'));
    return { title, iconName: slot.icon ? icon.name : '', missing: !!(t && t.app && !app),
        empty: !t, mark: icon.mark, symbol: icon.id, previewId: !slot.icon && t && shortcutArtwork(t.app, app) ? t.app : '' };
}

async function readJson(file, limit, owners, groupWriters = []) {
    const fd = await open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const st = await fstat(fd);
        const untrustedWriter = owners && (!owners.includes(st.uid) || (st.mode & 0o002) ||
            ((st.mode & 0o020) && !groupWriters.includes(st.gid)));
        if (!st.isFile() || st.size > limit || untrustedWriter) {
            throw new Error('Unexpected file: ' + file);
        }
        const contents = Buffer.alloc(st.size);
        let received = 0;
        while (received < contents.length) {
            const part = await readBytes(fd, contents, received, contents.length - received, received);
            if (!part.bytesRead) throw new Error('Short read: ' + file);
            received += part.bytesRead;
        }
        return JSON.parse(contents.toString('utf8').replace(/^\ufeff/, ''));
    } finally { await close(fd); }
}

async function registryUid(id, registry = REGISTRY) {
    const entry = await readJson(registry + '/' + id + '.json', 65536, MANAGER_WRITERS, MANAGER_WRITERS);
    const uid = entry && entry.userId;
    if (!Number.isInteger(uid) || uid < 12202 || uid >= 65534 || (entry.appId && entry.appId !== id)) {
        throw new Error('Invalid registered application');
    }
    return uid;
}

async function readInstalledApp(id, uid, dir) {
    const rhmi = (await readJson(dir + '/rhmiData/application.json', 65536)
        .catch(() => readJson(dir + '/source/rhmiData/application.json', 65536))).application;
    if (!rhmi || rhmi.name !== id || !address(rhmi.appletId) || !Array.isArray(rhmi.entryPoints) || !rhmi.entryPoints.length) return null;
    const app = await readJson(dir + '/source/package.json', 65536).catch(() => ({}));
    const entry = { id, title: label(app.productName) || appLabel(id), state: ENGINE_STATE,
        applet: rhmi.appletId, offset: 0, iconSource: iconSource(rhmi, uid) };
    if (id === APP_ID) return entry;
    const ui = await readJson(dir + '/rhmiData/uiDescriptions/ID8/uiDescription.json', 1024 * 1024)
        .catch(() => readJson(dir + '/rhmiData/uiDescription/uiDescription.json', 1024 * 1024))
        .catch(() => readJson(dir + '/source/rhmiData/uiDescriptions/ID8/uiDescription.json', 1024 * 1024));
    const states = Object.keys(ui.containers || {}).map(Number).filter((key) =>
        address(key) && ui.containers[key] && ui.containers[key].type === 'state');
    if (!states.length) return null;
    entry.state = Math.min(...states);
    return entry;
}

async function registeredApp(id) {
    const uid = await registryUid(id);
    return readInstalledApp(id, uid, APP_ROOT + '/oap_' + uid);
}

async function installedApps() {
    const names = (await promisify(fs.readdir)(REGISTRY)).filter((name) => name.endsWith('.json') && ID.test(name.slice(0, -5)));
    const ownEntry = names.indexOf(APP_ID + '.json');
    if (ownEntry >= MAX_APPS) names[MAX_APPS - 1] = names[ownEntry];
    const apps = [];
    for (const name of names.slice(0, MAX_APPS)) {
        const id = name.slice(0, -5);
        try {
            const app = await registeredApp(id);
            if (app) apps.push(app);
        } catch (error) {
            // A stale registry entry or app with no ID8 UI has no selectable destination.
        }
    }
    return apps.sort((a, b) => a.title.localeCompare(b.title));
}

async function load(file) {
    let value;
    try {
        value = await readJson(file, 8192, [0]);
    } catch (error) {
        if (error.code === 'ENOENT') return defaults();
        if (!(error instanceof SyntaxError)) throw error;
    }
    try {
        return config(value);
    } catch (error) {
        // Damaged contents must not stop the strip, seats and M Mode on every start.
        console.warn('PP DATA Overlays: settings were damaged, starting with defaults');
        await rename(file, file + '.bad');
        return defaults();
    }
}

async function save(file, state) {
    const temp = file + '.next';
    const fd = await open(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
    try {
        try {
            await promisify(fs.writeFile)(fd, JSON.stringify(state) + '\n');
            await promisify(fs.fsync)(fd);
        } finally { await close(fd); }
        await rename(temp, file);
    } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
    }
}

module.exports = { APP_ROOT, APP_ID, REGISTRY, ICONS, SCREENS, index, iconFor, target, defaults, resetSlots, shortcutArtwork,
    describe, config, readJson, registryUid, readInstalledApp, registeredApp, installedApps, load, save };
