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
    widget.update({preBoost: 1});
    widget.update({preBoost: 2});
    assert.equal(sent.length, 1);
    time = 260;
    widget.update(false);
    assert.equal(sent[1].op,'engine-widget');
    assert.equal(sent[1].data,false);
    widget.update(null);
    assert.ok(socket.destroyed);
});

test('Every 100 ms Engine update reaches the widget', () => {
    let time = 0;
    const sent = [];
    const socket = Object.assign(new EventEmitter(), { resume() {}, write(s) { sent.push(s); }, destroy() {} });
    const widget = createWidget(() => socket, () => time);
    for (; time < 1000; time += 100) widget.update({ preBoost: 1 });
    assert.equal(sent.length, 10);
    widget.close();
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

test('Selected widget requests share the app queue, and boost and retard decode together', async () => {
    const {Features} = require('../package/data/features');
    const {Diagnostics} = require('../package/data/diagnostics');
    const {decodeCluster, BOOST_IDS} = require('../package/data/cluster-signals');
    assert.deepEqual(BOOST_IDS,[0x58dd,0x4536,0x4651,0x554c,0x4201]);
    const diagnostics = new Diagnostics();
    const state = Object.assign(Object.create(Features.prototype), { page: 'engine', diagnostics, uds() {} });
    const reads = () => Features.prototype.requests.call(state,Date.now());
    assert(!reads().some(r => r.id === 0x4205));
    state.clusterTarget = 'ppfuel';
    assert(reads().some(r => r.id === 0x5658));
    assert(!reads().some(r => r.id === 0x4205));
    state.clusterTarget = 'ppdata';
    const grouped = reads().find(r => r.group);
    diagnostics.link = { silent:()=>false, readMany:async()=>Buffer.from([98,88,221,100,0,69,54,0,0,70,81,64,0,85,76,254,66,1,100,0]) };
    await diagnostics.poll(grouped,0,Date.now());
    const values = decodeCluster((service,id,age)=>diagnostics.reply({service,id,ecu:18},Date.now(),age));
    assert.equal(values.retard,-0.75);
    assert.equal(diagnostics.reply({service:34,id:0x58dd,ecu:18},Date.now(),900).length,5);
    diagnostics.link.readMany=async()=>[127,34,49];
    await diagnostics.poll(grouped,0,Date.now());
    assert.equal(reads().filter(r=>BOOST_IDS.includes(r.id) && !r.group).length,5);
    state.simulate=true;
    assert(!reads().some(r=>r.group || r.id === 0x4205));
});

test('PP FUEL reads five words atomically, preserves page data and falls back on rejected or malformed batches', async () => {
    const {Features} = require('../package/data/features');
    const {Diagnostics, uds} = require('../package/data/diagnostics');
    const {FUEL_WORDS, BOOST_IDS} = require('../package/data/cluster-signals');
    const good = Buffer.from([98,...FUEL_WORDS.flatMap((id,i)=>[id>>8,id&255,16,i])]);
    const wrong = Buffer.from(good);
    wrong[1] ^= 1;
    for (const bad of [[127,34,49],wrong,good.slice(0,-1),null,new Error('read failed')]) {
        const diagnostics = new Diagnostics();
        const state = Object.assign(Object.create(Features.prototype), { page: 'fuel', clusterTarget:'ppfuel', diagnostics, uds() {} });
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
        assert.equal(reads().find(r=>r.group).group,BOOST_IDS);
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
    assert.ok(gaps.every(ms => ms >= 125));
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
        ['engine',null,false,true], ['transmission',null,false,false], ['engine','ppdata',false,true], ['engine','ppfuel',false,true],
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
    const f = new Features(() => {},dir);
    const now = Date.now();
    f.diagnostics.tick = (requests, at, preferred, fallback, fast) => {
        assert.equal(fast,true);
        if (f.page === 'details') {
            const priority = preferred.filter(Boolean).map(r => r.id);
            assert.ok(priority.includes(f.clusterTarget === 'ppfuel' ? 0x5658 : 0x58dd));
        }
        assert.equal(new Set(requests.map(key)).size,requests.length);
        if (f.clusterTarget === 'ppfuel') assert.equal(requests.find(r=>r.group && r.group.includes(0x58f3)).interval,500);
        for (const r of requests) {
            for (const id of r.group || [r.id]) {
                const bytes = id === 15 || id === 0x46 ? [65,id,id === 15 ? 74 : 60] :
                    [98,id>>8,id&255,...(id===0x554c ? [2] : id===0x5889 ? [16,0] : [100,0])];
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
            assert.equal(data.view,target);
            if (data.view === 'ppfuel') assert.equal(data.lambda,1);
            else {
                assert.ok(!('boost' in data), 'the car display boost never stands in');
                assert.equal(data.preBoost,1);
                assert.equal(data.intake,34);
                assert.equal(data.heat,14);
                assert.equal(data.retard,0.75);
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

test('artwork relay strips unrelated app settings and never arms a widget',()=>{
    const sent=[];
    const socket=Object.assign(new EventEmitter(),{resume(){},write(s){sent.push(JSON.parse(s));},destroy(){}});
    const widget=createWidget(()=>socket);
    const artwork={language:'es',shiftDestination:'dash',shiftPointEncouragement:true,shiftStartRpm:6000,shiftOptimalRpm:7200};
    widget.update(false,{...artwork,enabled:true,simulate:true,mhdStrip:true,diagnosticsEnabled:true});
    assert.deepEqual(Object.keys(sent[0]).sort(),['artwork','at','data','op']);
    assert.deepEqual(sent[0].artwork,artwork);
    assert.equal(sent[0].data,false);
    widget.close();
});

// Runs the real page scheduler and read queue against a DME that answers after a fixed delay.
async function cadence(t, page, target, { latency = 40, silent = [] } = {}) {
    const fs = require('node:fs');
    const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'pp-cadence-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { Features } = require('../package/data/features');
    const { readings } = require('../src/telemetry');
    let receive, open = 0;
    const seen = {}, sent = [];
    const f = new Features(async () => ({
        sendTasuResponse: { subscribe: async fn => { receive = fn; } },
        sendTasuRequest: async a => {
            const d = Array.from(a.udsData), id = d.length > 1 ? d[0] * 256 + d[1] : d[0];
            sent.push(Date.now());
            if (silent.includes(id)) return 'NO_ERROR';
            assert.equal(++open, 1, 'one request at a time');
            const body = a.serviceID === 1 ? [0x41, d[0], 1, 0, 0, 0, 0, 0, 0, 0, 0] : [0x62];
            if (a.serviceID !== 1) for (let i = 0; i < d.length; i += 2) body.push(d[i], d[i + 1], 16, ...(d[i] === 0x55 ? [] : [0]));
            setTimeout(() => {
                open--;
                (seen[id] = seen[id] || []).push(Date.now());
                receive({ errorCode: 'NO_ERROR', udsResponse: Buffer.from([0, 0, 0, 0, 0, 0, a.targetAddress, 0, 0, ...body]) });
            }, latency);
            return 'NO_ERROR';
        },
    }), dir);
    f.diagnostics.setEnabled(true);
    f.display.mhdStrip = false;
    f.page = page;
    f.clusterTarget = target;
    const raw = { rpm: 12000, speed: 0, outside: 120 };
    const began = Date.now(), paint = page === 'engine' ? 100 : 200;
    for (let ms = 0; ms < 40000; ms += 5) {
        if (ms % paint === 0) f.update(readings(raw, page), raw, Date.now(), null);
        for (let i = 0; i < 4; i++) await new Promise(setImmediate);
        t.mock.timers.tick(5);
    }
    f.clusterTarget = null;
    f.diagnostics.reset();
    const worst = id => {
        const at = (seen[id] || []).filter(ms => ms > began + 10000);
        return at.length < 2 ? Infinity : Math.max(...at.slice(1).map((ms, i) => ms - at[i]));
    };
    return { worst, seen, sent };
}

test('An open page cannot starve the selected widget and still refreshes its own reads', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
    const { FUEL_WORDS } = require('../package/data/cluster-signals');
    for (const page of ['engine', 'fuel', 'transmission', 'details', 'settings']) {
        const run = await cadence(t, page, 'ppdata');
        for (const [id, limit] of [[0x58dd, 500]]) {
            assert.ok(run.worst(id) <= limit, `${page} ${id.toString(16)}: ${run.worst(id)} ms`);
        }
        const gaps = run.sent.slice(1).map((ms, i) => ms - run.sent[i]);
        assert.ok(Math.min(...gaps) >= 125, page + ' gap ' + Math.min(...gaps));
        if (page === 'engine') for (const id of [0x05, 0x5c]) assert.ok(run.worst(id) <= 8000, 'page read ' + id + ': ' + run.worst(id));
        if (page === 'fuel') assert.ok(run.worst(0x5656) < 7000, 'fuel flow: ' + run.worst(0x5656));
        const fuel = await cadence(t, page, 'ppfuel');
        assert.ok(fuel.worst(FUEL_WORDS[0]) <= 900, `${page} fuel: ${fuel.worst(FUEL_WORDS[0])} ms`);
    }
});

test('Page reads the DME never answers back off while a widget is selected', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
    const run = await cadence(t, 'engine', 'ppdata', { silent: [0x70, 0x87, 0x5c, 0xa4] });
    const times = run.seen[0x58dd].filter(ms => ms > 1020000);
    const slow = times.slice(1).filter((ms, i) => ms - times[i] > 900).length;
    assert.ok(slow <= 4, slow + ' stalls in 20 seconds');
});

// The app reads the same MHD values through its own guarded queue.
const block = (ethanol, map) => [99, ethanol, ...Array(42).fill(7), map];
async function foregroundMhd(t, version, sensor) {
    const { Diagnostics, DME } = require('../package/data/diagnostics');
    const { REQUESTS, FUEL_REQUESTS, decodeCluster } = require('../package/data/cluster-signals');
    let receive;
    const sent = [];
    const diag = new Diagnostics(async () => ({
        sendTasuResponse: { subscribe: async fn => { receive = fn; } },
        sendTasuRequest(a) {
            sent.push([a.serviceID, ...a.udsData]);
            const body = a.serviceID === 0x23 ? (typeof sensor === 'function' ? sensor(a.udsData) : sensor) :
                [98, 241, 1, ...Array(17).fill(0), 8, 0, 0, 0x5c, 0x64, version, 0x82, 5];
            if (body) setImmediate(() => receive({ errorCode: 'NO_ERROR', udsResponse: Buffer.from([0, 0, 0, 0, 0, 0, 18, 0, 0, ...body]) }));
            return 'NO_ERROR';
        },
    }));
    t.after(() => diag.reset());
    const [request, map] = REQUESTS.filter(r => r.service === 0x23);
    assert.ok(request && FUEL_REQUESTS.some(r => r.service === 0x23 && r.id === request.id));
    const read = (r = request) => diag.poll(r, diag.generation, Date.now(), true);
    await read();
    const value = () => decodeCluster((service, id, age) => diag.reply({ ecu: DME, service, id }, Date.now(), age));
    return { diag, sent, read, value, request, map };
}

const READ_BLOCK = [35, 36, 176, 0, 96, 210, 0, 44], READ_ETHANOL = [35, 36, 176, 0, 96, 210, 0, 1];
test('The open app reads MHD ethanol and map together after one software check', async t => {
    const { sent, read, value, map, diag } = await foregroundMhd(t, 0x14, block(46, 2));
    const { key } = require('../package/data/diagnostics');
    assert.equal(value().ethanol, 46);
    assert.equal(value().map, 3);
    await read();
    await read(map);
    assert.deepEqual(sent, [[34, 241, 1], READ_BLOCK, READ_BLOCK]);
    assert.equal(diag.records.get(key(map)).next, Infinity, 'the block already holds the map');
});

test('The open app falls back to ethanol alone when the DME refuses the block', async t => {
    const { sent, read, value } = await foregroundMhd(t, 0x14, data => data[6] === 44 ? [127, 35, 49] : [99, 3]);
    await read();
    assert.equal(value().ethanol, 3);
    assert.equal(value().map, null);
    assert.deepEqual(sent, [[34, 241, 1], READ_BLOCK, READ_ETHANOL]);
});

test('The open app reads only the map on other known software', async t => {
    const { sent, value, diag, request, read, map } = await foregroundMhd(t, 0x0a, [99, 1]);
    const { key } = require('../package/data/diagnostics');
    assert.equal(value().ethanol, null);
    assert.deepEqual(sent, [[34, 241, 1]]);
    assert.equal(diag.records.get(key(request)).next, Infinity);
    await read(map);
    assert.equal(value().map, 2);
    assert.deepEqual(sent[1], [35, 36, 176, 0, 96, 253, 0, 1]);
});

test('Unanswered MHD memory reads cannot be mistaken for one another', async t => {
    const { sent, read, diag } = await foregroundMhd(t, 0x14, null);
    assert.equal(sent.length, 2);
    assert.ok(diag.mhdMapReadyAt > Date.now() + 5000);
    await read();
    assert.equal(await diag.readMhdMap(() => {}), undefined);
    assert.equal(sent.length, 2, 'the late reply window blocks both memory reads');
});

test('with no widget selected the app checks for a selection twice a second', () => {
    let time = 0;
    const sent = [];
    const socket = Object.assign(new EventEmitter(), { resume() {}, write(s) { sent.push(JSON.parse(s)); }, destroy() {} });
    const widget = createWidget(() => socket, () => time);
    for (; time < 5000; time += 100) widget.update(false);
    assert.ok(sent.length >= 9 && sent.length <= 11, sent.length + ' messages in five seconds');
    socket.emit('data', '{"widgetTarget":"ppdata"}\n');
    const before = sent.length;
    for (const end = time + 1000; time < end; time += 100) widget.update({ preBoost: 1 });
    assert.ok(sent.length - before >= 9, 'a selected widget gets every Engine update');
    widget.close();
});

test('The open app reads every widget in its groups and one by one once a group is refused', async () => {
    const { Features } = require('../package/data/features');
    const { Diagnostics } = require('../package/data/diagnostics');
    const { READS } = require('../package/data/cluster-signals');
    for (const [name, { requests, groups }] of Object.entries(READS)) {
        const diagnostics = new Diagnostics();
        const state = Object.assign(Object.create(Features.prototype), { page: 'settings', clusterTarget: name, diagnostics, uds() {} });
        const reads = () => Features.prototype.requests.call(state, Date.now());
        assert.deepEqual(reads().filter(r => r.group).map(r => r.group), groups, name);
        const ids = () => reads().flatMap(r => r.group || [r.id]).sort();
        const wanted = Array.from(new Set(requests.map(r => r.id))).filter(id => id !== 0x4205).sort();
        assert.deepEqual(ids().filter(id => wanted.includes(id)), wanted, name + ' asks for each reading once');
        diagnostics.link = { silent: () => false, readMany: async () => [127, 34, 49] };
        for (const read of reads().filter(r => r.group)) await diagnostics.poll(read, 0, Date.now(), true);
        assert.ok(!reads().some(r => r.group), name);
        assert.deepEqual(ids().filter(id => wanted.includes(id)), wanted, name + ' asks one by one');
    }
});

test('The open app reads cylinder timing at the address its software lists, sorted by cylinder', async t => {
    const { READS, TIMING_ID, decodeCluster } = require('../package/data/cluster-signals');
    const timing = [99, ...[0, -10, -20, -30, -40, -50].flatMap(v => [v & 255, v >> 8 & 255])];
    const { diag, sent, read } = await foregroundMhd(t, 0x14, data => data[6] === 12 ? timing : block(46, 2));
    const request = READS.ppknock.requests.find(r => r.id === TIMING_ID);
    await read(request);
    assert.deepEqual(sent.at(-1), [35, 36, 0x60, 0, 0x38, 0xbe, 0, 12]);
    const reply = (service, id, age) => diag.reply({ ecu: 18, service, id }, Date.now(), age);
    assert.deepEqual(READS.ppknock.decode(reply).cylinders, [0, -4, -2, -5, -1, -3]);
    assert.equal(decodeCluster(reply).ethanol, 46, 'the MHD values stay apart from the timing words');
    const other = await foregroundMhd(t, 0x0a, timing);
    await other.read(request);
    assert.ok(other.sent.every(call => call[0] !== 35), 'unlisted software is never asked');
});
