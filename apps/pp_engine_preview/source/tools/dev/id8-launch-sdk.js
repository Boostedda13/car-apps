'use strict';

// Node 8 preload for verify-id8-launch.cjs. Only the SDK and native HMI
// endpoints are simulated. The child process executes the installed runner.
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const scenario = process.env.PP_LAUNCH_SCENARIO;
const source = path.dirname(path.dirname(process.argv[1]));
const description = JSON.parse(fs.readFileSync(path.join(source, 'rhmiData/application.json'), 'utf8'));
const descriptor = description.application.entryPoints[0];
const uuid = descriptor.uuid;
const turn = () => new Promise((resolve) => setImmediate(resolve));

class OnlineApp extends EventEmitter {
    constructor() {
        super();
        this.appDescription = description;
        this.startReason = scenario === 'foreground' ? 'ENTRY_POINT' : 'BACKGROUND';
        this.acks = 0;
        this.entryAttempts = 0;
        this.opened = [];
        this.engine = Object.assign(new EventEmitter(), { updateResources: async () => {} });
        this.editor = Object.assign(new EventEmitter(), { updateResources: () => new Promise(() => {}) });
        this.entry = {
            getDescription: () => descriptor,
            init: async () => {},
            setAvailability: async (state) => { assert.equal(state, 'ENABLED'); this.available = true; },
            entryPoint: { setText: async () => {}, setIcon: async () => {} },
        };
        if (scenario !== 'no-rhmi') {
            this.rhmiApplication = Object.assign(new EventEmitter(), {
                getByName: (name) => {
                    if (name === 'ENGINE') return this.engine;
                    if (name === 'DIAL_EDITOR' && scenario === 'slow-editor') return this.editor;
                },
                mapEntryState: async (id, screen) => {
                    assert.strictEqual(id, uuid);
                    assert.strictEqual(screen, this.engine);
                    this.mapped = true;
                },
                openEntryState: async (id) => {
                    assert.strictEqual(id, uuid, 'foreign entry sent to HMI');
                    assert(this.mapped && this.available, 'tile opened before mapping and availability');
                    this.entryAttempts++;
                    if (scenario === 'expired-entry') throw new Error('INVALID_UUID');
                    if (scenario === 'rejected-entry' && this.entryAttempts === 1) throw new Error('HMI transport refused');
                    if (scenario === 'dismissed-entry') {
                        await new Promise((resolve, reject) => { this.rejectEntry = reject; });
                    }
                    this.opened.push('entry');
                },
                openState: async (state) => {
                    assert.strictEqual(state, this.engine, 'fallback must open the mapped native ENGINE state');
                    this.opened.push('ENGINE');
                },
            });
        }
    }

    getEntryPoints() { return [this.entry]; }
    getLastExecutedEntryPointUuid() { return this.lastUuid; }
    getVisibilityData() { return { visible: false, reason: scenario === 'visibility-reason' ? 'BOOKMARK' : undefined }; }
    async registerActive() {}
    async initialized() {
        this.acks++;
        if (scenario === 'late-uuid') this.lastUuid = uuid;
    }

    start() {
        setImmediate(() => exercise(this).then(() => console.log('PASS ' + scenario), (error) => {
            console.error(error.stack || error);
            process.exitCode = 1;
        }));
        return Promise.resolve();
    }
}

async function exercise(app) {
    const tap = () => app.emit('entryPointExecute', uuid);
    if (scenario === 'early-tap' || scenario === 'slow-editor' || scenario === 'fault-retry') tap();
    if (scenario === 'foreign-entry') {
        app.lastUuid = 'foreign-uuid';
        app.emit('entryPointExecute', app.lastUuid);
    }
    app.emit('initialized');
    await turn();
    assert.strictEqual(app.acks, 1, 'SDK never acknowledged initialization');
    if (scenario === 'no-rhmi') {
        assert.strictEqual(app.entryAttempts, 0);
        return;
    }
    assert(app.mapped && app.available, 'SDK did not register the installed tile');
    if (scenario === 'duplicate-tap') {
        tap();
        tap();
    } else if (scenario === 'warm-taps') {
        tap();
        await turn();
        tap();
    } else if (scenario === 'expired-entry' || scenario === 'rejected-entry' || scenario === 'dismissed-entry') {
        tap();
        await turn();
        if (scenario === 'rejected-entry') {
            assert.deepStrictEqual(app.opened, [], 'generic HMI refusal wrongly reported a successful open');
            tap();
        } else if (scenario === 'dismissed-entry') {
            assert.strictEqual(typeof app.rejectEntry, 'function', 'no outstanding explicit open to cancel');
            app.emit('changeVisibility', { visible: false });
            app.rejectEntry(new Error('INVALID_UUID'));
        }
    } else if (scenario === 'foreign-entry') app.emit('entryPointExecute', app.lastUuid);
    await turn();
    const expected = {
        'fault-retry': [1, ['entry']], 'slow-editor': [1, ['entry']], 'duplicate-tap': [1, ['entry']],
        'early-tap': [1, ['entry']], 'late-uuid': [1, ['entry']], foreground: [1, ['entry']],
        'visibility-reason': [1, ['entry']], 'warm-taps': [2, ['entry', 'entry']],
        background: [0, []], 'foreign-entry': [0, []],
        'expired-entry': [1, ['ENGINE']], 'rejected-entry': [2, ['entry']], 'dismissed-entry': [1, []],
    }[scenario];
    assert.deepStrictEqual([app.entryAttempts, app.opened], expected, 'wrong native activation for ' + scenario);

    if (app.opened.length) {
        // Use the linked main's paint path and installed renderer on the real
        // runtime; this offline gate makes no gauge requests or socket writes.
        assert(app.features && app.dashboard, 'installed data/renderer failed to initialize');
        app.features.diagnostics.tick = () => {};
        await app.paint({}, Date.now());
        const frame = app.dashboard.frame;
        assert.strictEqual(frame.page, 'engine');
        assert(frame.engine.mhd, 'stored MHD display setting was lost on launch');
        const { MetricGrid } = require(path.join(source, 'renderer/dashboard.js'));
        const grid = new MetricGrid(1);
        assert(grid.update(frame.engine, frame.pages, frame.language, null, { images: false }));
        assert(grid.recording.words().length > 0, 'installed Engine renderer did not draw a frame');
        if (scenario === 'fault-retry') await scanAfterLaunch(app);
    }
}

// The installed runner uses the real request queue and its actual timers.
// Only the transport, screen and telemetry sources are supplied here.
async function scanAfterLaunch(app) {
    const requests = [];
    let receive;
    app.features.diagnostics.connect = async () => ({
        sendTasuResponse: { subscribe(handler) { receive = handler; } },
        sendTasuRequest(request) {
            requests.push([request.targetAddress, request.serviceID, request.udsData.toString('hex')]);
            if (requests.length === 2) return 'APP_REQUEST_TEMPORARILY_NOT_ACCEPTED';
            const payload = request.serviceID === 0x22 ? '62f1500f2426' : '5902ff12b3040800010050';
            receive({ udsResponse: Buffer.from('000000000000120000' + payload, 'hex') });
            return 'REQUEST_PENDING';
        },
    });
    const { ContentGrid } = require(path.join(source, 'renderer/pages.js'));
    const grid = new ContentGrid(1);
    const headers = [];
    const draw = grid.recording.text.bind(grid.recording);
    grid.recording.text = (text, x, y, ...args) => {
        if (y === 166 && x < 1440) headers.push(text);
        return draw(text, x, y, ...args);
    };
    app.telemetry.show = () => {};
    app.telemetry.faultBlockReason = () => ({ text: 'Vehicle is moving', tone: 'warning' });
    app.screenVisible = true;
    app.dashboard.client = { ready: true, visible: true };
    app.dashboard.sendFrame = () => grid.update(app.dashboard.frame);
    assert(app.dashboard.onAction('page:faults'));
    await app.paint({}, Date.now());
    const faults = app.features.faults;
    assert(faults.operation, 'tab entry failed to start discovery');
    while (faults.operation) await new Promise((resolve) => setTimeout(resolve, 100));
    await app.paint({}, Date.now());
    assert.deepStrictEqual(requests, [[223, 34, 'f150'], [223, 25, '02ff'], [223, 25, '02ff']]);
    assert(headers.includes('Diagnostic service busy · retrying'));
    assert(!headers.includes('Ready to scan'));
    assert(faults.result.finished && faults.result.count === 1 && faults.result.codeCount === 2);
    const view = app.dashboard.frame.content.faults;
    assert.strictEqual(view.codes.length, 1);
    assert.strictEqual(view.codes[0].code, '12B304');
    assert(/heater|heating/i.test(view.codes[0].meaning));
    assert(grid.targets.some((target) => target.id === 'scan'));
    assert(!grid.targets.some((target) => target.id === 'clear-unit'));
}

global.ppLaunchSdk = {
    OnlineApp,
    someip: { buildAndInitTypedProxy: async () => { throw new Error('No vehicle transport in launch fixture'); } },
};
