'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { promisify } = require('util');
const { startWidget } = require('./widget');
const { WIDGET_VIEWS } = require('../../package/data/widget-views');
const { validRpm, validShiftDestination } = require('../../package/data/shift-encouragement');

function artworkSettings(value) {
    if (!value || !validShiftDestination(value.shiftDestination) ||
        !validRpm(value.shiftStartRpm) || !validRpm(value.shiftOptimalRpm) ||
        value.shiftStartRpm >= value.shiftOptimalRpm || typeof value.shiftPointEncouragement !== 'boolean' ||
        !['en','es'].includes(value.language)) return null;
    // A choice saved before the driver could make one lists nothing, so offer every widget.
    const widgets = value.widgets === undefined ? WIDGET_VIEWS :
        Array.isArray(value.widgets) && WIDGET_VIEWS.filter(name => value.widgets.includes(name));
    if (!widgets || !widgets.length) return null;
    return { language: value.language, shiftDestination: value.shiftDestination,
        shiftPointEncouragement: value.shiftPointEncouragement, shiftStartRpm: value.shiftStartRpm,
        shiftOptimalRpm: value.shiftOptimalRpm, widgets };
}

const SOCKET = '/run/pp-data-widgets/ctl.sock';
const SETTINGS = '/var/opt/pp-data-widgets/settings.json';
const FRAME_LIMIT = 4096;
const LEASE_MS = 3000;
const FOREGROUND_MS = 5000;
const OFFER_MS = 5000;
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY, O_CREAT, O_TRUNC } = fs.constants;
const chmod = promisify(fs.chmod);
const fchmod = promisify(fs.fchmod);
const closeFd = promisify(fs.close);
const fstat = promisify(fs.fstat);
const fsync = promisify(fs.fsync);
const lstat = promisify(fs.lstat);
const open = promisify(fs.open);
const read = promisify(fs.readFile);
const rename = promisify(fs.rename);
const unlink = promisify(fs.unlink);
const write = promisify(fs.writeFile);

function privateFile(info) {
    return info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077) && info.nlink === 1;
}

async function load(file) {
    let fd;
    try {
        fd = await open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        const info = await fstat(fd);
        if (!privateFile(info) || info.size > 1024) {
            throw new Error('Settings file is not private');
        }
        return JSON.parse(await read(fd, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('PP DATA Widgets settings:', error.message);
        return false;
    } finally { if (fd !== undefined) await closeFd(fd); }
}

async function syncDirectory(file) {
    const directory = await open(path.dirname(file), O_RDONLY | O_NOFOLLOW);
    try { await fsync(directory); }
    finally { await closeFd(directory); }
}

async function save(file, document) {
    const temporary = file + '.next';
    try {
        const fd = await open(temporary, O_WRONLY | O_NOFOLLOW | O_CREAT | O_TRUNC, 0o600);
        try {
            await fchmod(fd, 0o600);
            await write(fd, JSON.stringify(document) + '\n');
            await fsync(fd);
        } finally { await closeFd(fd); }
        await rename(temporary, file);
        await syncDirectory(file);
    } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
    }
}

async function removeObsoleteOn(file) {
    const info = await lstat(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (info && privateFile(info)) {
        await unlink(file);
        await syncDirectory(file);
    }
}

async function reclaim(socketPath) {
    const stat = await lstat(socketPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (!stat) return;
    if (!stat.isSocket() || stat.uid !== process.getuid()) throw new Error('Unexpected widget control path');
    await new Promise((resolve, reject) => {
        const probe = net.createConnection(socketPath);
        probe.once('connect', () => { probe.destroy(); reject(new Error('Widget control socket already in use')); });
        probe.once('error', (error) => {
            probe.destroy();
            if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve();
            else reject(error);
        });
        probe.setTimeout(750, () => { probe.destroy(); reject(new Error('Widget control socket did not answer')); });
    });
    const current = await lstat(socketPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (!current) return;
    if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('Widget control socket changed');
    await unlink(socketPath);
}

function startWidgetService({ socketPath = SOCKET, settingsPath = SETTINGS, create = startWidget, clock = Date.now,
    tickMs = 125, leaseMs = LEASE_MS } = {}) {
    const widget = create({ enabled: false });
    let preference = false;
    let saving = null;
    let closing;
    let interval;
    let session;

    // Cache presentation independently of permission. At most one outstanding
    // write plus the most recent change. Never persist frames or live readings.
    const displayPath = path.join(path.dirname(settingsPath), 'display.json');
    let displayKey, writing, queued;
    function flushDisplay() {
        if (writing || !queued) return;
        const value = queued;
        queued = null;
        writing = save(displayPath, value).catch(error => {
            console.warn('PP DATA Widgets display:', error.message);
        }).then(() => {
            writing = null;
            return flushDisplay();
        });
        return writing;
    }
    function acceptDisplay(value, persist) {
        const display = artworkSettings(value);
        if (!display) return;
        const key = JSON.stringify(display);
        if (displayKey === key) return;
        displayKey = key;
        widget.setDisplay(display);
        if (persist) { queued = display; flushDisplay(); }
    }

    function say(link, force = false) {
        if (link !== session || !link.synced || link.socket.destroyed || link.socket.bufferSize) return;
        const target = preference ? widget.target() || null : null;
        const now = clock();
        if (!force && !link.ack && link.sentEnabled === preference && link.sentTarget === target &&
            now >= link.sentAt && now - link.sentAt < 750) return;
        link.socket.write(JSON.stringify({ enabled: preference, target, ack: link.ack }) + '\n');
        link.sentEnabled = preference;
        link.sentTarget = target;
        link.sentAt = now;
        link.ack = undefined;
    }

    function enabled(link) {
        if (link !== session || !link.synced || closing) return;
        widget.setEnabled(preference);
        if (preference) { widget.offer(); link.offerAt = clock(); }
    }

    function leave(link) {
        if (!link.foreground) return;
        link.foreground = null;
        widget.leave(link);
    }

    function retire(link) {
        if (link !== session) return;
        session = null;
        widget.setEnabled(false);
        leave(link);
        link.socket.destroy();
    }

    function tick() {
        const link = session;
        if (!link) return;
        const now = clock();
        if (now < link.heard || now - link.heard >= leaseMs) return retire(link);
        if (!link.synced) return;
        if (link.foreground && (now < link.foreground.at || now - link.foreground.at >= FOREGROUND_MS)) leave(link);
        if (preference && (now < link.offerAt || now - link.offerAt >= OFFER_MS)) {
            widget.offer();
            link.offerAt = now;
        }
        say(link);
    }

    function sync(link, frame) {
        const now = clock();
        const msg = frame.foreground;
        if (msg !== null && (!msg || !Number.isSafeInteger(msg.id) || msg.id < 1 || !Number.isFinite(msg.at))) return retire(link);
        link.heard = now;
        if (!msg || msg.at > now || now - msg.at >= FOREGROUND_MS) leave(link);
        else if (msg.id > link.lastId) {
            link.lastId = msg.id;
            link.foreground = msg;
            acceptDisplay(msg.artwork, true);
            widget.receive(link, { at: msg.at, data: msg.data });
        }
        if (link.synced) return;
        link.synced = true;
        enabled(link);
        say(link, true);
    }

    function toggle(link, frame) {
        if (!link.synced || !Number.isSafeInteger(frame.id) || frame.id <= link.lastId || typeof frame.was !== 'boolean') return retire(link);
        link.lastId = frame.id;
        if (saving || frame.was !== preference) { link.ack = frame.id; say(link, true); return; }
        const next = !preference;
        // Off takes effect immediately. On waits until its choice is durable.
        if (!next) { preference = false; enabled(link); }
        saving = save(settingsPath, { enabled: next }).then(() => {
            preference = next;
            if (session) enabled(session);
        }, async (error) => {
            console.warn('PP DATA Widgets settings:', error.message);
            if (!next) await removeObsoleteOn(settingsPath).catch((failure) =>
                console.warn('PP DATA Widgets could not remove the previous On setting:', failure.message));
        }).then(() => {
            saving = null;
            link.ack = frame.id;
            say(link, true);
        });
    }

    const server = net.createServer((socket) => {
        if (closing || session) { socket.destroy(); return; }
        const link = session = { socket, heard: clock(), fragment: '', lastId: 0 };
        socket.setEncoding('utf8');
        socket.on('error', () => retire(link));
        socket.on('close', () => retire(link));
        socket.on('data', (chunk) => {
            if (session !== link) return;
            link.fragment += chunk;
            if (Buffer.byteLength(link.fragment) > FRAME_LIMIT * 2) return retire(link);
            let end;
            while (session === link && (end = link.fragment.indexOf('\n')) !== -1) {
                if (end > FRAME_LIMIT) return retire(link);
                let frame;
                try { frame = JSON.parse(link.fragment.slice(0, end)); }
                catch (error) { return retire(link); }
                link.fragment = link.fragment.slice(end + 1);
                if (frame && frame.op === 'sync') sync(link, frame);
                else if (frame && frame.op === 'toggle') toggle(link, frame);
                else return retire(link);
            }
            if (Buffer.byteLength(link.fragment) > FRAME_LIMIT) retire(link);
        });
    });

    const ready = (async () => {
        const stored = await load(settingsPath);
        preference = !!stored && stored.enabled === true;
        acceptDisplay(await load(displayPath), false);
        if (closing) return;
        await reclaim(socketPath);
        if (closing) return;
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
        });
        await chmod(socketPath, 0o600);
        if (!closing) interval = setInterval(tick, tickMs);
    })();

    function close() {
        if (closing) return closing;
        clearInterval(interval);
        const link = session;
        if (link) retire(link);
        widget.close();
        closing = ready.catch(() => {}).then(() => Promise.all([saving, writing])).then(() => new Promise((resolve) => server.close(resolve)));
        return closing;
    }

    return { ready, close };
}

if (require.main === module) {
    process.umask(0o077);
    const service = startWidgetService();
    const stop = () => service.close();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    service.ready.catch((error) => {
        process.exitCode = 1;
        console.warn('PP DATA Widgets:', error.message);
        stop();
    });
}

module.exports = { startWidgetService };
