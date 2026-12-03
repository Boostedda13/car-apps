'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { recoverDisplaySettings } = require('../tools/pp-data-overlays/settings-recovery');

const appId = 'pp_engine_preview';
const from = '0.2.30';
const to = '0.2.31';
const oldUid = 13001;
const newUid = 13003;
const deploy = '/var/opt/mgu-deploy/id8';
const appHome = (uid) => '/var/opt/public/oap/oap_' + uid;
const entry = appHome(12201) + '/data/apps/' + appId + '.json';
const pkg = (uid) => appHome(uid) + '/source/package.json';
const prefs = (uid) => appHome(uid) + '/data/pp-settings.json';
const oldSettings = { scales: { rpm: 8300 }, thresholds: { rpm: { alarm: 7481, alarmOff: true } },
    fuelScale: 2.625, units: 'sae', language: 'es', mhdStrip: true };

function queued(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-queued-recovery-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const onDisk = (logical) => path.join(root, logical);
    const write = (logical, value) => {
        const file = onDisk(logical);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    };
    const remove = (logical) => fs.rmSync(onDisk(logical), { recursive: true, force: true });
    const instant = new Date(Date.now() - 1000);
    const bin = deploy + '/trash/' + instant.toISOString().replace(/[-:.]/g, '');
    const packagePath = (version) => '/usr/lib/oap-mainapp21/preinstalled_apps/' + appId + '@' + version + '.tgz';
    const moved = [entry, appHome(oldUid), '/var/opt/personal/p1/oap/oap_' + oldUid,
        '/etc/vsomeip/' + oldUid + '_' + oldUid, packagePath(from)];
    const record = { id: appId, version: to, previous: from, uid: oldUid, line: oldUid + '=' + appId, bin, moved };
    const result = { id: appId, action: 'install', version: to, ok: true, log: moved.concat([packagePath(to)]) };
    const pending = () => write(deploy + '/pending.json', { changes: [], unconfirmed: [record] });
    const lastApply = () => write(deploy + '/last-apply.json', { at: new Date(Date.now() + 2).toISOString(), results: [result] });
    write(packagePath(to), 'staged app package');
    write(bin + packagePath(from), 'old package');
    write(entry, { userId: newUid, installationSource: 'PREINSTALLED' });
    write(pkg(newUid), { name: appId, version: to });
    write(bin + entry, { userId: oldUid, installationSource: 'PREINSTALLED' });
    write(bin + pkg(oldUid), { name: appId, version: from });
    write(bin + prefs(oldUid), oldSettings);
    fs.mkdirSync(onDisk(appHome(newUid) + '/data'), { recursive: true });
    pending();
    lastApply();
    const options = { root, rootUid: process.getuid(), fileUid: () => process.getuid() };
    return { root, onDisk, write, remove, bin, packagePath, record, result, pending, lastApply, options };
}

test('a queued PP DATA upgrade recovers only the previous registered home and never writes the new one', async (t) => {
    const f = queued(t);
    f.write(f.bin + prefs(oldUid + 5), { language: 'en' });
    f.write(f.bin + '/var/opt/personal/p1/oap/oap_' + oldUid + '/data/pp-settings.json', { units: 'metric' });
    const before = fs.readFileSync(f.onDisk(f.bin + prefs(oldUid)));
    const otherOwner = await recoverDisplaySettings(newUid + 1, f.options);
    assert.notEqual(otherOwner.status, 'found');
    assert.equal(otherOwner.settings, undefined);
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'found', settings: oldSettings });
    assert.deepEqual(fs.readFileSync(f.onDisk(f.bin + prefs(oldUid))), before);
    assert.deepEqual(fs.readdirSync(f.onDisk(appHome(newUid) + '/data')), []);
    f.write(prefs(newUid), { units: 'metric' });
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'none' });
    assert.deepEqual(JSON.parse(fs.readFileSync(f.onDisk(prefs(newUid)))), { units: 'metric' });
});

test('queued recovery refuses an unrelated or obsolete app installation', async (t) => {
    for (const alter of [
        (f) => f.write(pkg(newUid), { name: 'another_app', version: to }),
        (f) => f.write(pkg(newUid), { name: appId, version: '0.2.32' }),
        (f) => f.write(f.bin + entry, { userId: oldUid + 5, appId }),
        (f) => f.write(f.bin + pkg(oldUid), { name: 'another_app', version: from }),
        (f) => f.write(f.bin + pkg(oldUid), { name: appId, version: to }),
        (f) => f.remove(f.bin + entry),
        (f) => f.remove(f.bin + pkg(oldUid)),
    ]) {
        const f = queued(t);
        alter(f);
        assert.equal((await recoverDisplaySettings(newUid, f.options)).status, 'none');
    }
});

test('uninstall and fresh-install records never recover a previous installation’s preferences', async (t) => {
    for (const action of ['remove', 'fresh-install']) {
        const f = queued(t);
        f.remove(deploy + '/pending.json');
        f.result.action = action === 'remove' ? 'remove' : 'install';
        f.result.version = action === 'remove' ? null : to;
        f.result.log = action === 'remove' ? [entry, appHome(oldUid)] : [];
        f.lastApply();
        assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'none' });
    }
});

test('an unregistered new app or missing live package allows retry once MainApp finishes installing', async (t) => {
    const f = queued(t);
    f.remove(entry);
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'retry' });
    f.write(entry, { appId, userId: newUid });
    f.remove(pkg(newUid));
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'retry' });
    f.write(pkg(newUid), { name: appId, version: to });
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'found', settings: oldSettings });
});

test('after deploy confirms the update, its apply log, installed package and moved home still identify the matching backup', async (t) => {
    const f = queued(t);
    f.remove(deploy + '/pending.json');
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'found', settings: oldSettings });
    const placed = fs.statSync(f.onDisk(f.packagePath(to)));
    f.write(deploy + '/last-apply.json', { at: new Date(placed.ctimeMs - 1000).toISOString(), results: [f.result] });
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'none' },
        'the same target version installed again after this update must not inherit its backup');
    f.result.log = f.result.log.filter((p) => p !== appHome(oldUid));
    f.lastApply();
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'none' });
});

test('missing, corrupt or oversized archived preferences and untrusted links do not produce recovered settings', async (t) => {
    for (const alter of [
        (f) => f.remove(f.bin + prefs(oldUid)),
        (f) => f.write(f.bin + prefs(oldUid), '{"rpm":'),
        (f) => f.write(f.bin + prefs(oldUid), { language: 'x'.repeat(70000) }),
        (f) => f.write(f.bin + prefs(oldUid), []),
        (f) => fs.chmodSync(f.onDisk(f.bin + prefs(oldUid)), 0o666),
        (f) => { f.options.fileUid = (uid) => uid === oldUid ? process.getuid() + 1 : process.getuid(); },
        (f) => fs.linkSync(f.onDisk(f.bin + prefs(oldUid)), f.onDisk('/linked-preferences')),
        (f) => {
            f.write('/other-data/preferences.json', { language: 'en' });
            f.remove(f.bin + prefs(oldUid));
            fs.symlinkSync(f.onDisk('/other-data/preferences.json'), f.onDisk(f.bin + prefs(oldUid)));
        },
        (f) => {
            const oldHome = f.onDisk(f.bin + appHome(oldUid));
            const other = f.onDisk('/other-home');
            fs.renameSync(oldHome, other);
            fs.symlinkSync(other, oldHome);
        },
    ]) {
        const f = queued(t);
        alter(f);
        assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'none' });
    }
});

test('a traversing update record cannot select a different retained home', async (t) => {
    const f = queued(t);
    const elsewhere = '/elsewhere/backup';
    fs.mkdirSync(f.onDisk('/elsewhere'), { recursive: true });
    fs.renameSync(f.onDisk(f.bin), f.onDisk(elsewhere));
    f.record.bin = deploy + '/trash/../../../../..' + elsewhere;
    f.pending();
    assert.deepEqual(await recoverDisplaySettings(newUid, f.options), { status: 'none' });
});
