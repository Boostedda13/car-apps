'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');
const SettingsRecoveryClient = require('../package/data/settings-recovery-client');

const GREETING = { state: { count: 1, slots: [] } };
const OP = { op: 'recover-display-settings' };
const line = (message) => JSON.stringify(message) + '\n';
const reply = (status, settings) => ({ settingsRecovery: { status, settings } });

function fakeSocket() {
    return Object.assign(new EventEmitter(), {
        writes: [],
        setEncoding() {},
        write(text) { this.writes.push(JSON.parse(text)); },
        destroy() { this.destroyed = true; this.emit('close'); },
        receive(message) { this.emit('data', line(message)); },
    });
}

test('a single read on a real Unix socket accepts a fragmented recovery reply after the authorized greeting', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-prefs-socket-'));
    const file = path.join(dir, 'ctl.sock');
    const saved = { thresholds: { rpm: { alarm: 7313, alarmOff: true } }, language: 'es' };
    let connections = 0;
    let requestCount = 0;
    const server = net.createServer((socket) => {
        connections++;
        socket.setEncoding('utf8');
        socket.write(line(GREETING));
        let text = '';
        socket.on('data', (part) => {
            text += part;
            if (!text.includes('\n')) return;
            assert.deepEqual(JSON.parse(text), OP);
            requestCount++;
            const body = line(reply('found', saved));
            socket.write(line({ update: true, state: {} }) + body.slice(0, 15));
            setImmediate(() => socket.end(body.slice(15)));
        });
    });
    server.listen(file);
    await once(server, 'listening');
    const restored = new EventEmitter();
    const client = new SettingsRecoveryClient(() => true, (data) => {
        restored.emit('restore', data);
        return true;
    }, () => net.createConnection(file));
    t.after(async () => {
        client.close();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const result = once(restored, 'restore');
    client.resume();
    client.resume();
    assert.deepEqual(await result, [saved]);
    client.resume();
    assert.equal(requestCount, 1);
    assert.equal(connections, 1);
    assert.equal(client.done, true);
    assert.equal(client.timer, null);
});

test('missing, blocked, fresh and authoritative local state each take their own recovery path', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 12000 });
    const sockets = [];
    const applied = [];
    let needed = null;
    const client = new SettingsRecoveryClient(() => needed, (data) => { applied.push(data); return true; },
        () => { const socket = fakeSocket(); sockets.push(socket); return socket; });
    t.after(() => client.close());
    client.resume();
    assert.equal(sockets.length, 0, 'an unreadable or busy local file cannot open the socket');
    needed = true;
    t.mock.timers.tick(1000);
    const first = sockets[0];
    assert.deepEqual(first.writes, []);
    first.receive(GREETING);
    first.receive({ state: {}, update: true });
    assert.deepEqual(first.writes, [OP]);
    client.pause();
    first.receive(reply('found', { language: 'es' }));
    t.mock.timers.tick(600000);
    assert.deepEqual(applied, []);
    assert.equal(sockets.length, 1, 'background pauses the client and all retries');
    client.resume();
    sockets[1].receive(GREETING);
    needed = false;
    sockets[1].receive(reply('found', { language: 'es' }));
    assert.deepEqual(applied, [], 'a reappearing local file wins over the late reply');
    client.resume();
    assert.equal(sockets.length, 2);

    const fresh = fakeSocket();
    const newInstall = new SettingsRecoveryClient(() => true, (data) => { applied.push(data); return true; }, () => fresh);
    newInstall.resume();
    fresh.receive(GREETING);
    fresh.receive(reply('none'));
    assert.deepEqual(applied, [null]);
    assert.equal(newInstall.done, true);
});

test('malformed, old-companion and transient responses retry with a capped delay and a finite read budget', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 16000 });
    let current;
    let attempts = 0;
    let restores = 0;
    const client = new SettingsRecoveryClient(() => true, () => { restores++; return false; },
        () => { attempts++; return (current = fakeSocket()); });
    t.after(() => client.close());
    client.resume();
    const failures = [
        (s) => s.receive(reply('none')), // No server greeting.
        (s) => { s.receive(GREETING); s.receive({ error: 'Unsupported' }); },
        (s) => { s.receive(GREETING); s.receive(reply('retry')); },
        (s) => { s.receive(GREETING); s.receive(reply('found', [])); },
        (s) => s.emit('data', '!'.repeat(65537)),
        (s) => s.emit('data', '{bad}\n'),
        (s) => { s.receive(GREETING); s.receive(reply('found', { language: 'es' })); },
        () => t.mock.timers.tick(4000),
    ];
    for (const [index, fail] of failures.entries()) {
        const socket = current;
        fail(socket);
        assert.equal(socket.destroyed, true);
        const backoff = Math.min(1000 * 2 ** index, 60000);
        t.mock.timers.tick(backoff - 1);
        assert.equal(attempts, index + 1);
        t.mock.timers.tick(1);
        assert.equal(attempts, index + 2);
    }
    assert.equal(restores, 1, 'only the valid found response reached local storage');
    client.close();
    client.resume();
    t.mock.timers.tick(120000);
    assert.equal(attempts, failures.length + 1);
});

async function foregroundApp(t, directory) {
    const filename = path.resolve(__dirname, '../src/main.js');
    const load = createRequire(filename);
    const packageRoot = path.resolve(__dirname, '../package');
    const source = path.join(directory, 'source');
    const screen = Object.assign(new EventEmitter(), { async updateResources() {} });
    const sockets = [];
    let app;
    class OnlineApp extends EventEmitter {
        constructor() {
            super();
            this.rhmiApplication = Object.assign(new EventEmitter(), {
                getByName: (name) => name === 'ENGINE' ? screen : null,
            });
            this.appDescription = { application: { entryPoints: [{}] } };
            app = this;
        }
        async start() {}
        async initialized() {}
        async destroyBundles() {}
        getEntryPoints() { return []; }
    }
    class TestRecovery extends SettingsRecoveryClient {
        constructor(needed, restore) {
            super(needed, restore, () => { const socket = fakeSocket(); sockets.push(socket); return socket; });
        }
    }
    class Dashboard {
        show() { this.client = { ready: true, visible: true }; }
        hide() { this.client = null; }
        pauseInput() {}
    }
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        __dirname: path.join(source, 'javascript'), console, process: { exit() {} }, setTimeout, clearTimeout,
        require(id) {
            if (id === 'oap-sdk/src/core/OnlineApp.js') return OnlineApp;
            if (id === 'oap-sdk/src/someip/someipBuilders') return {};
            if (id === path.join(source, 'renderer/dashboard.js')) return { EngineDashboard: Dashboard };
            if (id === path.join(source, 'data/settings-recovery-client.js')) return TestRecovery;
            return id.startsWith(source + '/') ? load(path.join(packageRoot, path.relative(source, id))) : load(id);
        },
    }, { filename });
    app.telemetry = { show() {}, hide() {} };
    await app.setup();
    t.after(() => app.stop());
    return { app, screen, sockets };
}

test('foreground startup retries unreadable storage locally, then resolves a returning file without opening a socket', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 7000 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-app-recovery-local-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'data/pp-settings.json');
    fs.mkdirSync(file, { recursive: true }); // Present path cannot be read as a settings file.
    const { app, screen, sockets } = await foregroundApp(t, dir);
    assert.equal(app.features.settingsStore.resolved, false);
    screen.emit('visible', { visible: true });
    assert.equal(sockets.length, 0);
    fs.rmdirSync(file);
    fs.writeFileSync(file, JSON.stringify({ language: 'es' }));
    t.mock.timers.tick(1000);
    assert.equal(sockets.length, 0);
    assert.equal(app.features.display.language, 'es');
    assert.equal(app.features.settingsStore.resolved, true);
    assert.equal(app.settingsRecovery.done, true);
});

test('the foreground app queries only a missing file, preserves new edits, drops late replies and stops on shutdown', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 9000 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-app-recovery-remote-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'data/pp-settings.json');
    fs.mkdirSync(file, { recursive: true });
    const { app, screen, sockets } = await foregroundApp(t, dir);
    screen.emit('visible', { visible: true });
    assert.equal(sockets.length, 0);
    fs.rmdirSync(file); // ENOENT after the transient local error.
    t.mock.timers.tick(1000);
    assert.equal(sockets.length, 1);
    sockets[0].receive(GREETING);
    assert.deepEqual(sockets[0].writes, [OP]);
    app.features.select('settings');
    app.features.action('settings:shift-point-encouragement');
    screen.emit('focus', { focus: false });
    assert.equal(sockets[0].destroyed, true);
    sockets[0].receive(reply('none'));
    t.mock.timers.tick(300);
    assert.equal(app.features.settingsStore.resolved, false);
    assert.equal(sockets.length, 1);
    screen.emit('focus', { focus: true });
    assert.equal(sockets.length, 2);
    sockets[1].receive(GREETING);
    sockets[1].receive(reply('found', { language: 'es', units: 'sae', thresholds: { rpm: { alarm: 7313 } } }));
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.language, 'es');
    assert.equal(saved.units, 'sae');
    assert.equal(saved.thresholds.rpm.alarm, 7313);
    assert.equal(saved.shiftPointEncouragement, true);
    assert.equal(app.features.display.shiftPointEncouragement, true);
    assert.equal(app.features.display.language, 'es');
    await app.stop();
    t.mock.timers.tick(120000);
    assert.equal(sockets.length, 2);
});

test('a regular dial draft survives a late backup and its committed value wins before recovery finishes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 12000 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-app-recovery-draft-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'data/pp-settings.json');
    fs.mkdirSync(path.dirname(file));
    const { app, screen, sockets } = await foregroundApp(t, dir);
    screen.emit('visible', { visible: true });
    sockets[0].receive(GREETING);
    const backup = { scales: { rpm: 8500 }, language: 'es' };
    app.features.select('settings');
    assert.equal(app.features.startDialEdit('rpm'), true);
    app.features.rotateDial(2);
    sockets[0].receive(reply('found', backup));
    t.mock.timers.tick(1000);
    assert.equal(sockets.length, 1, 'wait locally while a regular draft is still being edited');
    assert.equal(app.features.dialEdit.display.scales.rpm, 8002);
    app.features.finishDialEdit(true);
    t.mock.timers.tick(2000);
    sockets[1].receive(GREETING);
    sockets[1].receive(reply('found', backup));
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.scales.rpm, 8002);
    assert.equal(saved.language, 'es');

    const reopened = await foregroundApp(t, dir);
    reopened.screen.emit('visible', { visible: true });
    assert.equal(reopened.app.settingsRecovery, null, 'a valid existing local file skips recovery at startup');
    assert.deepEqual(reopened.sockets, []);
});
