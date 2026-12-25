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
