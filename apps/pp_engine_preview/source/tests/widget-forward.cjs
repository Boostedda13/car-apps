const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const {createWidget} = require('../package/renderer/cluster-widget');

test('Foreground sends bounded samples on one connection, supports suspension and releases on exit', () => {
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

test('PP FUEL reads five words atomically, preserves page data and falls back on rejected or malformed batches', async () => {
    const {Features} = require('../package/data/features');
    const {Diagnostics, uds} = require('../package/data/diagnostics');
    const {FUEL_WORDS, IGNITION} = require('../package/data/cluster-signals');
    const good = Buffer.from([98,...FUEL_WORDS.flatMap((id,i)=>[id>>8,id&255,16,i])]);
    const wrong = Buffer.from(good);
    wrong[1] ^= 1;
    for (const bad of [[127,34,49],wrong,good.slice(0,-1),null,new Error('read failed')]) {
        const diagnostics = new Diagnostics();
        const state = {page:'fuel', clusterTarget:'ppfuel', diagnostics, uds(){}};
        const reads = () => Features.prototype.requests.call(state,Date.now());
        const batch = reads().find(r=>r.group);
        assert.deepEqual(batch.group,[0x5658,0x56c1,0x5889,0x5816,0x58f3]);
        assert.ok(!reads().some(r=>r.id===0x58f3));
        assert.ok(reads().some(r=>r.id===0x550d && !r.group));
        diagnostics.link = {silent:()=>false, readMany:async(ecu,ids)=>{
            assert.equal(ecu,18);
            assert.deepEqual(ids,FUEL_WORDS);
            return good;
        }};
        await diagnostics.poll(batch,0,Date.now(),true);
        const data = () => FUEL_WORDS.map(id=>diagnostics.reply(uds(id),Date.now(),6500)[4]);
        assert.deepEqual(data(),[0,1,2,3,4]);
        diagnostics.link.readMany = async()=>{ if (bad instanceof Error) throw bad; return bad; };
        await diagnostics.poll(batch,0,Date.now(),true);
        assert.deepEqual(data(),[0,1,2,3,4]);
        assert.deepEqual(reads().filter(r=>FUEL_WORDS.includes(r.id) && !r.group).map(r=>r.id),FUEL_WORDS);
        assert.equal(diagnostics.pending,false);
        assert.equal(diagnostics.retryAt,0);
        state.clusterTarget = 'ppdata';
        assert.equal(reads().find(r=>r.group).group,IGNITION);
        state.clusterTarget = null;
        assert.equal(reads().find(r=>r.id===0x58f3).interval,10000);
    }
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

test('Selected widgets share eligible tabs but never compete with Faults or Engine preview', t => {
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
        ['engine','ppdata',true,false], ['settings','ppdata',false,true], ['fuel','ppfuel',false,true],
        ['details','ppfuel',true,true], ['transmission','ppdata',false,true], ['faults','ppdata',false,false],
    ]) {
        f.select(page);
        f.clusterTarget = target;
        f.simulate = simulate;
        fast = undefined;
        f.update(readings({},page),{},Date.now());
        assert.equal(fast,expected);
    }
});

test('Both selected widgets receive fresh shared readings on each permitted page and submenu', t => {
    const fs = require('node:fs');
    const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'pp-widget-data-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    const {Features} = require('../package/data/features');
    const {readings} = require('../src/telemetry');
    const {key} = require('../package/data/diagnostics');
    const {IGNITION} = require('../package/data/cluster-signals');
    const f = new Features(() => {},dir);
    const now = Date.now();
    f.diagnostics.tick = (requests, at, preferred, fallback, fast) => {
        assert.equal(fast,true);
        if (f.page === 'details') {
            const priority = preferred.filter(Boolean).map(r => r.id);
            assert.ok(priority.includes(f.clusterTarget === 'ppfuel' ? 0x5658 : IGNITION[0]));
        }
        assert.equal(new Set(requests.map(key)).size,requests.length);
        if (f.clusterTarget === 'ppfuel') assert.equal(requests.find(r=>r.group && r.group.includes(0x58f3)).interval,500);
        for (const r of requests) {
            for (const id of r.group || [r.id]) {
                const bytes = id === 15 || id === 0x46 ? [65,id,id === 15 ? 74 : 60] :
                    [98,id>>8,id&255,...(IGNITION.includes(id) ? [0,50] : id===0x5889 ? [16,0] : [100,0])];
                f.diagnostics.records.set(key({...r,id}),{reply:Buffer.from(bytes),at});
            }
        }
    };
    for (const page of ['engine','fuel','transmission','details','settings','overlays']) {
        if (page === 'overlays') {
            f.overlays.open = true;
            f.overlays.view = () => ({});
        } else f.select(page);
        for (const target of ['ppdata','ppfuel']) {
            f.clusterTarget = target;
            f.diagnostics.records.clear();
            const data = f.update({...readings({},f.page),boostBar:1.2},{},now).widget;
            assert.equal(data.fuel,target==='ppfuel');
            if (data.fuel) assert.equal(data.lambda,1);
            else {
                assert.equal(data.boost,1.2);
                assert.equal(data.preBoost,1);
                assert.equal(data.heat,14);
                assert.deepEqual(data.angles,[5,5,5,5,5,5]);
            }
        }
    }
});

test('Unresolved settings pause foreground TASU until recovery, retired flags do not strand the app', async t => {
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
    assert(!app.action('settings:diagnostics'));
    assert.equal(app.restoreSettings({diagnosticsEnabled:false,mhdStrip:true}),true);
    assert.equal(diag.enabled,true);
    assert.equal(make().diagnostics.enabled,true);
    const tick = t.mock.method(diag,'tick',()=>{});
    app.select('fuel');
    draw();
    assert.equal(tick.mock.callCount(),1);
});

test('A busy TASU read cannot retry after a rapid queue suspension and resume', async t => {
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

test('foreground heartbeats carry no persistent widget control', () => {
    const sent = [];
    const socket = Object.assign(new EventEmitter(), {resume(){}, write(s){sent.push(JSON.parse(s));}, destroy(){}});
    const widget = createWidget(() => socket, () => 1000);
    widget.update(false);
    widget.update(false);
    assert.equal(sent.length,1);
    assert.equal('diagnosticsEnabled' in sent[0],false);
    assert(sent.every(m=>m.data===false));
    widget.close();
});

test('artwork relay strips unrelated app settings and never arms a widget',()=>{
    const sent=[];
    const socket=Object.assign(new EventEmitter(),{resume(){},write(s){sent.push(JSON.parse(s));},destroy(){}});
    const widget=createWidget(()=>socket);
    const artwork={language:'es',shiftDestination:'dash',shiftPointEncouragement:true,shiftStartRpm:6000,shiftOptimalRpm:7200};
    widget.update(false,{...artwork,enabled:true,simulate:true,mhdStrip:true});
    assert.deepEqual(sent[0].artwork,artwork);
    assert.equal(sent[0].data,false);
    widget.close();
});
