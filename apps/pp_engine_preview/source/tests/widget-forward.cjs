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
