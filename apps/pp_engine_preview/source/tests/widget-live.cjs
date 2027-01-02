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
        image(){return 1;},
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
    assert.deepEqual(child.last,{view:'ppdata',shift:false});
    t.mock.timers.tick(125);
    assert.equal(readers.length,1);
    assert.ok(readers[0].last.until>Date.now());
    const app={};
    widget.receive(app,{at:Date.now(),data:{view:'ppdata',preBoost:1.6}});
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
        const data = {at, rpmAt:at, rpm, outside:options.outside};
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
    // Time passes without a tick of the owner.
    const wait = async ms => { at += ms; await settle(); };
    return { sample, advance, wait, reply, calls, diag, event: data => receive(data) };
}

// Boost, its deviation from the target, wastegate duty, average retard and air pressure answer in one
// reply. Retard is a single byte.
const BOOST = [34,88,221,69,54,70,81,85,76,66,1];
const boostReply = (retard = 2) => [98,88,221,100,0,69,54,0,0,70,81,64,0,85,76,retard,66,1,100,0];

test('DME reads require fresh RPM and a live lease, match echoes and yield on app entry', async t => {
    const {sample, advance, reply, calls, diag} = background(t, {outside:20});
    sample(); diag.allow(11000); sample(0); await settle(); assert.equal(calls.length, 0);
    await advance(0);
    assert.deepEqual(calls[0], BOOST);
    reply(boostReply(),24);
    reply([98,66,1,100,0]);
    reply([98,88,221,100,0]);
    reply(boostReply().slice(0,-4));
    reply(boostReply().map((byte,i) => i === 14 ? 77 : byte));
    await advance();
    assert.equal(calls.length,1);
    reply(boostReply(254));
    assert.equal(sample().retard,-0.75);
    assert.equal(sample().preBoost,1);
    await advance();
    assert.deepEqual(calls[1], [1,15]);
    reply([65,15,74]);
    assert.equal(sample().intake,34);
    assert.equal(sample().heat,14);
    // Nothing else is due, so boost is asked for again without a tick, 25 ms after the last request.
    await advance(24);
    assert.equal(calls.length,2);
    await advance(1);
    assert.deepEqual(calls[2], BOOST);
    reply(boostReply(254));
    diag.allow(0);
    assert.equal(sample().heat,undefined);
    assert.equal((await advance(100)).preBoost,null);
    assert.equal(calls.length,4, 'one new request with the new lease');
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

for (const grouped of [true,false]) test('DME boost, retard and fallback readings, multi-DID accepted = ' + grouped, async t => {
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
            assert.deepEqual([34,...ids],BOOST);
            if (!grouped) { reply([127,34,49]); continue; }
            reply(boostReply());
        } else if (ids[0] === 85 && ids[1] === 13) reply([127,34,49]);
        else if (ids[0] === 85) reply([98,...ids,2]);
        else reply([98,...ids,100,0]);
    }
    assert.equal(sample().preBoost,1);
    assert.equal(sample().retard,0.75);
    assert.ok(seen.has('70') && seen.has('82'));
    assert.equal(sample().heat,14);
    assert.ok(sample().ethanol > 20);
    assert.ok(!seen.has('66,5'), 'the spare boost reading stays out while 58DD answers');
    for (const id of ['88,221','69,54','70,81','85,76','66,1']) assert.equal(seen.has(id), !grouped);
});

test('Timed out requests release the queue and a late pressure response cannot replace another read', async t => {
    const {advance, calls, reply, sample} = background(t);
    await advance(0);
    for (let i=0; i<3; i++) await advance();
    assert.equal(calls.length,1);
    await advance();
    assert.deepEqual(calls[1],[34,66,1]);
    reply([98,88,221,100,0]);
    reply([98,66,1,100,0]);
    assert.equal(sample().preBoost,null);
    await advance();
    assert.deepEqual(calls[2],[34,88,221],'a group without an answer falls back to single reads');
});

test('boost takes every turn the other gauges leave free', async t => {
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
            else if (ids.length > 2) reply(boostReply());
            else reply([0x62, ...ids, 60, ...(ids[0] === 0x55 ? [] : [0])]);
            if (ids[0] === 0x58) boost.push(tick);
        }
        await advance(tick % 3 ? 86 : 83);
    }
    assert.ok(answered >= 240, 'every turn is used');
    assert(boost.length >= 215 && boost.length < 240, boost.length + ' boost reads in thirty seconds');
});

test('Fuel selection cancels engine replies, reads only fuel identifiers and keeps one global request gap', async t => {
    const {advance, reply, calls, diag, sample} = background(t);
    await advance(0);
    diag.setView('ppfuel');
    await advance(499);
    assert.equal(calls.length,1);
    await advance(1);
    reply([98,88,221,100,0]);
    assert.equal(sample().preBoost,undefined);
    assert.deepEqual(calls.at(-1), [34,86,88,86,193,88,137,88,22,88,243]);
    reply([127,34,49]);
    await advance(125);
    const seen = new Set();
    for (let turn = 0; turn < 20; turn++) {
        const [service, ...bytes] = calls.at(-1);
        const id = service === 1 ? bytes[0] : bytes[0] * 256 + bytes[1];
        assert.equal(bytes.length, service === 1 ? 1 : 2);
        seen.add(id);
        if (id === 0x550d) reply([127,34,49]);
        else if (id === 0x52) reply([65,82,51]);
        else reply([98,id>>8,id&255,16,0]);
        diag.setView('ppfuel');
        await advance(250);
    }
    seen.delete(0xf101); // the software check
    assert.deepEqual([...seen].sort((a, b) => a - b), [0x52,0x550d,0x5658,0x56c1,0x5816,0x5889,0x58f3]);
    assert.equal(sample().ethanol,20);
    assert.equal(sample().lambda,1);
    assert.equal(sample().lambdaTarget,1);
    assert.equal(Math.round(sample().rail),1188);
    assert.equal(Math.round(sample().railTarget),1188);
    assert.equal(Math.round(sample().lowPsi),59);
    diag.setView('ppdata');
    await advance();
    assert.deepEqual(calls.at(-1), BOOST);
    assert.equal(sample().ethanol,null);
});

test('A missed RPM tick pauses reads without erasing active data, a stopped engine clears it', async t => {
    const {advance, reply, calls, sample} = background(t);
    await advance(0);
    reply(boostReply());
    await advance();
    reply([65,15,74]);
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
        connect(){ this.emit('ready'); }, close(){}, drop(){},
        image({target}) { screens[target] = Buffer.alloc(820 * 440 * 4); return target; },
        pixels(target, rects, bytes) {
            let start = 0;
            for (const {y, h} of rects || [{y:0, h:440}]) {
                const end = start + h * 3280;
                bytes.copy(screens[target], y * 3280, start, end);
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
    const rpm = value => child.emit('message',{at:now, rpmAt:now, rpm:value, view:widget.target()});
    const gauges = () => assert.ok(screens[widget.target()].equals(
        require('../package/renderer/performance-widget').drawWidget({view:widget.target()})),
        'expected normal ' + widget.target() + ' gauges');
    async function picture(index) {
        const file = require('../package/data/shift-encouragement').FRAME_FILES[index];
        const raw = require('node:zlib').gunzipSync(require('node:fs').readFileSync(
            require('node:path').join(__dirname, '../package/renderer/shift-artwork', file)));
        const expected = Buffer.alloc(820 * 440 * 4);
        for (let y=0; y<384; y++) raw.copy(expected, (y+28)*3280+188*4, y*1536, (y+1)*1536);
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
    assert.deepEqual(calls[1],BOOST);
    reply(boostReply());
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
    diag.setView('ppfuel');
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
    assert.ok(batches >= 75, batches + ' of 81 turns read fuel');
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

test('standalone boost, retard and intake temperature stay populated between successful cycles', async t => {
    const {advance, calls, reply} = background(t, {outside:18});
    let boost = 0, intake = 0;
    for (let i=0;i<160;i++) {
        const before = calls.length;
        const data = await advance(125);
        if (i >= 16) {
            assert.equal(data.preBoost,1);
            assert.equal(data.retard,0.75);
            assert.equal(data.intake,30);
        }
        if (before === calls.length) continue;
        const [service,...ids] = calls.at(-1);
        if (service === 1) {
            if (ids[0] === 15) intake++;
            reply([65,...ids,70]);
        } else if (ids.length > 2) {
            reply(boostReply());
            boost++;
        } else if (ids[0] === 66) reply([98,...ids,100,0]);
        else reply([98,...ids,1]);
    }
    assert(boost >= 75 && intake >= 5, '20 second mock run: ' + boost + ' boost, ' + intake + ' intake');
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
    assert.deepEqual(calls.at(-1),BOOST);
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
    assert.deepEqual(calls.at(-1),BOOST);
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
    assert.deepEqual(calls.at(-1), BOOST);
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
    hold.merge({view:'ppdata',preBoost:2,retard:-1,intake:30,heat:10,map:2},10000,10000);
    const partial = hold.merge({view:'ppdata',preBoost:0,retard:0},10200,10200);
    assert.equal(partial.preBoost,0);
    assert.equal(partial.retard,0);
    assert.deepEqual([partial.intake,partial.heat,partial.map],[30,10,2]);
    assert.equal(hold.merge({view:'ppdata'},10500,10500).preBoost,0);
    assert.equal(hold.merge({view:'ppdata'},11100,11100).preBoost,null);
    const late = hold.merge({view:'ppdata'},11600,11600);
    assert.deepEqual([late.retard,late.intake,late.heat,late.map],[0,null,null,null]);
    hold.clear();
    assert.equal(hold.merge({view:'ppdata'},11700,11700).retard,null);
    hold.merge({view:'ppfuel', lambda:0.85,rail:3000},12000,12000);
    const fuel = hold.merge({view:'ppfuel', lambda:1},12125,12125);
    assert.equal(fuel.lambda,1);
    assert.equal(fuel.rail,3000);
    assert.equal(hold.merge({view:'ppfuel'},13000,13600).rail,null);
});

const { createPull } = require('../tools/pp-data-overlays/widget');
function drivePull(pull = createPull()) {
    let now = 99875;
    const run = (seconds, values) => {
        let data;
        for (let i = 0; i < seconds * 8; i++) data = pull.update({ ...(typeof values === 'function' ? values(i / 8) : values) }, now += 125);
        return data;
    };
    return { run, pull, skip: ms => { now += ms; } };
}

test('peak belongs to the last pull and survives cruising and gear shifts', () => {
    const { run, pull } = drivePull();
    assert.equal(run(3, { preBoost: 0.15 }).peak, null);
    run(3, t => ({ preBoost: 0.6 * t }));
    assert.equal(run(1, { preBoost: 0.1 }).peak.toFixed(3), '1.725');
    assert.equal(run(2, { preBoost: 1.2 }).peak.toFixed(3), '1.725', 'a shift does not end the pull');
    assert.equal(run(20, { preBoost: 0.15 }).peak.toFixed(3), '1.725');
    assert.equal(run(1, { preBoost: 0.3 }).peak.toFixed(3), '1.725');
    assert.equal(run(1, { preBoost: 0.9 }).peak, 0.9);
    assert.equal(run(1, { preBoost: null, boost: 2 }).peak, 0.9, 'only pressure before the throttle counts');
    pull.clear();
    assert.equal(run(1, { preBoost: 0 }).peak, null);
});

test('a map switch takes over for two seconds, first readings and gaps do not', () => {
    const { run } = drivePull();
    assert.ok(!run(1, { map: 1 }).mapChanged);
    assert.ok(!run(5, { map: null }).mapChanged);
    assert.ok(!run(1, { map: 1 }).mapChanged);
    assert.ok(run(1.75, { map: 3 }).mapChanged);
    assert.ok(!run(0.5, { map: 3 }).mapChanged);
    assert.ok(run(0.5, { map: 1 }).mapChanged);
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
        run(wire, { setView(view){ assert.equal(view,'ppdata'); }, allow(until){leases.push(until);},
            sample(data){assert.equal(data.rpm,900);data.preBoost=1.25;} },()=>now,()=>child.emit('exit'));
        return child;
    },()=>now);
    t.after(()=>client.stop());
    client.sample('ppdata',0,{});
    assert.equal(children.length,0);
    const result = client.sample('ppdata',now+1000,{rpm:900,rpmAt:now});
    assert.equal(result.preBoost,1.25);
    now+=125;
    client.stop();
    assert.deepEqual(leases,[11000,0]);
    children[0].emit('message',{view:'ppdata',at:now,preBoost:9});
    assert.equal(client.sample('ppdata',0,{}),undefined);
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
        live = client.sample('ppdata', now + 1000, { rpm: 850, rpmAt: now, outside: 20 });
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
        live = client.sample('ppdata', now + 1000, { rpm: 850, rpmAt: now, outside: 20 });
        await require('node:timers/promises').setTimeout(125);
    }
    assert.equal(live.issue, 'TASU config');
    assert.equal(starts, 1);
});

test('real helper processes survive a widget switch and restart after the app and after Maps', async t => {
    const { fork } = require('node:child_process');
    const { setTimeout: delay } = require('node:timers/promises');
    const helper = list => () => {
        const child = fork(require('node:path').join(__dirname, 'support/ipc-child.cjs'));
        list.push(child);
        return child;
    };
    const readers = [], workers = [];
    const client = Object.assign(new EventEmitter(), { backend: 'id8', targets: 'ppdata:2240x896,ppfuel:2240x896',
        connect() { this.emit('ready'); }, close() {}, drop() {}, image({ target }) { return target; }, pixels() { return true; } });
    const widget = startWidget({ open: () => client, read: async () => ({}),
        spawn: helper(workers), spawnReader: helper(readers) });
    t.after(() => widget.close());
    async function live(list, count, reason, view) {
        let answered = false;
        for (let i = 0; i < 120 && !answered; i++) {
            await delay(25);
            const child = list[count - 1];
            if (child && !child.watched) {
                child.watched = true;
                child.on('message', m => { if (m.at) child.answered = m.view || true; });
            }
            answered = !!(child && child.answered && (!view || child.answered === view));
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
    await live(readers, 1, 'the same reader after PP DATA to PP FUEL', 'ppfuel');
    assert.equal(readers.length, 1);
    const app = {};
    widget.receive(app, { at: Date.now(), data: false });
    await delay(300);
    widget.leave(app);
    await live(readers, 2, 'reader after leaving PP DATA');
    client.emit('target', 'ppfuel', 'parked');
    await delay(300);
    client.emit('target', 'ppfuel', 'shown');
    await live(readers, 3, 'reader after Maps');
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
    run(wire, { setView() {}, allow() {}, sample() {} }, () => now, () => finished++);
    now += 4000;
    t.mock.timers.tick(500);
    assert.equal(finished, 0);
    wire.emit('message', { view: 'ppdata', until: now + 1000 });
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
    const pass = ms => { for (const end = now + ms; now < end;) { now += 125; client.sample('ppdata', now + 1000, {}); } };
    client.sample('ppdata', now + 1000, {});
    assert.equal(client.starting(), true);
    pass(15000);
    assert.equal(children[0].connected, true);
    children[0].emit('message', { view: 'ppdata', at: now });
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
    f.client.receive(app, { at: Date.now(), data: { preBoost: 2.5 } });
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
        shiftOptimalRpm:7000,shiftPointEncouragement:true,widgets:['ppdata','ppheat']};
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
// CAN ethanol to current map, 44 bytes. The map arrives as 0 to 3.
const MHD_BLOCK = [35, 36, 176, 0, 96, 210, 0, 44];
const MHD_MAP = [35, 36, 176, 0, 96, 253, 0, 1];
const block = (ethanol, map) => [99, ethanol, ...Array(42).fill(7), map];
async function ethanolRun(t, identity, sensor, fuel) {
    const { advance, reply, calls, sample, diag } = background(t);
    diag.setView(fuel ? 'ppfuel' : 'ppdata');
    let last = null, map = null;
    for (let i = 0; i < 80; i++) {
        const n = calls.length;
        await advance(250);
        if (n !== calls.length) {
            const [service, ...ids] = calls[n];
            if (service === 35) reply(typeof sensor === 'function' ? sensor(calls[n]) : sensor);
            else if (service === 1) reply([65, ...ids, 60]);
            else if (ids[0] === 241) reply(identity);
            else if (ids[0] === 85) reply([98, ...ids, 51]);
            else if (ids.length > 2) reply([127, 34, 49]);
            else reply([98, ...ids, 0, 50]);
        }
        const value = sample().ethanol;
        if (Number.isFinite(value)) last = value;
        if (Number.isFinite(sample().map)) map = sample().map;
    }
    return { last, map, sensor: calls.filter(c => c[0] === 35), identity: calls.filter(c => c[1] === 241) };
}

for (const fuel of [false, true]) test('MHD ethanol sensor replaces the BMW estimate on known software, fuel = ' + fuel, async t => {
    const run = await ethanolRun(t, software(0x14), block(46, 2), fuel);
    assert.equal(run.last, 46);
    assert.equal(run.map, fuel ? null : 3);
    assert.equal(run.identity.length, 1);
    assert.ok(run.sensor.length > 1);
    for (const call of run.sensor) assert.deepEqual(call, MHD_BLOCK);
});

test('A missing sensor or implausible byte keeps the BMW ethanol reading', async t => {
    for (const raw of [0, 101, 255]) assert.equal((await ethanolRun(t, software(0x14), block(raw, 0), false)).last, 20);
    const refused = await ethanolRun(t, software(0x14), [127, 35, 49], false);
    assert.equal(refused.last, 20);
    assert.equal(refused.map, null);
    assert.deepEqual(refused.sensor, [MHD_BLOCK, ETHANOL_CAN]);
});

test('A DME that refuses the block still answers for ethanol alone, and never shows it as a map', async t => {
    const run = await ethanolRun(t, software(0x14), call => call[7] === 44 ? [127, 35, 20] : [99, 3], false);
    assert.equal(run.last, 3);
    assert.equal(run.map, null);
    assert.deepEqual(run.sensor.slice(0, 2), [MHD_BLOCK, ETHANOL_CAN]);
    assert.ok(run.sensor.slice(1).every(call => call.join() === ETHANOL_CAN.join()));
});

test('Impossible maps and an empty MHD block show no map', async t => {
    assert.equal((await ethanolRun(t, software(0x14), block(46, 4), false)).map, null);
    const empty = await ethanolRun(t, software(0x14), [99, ...Array(44).fill(0)], false);
    assert.equal(empty.map, null);
    assert.equal(empty.last, 20);
});

test('Software with only a known map address reads the map alone', async t => {
    for (const identity of [software(0x0a), software(0x14, [0, 0, 0x5d, 0x55])]) {
        const run = await ethanolRun(t, identity, [99, 1], false);
        assert.equal(run.map, 2);
        assert.equal(run.last, 20);
        assert.ok(run.sensor.length > 1);
        for (const call of run.sensor) assert.deepEqual(call, MHD_MAP);
        assert.equal((await ethanolRun(t, identity, [99, 1], true)).sensor.length, 0);
    }
});

test('Unknown DME software never receives the MHD memory read', async t => {
    for (const identity of [software(0x14, [0, 0, 0x99, 0x99]), [127, 34, 49]]) {
        const run = await ethanolRun(t, identity, block(46, 2), false);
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
            if (answering) readers.at(-1).emit('message', { view: 'ppdata', at: now, preBoost: 1 });
            client.sample('ppdata', now + 1000, {});
        }
    };
    client.sample('ppdata', now + 1000, {});
    pass(2000, true);
    now += 20000;
    client.sample('ppdata', now + 1000, {});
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
        const timer = setInterval(() => client.sample('ppdata', Date.now() + 1000, {}), 125);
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

// Everything one selected widget asks of a DME that answers `values`, and the last sample.
async function viewRun(t, view, { program = 0x14, tail = [0x82, 5], values = {}, refuse = () => false, seconds = 12 } = {}) {
    const { advance, reply, calls, sample, diag } = background(t, { outside: 20 });
    diag.setView(view);
    const words = { 0x4201: [100, 0], 0x4205: [100, 0], 0x554c: [2],
        0x58dd: [100, 0], 0x4536: [0, 0], 0x4651: [0x40, 0], ...values };
    for (let i = 0; i < seconds * 8; i++) {
        const n = calls.length;
        await advance(125);
        if (n === calls.length) continue;
        const [service, ...data] = calls[n];
        if (refuse(calls[n])) reply([127, service, 49]);
        else if (service === 1) reply([65, data[0], 74]);
        else if (service === 35) reply([99, ...values.timing]);
        else if (data[0] === 241) reply([...software(program).slice(0, -2), ...tail]);
        else {
            const body = [98];
            for (let j = 0; j < data.length; j += 2) body.push(data[j], data[j + 1], ...(words[data[j] * 256 + data[j + 1]] || assert.fail('unexpected read ' + calls[n].join())));
            reply(body);
        }
    }
    return { data: sample(), calls };
}
const word = value => [value >> 8, value & 255];

// Boost readings a second from a DME that takes as long to answer as the G87's did.
async function boostRate(t, view, latency = 302, seconds = 60) {
    const { sample, wait, reply, calls, diag } = background(t, { outside: 20 });
    diag.setView(view);
    let done = 0, sentAt = 0, boosts = 0, open = 0;
    const gaps = [];
    for (let now = 0; now < seconds * 1000; now += 5) {
        if (now % 125 === 0) { diag.allow(10000 + now + 1000); sample(); }
        await wait(5);
        if (calls.length > done + open) {
            assert.equal(open, 0, 'one request at a time');
            open = 1;
            if (sentAt) gaps.push(now - sentAt);
            sentAt = now;
        }
        if (!open || now - sentAt < latency) continue;
        const [service, ...data] = calls[done++];
        open = 0;
        if (service === 1) reply([65, data[0], 74]);
        else if (service === 35) reply([99, ...Array(data[6]).fill(1)]);
        else if (data[0] === 241) reply(software(0x14));
        else {
            const body = [98];
            for (let j = 0; j < data.length; j += 2) {
                const id = data[j] * 256 + data[j + 1];
                if (id === 0x58dd && now >= 10000) boosts++;
                body.push(data[j], data[j + 1], ...([0x554c, 0x4650, 0x550d].includes(id) ? [2] : [100, 0]));
            }
            reply(body);
        }
    }
    assert.ok(Math.min(...gaps) >= 25, 'requests stay apart: ' + Math.min(...gaps));
    return boosts / (seconds - 10);
}

test('boost refreshes at least two and a half times a second on PP DATA with the reply time of the G87', async t => {
    const rate = await boostRate(t, 'ppdata');
    assert.ok(rate >= 2.5, rate.toFixed(2) + ' boost readings a second');
});

test('boost fills every free turn when the DME answers in a fifth of a second', async t => {
    for (const [view, least] of [['ppdata', 3.9], ['ppboost', 4.5]]) {
        const rate = await boostRate(t, view, 202);
        assert.ok(rate >= least, view + ' ' + rate.toFixed(2) + ' boost readings a second');
    }
});

test('a new reading leaves the reader at once, but never without a lease', t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { run } = require('../tools/pp-data-overlays/diagnostic-reader');
    let now = 10000, boost = 1;
    const sent = [];
    const wire = Object.assign(new EventEmitter(), { connected: true, send(data, cb) { sent.push(data); cb(); } });
    const intake = { setView() {}, allow() {}, sample(data) { data.preBoost = boost; } };
    run(wire, intake, () => now, () => {});
    intake.onReading();
    assert.equal(sent.length, 0, 'nobody asked yet');
    wire.emit('message', { view: 'ppdata', until: now + 1000, rpm: 900, rpmAt: now });
    assert.equal(sent[0].fresh, undefined);
    now += 40;
    boost = 2;
    intake.onReading();
    assert.deepEqual([sent.length, sent[1].preBoost, sent[1].at, sent[1].rpmAt, sent[1].fresh], [2, 2, 10040, 10000, true]);
    now += 1000;
    intake.onReading();
    assert.equal(sent.length, 2, 'the lease has run out');
    wire.emit('disconnect');
});

test('a new reading is drawn at once, an ordinary answer waits for the next tick', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
    const readers = [];
    let frames = 0;
    const client = Object.assign(new EventEmitter(), { backend: 'id8', targets: 'ppdata:2240x896',
        connect() { this.emit('ready'); }, close() {}, drop() {}, image() { return 1; }, pixels() { frames++; return true; } });
    const real = () => require('node:timers/promises').setTimeout(60); // the layer paces itself on uptime
    const widget = startWidget({ open: () => client, read: async () => ({}), spawn: mockReader,
        spawnReader() { const c = mockReader(); readers.push(c); return c; } });
    t.after(() => widget.close());
    widget.offer();
    client.emit('target', 'ppdata', 'shown');
    await settle();
    t.mock.timers.tick(125);
    const answer = (preBoost, more) => readers[0].emit('message',
        { view: 'ppdata', at: Date.now(), rpm: 2000, rpmAt: Date.now(), preBoost, ...more });
    t.mock.timers.tick(60);
    await real();
    let before = frames;
    answer(0.5);
    assert.equal(frames, before);
    answer(1, { fresh: true });
    assert.ok(frames > before, 'drawn without a tick');
    before = frames;
    await real();
    answer(1, { fresh: true });
    assert.equal(frames, before, 'the same picture is not drawn twice');
});

test('switching widgets keeps the reader and asks it for the new widget at once', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
    const readers = [], workers = [];
    const client = Object.assign(new EventEmitter(), { backend: 'id8', targets: 'ppdata:2240x896,ppfuel:2240x896',
        connect() { this.emit('ready'); }, close() {}, drop() {}, image() { return 1; }, pixels() { return true; } });
    const make = list => () => { const c = mockReader(); list.push(c); return c; };
    const widget = startWidget({ open: () => client, read: async () => ({}), spawn: make(workers), spawnReader: make(readers) });
    t.after(() => widget.close());
    widget.offer();
    client.emit('target', 'ppdata', 'shown');
    await settle();
    t.mock.timers.tick(125);
    workers[0].emit('message', { view: 'ppdata', at: Date.now(), rpm: 2000, rpmAt: Date.now() });
    t.mock.timers.tick(20);
    client.emit('target', 'ppfuel', 'shown');
    client.emit('target', 'ppdata', 'parked');
    const [reader] = readers;
    assert.deepEqual([readers.length, reader.connected], [1, true]);
    assert.deepEqual([reader.last.view, reader.last.rpm], ['ppfuel', 2000], 'no wait for a tick or for a new RPM reading');
    t.mock.timers.tick(125);
    assert.equal(readers.length, 1);
});

test('the reply to the old widget frees the reader at once and never reaches the new one', async t => {
    const { advance, wait, reply, calls, diag, sample } = background(t);
    await advance(0);
    await wait(100);
    diag.setView('ppfuel');
    sample();
    await wait(80);
    assert.equal(calls.length, 1, 'the old request is still open');
    reply(boostReply());
    await wait(0);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].slice(0, 3), [34, 86, 88]);
    assert.equal(sample().preBoost, undefined);
});

test('a quick DME is read at its own speed, one request at a time', async t => {
    const rate = await boostRate(t, 'ppdata', 20);
    assert.ok(rate > 25 && rate <= 40, rate.toFixed(2) + ' boost readings a second');
});

const has = (calls, ...ids) => calls.some(call => call.join() === [34, ...ids.flatMap(word)].join());

test('every widget with boost reads boost, deviation, duty, retard and air in one request, or one by one', async t => {
    const group = [0x58dd, 0x4536, 0x4651, 0x554c, 0x4201];
    // 0x0280 is 640 steps of 0.125, so the target lies 80 hPa above 1000 over 1000 of air.
    const values = { 0x4536: [2, 0x80], timing: Array(12).fill(0), 0x550d: [100] };
    for (const id of [0x5658, 0x56c1, 0x5889, 0x5816, 0x58f3]) values[id] = [16, 0];
    for (const view of ['ppdata', 'ppboost', 'ppknock', 'pppull']) for (const grouped of [true, false]) {
        const { data, calls } = await viewRun(t, view, { values, refuse: call => !grouped && call.length > 3 });
        assert.deepEqual([data.preBoost, data.retard], [1, 0.75]);
        if (view === 'ppboost') assert.deepEqual([data.boostTarget, data.wastegate, data.intake, data.heat], [1.08, 25, 34, 14]);
        assert.ok(has(calls, ...group), view);
        for (const id of group) assert.equal(has(calls, id), !grouped);
        assert.ok(!has(calls, 0x4205), 'the spare reading stays out');
        t.mock.timers.reset();
    }
});

test('boost and its target read right up to the limit of the sensor', async t => {
    const counts = hpa => word(Math.round(hpa / 0.078125));
    for (const [actual, deviation, boost, target] of [
        [3337.5, [0, 0], 2.34, 2.34], [3930, [2, 0x80], 2.93, 3.01], [3930, [0xfd, 0x80], 2.93, 2.85], [3930, [255, 255], 2.93, 2.93],
    ]) {
        const { data } = await viewRun(t, 'ppboost', { values: { 0x58dd: counts(actual), 0x4536: deviation } });
        assert.deepEqual([data.preBoost.toFixed(2), data.boostTarget.toFixed(2)], [boost.toFixed(2), target.toFixed(2)]);
        t.mock.timers.reset();
    }
});

test('BMW\'s own boost reading steps in only when 58DD gives nothing', async t => {
    const refused = await viewRun(t, 'ppboost', { refuse: call => call[1] === 0x58 });
    assert.equal(refused.data.preBoost, 1);
    assert.ok(has(refused.calls, 0x4205));
});

test('wastegate duty is two bytes over 0 to 100 percent', async t => {
    // The car sits at FFFF whenever the gate is held shut.
    for (const [bytes, duty] of [[[0, 0], 0], [[0x4c, 0xcd], 30], [[255, 255], 100]]) {
        const run = await viewRun(t, 'ppboost', { values: { 0x4651: bytes } });
        assert.equal(Math.round(run.data.wastegate * 100) / 100, duty);
        t.mock.timers.reset();
    }
});

test('PP HEAT reads temperatures and oil pressure together and hides impossible values', async t => {
    const values = { 0x4436: word(5900), 0x4650: [204], 0x4402: word(200), 0x4300: word(3671) };
    const { data, calls } = await viewRun(t, 'ppheat', { values });
    assert.deepEqual([data.oil, data.gearbox, Number(data.coolant.toFixed(2)), data.oilPressure], [102, 105, 93.96, 4.9]);
    assert.ok(has(calls, 0x4436, 0x4201, 0x4650, 0x4402, 0x4300));
    assert.ok(calls.every(call => call[0] !== 35 && call[1] !== 241), 'no memory read and no software check');
    t.mock.timers.reset();
    const bad = await viewRun(t, 'ppheat', { values: { 0x4436: [255, 255], 0x4650: [255], 0x4402: word(60000), 0x4300: [0, 0] } });
    assert.deepEqual([bad.data.oil, bad.data.coolant, bad.data.gearbox, bad.data.oilPressure], [null, null, null, null]);
});

test('PP KNOCK puts every word on its own cylinder and only reads software it knows', async t => {
    // Words arrive low byte first, in tenths of a degree: 0, -1, -2, -3, -4, -5.
    const timing = [0, -10, -20, -30, -40, -50].flatMap(tenths => [tenths & 255, tenths >> 8 & 255]);
    const run = options => { t.mock.timers.reset(); return viewRun(t, 'ppknock', { values: { timing }, ...options }); };
    const known = await run({ program: 0x14, tail: [0xc8, 8] });
    assert.deepEqual(known.data.cylinders, [0, -1, -2, -3, -4, -5]);
    assert.deepEqual(known.calls.find(call => call[0] === 35), [35, 36, 0x60, 0, 0x38, 0x64, 0, 12]);
    const older = await run({ program: 0x14, tail: [0x82, 5] });
    assert.deepEqual(older.data.cylinders, [0, -4, -2, -5, -1, -3], 'sent in firing order 1 5 3 6 2 4');
    assert.deepEqual(older.calls.find(call => call[0] === 35), [35, 36, 0x60, 0, 0x38, 0xbe, 0, 12]);
    const reads = older.calls.filter(call => call[0] === 35).length;
    assert.ok(reads >= 60, reads + ' timing reads in twelve seconds');
    const unknown = await run({ program: 0x14, tail: [0x99, 9] });
    assert.equal(unknown.data.cylinders, null);
    assert.equal(unknown.data.preBoost, 1, 'boost goes on without it');
    assert.ok(unknown.calls.every(call => call[0] !== 35));
    const refused = await run({ refuse: call => call[0] === 35 });
    assert.equal(refused.data.cylinders, null);
    assert.equal(refused.data.preBoost, 1);
    assert.ok(refused.calls.filter(call => call[0] === 35).length <= 3, 'a refused address is not asked for again');
    const wild = await run({ values: { timing: [...timing.slice(0, 10), 0xff, 0x7f] } });
    assert.equal(wild.data.cylinders, null);
});

test('PP PULL reads fuel beside boost, and each group falls back alone', async t => {
    const values = { 0x5658: word(10000), 0x56c1: word(10345), 0x5889: word(3441), 0x5816: word(4096), 0x58f3: word(4096) };
    const refuse = call => call.length === 11 && call[1] === 0x56;
    const { data, calls } = await viewRun(t, 'pppull', { values, refuse });
    assert.deepEqual([data.preBoost, data.retard, data.intake, Math.round(data.rail), Math.round(data.railTarget), data.lambda.toFixed(2)],
        [1, 0.75, 34, 2901, 3001, '0.84']);
    assert.ok(has(calls, 0x5658, 0x56c1, 0x5889, 0x5816, 0x58f3) && has(calls, 0x5658) && has(calls, 0x58dd, 0x4536, 0x4651, 0x554c, 0x4201));
    assert.ok(!has(calls, 0x58dd), 'the boost group is still one request');
});

test('the pull report follows a real pull and ignores normal driving', () => {
    const base = { retard: 0, rail: 2900, railTarget: 2900, lambda: 1, intake: 30 };
    let now = 0, data;
    const pull = createPull();
    const run = (seconds, values, rpm = () => 2000) => {
        for (let i = 0; i < seconds * 8; i++) data = pull.update({ ...base, ...values(i / 8) }, now += 125, rpm(i / 8));
        return data;
    };
    assert.equal(run(3, () => ({ preBoost: 0.1 })).pull, null);
    assert.equal(run(3, () => ({ preBoost: 0.5 })).pull, null, 'seven psi is not a pull worth a report');
    run(3, () => ({ preBoost: 0.1 }));
    run(4, t => ({ preBoost: 0.4 + 0.35 * t, retard: t === 3 ? -1.5 : 0, rail: t === 3 ? 2760 : 2950,
        lambda: t === 3.5 ? 1.6 : 0.8 + 0.01 * t, intake: 30 + 3 * t }), t => 3100 + 1000 * t);
    run(1, () => ({ preBoost: 0, lambda: 2, retard: -9 }));
    const report = { ...data.pull };
    assert.equal(report.peak.toFixed(2), '1.76');
    assert.deepEqual([report.from, report.to, report.retard, report.railDrop], [3100, 6975, -1.5, -140]);
    assert.equal(report.lambda.toFixed(2), '0.84', 'fuel cut is not a lean mixture');
    assert.equal(report.intakeRise.toFixed(1), '11.6');
    run(3, () => ({ preBoost: 0.1 }));
    assert.deepEqual({ ...run(3, () => ({ preBoost: 0.5 })).pull }, report, 'the report stays through light throttle');
    run(3, () => ({ preBoost: 0.1 }));
    assert.equal(run(1, () => ({ preBoost: 0.9 })).pull.peak, 0.9);
    pull.clear();
    const after = run(1, () => ({ preBoost: 0 }));
    assert.deepEqual([after.peak, after.pull.peak], [null, 0.9], 'the live peak goes, the finished report stays');
});

test('PP PULL shows a pull made on another widget, after Maps and after an engine stop', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
    const drawn = [], readers = [], workers = [];
    const renderer = require('../package/renderer/performance-widget'), draw = renderer.drawWidget;
    t.mock.method(renderer, 'drawWidget', (data, canvas) => { drawn.push(data); return draw(data, canvas); });
    const client = Object.assign(new EventEmitter(), { backend: 'id8', targets: 'ppdata:2240x896,pppull:2240x896',
        connect() { this.emit('ready'); }, close() {}, drop() {}, image() { return 1; }, pixels() { return true; } });
    const make = list => () => { const c = mockReader(); list.push(c); return c; };
    const widget = startWidget({ open: () => client, read: async () => ({}), spawn: make(workers), spawnReader: make(readers) });
    t.after(() => widget.close());
    widget.offer();
    const drive = async (view, seconds, preBoost, rpm = 4000) => {
        for (let i = 0; i < seconds * 8; i++) {
            const at = Date.now();
            workers[workers.length - 1].emit('message', { view, at, rpm, rpmAt: at });
            readers[readers.length - 1].emit('message', { view, at, rpm, rpmAt: at, preBoost, retard: -1 });
            t.mock.timers.tick(125);
        }
        await require('node:timers/promises').setTimeout(60); // the layer paces itself on uptime
        t.mock.timers.tick(125);
        return drawn[drawn.length - 1];
    };
    client.emit('target', 'ppdata', 'shown');
    await settle();
    t.mock.timers.tick(125);
    await drive('ppdata', 3, 0.1);
    await drive('ppdata', 2, 1.2);
    client.emit('target', 'pppull', 'shown');
    client.emit('target', 'ppdata', 'parked');
    const shown = await drive('pppull', 1, 0);
    assert.equal(shown.view, 'pppull');
    assert.deepEqual([shown.pull && shown.pull.peak, shown.pull.retard, shown.pull.lambda], [1.2, -1, null]);
    await drive('pppull', 1, 0, 0);
    assert.equal((await drive('pppull', 1, 0)).pull.peak, 1.2, 'auto start-stop keeps it');
    client.emit('target', 'pppull', 'parked');
    for (const child of [...readers, ...workers]) if (!child.connected) child.emit('exit');
    t.mock.timers.tick(1000);
    client.emit('target', 'pppull', 'shown');
    await settle();
    t.mock.timers.tick(125);
    assert.equal((await drive('pppull', 1, 0)).pull.peak, 1.2, 'Maps keeps it');
});

test('PP KNOCK holds the worst cylinder until the next pull starts', () => {
    const { run } = drivePull();
    const calm = [0, 0, 0, 0, 0, 0];
    assert.deepEqual([run(1, { preBoost: 0, cylinders: calm })].map(d => [d.worst, d.worstCylinder]), [[0, null]]);
    run(3, { preBoost: 1.2, cylinders: [0, -0.5, -3, 0, 0, 1] });
    const held = run(5, { preBoost: 0.1, cylinders: calm });
    assert.deepEqual([held.worst, held.worstCylinder], [-3, 3]);
    const next = run(1, { preBoost: 1, cylinders: [0, 0, 0, 0, -1, 0] });
    assert.deepEqual([next.worst, next.worstCylinder], [-1, 5]);
});
