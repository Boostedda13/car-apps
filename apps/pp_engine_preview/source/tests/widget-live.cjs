'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { startWidget } = require('../tools/pp-data-overlays/widget');
const { createIntake } = require('../tools/pp-data-overlays/widget-intake');
const settle = () => new Promise(resolve => setImmediate(resolve));

test('Cluster selection owns the reader across app exit, parking and reconnect', async t => {
    t.mock.timers.enable({ apis:['setInterval','Date','setTimeout'], now:10000 });
    const children = [], frames = [];
    const client = Object.assign(new EventEmitter(), {
        backend:'id8',targets:'ppdata:2240x896',
        connect(){ this.emit('ready'); }, close(){this.closed=true;}, drop(){},
        image(options){assert.equal(options.remember,1);return 1;},
        pixels(ref, rects, pixels){ frames.push(pixels.length);return true; },
    });
    const widget = startWidget({open:()=>client,read:async()=>({}),spawn(){
        const child=Object.assign(new EventEmitter(),{connected:true, send(m, cb){this.last=m;cb();},
            disconnect(){this.connected=false;},kill(){}});
        children.push(child);return child;
    }});
    widget.offer();widget.offer();
    assert.equal(children.length,0);
    client.emit('target','ppdata','shown');
    await settle();
    const child=children[0];
    assert.ok(child.last.diagnosticUntil>Date.now());
    const app={};
    widget.receive(app,{at:Date.now(),data:{boost:1.6}});
    t.mock.timers.tick(125);
    assert.equal(child.last.diagnosticUntil,0);
    widget.leave(app);
    t.mock.timers.tick(125);
    assert.ok(child.last.diagnosticUntil>Date.now());
    assert.equal(child.connected,true);
    client.emit('target','ppdata','parked');
    assert.equal(child.connected,false);
    client.emit('target','ppdata','shown');
    assert.equal(children.length,1);
    child.emit('close');
    t.mock.timers.tick(125);
    assert.equal(children.length,2);
    client.emit('disconnected');
    assert.equal(children[1].connected,false);
    children[1].emit('close');
    widget.close();
    assert.ok(client.closed);
    assert.ok(frames.length);
});

function background(t, options = {}) {
    let at = 10000, receive;
    const calls = [];
    const proxy = {
        async init() {}, subscribeToAvailability(cb) { cb(true); },
        subscribe(s) { receive = s.onReceive; },
        callMethod(name, args) {
            assert.equal(name, 'sendTasuRequest');
            assert.equal(args.targetAddress, 18);
            assert.equal(args.sourceAddress, 242);
            assert.equal(args.udsDataLength, args.udsData.length);
            calls.push([args.serviceID, ...args.udsData]);
        }, shutdown() {},
    };
    const diag = createIntake({}, {buildProxy: async () => {
        if (options.ready) await options.ready;
        return proxy;
    }}, async (db, req) => ({
        [Object.keys(req)[0]]: {serviceId:0xf8a6, methods:{sendTasuRequest:{}}}
    }), () => at);
    t.after(() => diag.close());
    const sample = (rpm = 850) => {
        const data = {at, rpmAt:at, rpm, outside:options.outside, boost:2};
        diag.sample(data);
        return data;
    };
    const reply = (payload, ecu = 18) => receive({udsResponse:{data:[0,0,0,0,0,0,ecu,0,0,...payload]}});
    const advance = async (ms = 500, rpm = 850) => {
        at += ms;
        diag.allow(at+1000);
        const data = sample(rpm);
        await settle();
        return data;
    };
    return { sample, advance, reply, calls, diag };
}

test('DME reads require fresh RPM and a live lease, match echoes, leave FES boost intact and yield on app entry', async t => {
    const {sample, advance, reply, calls, diag} = background(t, {outside:20});
    sample(); diag.allow(11000); sample(0); await settle(); assert.equal(calls.length, 0);
    await advance(0);
    assert.deepEqual(calls[0], [34,66,5]);
    reply([98,66,5,100,0],24);
    reply([98,66,1,100,0]);
    await advance();
    assert.equal(calls.length,1);
    reply([98,66,5,100,0]);
    await advance();
    assert.deepEqual(calls[1], [34,66,1]);
    reply([98,66,1,100,0]);
    assert.equal(sample().preBoost,1);
    assert.equal(sample().boost,2);
    await advance(499);
    assert.equal(calls.length,2);
    await advance(1);
    assert.deepEqual(calls[2], [34,66,5]);
    reply([98,66,5,100,0]);
    await advance();
    assert.deepEqual(calls[3], [1,15]);
    reply([65,15,74]);
    assert.equal(sample().heat,14);
    diag.allow(0);
    assert.equal(sample().heat,undefined);
    assert.equal((await advance(100)).preBoost,null);
    assert.equal(calls.length,4);
});

test('Revoking lease before asynchronous proxy initialization finishes suppresses the request', async t => {
    let release;
    const ready = new Promise(resolve => { release = resolve; });
    const {advance, calls, diag} = background(t,{ready});
    await advance(0);
    diag.allow(0);
    release();
    await settle();
    assert.equal(calls.length,0);
});

for (const grouped of [true,false]) test('DME ignition and fallback readings, multi-DID accepted = ' + grouped, async t => {
    const {advance, reply, calls, sample} = background(t);
    const seen = new Set();
    for (let i = 0; i < 48; i++) {
        const n = calls.length;
        await advance();
        if (n === calls.length) continue;
        const [service,...ids] = calls[n];
        seen.add(ids.join(','));
        if (service === 1) reply([65,...ids,ids[0] === 15 ? 74 : 60]);
        else if (ids.length > 2) {
            assert.deepEqual(ids,[74,73,74,74,74,76,74,77,74,78,74,79]);
            if (!grouped) { reply([127,34,49]); continue; }
            const body = [98];
            for (let k = 0; k < ids.length; k+=2) body.push(ids[k], ids[k+1], 0, 50);
            reply([...body.slice(0,-3),99,0,50]);
            if (!sample().angles.every(v=>v===5)) assert.ok(sample().angles.every(v=>v===null));
            reply(body);
            assert.deepEqual(sample().angles,[5,5,5,5,5,5]);
        } else if (ids[0] === 85 && ids[1] === 13) reply([127,34,49]);
        else if (ids[0] === 85) reply([98,...ids,2]);
        else reply([98,...ids,0,50]);
    }
    assert.ok(seen.has('70') && seen.has('82'));
    assert.equal(sample().heat,14);
    assert.ok(sample().ethanol > 20);
    if (!grouped) for (const id of [73,74,76,77,78,79]) assert.ok(seen.has('74,' + id));
});

test('Timed out requests release the queue and a late pressure response cannot replace another read', async t => {
    const {advance, calls, reply, sample} = background(t);
    await advance(0);
    for (let i=0; i<3; i++) await advance();
    assert.equal(calls.length,1);
    await advance();
    assert.deepEqual(calls[1],[34,66,1]);
    reply([98,66,5,100,0]);
    reply([98,66,1,100,0]);
    assert.equal(sample().preBoost,null);
    await advance();
    assert.deepEqual(calls[2],[1,15]);
});

test('Fuel selection cancels engine replies, reads only fuel identifiers and keeps one global request gap', async t => {
    const {advance, reply, calls, diag, sample} = background(t);
    await advance(0);
    diag.setFuel(true);
    await advance(499);
    assert.equal(calls.length,1);
    await advance(1);
    reply([98,66,5,100,0]);
    assert.equal(sample().preBoost,undefined);
    for (const id of [0x5658,0x56c1,0x5889,0x5816,0x58f3,0x550d,0x52]) {
        const args = id > 255 ? [34,id>>8,id&255] : [1,id];
        assert.deepEqual(calls.at(-1), args);
        if (id === 0x550d) reply([127,34,49]);
        else if (id === 0x52) reply([65,82,51]);
        else reply([98,id>>8,id&255,16,0]);
        diag.setFuel(true);
        if (id !== 0x52) await advance();
    }
    assert.equal(sample().ethanol,20);
    assert.equal(sample().lambda,1);
    assert.equal(sample().lambdaTarget,1);
    assert.equal(Math.round(sample().rail),1188);
    assert.equal(Math.round(sample().railTarget),1188);
    assert.equal(Math.round(sample().lowPsi),59);
    diag.setFuel(false);
    await advance();
    assert.deepEqual(calls.at(-1), [34,66,5]);
    assert.equal(sample().ethanol,null);
});

test('A missed RPM tick pauses reads without erasing active data, a stopped engine clears it', async t => {
    const {advance, reply, calls, sample} = background(t);
    await advance(0);
    reply([98,66,5,100,0]);
    await advance();
    reply([98,66,1,100,0]);
    assert.equal((await advance(500,null)).preBoost,1);
    assert.equal(calls.length,2);
    assert.equal((await advance(250)).preBoost,1);
    assert.equal(calls.length,3);
    assert.equal(sample(0).preBoost,undefined);
    assert.equal(sample().preBoost,null);
});
