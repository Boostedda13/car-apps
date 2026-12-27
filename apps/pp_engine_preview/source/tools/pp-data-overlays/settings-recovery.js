'use strict';

const fs = require('fs');
const { promisify } = require('util');
const APP_ID = 'pp_engine_preview';
const APP_ROOT = '/var/opt/public/oap';

const open = promisify(fs.open);
const close = promisify(fs.close);
const fstat = promisify(fs.fstat);
const read = promisify(fs.read);
const readdir = promisify(fs.readdir);
const lstat = promisify(fs.lstat);
const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;
const ID8 = '/var/opt/mgu-deploy/id8';
const TRASH = ID8 + '/trash';
const PREINSTALLED = '/usr/lib/oap-mainapp21/preinstalled_apps/';
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/;
const SETTINGS_KEYS = ['diagnosticsEnabled', 'backgroundDiagnostics', 'language', 'units', 'scales', 'thresholds', 'fuelScale', 'mhdStrip', 'shiftPointEncouragement',
    'shiftDestination', 'shiftStartRpm', 'shiftOptimalRpm', 'clusterWidgets'];

const object = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
// BMW's persistence account and group own the two directories above the app homes.
const SYSTEM_UID = 8000;
const SYSTEM_GID = 903;
const appUid = (uid) => Number.isInteger(uid) && uid >= 12202 && uid < 65534;
const appHome = (uid) => APP_ROOT + '/oap_' + uid;
const archive = (version) => PREINSTALLED + APP_ID + '@' + version + '.tgz';
const statKey = (s) => [s.dev, s.ino, s.size, s.ctimeMs].join(':');
const none = () => ({ status: 'none' });
const retry = () => ({ status: 'retry' });

function requireEvidence(value) {
    if (!value) throw new Error('Invalid PP DATA update evidence');
}

function sameApp(entry) {
    return object(entry) && (entry.appId === undefined || entry.appId === APP_ID) && appUid(entry.userId);
}

function older(previous, current) {
    if (typeof previous !== 'string' || !VERSION.test(previous)) return false;
    const a = previous.split('.').map(Number);
    const b = current.split('.').map(Number);
    const first = a.findIndex((value, i) => value !== b[i]);
    return first >= 0 && a[first] < b[first];
}

function stampTime(name) {
    if (!STAMP.test(name)) return NaN;
    return Date.parse(name.replace(STAMP, '$1-$2-$3T$4:$5:$6.$7Z'));
}

// Walk from a trusted root. Pinned parent descriptors prevent a renamed directory or a
// symlink in a previous app home from redirecting a subsequent open outside the snapshot.
function reader(root, rootUid, managerUid, fileUid) {
    function trusted(stat, owners, groups = owners) {
        requireEvidence(owners.includes(stat.uid) && !(stat.mode & 0o002) &&
            (!(stat.mode & 0o020) || groups.includes(stat.gid)));
    }

    async function visit(file, bin, uid, callback) {
        const parts = file.split('/').filter(Boolean);
        const directories = parts.slice(0, -1);
        let fd = await open(root, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
        try {
            let current = '';
            for (const name of directories) {
                current += '/' + name;
                const next = await open('/proc/self/fd/' + fd + '/' + name, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
                await close(fd);
                fd = next;
                // Under the bin, ancestors of a moved file/home were created by root.
                // Only the moved home and its descendants retain the old app's ownership.
                const owners = [rootUid];
                const logical = bin ? current.slice(bin.length) : current;
                if (!bin && (current === APP_ROOT || current === '/var/opt/public' ||
                    current.indexOf(APP_ROOT + '/') === 0)) owners.push(fileUid(managerUid));
                if (uid && (logical === appHome(uid) || logical.indexOf(appHome(uid) + '/') === 0)) {
                    owners.push(fileUid(uid), fileUid(managerUid));
                }
                const system = !bin && (current === APP_ROOT || current === '/var/opt/public');
                trusted(await fstat(fd), system ? owners.concat(SYSTEM_UID) : owners,
                    system ? owners.concat(SYSTEM_GID) : owners);
            }
            return await callback('/proc/self/fd/' + fd + '/' + parts[parts.length - 1]);
        } finally { await close(fd); }
    }

    function regular(file, bin, uid, owners, callback) {
        return visit(file, bin, uid, async (name) => {
            const fd = await open(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
            try {
                const stat = await fstat(fd);
                requireEvidence(stat.isFile() && stat.nlink === 1);
                trusted(stat, owners);
                return await callback(fd, stat);
            } finally { await close(fd); }
        });
    }

    function json(file, bin, uid, owners, limit, metadata = false) {
        return regular(file, bin, uid, owners, async (fd, stat) => {
            requireEvidence(stat.size > 0 && stat.size <= limit);
            const buffer = Buffer.alloc(stat.size);
            let offset = 0;
            while (offset < buffer.length) {
                const chunk = await read(fd, buffer, offset, buffer.length - offset, offset);
                requireEvidence(chunk.bytesRead > 0);
                offset += chunk.bytesRead;
            }
            requireEvidence(statKey(await fstat(fd)) === statKey(stat));
            const text = buffer.toString('utf8');
            requireEvidence(buffer.equals(Buffer.from(text, 'utf8')));
            // Match the registry reader in config.js. Keep PP settings as
            // strict as the foreground storage reader, including UTF-8 checks.
            return JSON.parse(metadata ? text.replace(/^\ufeff/, '') : text, (key, value) => {
                requireEvidence(key !== '__proto__' && key !== 'constructor' && key !== 'prototype');
                return value;
            });
        });
    }

    return { json, regular,
        exists(file, uid) {
            return visit(file, '', uid, (name) => lstat(name).then(() => true)).catch((error) => {
                if (error.code === 'ENOENT') return false;
                throw error;
            });
        },
        bins() {
            return visit(TRASH, '', null, async (name) => {
                const fd = await open(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
                try {
                    trusted(await fstat(fd), [rootUid]);
                    const names = await readdir('/proc/self/fd/' + fd);
                    requireEvidence(names.length <= 64 && names.every((entry) => STAMP.test(entry)));
                    return names.sort();
                } finally { await close(fd); }
            });
        },
    };
}

// No path or identity comes from the socket request. The optional parameters adapt
// Linux paths and ownership to an isolated, unprivileged test filesystem.
function appSettingsReader({ root = '/', rootUid = 0, managerUid = 12201, fileUid = (uid) => uid } = {}) {
    const io = reader(root, rootUid, managerUid, fileUid);
    const registry = appHome(managerUid) + '/data/apps/' + APP_ID + '.json';
    const authorities = [rootUid, fileUid(managerUid)];
    const readEntry = (bin) => io.json(bin + registry, bin, managerUid, authorities, 65536, true);
    const readPackage = (bin, uid) => io.json(bin + appHome(uid) + '/source/package.json', bin, uid,
        authorities.concat(fileUid(uid)), 65536, true);
    const readSettings = (bin, uid) => io.json(bin + appHome(uid) + '/data/pp-settings.json', bin, uid, [fileUid(uid)], 32768);
    return { io, registry, readEntry, readPackage, readSettings };
}

function validPackage(pkg) {
    return object(pkg) && pkg.name === APP_ID && typeof pkg.version === 'string' && VERSION.test(pkg.version);
}

// A selected widget rechecks every five seconds. Report each failure once
// per service lifetime without disclosing JSON contents, paths or identifiers.
const profileWarnings = new Set();
function unavailable(stage, reason, subject = 'profile unavailable') {
    const issue = subject + ' at ' + stage + ' (' + reason + ')';
    if (profileWarnings.has(issue)) return;
    profileWarnings.add(issue);
    console.warn('PP DATA widget ' + issue);
}

const failureReason = (error) => error instanceof SyntaxError ? 'invalid JSON' : error.code || 'verification failed';

async function readCurrentDisplaySettings(options) {
    const { io, readEntry, readPackage, readSettings } = appSettingsReader(options);
    let stage = 'registry';
    try {
        const entry = await readEntry('');
        if (!sameApp(entry)) return unavailable(stage, 'invalid identity');
        const uid = entry.userId;
        stage = 'package';
        const pkg = await readPackage('', uid);
        if (!validPackage(pkg)) return unavailable(stage, 'invalid identity or version');
        stage = 'settings';
        const doc = await readSettings('', uid);
        if (!object(doc)) return unavailable(stage, 'invalid document');
        // The primary may predate a pending Off edit following a failed write.
        stage = 'journal';
        if (await io.exists(appHome(uid) + '/data/pp-settings-pending.json', uid)) {
            return unavailable(stage, 'pending edits');
        }

        // An update can replace the registered home while its preferences are being read.
        stage = 'package recheck';
        const active = await readPackage('', uid);
        if (!validPackage(active) || active.version !== pkg.version) return unavailable(stage, 'changed');
        stage = 'registry recheck';
        const current = await readEntry('');
        if (!sameApp(current) || current.userId !== uid) return unavailable(stage, 'changed');
        return doc;
    } catch (error) {
        return unavailable(stage, failureReason(error));
    }
}

async function recoverDisplaySettings(authorizedUid, options = {}) {
    if (!appUid(authorizedUid)) return none();
    const { rootUid = 0 } = options;
    const { io, registry, readEntry, readPackage, readSettings } = appSettingsReader(options);
    const local = appHome(authorizedUid) + '/data/pp-settings.json';
    const optional = (error) => { if (error.code !== 'ENOENT') throw error; };
    const record = (name) => io.json(ID8 + '/' + name, '', null, [rootUid], 256 * 1024).catch(optional);
    const fileStat = (path) => io.regular(path, '', null, [rootUid], (fd, stat) => stat);
    const recordState = async () => {
        const files = await Promise.all(['pending.json', 'last-apply.json'].map((name) => fileStat(ID8 + '/' + name).catch(optional)));
        return files.map((s) => s && statKey(s)).join('|');
    };
    let liveReady = false;
    try {
        const entry = await readEntry('');
        requireEvidence(sameApp(entry) && entry.userId === authorizedUid);
        const pkg = await readPackage('', authorizedUid);
        requireEvidence(validPackage(pkg));
        liveReady = true;
        if (await io.exists(local, authorizedUid)) return none();

        const evidence = await recordState();
        const pending = await record('pending.json');
        const last = await record('last-apply.json');
        if (pending !== undefined) requireEvidence(object(pending) && Array.isArray(pending.changes) &&
            (pending.unconfirmed === undefined || Array.isArray(pending.unconfirmed)));
        if (last !== undefined) requireEvidence(object(last) && Array.isArray(last.results));
        const own = (rows) => rows.filter((row) => object(row) && row.id === APP_ID);
        if (pending && own(pending.changes).length) return none();
        const kept = own(pending && pending.unconfirmed || []);
        const updates = own(last && last.results || []);
        const result = updates[updates.length - 1];
        if (result && (result.action !== 'install' || result.ok !== true || result.version !== pkg.version)) return none();

        let bin;
        let uid;
        let previous;
        let log;
        if (kept.length) {
            requireEvidence(kept.length === 1);
            const change = kept[0];
            uid = change.uid;
            previous = change.previous;
            requireEvidence(change.version === pkg.version && older(previous, pkg.version) && appUid(uid) &&
                change.line === uid + '=' + APP_ID &&
                typeof change.bin === 'string' && change.bin.indexOf(TRASH + '/') === 0 &&
                STAMP.test(change.bin.slice(TRASH.length + 1)));
            bin = change.bin;
            log = change.moved;
        } else {
            // Confirmation removes the pending entry but leaves the last apply result.
            // This log must show an actual upgrade. A clean install logs no displaced home.
            if (!result) return none();
            log = result.log;
            requireEvidence(Array.isArray(log) && log.includes(registry) && log.includes(archive(pkg.version)));
            const homes = log.filter((line) => typeof line === 'string' && /^\/var\/opt\/public\/oap\/oap_\d+$/.test(line));
            requireEvidence(homes.length === 1);
            uid = Number(homes[0].slice(homes[0].lastIndexOf('_') + 1));
            requireEvidence(appUid(uid));
            const bins = await io.bins();
            requireEvidence(bins.length > 0);
            const name = bins[bins.length - 1];
            bin = TRASH + '/' + name;
        }
        requireEvidence(Array.isArray(log) && log.includes(registry) && log.includes(appHome(uid)));
        // The installer creates the bin, atomically replaces the package, then records
        // completion. A later live uninstall/reinstall at the same version replaces it again.
        const placement = await fileStat(archive(pkg.version));
        const completed = result ? Date.parse(last.at) : (await fileStat(ID8 + '/pending.json')).ctimeMs;
        const placed = Math.floor(placement.ctimeMs);
        requireEvidence(stampTime(bin.slice(TRASH.length + 1)) <= placed && placed <= completed);
        const old = await readEntry(bin);
        requireEvidence(sameApp(old) && old.userId === uid);
        const source = await readPackage(bin, uid);
        requireEvidence(object(source) && source.name === APP_ID && older(source.version, pkg.version) &&
            (previous ? source.version === previous : log.includes(archive(source.version))));
        if (!previous) await io.regular(bin + archive(source.version), bin, null, [rootUid], () => true);
        const doc = await readSettings(bin, uid);
        requireEvidence(object(doc) && SETTINGS_KEYS.some((key) => Object.prototype.hasOwnProperty.call(doc, key)));

        // Check identity and placement again after the reads. The app also performs a
        // no-clobber local write, so edits that race the response take precedence.
        const now = await readEntry('');
        const active = await readPackage('', authorizedUid);
        if (!sameApp(now) || now.userId !== authorizedUid || active.name !== APP_ID || active.version !== pkg.version) return retry();
        if (statKey(placement) !== statKey(await fileStat(archive(pkg.version))) || evidence !== await recordState()) return retry();
        if (await io.exists(local, authorizedUid)) return none();
        return { status: 'found', settings: doc };
    } catch (error) {
        if (error.code === 'ENOENT') return liveReady ? none() : retry();
        if (['EIO', 'ESTALE', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOMEM'].includes(error.code)) return retry();
        return none();
    }
}

// Prefer the firmware-generated client installed for PP DATA. Never accept a
// path, interface or method from a shortcut, an app socket or user settings.
async function installedTasu(options = {}) {
    const { io, readEntry, readPackage } = appSettingsReader(options);
    const { rootUid = 0, managerUid = 12201, fileUid = uid => uid } = options;
    const filename = 'com_harman_infotainment_systemfunctions_tasu_tasu_InternalTasu.json';
    let stage = 'registry';
    // The reader then generates the schema from the firmware instead.
    function rejected(reason) {
        unavailable(stage, reason, 'TASU schema not used');
        return null;
    }
    try {
        const entry = await readEntry('');
        if (!sameApp(entry)) return rejected('invalid identity');
        const uid = entry.userId;
        stage = 'package';
        if (!validPackage(await readPackage('', uid))) return rejected('invalid identity or version');
        stage = 'interface';
        const config = await io.json(appHome(uid) + '/someipInterfaces/' + filename, '', uid,
            [rootUid, fileUid(managerUid)], 262144, true);
        if (!object(config) || Number(config.serviceId) !== 0xf8a6 ||
            !config.methods || !config.methods.sendTasuRequest) return rejected('unexpected contents');
        stage = 'registry recheck';
        const current = await readEntry('');
        if (!sameApp(current) || current.userId !== uid) return rejected('changed');
        return config;
    } catch (error) { return rejected(failureReason(error)); }
}

module.exports = { recoverDisplaySettings, readCurrentDisplaySettings, installedTasu };
