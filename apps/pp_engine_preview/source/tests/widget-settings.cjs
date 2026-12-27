'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readWidgetSettings } = require('../tools/pp-data-overlays/widget-settings');

const registry = 'var/opt/public/oap/oap_12201/data/apps/pp_engine_preview.json';
const home = 'var/opt/public/oap/oap_13001';
const pkg = home + '/source/package.json';
const settings = home + '/data/pp-settings.json';
const defaults = { language: 'en', shiftDestination: 'head-unit',
    shiftPointEncouragement: false, shiftStartRpm: 6000, shiftOptimalRpm: 7200,
    widgets: ['ppdata', 'ppfuel', 'ppboost', 'ppheat', 'ppknock', 'pppull'] };
const preferences = { units: 'sae', language: 'es', scales: { boost: 3.15, rpm: 9500 }, mhdStrip: true,
    shiftDestination: 'both', shiftPointEncouragement: true, shiftStartRpm: 6400, shiftOptimalRpm: 7800 };

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-widget-settings-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = (name) => path.join(root, name);
    const write = (name, value) => {
        fs.mkdirSync(path.dirname(file(name)), { recursive: true });
        fs.writeFileSync(file(name), JSON.stringify(value), { mode: 0o600 });
    };
    write(registry, { appId: 'pp_engine_preview', userId: 13001 });
    write(pkg, { name: 'pp_engine_preview', version: '0.2.57' });
    write(settings, preferences);
    const uid = process.getuid();
    return { file, write, read: () => readWidgetSettings({ root, rootUid: uid, fileUid: () => uid }) };
}

test('reads only the widget display preferences and follows the current saved file', async (t) => {
    const f = fixture(t);
    assert.deepEqual(await f.read(), { ...defaults, language: 'es',
        shiftDestination: 'both', shiftPointEncouragement: true, shiftStartRpm: 6400, shiftOptimalRpm: 7800 });
    f.write(settings, { ...preferences, clusterWidgets: { ppfuel: false, ppheat: false, other: true } });
    assert.deepEqual((await f.read()).widgets, ['ppdata', 'ppboost', 'ppknock', 'pppull']);
    f.write(settings + '.tmp', { units: 'metric', language: 'en', scales: { boost: 5 }, shiftDestination: 'dash' });
    fs.renameSync(f.file(settings + '.tmp'), f.file(settings));
    assert.deepEqual(await f.read(), { ...defaults, shiftDestination: 'dash' });
    f.write(settings, { scales: { boost: 0.5, rpm: 9500 }, shiftPointEncouragement: true });
    assert.deepEqual(await f.read(), { ...defaults, shiftPointEncouragement: true, shiftOptimalRpm: 8550 });
});

test('defaults handle unavailable settings and invalid preference values', async (t) => {
    const f = fixture(t);
    for (const bad of ['3.5', 0.49, 5.01, null]) {
        f.write(settings, { units: 'auto', language: 'fr', scales: { boost: bad }, shiftDestination: 'anywhere',
            shiftStartRpm: 9500, shiftOptimalRpm: 6000 });
        assert.deepEqual(await f.read(), defaults);
    }
    f.write(settings, { ...preferences, unrelated: 'x'.repeat(32768) });
    assert.deepEqual(await f.read(), defaults);
    fs.unlinkSync(f.file(settings));
    assert.deepEqual(await f.read(), defaults);
});

test('rejects unexpected app identities and linked or writable settings paths', async (t) => {
    const f = fixture(t);
    f.write(registry, { appId: 'another_app', userId: 13001 });
    assert.deepEqual(await f.read(), defaults);
    f.write(registry, { userId: 13001 });
    f.write(pkg, { name: 'another_app', version: '0.2.57' });
    assert.deepEqual(await f.read(), defaults);
    f.write(pkg, { name: 'pp_engine_preview', version: '0.2.57' });
    fs.chmodSync(f.file(settings), 0o666);
    assert.deepEqual(await f.read(), defaults);
    fs.renameSync(f.file(settings), f.file('other-settings.json'));
    fs.chmodSync(f.file('other-settings.json'), 0o600);
    fs.symlinkSync(f.file('other-settings.json'), f.file(settings));
    assert.deepEqual(await f.read(), defaults);
    fs.unlinkSync(f.file(settings));
    fs.linkSync(f.file('other-settings.json'), f.file(settings));
    assert.deepEqual(await f.read(), defaults);
    fs.unlinkSync(f.file(settings));
    f.write(settings, preferences);
    assert.equal((await f.read()).language, 'es', 'the settings are valid before the home becomes a link');
    fs.renameSync(f.file(home), f.file('other-home'));
    fs.symlinkSync(f.file('other-home'), f.file(home));
    assert.deepEqual(await f.read(), defaults);
});

test('pending journals suppress optional display preferences without supplying permission',async t=>{
    const f=fixture(t);
    f.write(home + '/data/pp-settings-pending.json',{edits:[]});
    assert.deepEqual(await f.read(),defaults);
});

test('installed metadata accepts one UTF-8 BOM without bypassing validation or spamming the journal', async t => {
    const f = fixture(t);
    const warnings = [];
    t.mock.method(console, 'warn', message => warnings.push(message));
    for (const name of [registry, pkg]) {
        const file = f.file(name);
        fs.writeFileSync(file, '\ufeff' + fs.readFileSync(file, 'utf8'));
    }
    assert.equal((await f.read()).language, 'es');
    f.write(settings, {diagnosticsEnabled: false});
    assert.deepEqual(await f.read(),defaults);
    assert.deepEqual(warnings, []);
    fs.writeFileSync(f.file(pkg), '\ufeff\ufeff{"private":"do not log"}');
    for (let i = 0; i < 3; i++) assert.deepEqual(await f.read(), defaults);
    assert.deepEqual(warnings, ['PP DATA widget profile unavailable at package (invalid JSON)']);
    fs.writeFileSync(f.file(registry), '\ufeff{"constructor":1,"userId":13001}');
    assert.deepEqual(await f.read(), defaults);
    assert.equal(warnings[1], 'PP DATA widget profile unavailable at registry (verification failed)');
});

test('installed diagnostic configuration is pinned to the registered PP DATA home and service',async t=>{
    const f=fixture(t);
    const path=home+'/someipInterfaces/com_harman_infotainment_systemfunctions_tasu_tasu_InternalTasu.json';
    const { installedTasu }=require('../tools/pp-data-overlays/settings-recovery');
    const uid=process.getuid();
    const options={ root:f.file(''), rootUid:uid, fileUid:()=>uid };
    const config={serviceId:0xf8a6,methods:{sendTasuRequest:{id:1}}};
    assert.equal(await installedTasu(options),null);
    f.write(path,config);
    assert.deepEqual(await installedTasu(options),config);
    f.write(path,{...config,serviceId:1});
    assert.equal(await installedTasu(options),null);
});

test('a rejected installed schema says which check failed, once and without paths or identifiers', async t => {
    const f = fixture(t);
    const warnings = [];
    t.mock.method(console, 'warn', (text) => warnings.push(text));
    delete require.cache[require.resolve('../tools/pp-data-overlays/settings-recovery')]; // Forget earlier cases' warnings.
    const { installedTasu } = require('../tools/pp-data-overlays/settings-recovery');
    const uid = process.getuid();
    const options = { root: f.file(''), rootUid: uid, fileUid: () => uid };
    for (let i = 0; i < 3; i++) assert.equal(await installedTasu(options), null);
    assert.deepEqual(warnings, ['PP DATA widget TASU schema not used at interface (ENOENT)']);
    f.write(home + '/someipInterfaces/com_harman_infotainment_systemfunctions_tasu_tasu_InternalTasu.json', { serviceId: 1 });
    assert.equal(await installedTasu(options), null);
    f.write(registry, { appId: 'another_app', userId: 13001 });
    assert.equal(await installedTasu(options), null);
    assert.deepEqual(warnings.slice(1), ['PP DATA widget TASU schema not used at interface (unexpected contents)',
        'PP DATA widget TASU schema not used at registry (invalid identity)']);
});

// Owners and modes listed on a G87 (head unit started 2026-12-26).
const G87 = {
    '/var/opt/public': [8000, 903, 0o710],
    '/var/opt/public/oap': [8000, 903, 0o770],
    '/var/opt/public/oap/oap_12201': [12201, 12201, 0o3770],
    '/var/opt/public/oap/oap_12201/data': [12201, 12201, 0o750],
    '/var/opt/public/oap/oap_12201/data/apps': [12201, 12201, 0o770],
    '/var/opt/public/oap/oap_12201/data/apps/pp_engine_preview.json': [12201, 12201, 0o660],
    '/var/opt/public/oap/oap_13001': [12201, 13001, 0o750],
    '/var/opt/public/oap/oap_13001/source': [12201, 13001, 0o750],
    '/var/opt/public/oap/oap_13001/source/package.json': [12201, 13001, 0o644],
    '/var/opt/public/oap/oap_13001/someipInterfaces': [12201, 13001, 0o750],
    '/var/opt/public/oap/oap_13001/someipInterfaces/com_harman_infotainment_systemfunctions_tasu_tasu_InternalTasu.json': [12201, 13001, 0o640],
};

test('the installed schema is accepted with the G87 folder owners and nothing looser', async (t) => {
    const f = fixture(t);
    const root = fs.realpathSync(f.file(''));
    const schema = { serviceId: 0xf8a6, methods: { sendTasuRequest: {} } };
    f.write(home + '/someipInterfaces/com_harman_infotainment_systemfunctions_tasu_tasu_InternalTasu.json', schema);
    let changed = {};
    const real = fs.fstat;
    t.mock.method(console, 'warn', () => {});
    t.mock.method(fs, 'fstat', (fd, callback) => real(fd, (error, stat) => {
        if (error) return callback(error);
        const name = '/' + path.relative(root, fs.readlinkSync('/proc/self/fd/' + fd));
        const [uid, gid, mode] = changed[name] || G87[name] || [0, 0, 0o755];
        callback(null, Object.assign(stat, { uid, gid, mode: (stat.mode & ~0o7777) | mode }));
    }));
    const module = require.resolve('../tools/pp-data-overlays/settings-recovery');
    delete require.cache[module];
    t.after(() => { delete require.cache[module]; });
    const { installedTasu } = require(module);
    assert.deepEqual(await installedTasu({ root }), schema);
    const oap = '/var/opt/public/oap';
    for (const [name, value] of [
        [oap, [8000, 903, 0o777]], [oap, [8001, 903, 0o770]], [oap, [8000, 904, 0o770]],
        [oap + '/oap_12201', [8000, 903, 0o770]],
        [oap + '/oap_12201/data/apps/pp_engine_preview.json', [8000, 903, 0o660]],
        [oap + '/oap_13001', [8000, 903, 0o750]], ['/var/opt', [8000, 903, 0o755]],
    ]) {
        changed = { [name]: value };
        assert.equal(await installedTasu({ root }), null, name + ' ' + value);
    }
});
