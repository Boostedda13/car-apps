const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const {createWidget} = require('../package/renderer/cluster-widget');

test('Engine sends bounded samples on one connection, suspends diagnostics on other tabs and releases on exit', () => {
    let time = 0;
    const sent = [];
    const socket = Object.assign(new EventEmitter(), { resume() {}, write(s) { sent.push(JSON.parse(s)); },
        destroy() { this.destroyed = true; this.emit('close'); } });
    const widget = createWidget(() => socket, () => time);
    widget.update({boost: 1});
    widget.update({boost: 2});
    assert.equal(sent.length, 1);
    time = 260;
    widget.update(false);
    assert.equal(sent[1].op,'engine-widget');
    assert.equal(sent[1].data,false);
    widget.update(null);
    assert.ok(socket.destroyed);
});

test('Only live renderer selection enables foreground DME reads and they expire on disconnect', () => {
    let time = 0;
    const socket = Object.assign(new EventEmitter(), { resume() {}, write() {}, destroy() {} });
    const widget = createWidget(() => socket, () => time);
    widget.update({});
    assert(!widget.target());
    socket.emit('data', '{"state":{}}\n{"widgetTar');
    socket.emit('data', 'get":"ppfuel"}\n');
    assert.equal(widget.target(), 'ppfuel');
    time += 1200;
    assert(!widget.target());
    socket.emit('data', '{"widgetTarget":"ppdata"}\n');
    assert.equal(widget.target(), 'ppdata');
    socket.emit('close');
    assert(!widget.target());
});

test('Selected widget requests share the app queue and six matching angles decode together', async () => {
    const {Features} = require('../package/data/features');
    const {Diagnostics} = require('../package/data/diagnostics');
    const {decodeCluster, IGNITION} = require('../package/data/cluster-signals');
    const diagnostics = new Diagnostics();
    const state = { page:'engine', diagnostics, uds(){} };
    const reads = () => Features.prototype.requests.call(state,Date.now());
    assert(!reads().some(r => r.id === 0x4205));
    state.clusterTarget = 'ppfuel';
    assert(reads().some(r => r.id === 0x5658));
    assert(!reads().some(r => r.id === 0x4205));
    state.clusterTarget = 'ppdata';
    const grouped = reads().find(r => r.group);
    diagnostics.link = { silent:()=>false, readMany:async()=>Buffer.from([98,...IGNITION.flatMap((id,i)=>[id>>8,id&255,0,i*10])]) };
    await diagnostics.poll(grouped,0,Date.now());
    const values = decodeCluster((service,id,age)=>diagnostics.reply({service,id,ecu:18},Date.now(),age));
    assert.deepEqual(values.angles,[0,1,2,3,4,5]);
    diagnostics.link.readMany=async()=>[127,34,49];
    await diagnostics.poll(grouped,0,Date.now());
    assert.equal(reads().filter(r=>IGNITION.includes(r.id)).length,6);
    state.simulate=true;
    assert(!reads().some(r=>r.group || r.id === 0x4205));
});

test('Foreground widget shares one paced queue with Engine, and ordinary cadence returns immediately on deselection', async t => {
    const { Diagnostics, uds, obd } = require('../package/data/diagnostics');
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
    const diag = new Diagnostics();
    const sent = [];
    let pending = 0;
    async function reply(id, bytes) {
        pending++;
        assert.equal(pending, 1);
        sent.push([Date.now(), id]);
        await Promise.resolve();
        pending--;
        return bytes;
    }
    diag.link = {
        silent: () => false,
        read: (ecu, id) => reply(id, [98, id>>8, id&255, 1, 0]),
        physical: (ecu, sid, [id]) => reply(id, [65, id, 0]),
    };
    const boost = uds(0x4205, 250);
    const requests = [boost, uds(0x554c,750), obd(0x0f,5000), obd(0x46,5000), obd(0x05,5000)];
    const gear = uds(0xda2e, 3000, 0x18);
    for (let i = 0; i < 100; i++) {
        diag.tick(requests, Date.now(), [gear, boost], null, true);
        diag.tick(requests, Date.now(), [gear, boost], null, true);
        await new Promise(setImmediate);
        t.mock.timers.tick(100);
    }
    for (const r of requests.concat(gear)) assert.ok(sent.some(([,id]) => id === r.id));
    const times = sent.map(([at]) => at);
    const gaps = times.slice(1).map((v,i) => v - times[i]);
    assert.ok(gaps.every(ms => ms >= 150));
    assert.ok(gaps.some(ms => ms === 200));
    const before = sent.length;
    t.mock.timers.setTime(times.at(-1)+200);
    diag.tick([obd(0x63,5000)], Date.now());
    assert.equal(sent.length, before);
    t.mock.timers.tick(300);
    diag.tick([obd(0x63,5000)], Date.now());
    assert.equal(sent.length, before+1);
});

test('Only a live Engine visit with a selected PP widget enables accelerated diagnostic reads', t => {
    const fs = require('node:fs');
    const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'pp-widget-gate-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    const {Features} = require('../package/data/features');
    const {readings} = require('../src/telemetry');
    const f = new Features(() => {},dir);
    let fast;
    f.diagnostics.tick = (requests, now, preferred, fallback, widget) => { fast = widget; };
    for (const [page,target,simulate,expected] of [
        ['engine',null,false,false], ['engine','ppdata',false,true], ['engine','ppfuel',false,true],
        ['engine','ppdata',true,false], ['settings','ppdata',false,false], ['fuel','ppfuel',false,false],
    ]) {
        f.select(page);
        f.clusterTarget = target;
        f.simulate = simulate;
        fast = undefined;
        f.update(readings({},page),{},Date.now());
        assert.equal(fast,expected);
    }
});

test('Diagnostics off blocks all automatic and manual TASU routes until recovery and trusted re-enable', async t => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pp-diagnostics-gate-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    const {Features} = require('../package/data/features');
    const {readings} = require('../src/telemetry');
    const opened = t.mock.fn();
    const make = () => new Features(opened,dir,()=>null,()=>true,{recover:true});
    const app = make();
    const draw = () => app.update(readings({},app.page),{},Date.now());
    const diag = app.diagnostics;
    assert.equal(diag.enabled,false);
    draw();
    assert.equal(app.restoreSettings({diagnosticsEnabled:false,mhdStrip:true}),true);
    app.clusterTarget = 'ppdata';
    assert.equal(draw().engine.mhd,undefined);
    app.action('mhd:1:2');
    await app.mhd.checkMap();
    for (const page of ['fuel','transmission','details','faults']) {
        app.select(page);
        const frame = draw();
        if (page === 'faults') {
            assert.equal(frame.content.subtitle,'Diagnostics off');
            assert.ok(frame.content.faults.controls.every(c=>c.disabled));
            app.action('scan');
            app.action('clear-all');
            app.action('clear-confirm');
            assert.equal(app.faults.operation,null);
        }
    }
    await Promise.all([diag.scanFaults(), diag.clearFaults(18), diag.adjustMhd(1,2), diag.readMhdMap()]);
    assert.equal(opened.mock.callCount(),0);
    app.select('settings');
    app.action('settings:diagnostics');
    assert.equal(diag.enabled,true);
    assert.equal(make().diagnostics.enabled,true);
    const tick = t.mock.method(diag,'tick',()=>{});
    app.select('fuel');
    draw();
    assert.equal(tick.mock.callCount(),1);
    app.select('settings');
    app.action('settings:diagnostics');
    assert.equal(diag.enabled,false);
    assert.equal(make().diagnostics.enabled,false);
    const sync = t.mock.method(app.settingsStore,'sync',()=>false);
    app.action('settings:diagnostics');
    assert.equal(diag.enabled,false,'an unsaved enable must not open the gate');
    sync.mock.restore();
    app.flushSettings();
    assert.equal(diag.enabled,true);
});

test('A busy TASU read cannot retry across a rapid diagnostics Off and On', async t => {
    const {Diagnostics,obd} = require('../package/data/diagnostics');
    t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
    let sends = 0;
    const diag = new Diagnostics(async()=>({
        sendTasuResponse: {subscribe:async()=>{}},
        sendTasuRequest() { sends++; return 'APP_REQUEST_TEMPORARILY_NOT_ACCEPTED'; },
    }));
    const poll = diag.poll(obd(15,5000),diag.generation,Date.now());
    await new Promise(setImmediate);
    assert.equal(sends,1);
    diag.setEnabled(false);
    diag.setEnabled(true);
    t.mock.timers.tick(150);
    await poll;
    assert.equal(sends,1);
    assert.equal(diag.pending,false);
    assert.equal(diag.records.size,0);
    assert.equal(diag.retryAt,0);
});

test('diagnostic switch bypasses the sample interval even on the Settings tab', () => {
    const sent = [];
    const socket = Object.assign(new EventEmitter(), {resume(){}, write(s){sent.push(JSON.parse(s));}, destroy(){}});
    const widget = createWidget(() => socket, () => 1000);
    widget.update(false,true);
    widget.update(false,false);
    widget.update(false,false);
    widget.update(false,true);
    assert.deepEqual(sent.map(m=>m.diagnosticsEnabled),[true,false,true]);
    assert(sent.every(m=>m.data===false));
    widget.close();
});
