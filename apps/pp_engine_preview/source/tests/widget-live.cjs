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

test('Background intake requires a live lease, running engine and matching DME response', async () => {
    let at=10000, receive;
    const calls=[];
    const proxy={init(){},subscribeToAvailability(){},subscribe(s){receive=s.onReceive;},isAvailable(){return true;},
        callMethod(name,args){calls.push([name,args]);},shutdown(){}};
    const diag=createIntake({}, {buildProxy:()=>proxy}, async (db, req)=>({
        [Object.keys(req)[0]]:{serviceId:0xf8a6,methods:{sendTasuRequest:{}}}
    }),()=>at);
    const sample=(rpm=850)=>{const m={at,rpmAt:at,rpm,outside:20};diag.sample(m);return m;};
    sample();diag.allow(at+1000);sample(0);await settle();assert.equal(calls.length,0);
    sample();sample();await settle();
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0],['sendTasuRequest',{sourceAddress:242,targetAddress:18,serviceID:1,subroutineID:0,
        udsDataLength:1,udsData:Buffer.from([15]),deadlockTime:0}]);
    const reply=(ecu,pid)=>receive({udsResponse:Buffer.from([0,0,0,0,0,0,ecu,0,0,0x41,pid,74])});
    reply(24,15);reply(18,13);assert.equal(sample().intake,undefined);
    reply(18,15);assert.equal(sample().intake,34);assert.equal(sample().heat,14);
    at+=1100;assert.equal(sample().intake,undefined);
    at+=5000;diag.allow(0);sample();await settle();assert.equal(calls.length,1);
    await diag.close();
});
