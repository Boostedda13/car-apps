'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { startWidget } = require('../tools/pp-data-overlays/widget');
const { createIntake } = require('../tools/pp-data-overlays/widget-intake');
const { helper, checkBackoff } = require('./support/helper-processes.cjs');
function mockReader() {
    return Object.assign(new EventEmitter(), { connected:true, send(m,cb){this.last=m;cb();},
        disconnect(){this.connected=false;this.emit('exit');}, kill(){} });
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('Cluster selection owns the reader across app exit, parking and reconnect', async t => {
    t.mock.timers.enable({ apis:['setInterval','Date','setTimeout'], now:10000 });
    const children = [], frames = [], readers = [];
    const client = Object.assign(new EventEmitter(), {
        backend:'id8',targets:'ppdata:2240x896',
        connect(){ this.emit('ready'); }, close(){this.closed=true;}, drop(){},
        image(options){assert.equal(options.remember,1);return 1;},
        pixels(ref, rects, pixels){ frames.push(pixels.length);return true; },
    });
    const widget = startWidget({spawnReader:()=>{const c=mockReader();readers.push(c);return c;},open:()=>client,read:async()=>({}),spawn(){
        const child=Object.assign(new EventEmitter(),{connected:true, send(m, cb){this.last=m;cb();},
            disconnect(){this.connected=false;},kill(){}});
        children.push(child);return child;
    }});
    widget.offer();widget.offer();
    assert.equal(children.length,0);
    client.emit('target','ppdata','shown');
    await settle();
    const child=children[0];
    assert.deepEqual(child.last,{fuel:false,shift:false});
    t.mock.timers.tick(125);
    assert.equal(readers.length,1);
    assert.ok(readers[0].last.until>Date.now());
    const app={};
    widget.receive(app,{at:Date.now(),data:{boost:1.6}});
    assert.equal(readers[0].connected,false);
    t.mock.timers.tick(125);
    assert.equal(readers.length,1);
    widget.leave(app);
    t.mock.timers.tick(125);
    await settle();
    t.mock.timers.tick(125);
    assert.equal(readers.length,2);
    assert.ok(readers[1].last.until>Date.now());
    widget.setEnabled(false);
    assert.equal(readers[1].connected,false);
    assert.equal(child.connected,false);
    assert.equal(widget.target(),null);
    child.emit('exit');
    t.mock.timers.tick(500);
    await settle();
    assert.equal(readers.length,2);
    widget.setEnabled(true);
    client.emit('target','ppdata','shown');
    t.mock.timers.tick(125);
    await settle();
    assert.equal(readers.length,3);
    assert.equal(children.length,2);
    client.emit('disconnected');
    assert.equal(children[1].connected,false);
    children[1].emit('exit');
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
    const diag = createIntake({serviceId:0xf8a6, methods:{sendTasuRequest:{}}}, {buildProxy: async () => {
        if (options.ready) await options.ready;
        return proxy;
    }}, () => at);
    t.after(() => diag.close());
    const sample = (rpm = 850) => {
        const data = {at, rpmAt:at, rpm, outside:options.outside, boost:2};
        diag.sample(data);
        return data;
    };
    const reply = (payload, ecu = 18) => {
        const bytes = [0,0,0,0,0,0,ecu,0,0,...payload];
        receive(options.wrapped ? {value:{udsResponse:{data:Object.assign({length:bytes.length},bytes)}}} :
            {udsResponse:{data:bytes}});
    };
    const advance = async (ms = 500, rpm = 850) => {
        at += ms;
        diag.allow(at+1000);
        const data = sample(rpm);
        await settle();
        return data;
    };
    return { sample, advance, reply, calls, diag, event: data => receive(data) };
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
    await advance(110);
    assert.equal(calls.length,2);
    // The owner ticks every 125 ms. A tick that lands a little early must not wait for the next one.
    await advance(12);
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

test('selected boost is read four times a second while the other gauges share the queue', async t => {
    const { advance, reply, calls } = background(t, { outside: 20 });
    await advance(0);
    const boost = [];
    let answered = 0;
    for (let tick = 0; tick < 240; tick++) {
        // Replies take 40 ms and every third tick lands 3 ms early.
        await advance(40);
        if (calls.length > answered) {
            answered = calls.length;
            const [service, ...ids] = calls.at(-1);
            if (service === 0x23) reply([0x7f, 0x23, 0x31]);
            else if (service === 1) reply([0x41, ids[0], 60]);
            else reply([0x62, ...(ids.length > 2 ? ids.reduce((out, id, i) => i % 2 ? [...out, id, 0, 80] : [...out, id], []) :
                [...ids, 60, ...(ids[0] === 0x55 ? [] : [0])])]);
            if (ids[0] === 0x42 && ids[1] === 5) boost.push(tick);
        }
        await advance(tick % 3 ? 86 : 83);
    }
    assert(boost.length >= 112 && boost.length <= 120, boost.length + ' boost reads in thirty seconds');
    assert(calls.length <= 241, 'never more than one request a tick');
    assert(calls.length >= 200, calls.length + ' requests in total');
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
    assert.deepEqual(calls.at(-1), [34,86,88,86,193,88,137,88,22,88,243]);
    reply([127,34,49]);
    await advance(125);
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

async function shiftCluster(t, destination, enabled = true) {
    t.mock.timers.enable({apis:['setInterval']});
    let now = 10000;
    const screens = {};
    const client = Object.assign(new EventEmitter(), {
        backend:'id8', targets:'ppdata:2240x896,ppfuel:2240x896',
        connect(){ this.emit('ready'); }, close(){},
        image({target}) { screens[target] = Buffer.alloc(600 * 440 * 4); return target; },
        pixels(target, rects, bytes) {
            let start = 0;
            for (const {y, h} of rects || [{y:0, h:440}]) {
                const end = start + h * 2400;
                bytes.copy(screens[target], y * 2400, start, end);
                start = end;
            }
            return true;
        },
    });
    const child = Object.assign(new EventEmitter(), {
        connected:true, send(message, cb){this.last = message; cb();},
        disconnect(){this.connected=false;}, kill(){},
    });
    const readers = [];
    const widget = startWidget({spawnReader(){ const c=mockReader(); readers.push(c); return c; },open:()=>client, spawn:()=>child, clock:()=>now,
        read:async()=>({shiftDestination:destination, shiftPointEncouragement:enabled,
            shiftStartRpm:6000, shiftOptimalRpm:7200})});
    const app = {};
    t.after(()=>{ widget.close(); child.emit('exit'); });
    const show = target => client.emit('target',target,'shown');
    const tick = (ms = 125) => { now += ms; t.mock.timers.tick(125); };
    const preview = frame => widget.receive(app, {at:now, data:{preview:frame}});
    const rpm = value => child.emit('message',{at:now, rpmAt:now, rpm:value, fuel:widget.target()==='ppfuel'});
    const gauges = () => assert.ok(screens[widget.target()].equals(
        require('../package/renderer/performance-widget').drawWidget({fuel:widget.target()==='ppfuel'})),
        'expected normal ' + widget.target() + ' gauges');
    async function picture(index) {
        const file = require('../package/data/shift-encouragement').FRAME_FILES[index];
        const raw = require('node:zlib').gunzipSync(require('node:fs').readFileSync(
            require('node:path').join(__dirname, '../package/renderer/shift-artwork', file)));
        const expected = Buffer.alloc(600 * 440 * 4);
        for (let y=0; y<384; y++) raw.copy(expected, (y+28)*2400+108*4, y*1536, (y+1)*1536);
        // Let real file reads and inflation finish without ageing the sample or preview.
        for (let i=0; i<100; i++) {
            tick(0);
            if (screens[widget.target()].equals(expected)) return;
            await require('node:timers/promises').setTimeout(5);
        }
        assert.fail('missing artwork ' + index + ' on ' + widget.target());
    }
    widget.offer();
    show('ppdata');
    await settle();
    tick(500);
    return {child, readers, show, tick, preview, rpm, picture, gauges, screens, leave:()=>widget.leave(app)};
}

for (const destination of ['dash','both']) test('Live shift art takes over and restores either selected widget on ' + destination, async t => {
    const c = await shiftCluster(t, destination);
    assert.equal(c.child.last.shift,true);
    for (const target of ['ppdata','ppfuel']) {
        c.show(target);
        for (let frame=0;frame<8;frame++) {
            c.rpm(6000 + Math.ceil(frame * 1200 / 7));
            await c.picture(frame);
        }
        c.tick(500);
        c.gauges();
        c.rpm(7200);
        await c.picture(7);
        c.rpm(5999);
        c.tick();
        c.gauges();
    }
});

for (const [destination, enabled] of [['dash',false],['head-unit',true]]) {
    test('No live shift takeover with ' + destination + ' and enabled=' + enabled, async t => {
        const c = await shiftCluster(t, destination, enabled);
        assert.equal(c.child.last.shift,false);
        for (const target of ['ppdata','ppfuel']) {
            c.show(target);
            c.rpm(7200);
            c.tick();
            c.gauges();
        }
    });
}

test('Stationary preview follows the selected widget, clears on motion, expiry and app exit', async t => {
    const c = await shiftCluster(t, 'head-unit', false);
    c.preview(0);
    await c.picture(0);
    c.show('ppfuel');
    assert.ok(c.screens.ppdata.every(v=>!v));
    await c.picture(0);
    c.preview(7);
    await c.picture(7);
    c.preview(null);
    c.tick();
    c.gauges();
    c.preview(3);
    await c.picture(3);
    c.tick(500);
    c.gauges();
    c.preview(5);
    await c.picture(5);
    c.leave();
    c.tick();
    c.gauges();
});

test('standalone reader qualifies missing CDS with OBD RPM and yields when native zero arrives', async t => {
    const {advance, calls, reply} = background(t, {wrapped:true});
    for (let i=0;i<6;i++) await advance(250,null);
    assert.deepEqual(calls, [[1,12]]);
    reply([65,12,13,72]);
    assert.equal((await advance(125,null)).rpm,850);
    assert.deepEqual(calls[1],[34,66,5]);
    reply([98,66,5,100,0]);
    await advance(125,null);
    reply([98,66,1,100,0]);
    assert.equal((await advance(125,null)).preBoost,1);
    const count = calls.length;
    await advance(125,0);
    for (let i=0;i<12;i++) await advance(250,null);
    assert.equal(calls.length,count);
});

test('fuel reads five words together, rejects a mismatched echo and refreshes without flicker', async t => {
    const {advance, calls, reply, diag} = background(t);
    diag.setFuel(true);
    let batches = 0;
    for (let i=0;i<81;i++) {
        const before = calls.length;
        const data = await advance(125);
        if (i) assert.equal(data.lambda,1);
        if (before === calls.length) continue;
        const ids = calls.at(-1).slice(1);
        if (ids.length === 2) { reply([98,...ids,50]); continue; }
        assert.equal(ids.length,10);
        const words = [98];
        for (let j=0;j<ids.length;j+=2) words.push(ids[j],ids[j+1],16,0);
        reply([...words.slice(0,-3),0,16,0]);
        reply(words);
        batches++;
    }
    assert.equal(batches,21);
});

test('silent foreground stops blocking a selected widget and a returning app reclaims it', async t => {
    const c = await shiftCluster(t, 'dash');
    c.preview(null);
    c.tick();
    assert.ok(c.readers.every(reader => !reader.connected));
    const count = c.readers.length;
    c.tick(5000);
    c.tick();
    assert.equal(c.readers.length, count + 1);
    assert.equal(c.readers.at(-1).connected, true);
    c.preview(null);
    c.tick();
    assert.equal(c.readers.at(-1).connected, false);
});

test('standalone boost and grouped ignition stay populated between successful cycles', async t => {
    const {advance, calls, reply} = background(t, {outside:18});
    let boost = 0, angles = 0;
    for (let i=0;i<160;i++) {
        const before = calls.length;
        const data = await advance(125);
        if (i >= 16) {
            assert.equal(data.preBoost,1);
            assert.deepEqual(data.angles,[5,5,5,5,5,5]);
        }
        if (before === calls.length) continue;
        const [service,...ids] = calls.at(-1);
        if (service === 1) reply([65,...ids,70]);
        else if (ids.length > 2) {
            const words = [98];
            for (let j=0;j<ids.length;j+=2) words.push(ids[j],ids[j+1],0,50);
            reply(words);
            angles++;
        } else if (ids[0] === 66) {
            if (ids[1] === 5) boost++;
            reply([98,...ids,100,0]);
        } else reply([98,...ids,1]);
    }
    assert(boost >= 70 && angles >= 30, '20 second mock run: ' + boost + ' charge, ' + angles + ' ignition');
});

test('an unanswered CDS probe keeps retrying with backoff and never dispatches measurements', async t => {
    const {advance,calls,reply} = background(t);
    for (let i=0;i<120;i++) await advance(500,null);
    assert.ok(calls.length >= 5 && calls.length <= 7, 'probes in one minute: ' + calls.length);
    assert.ok(calls.every(call => call.join() === '1,12'));
    const count = calls.length;
    for (let i=0;i<70 && calls.length===count;i++) await advance(500,null);
    assert.equal(calls.length,count+1);
    reply([65,12,13,72]);
    assert.equal((await advance(125,null)).rpm,850);
    assert.deepEqual(calls.at(-1),[34,66,5]);
});

test('a widget selected before engine start recovers without CDS or an app visit', async t => {
    const {advance,calls,reply} = background(t);
    for (let i=0;i<6;i++) await advance(250,null);
    assert.deepEqual(calls,[[1,12]]);
    reply([65,12,0,0]);
    for (let i=0;i<120;i++) {
        const count = calls.length;
        await advance(250,null);
        if (calls.length > count) reply([65,12,0,0]);
    }
    assert.ok(calls.length >= 5 && calls.length <= 8, 'stopped-engine probes in 30 s: ' + calls.length);
    assert.ok(calls.every(call => call.join() === '1,12'));
    const count = calls.length;
    for (let i=0;i<24 && calls.length===count;i++) await advance(250,null);
    reply([65,12,13,72]);
    assert.equal((await advance(125,null)).rpm,850);
    assert.deepEqual(calls.at(-1),[34,66,5]);
});

test('PP strip alone owns permission across missing profiles, late reads and app handoff',async t=>{
    t.mock.timers.enable({apis:['setInterval','setTimeout','Date'],now:10000});
    let opens=0, readers=0, release;
    const widget=startWidget({enabled:false,spawnReader(){readers++;return mockReader();},
        open(){
            opens++;
            return Object.assign(new EventEmitter(),{backend:'id8',targets:'ppdata:2240x896',
                connect(){this.emit('ready');this.emit('target','ppdata','shown');},
                close(){},image(){return 1;},pixels(){return true;}});
        },spawn:mockReader,read:()=>new Promise(resolve=>{release=resolve;})});
    t.after(()=>widget.close());
    widget.offer();
    assert.equal(opens,0);
    widget.setEnabled(true);
    await settle();
    assert.equal(readers,1);
    widget.setEnabled(false);
    release({diagnosticsEnabled:true});
    await settle();
    t.mock.timers.tick(6000);
    assert.equal(readers,1);
    const app={};
    widget.receive(app,{at:Date.now(),data:false});
    widget.setEnabled(true);
    await settle();
    release({diagnosticsEnabled:false});
    await settle();
    t.mock.timers.tick(250);
    assert.equal(readers,1);
    widget.leave(app);
    t.mock.timers.tick(125);
    assert.equal(readers,2);
    widget.setEnabled(false);
    assert.equal(widget.target(),null);
});

test('app handoff probes at once instead of waiting out the RPM backoff', async t => {
    const {advance, calls, reply, diag} = background(t);
    for (let i = 0; i < 80; i++) await advance(500, null);
    const count = calls.length;
    diag.allow(0);
    for (let i = 0; i < 6; i++) await advance(250, null);
    assert.equal(calls.length, count + 1);
    reply([65, 12, 13, 72]);
    assert.equal((await advance(125, null)).rpm, 850);
    assert.deepEqual(calls.at(-1), [34, 66, 5]);
});

test('selective TASU subscription follows availability and recovers from repeated timeouts', async t => {
    const links = [];
    let now = 10000, guarded = false;
    function invoke(fn) {
        guarded = true;
        try { return fn(); } finally { guarded = false; }
    }
    const native = {
        buildProxy() {
            assert(guarded);
            const link = {
                calls: [], closed: 0, subscriptions: 0,
                init() { assert(guarded); },
                subscribeToAvailability(cb) { assert(guarded); this.offer = cb; cb(links.length > 1); },
                isAvailable() { assert(guarded); return false; },
                subscribe(s) { assert(guarded); this.subscriptions++; this.emit = s.onReceive; },
                callMethod(_, args) { assert(guarded); this.calls.push(args); },
                shutdown() { assert(guarded); this.closed++; },
            };
            links.push(link);
            return link;
        },
    };
    const reader = createIntake({serviceId: 0xf8a6, methods: {sendTasuRequest: {}}}, native, () => now, invoke);
    t.after(() => reader.close());
    async function advance(ms) {
        for (let elapsed = 0; elapsed < ms; elapsed += 125) {
            now += 125;
            reader.allow(now + 1000);
            reader.sample({rpm: 850, rpmAt: now});
            await settle();
        }
    }
    await advance(500);
    const first = links[0];
    assert.equal(first.subscriptions, 0);
    assert.equal(first.calls.length, 0);
    first.offer(true);
    await advance(750);
    assert.equal(first.subscriptions, 1);
    assert.equal(first.calls.length, 1);
    first.offer(false);
    first.offer(true);
    await advance(1000);
    assert.equal(first.closed, 1);
    const second = links[1];
    assert.equal(second.subscriptions, 1);
    const answer = second.calls[0];
    first.emit({udsResponse: [0,0,0,0,0,0,18,0,0,answer.serviceID + 64,...answer.udsData,0,0]});
    first.offer(false);
    await advance(500);
    assert.equal(second.calls.length, 1);
    await advance(4500);
    assert.equal(second.calls.length, 2);
    assert.equal(second.closed, 1);
    assert.equal(links[2].subscriptions, 1);
    assert.equal(links[2].calls.length, 1);
    await reader.close();
    assert.equal(links[2].closed, 1);
});

test('partial updates keep recent readings independently without renewing gaps or keeping old peaks', () => {
    const hold = require('../tools/pp-data-overlays/widget').createContinuity();
    hold.merge({preBoost:2,angles:[1,2,3,4,5,6],heat:10},10000,10000);
    const partial = hold.merge({preBoost:0, angles:[null,-2,0,null,5,6]},10200,10200);
    assert.equal(partial.preBoost,0);
    assert.deepEqual(partial.angles,[1,-2,0,4,5,6]);
    assert.equal(partial.heat,10);
    assert.equal(hold.merge({},10500,10500).preBoost,0);
    assert.equal(hold.merge({},11100,11100).preBoost,null);
    assert.deepEqual(hold.merge({},11600,11600).angles,[null,-2,0,null,5,6]);
    assert.equal(hold.merge({},11600,11600).heat,null);
    hold.clear();
    assert.deepEqual(hold.merge({},11700,11700).angles,Array(6).fill(null));
    hold.merge({preBoost:12},11700,11700);
    assert.equal(hold.merge({boost:0},11800,11800).preBoost,null);
    assert.equal(hold.merge({},11900,11900).boost,0);
    assert.equal(hold.merge({},12700,12700).boost,null);
    hold.clear();
    hold.merge({fuel:true, lambda:0.85,rail:3000},12000,12000);
    const fuel = hold.merge({fuel:true, lambda:1},12125,12125);
    assert.equal(fuel.lambda,1);
    assert.equal(fuel.rail,3000);
    assert.equal(hold.merge({fuel:true},13000,13600).rail,null);
});

test('short gateway refusals release the queue after backoff without waiting for a timeout', async t => {
    const {advance, calls, event} = background(t);
    await advance(125);
    event({udsResponse:[0,0,127,0,33]});
    await advance(999);
    assert.equal(calls.length,1);
    await advance(1);
    assert.equal(calls.length,2);
    event({errorCode:2});
    await advance(1000);
    assert.equal(calls.length,3);
});

test('the independent reader only runs under a lease and ignores late replies after handoff', t => {
    const {diagnosticClient} = require('../tools/pp-data-overlays/widget');
    const {run} = require('../tools/pp-data-overlays/diagnostic-reader');
    const children = [], leases = [];
    let now = 10000;
    const client = diagnosticClient(() => {
        const child = mockReader(), wire = new EventEmitter();
        children.push(child);
        wire.connected = true;
        child.send = (message,cb) => {wire.emit('message',message);cb();};
        wire.send = (data,cb) => {child.emit('message',data);cb();};
        child.disconnect = () => {wire.connected = false;wire.emit('disconnect');};
        run(wire, { setFuel(fuel){ assert.equal(fuel,false); }, allow(until){leases.push(until);},
            sample(data){assert.equal(data.rpm,900);data.preBoost=1.25;} },()=>now,()=>child.emit('exit'));
        return child;
    },()=>now);
    t.after(()=>client.stop());
    client.sample(false,0,{});
    assert.equal(children.length,0);
    const result = client.sample(false,now+1000,{rpm:900,rpmAt:now});
    assert.equal(result.preBoost,1.25);
    now+=125;
    client.stop();
    assert.deepEqual(leases,[11000,0]);
    children[0].emit('message',{fuel:false,at:now,preBoost:9});
    assert.equal(client.sample(false,0,{}),undefined);
    assert.equal(children.length,1);
});

for (const installed of [true, false]) test('the real reader process survives a slow firmware generator, installed schema = ' + installed, async t => {
    const { fork } = require('node:child_process');
    const path = require('node:path');
    const { diagnosticClient } = require('../tools/pp-data-overlays/widget');
    const children = [];
    const client = diagnosticClient(() => {
        const child = fork(path.join(__dirname, '../tools/pp-data-overlays/diagnostic-reader.js'), [], {
            execArgv: ['-r', path.join(__dirname, 'support/bmw-reader-fakes.cjs')],
            env: { ...process.env, PP_GENERATOR_MS: '2000' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        children.push(child);
        child.send({ installedTasu: installed ? { serviceId: 0xf8a6, methods: { sendTasuRequest: {} } } : null });
        return child;
    }, Date.now);
    t.after(() => client.stop());
    const deadline = Date.now() + 10000;
    let live;
    while (!(live && Number.isFinite(live.preBoost))) {
        assert.ok(Date.now() < deadline, 'no measurement after ' + children.length + ' reader starts');
        const now = Date.now();
        live = client.sample(false, now + 1000, { rpm: 850, rpmAt: now, outside: 20 });
        await require('node:timers/promises').setTimeout(125);
    }
    assert.equal(children.length, 1);
});

test('a firmware without any TASU schema gets one steady explanation, not a restart loop', async t => {
    const { fork } = require('node:child_process');
    const path = require('node:path');
    const { diagnosticClient } = require('../tools/pp-data-overlays/widget');
    let starts = 0, live;
    const client = diagnosticClient(() => {
        starts++;
        const child = fork(path.join(__dirname, '../tools/pp-data-overlays/diagnostic-reader.js'), [], {
            execArgv: ['-r', path.join(__dirname, 'support/bmw-reader-fakes.cjs')],
            env: { ...process.env, PP_GENERATOR_MS: 'missing' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        child.send({ installedTasu: null });
        return child;
    }, Date.now);
    t.after(() => client.stop());
    const deadline = Date.now() + 5000;
    while (!(live && live.issue)) {
        assert.ok(Date.now() < deadline, 'no explanation after ' + starts + ' reader starts');
        const now = Date.now();
        live = client.sample(false, now + 1000, { rpm: 850, rpmAt: now, outside: 20 });
        await require('node:timers/promises').setTimeout(125);
    }
    assert.equal(live.issue, 'TASU config');
    assert.equal(starts, 1);
});

test('real helper processes restart after switching widgets and after returning from Maps', async t => {
    const { fork } = require('node:child_process');
    const { setTimeout: delay } = require('node:timers/promises');
    const helper = list => () => {
        const child = fork(require('node:path').join(__dirname, 'support/ipc-child.cjs'));
        list.push(child);
        return child;
    };
    const readers = [], workers = [];
    const client = Object.assign(new EventEmitter(), { backend: 'id8', targets: 'ppdata:2240x896,ppfuel:2240x896',
        connect() { this.emit('ready'); }, close() {}, image({ target }) { return target; }, pixels() { return true; } });
    const widget = startWidget({ open: () => client, read: async () => ({}),
        spawn: helper(workers), spawnReader: helper(readers) });
    t.after(() => widget.close());
    async function live(list, count, reason) {
        let answered = false;
        for (let i = 0; i < 120 && !answered; i++) {
            await delay(25);
            const child = list[count - 1];
            if (child && !child.watched) {
                child.watched = true;
                child.on('message', m => { if (m.at) child.answered = true; });
            }
            answered = !!(child && child.answered);
        }
        assert.ok(answered, reason + ': ' + list.length + ' started');
        assert.equal(list.filter(child => child.connected).length, 1, reason);
    }
    widget.offer();
    client.emit('target', 'ppdata', 'shown');
    await live(readers, 1, 'first reader');
    // The order the G87 cluster renderer reports.
    client.emit('target', 'ppfuel', 'shown');
    client.emit('target', 'ppdata', 'parked');
    await live(readers, 2, 'reader after PP DATA to PP FUEL');
    const app = {};
    widget.receive(app, { at: Date.now(), data: false });
    await delay(300);
    widget.leave(app);
    await live(readers, 3, 'reader after leaving PP DATA');
    client.emit('target', 'ppfuel', 'parked');
    await delay(300);
    client.emit('target', 'ppfuel', 'shown');
    await live(readers, 4, 'reader after Maps');
    await live(workers, 2, 'worker after Maps');
});

test('a passive worker that takes time to fork is kept', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
    const workers = [];
    const client = Object.assign(new EventEmitter(), { backend: 'id8', targets: 'ppdata:2240x896',
        connect() { this.emit('ready'); this.emit('target', 'ppdata', 'shown'); },
        close() {}, image() { return 1; }, pixels() { return true; } });
    let now = 10000;
    const widget = startWidget({ open: () => client, read: async () => ({}), spawnReader: mockReader, clock: () => now,
        spawn() { now += 40; const c = mockReader(); workers.push(c); return c; } });
    t.after(() => widget.close());
    widget.offer();
    for (let i = 0; i < 100; i++) { now += 125; t.mock.timers.tick(125); }
    assert.equal(workers.length, 1);
    assert.equal(workers[0].connected, true);
});

test('a stalled reader waits for queued leases but closes when its owner goes silent', t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { run } = require('../tools/pp-data-overlays/diagnostic-reader');
    const wire = Object.assign(new EventEmitter(), { connected: true, send(data, cb) { cb(); } });
    let now = 10000, finished = 0;
    run(wire, { setFuel() {}, allow() {}, sample() {} }, () => now, () => finished++);
    now += 4000;
    t.mock.timers.tick(500);
    assert.equal(finished, 0);
    wire.emit('message', { fuel: false, until: now + 1000 });
    for (let i = 0; i < 3; i++) { now += 500; t.mock.timers.tick(500); }
    assert.equal(finished, 0);
    for (let i = 0; i < 2; i++) { now += 500; t.mock.timers.tick(500); }
    assert.equal(finished, 1);
});

test('a reader gets its full startup allowance, then the shorter silence limit', t => {
    const { diagnosticClient } = require('../tools/pp-data-overlays/widget');
    const children = [];
    let now = 10000;
    const client = diagnosticClient(() => { const c = mockReader(); children.push(c); return c; }, () => now);
    t.after(() => client.stop());
    const pass = ms => { for (const end = now + ms; now < end;) { now += 125; client.sample(false, now + 1000, {}); } };
    client.sample(false, now + 1000, {});
    assert.equal(client.starting(), true);
    pass(15000);
    assert.equal(children[0].connected, true);
    children[0].emit('message', { fuel: false, at: now });
    assert.equal(client.starting(), false);
    pass(6250);
    assert.equal(children[0].connected, false);
    pass(6000);
    assert.equal(children.length, 2);
    pass(21000);
    assert.equal(children[1].connected, false);
});

test('the passive worker is not killed while the firmware generator is still loading', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 10000 });
    const workers = [];
    const client = Object.assign(new EventEmitter(), { backend: 'id8', targets: 'ppdata:2240x896',
        connect() { this.emit('ready'); this.emit('target', 'ppdata', 'shown'); },
        close() {}, image() { return 1; }, pixels() { return true; } });
    const widget = startWidget({ open: () => client, read: async () => ({}), spawnReader: mockReader,
        spawn() { const c = mockReader(); workers.push(c); return c; } });
    t.after(() => widget.close());
    widget.offer();
    t.mock.timers.tick(14500);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].connected, true);
    t.mock.timers.tick(7000);
    assert.equal(workers[0].connected, false);
});

test('a silent standalone reader gets a visible reason after four seconds', async t => {
    const c = await shiftCluster(t, 'head-unit', false);
    c.gauges();
    await require("node:timers/promises").setTimeout(150);
    c.tick(4000);
    assert.ok(c.screens.ppdata.equals(require('../package/renderer/performance-widget')
        .drawWidget({status:'Reader starting'})));
    await require("node:timers/promises").setTimeout(150);
    c.preview(null);
    c.tick();
    c.gauges();
});

function widgetTransport(t) {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { setTimeout: delay } = require('node:timers/promises');
    const { startWidgetService } = require('../tools/pp-data-overlays/widget-service');
    const { startWidget: startClient } = require('../tools/pp-data-overlays/widget-client');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-widget-ipc-'));
    const socketPath = path.join(root, 'ctl.sock');
    const settingsPath = path.join(root, 'settings.json');
    const dt = [];
    const state = [];
    let service;
    const client = startClient({ socketPath, onEnabled: (enabled) => state.push(enabled), pulseMs: 25, retryMs: 20, leaseMs: 1000 });
    async function launch(options = {}) {
        service = startWidgetService({ socketPath, settingsPath, tickMs: 10, leaseMs: 1000, ...options, create(init) {
            assert.equal(init.enabled, false);
            let active = false;
            return {
                setDisplay(value) { dt.push(['display',value]); },
                setEnabled(value) { active = value; dt.push(['enabled', value]); },
                offer() { assert.equal(active, true); dt.push(['offer']); },
                target() { return active ? 'ppdata' : null; },
                receive(peer, message) { dt.push(['receive', message]); },
                leave() { dt.push(['leave']); },
                close() { dt.push(['close']); },
            };
        } });
        await service.ready;
        return service;
    }
    async function until(predicate) {
        const end = Date.now() + 2000;
        while (!predicate()) {
            if (Date.now() > end) assert.fail('Widget transport did not reach expected state');
            await delay(10);
        }
    }
    t.after(async () => { client.close(); if (service) await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
    return { client, delay, dt, fs, launch, settingsPath, socketPath, state, until };
}

test('standalone widget owns one durable PP switch and reconnect never replays a toggle', async (t) => {
    const f = widgetTransport(t);
    const previous = await f.launch();
    assert.equal(f.fs.statSync(f.socketPath).mode & 0o777, 0o600);
    assert.equal(f.client.toggle(), false);
    assert.deepEqual(f.dt, []);
    f.client.offer();
    await f.until(() => f.state.length > 0);
    assert.deepEqual(f.state, [false]);
    assert.equal(f.fs.existsSync(f.settingsPath), false);
    assert.equal(f.client.toggle(), true);
    assert.equal(f.client.toggle(), false, 'a second toggle waits for an acknowledgment');
    await f.until(() => f.state.at(-1) === true);
    assert.equal(f.fs.statSync(f.settingsPath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(f.fs.readFileSync(f.settingsPath)), { enabled: true });
    assert.equal(f.client.target(), 'ppdata');

    await previous.close();
    await f.until(() => f.state.at(-1) === false);
    assert.equal(f.client.target(), null);
    assert.equal(f.client.toggle(), false);
    assert.deepEqual(JSON.parse(f.fs.readFileSync(f.settingsPath)), { enabled: true });
    const cut = f.dt.length;
    await f.launch();
    assert.deepEqual(f.dt.slice(cut), [], 'a saved On stays inactive until Overlays syncs');
    await f.until(() => f.state.at(-1) === true);
    assert.deepEqual(f.state, [false, true, false, true]);
    assert.equal(f.client.toggle(), true);
    await f.until(() => f.fs.existsSync(f.settingsPath) && JSON.parse(f.fs.readFileSync(f.settingsPath)).enabled === false);
    await f.until(() => f.state.at(-1) === false);
    assert.equal(f.client.target(), null);
});

test('periodic sync does not renew an app heartbeat and client loss disables its widget', async (t) => {
    const f = widgetTransport(t);
    await f.launch();
    f.client.offer();
    await f.until(() => f.state.length > 0);
    const app = {};
    f.client.receive(app, { at: Date.now(), data: { boost: 2.5 } });
    await f.until(() => f.dt.some(([event]) => event === 'receive'));
    await f.delay(110);
    assert.equal(f.dt.filter(([event]) => event === 'receive').length, 1);
    assert.equal(f.client.toggle(), true);
    await f.until(() => f.state.at(-1) === true);
    f.client.leave({});
    assert.ok(!f.dt.some(([event]) => event === 'leave'));
    f.client.leave(app);
    await f.until(() => f.dt.some(([event]) => event === 'leave'));
    f.client.close();
    await f.until(() => f.dt.at(-1)[0] === 'enabled' && f.dt.at(-1)[1] === false);
    assert.deepEqual(JSON.parse(f.fs.readFileSync(f.settingsPath)), { enabled: true });
});

test('an unsynced socket cannot toggle and a silent synced socket loses its lease', async (t) => {
    const f = widgetTransport(t);
    const net = require('node:net');
    const { once } = require('node:events');
    f.fs.writeFileSync(f.settingsPath, '{"enabled":true}', { mode: 0o600 });
    await f.launch({ leaseMs: 120 });
    assert.deepEqual(f.dt, []);
    const unbound = net.createConnection(f.socketPath);
    await once(unbound, 'connect');
    const rejected = once(unbound, 'close');
    unbound.write('{"op":"toggle","id":1,"was":true}\n');
    await rejected;
    assert.ok(!f.dt.some(([event]) => event === 'offer'));
    assert.deepEqual(JSON.parse(f.fs.readFileSync(f.settingsPath)), { enabled: true });

    const silent = net.createConnection(f.socketPath);
    await once(silent, 'connect');
    const closed = once(silent, 'close');
    silent.resume();
    silent.write('{"op":"sync","foreground":null}\n');
    await f.until(() => f.dt.some(([event]) => event === 'offer'));
    await closed;
    assert.deepEqual(f.dt.at(-1), ['enabled', false]);
});

test('a failed Off write removes the obsolete On setting before restarting', async (t) => {
    const f = widgetTransport(t);
    f.fs.writeFileSync(f.settingsPath, '{"enabled":true}', { mode: 0o600 });
    const previous = await f.launch();
    f.client.offer();
    await f.until(() => f.state.at(-1) === true);
    f.fs.mkdirSync(f.settingsPath + '.next');
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
    assert.equal(f.client.toggle(), true);
    await f.until(() => !f.fs.existsSync(f.settingsPath));
    await f.until(() => f.state.at(-1) === false);
    assert.equal(warnings.length, 1);
    await previous.close();
    const offset = f.state.length;
    await f.launch();
    await f.until(() => f.state.length > offset);
    assert.equal(f.state.at(-1), false);
});


test('Widget service remembers only committed shift preferences across a cold start',async t=>{
    const f=widgetTransport(t);
    const service=await f.launch();
    f.client.offer();
    await f.until(()=>f.state.length>0);
    const owner={};
    const artwork={language:'es',shiftDestination:'both',shiftStartRpm:5900,
        shiftOptimalRpm:7000,shiftPointEncouragement:true};
    f.client.receive(owner,{at:Date.now(),data:{preview:6},artwork:{...artwork,enabled:true}});
    await f.until(()=>f.dt.some(([op])=>op==='display'));
    f.client.leave(owner);
    await service.close();
    f.dt.length=0;
    await f.launch();
    assert.deepEqual(f.dt[0],['display',artwork]);
    assert.equal(f.fs.existsSync(f.settingsPath),false);
    assert.equal(f.client.target(),null);
});

const software = (version, program = [0, 0, 0x5c, 0x64]) => [98, 241, 1, ...Array(17).fill(0),
    1, 0, 0, 1, 2, 3, 4, 5, 8, ...program, version, 0x82, 5];
const ETHANOL_CAN = [35, 36, 176, 0, 96, 210, 0, 1];
async function ethanolRun(t, identity, sensor, fuel) {
    const { advance, reply, calls, sample, diag } = background(t);
    diag.setFuel(fuel);
    let last = null;
    for (let i = 0; i < 80; i++) {
        const n = calls.length;
        await advance(250);
        if (n !== calls.length) {
            const [service, ...ids] = calls[n];
            if (service === 35) reply(sensor);
            else if (service === 1) reply([65, ...ids, 60]);
            else if (ids[0] === 241) reply(identity);
            else if (ids[0] === 85) reply([98, ...ids, 51]);
            else if (ids.length > 2) reply([127, 34, 49]);
            else reply([98, ...ids, 0, 50]);
        }
        const value = sample().ethanol;
        if (Number.isFinite(value)) last = value;
    }
    return { last, sensor: calls.filter(c => c[0] === 35), identity: calls.filter(c => c[1] === 241) };
}

for (const fuel of [false, true]) test('MHD ethanol sensor replaces the BMW estimate on known software, fuel = ' + fuel, async t => {
    const run = await ethanolRun(t, software(0x14), [99, 46], fuel);
    assert.equal(run.last, 46);
    assert.equal(run.identity.length, 1);
    assert.ok(run.sensor.length > 1);
    for (const call of run.sensor) assert.deepEqual(call, ETHANOL_CAN);
});

test('A missing sensor or implausible byte keeps the BMW ethanol reading', async t => {
    for (const raw of [0, 101, 255]) assert.equal((await ethanolRun(t, software(0x14), [99, raw], false)).last, 20);
    const refused = await ethanolRun(t, software(0x14), [127, 35, 49], false);
    assert.equal(refused.last, 20);
    assert.equal(refused.sensor.length, 1);
});

test('Unknown DME software never receives the MHD memory read', async t => {
    for (const identity of [software(0x0a), software(0x14, [0, 0, 0x5d, 0x55]), [127, 34, 49]]) {
        const run = await ethanolRun(t, identity, [99, 46], false);
        assert.equal(run.sensor.length, 0);
        assert.equal(run.last, 20);
        assert.ok(run.identity.length <= 3);
    }
});

test('a standby freeze does not cost the widget its healthy reader', (t) => {
    t.mock.method(console, 'warn', () => {});
    const { diagnosticClient } = require('../tools/pp-data-overlays/widget');
    const readers = [];
    let now = 10000;
    const client = diagnosticClient(() => helper(readers), () => now);
    t.after(() => client.stop());
    const pass = (ms, answering) => {
        for (const end = now + ms; now < end;) {
            now += 125;
            if (answering) readers.at(-1).emit('message', { fuel: false, at: now, preBoost: 1 });
            client.sample(false, now + 1000, {});
        }
    };
    client.sample(false, now + 1000, {});
    pass(2000, true);
    now += 20000;
    client.sample(false, now + 1000, {});
    assert.equal(readers[0].connected, true, 'the first tick after a freeze keeps the reader');
    pass(1000, true);
    assert.equal(readers.length, 1);
    pass(6500, false);
    assert.equal(readers[0].connected, false, 'a reader that stays silent is still replaced');
});

const HELPERS = {
    'widget reader'(t, spawn) {
        const { diagnosticClient } = require('../tools/pp-data-overlays/widget');
        const client = diagnosticClient(spawn, Date.now);
        const timer = setInterval(() => client.sample(false, Date.now() + 1000, {}), 125);
        t.after(() => { clearInterval(timer); client.stop(); });
    },
    'widget worker'(t, spawn) {
        const layer = Object.assign(new EventEmitter(), { backend: 'id8', targets: 'ppdata:2240x896', close() {},
            connect() { this.emit('ready'); this.emit('target', 'ppdata', 'shown'); }, image: () => 1, pixels: () => true });
        const widget = startWidget({ open: () => layer, read: async () => ({}), spawn, spawnReader: () => helper([]) });
        t.after(() => widget.close());
        widget.offer();
    },
};

for (const [name, start] of Object.entries(HELPERS)) {
    test('a ' + name + ' process that keeps crashing restarts less and less often', t => checkBackoff(t, start));
}
