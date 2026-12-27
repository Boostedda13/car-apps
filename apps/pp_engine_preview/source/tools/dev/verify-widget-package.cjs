'use strict';

// Run against separately extracted releases. Only the BMW inputs, child
// transport and renderer are doubles. Use the actual inter-service socket.
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const root = path.resolve(process.argv[2]);
const tool = (id, name) => require(path.join(root, 'pp-data-' + id, 'files/tools/pp-data-overlays', name));
const { createWidget } = require(path.join(root, 'pp_engine_preview/package/renderer/cluster-widget.js'));
const { startWidgetService } = tool('widgets', 'widget-service');
const { startWidget } = tool('widgets', 'widget');
const { startWidget: startClient } = tool('overlays', 'widget-client');
const { run } = tool('diagnostics', 'diagnostic-reader');

async function until(predicate, message) {
    const deadline = Date.now() + 4000;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(message);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

async function verify() {
    const dir = fs.mkdtempSync(path.join(root, 'socket-test-'));
    const socketPath = path.join(dir, 'ctl.sock');
    let enabled, active = 0, sampled = 0, frames = 0;
    const renderer = Object.assign(new EventEmitter(), {
        backend:'id8', targets:'ppdata:2240x896,ppfuel:2240x896',
        connect() { this.emit('ready'); this.emit('target','ppfuel','shown'); },
        image(o) { return o.target; }, pixels() { frames++; return true; }, drop() {}, close() {},
    });
    function worker() {
        return Object.assign(new EventEmitter(), {
            connected:true, send(m, cb) { cb(); }, kill() {},
            disconnect() { this.connected = false; this.emit('exit'); },
        });
    }
    function spawnReader() {
        assert.strictEqual(++active, 1, 'duplicate diagnostic readers');
        const child = worker(), channel = worker();
        child.send = (msg, cb) => { channel.emit('message',msg); cb(); };
        child.disconnect = () => { child.connected = false; channel.emit('disconnect'); };
        channel.send = (msg, cb) => { child.emit('message',msg); cb(); };
        run(channel, {
            setView(view) { assert.strictEqual(view,'ppfuel'); }, allow() {},
            sample(msg) { sampled++; msg.rail = 1800; },
        }, Date.now, () => { active--; child.emit('exit'); });
        return child;
    }
    const service = startWidgetService({ socketPath, settingsPath:path.join(dir,'settings.json'),
        create: options => startWidget(Object.assign({}, options, { spawnReader, spawn:worker, open:()=>renderer,
            read:async()=>{ throw new Error('unavailable app profile'); } })) });
    const client = startClient({ socketPath, onEnabled:value=>{ enabled=value; } });
    const owner = Object.assign(new EventEmitter(), { resume(){}, destroy(){client.leave(this);},
        write(line){ client.receive(this,JSON.parse(line)); } });
    const app = createWidget(()=>owner);
    try {
        await service.ready;
        client.offer();
        await until(()=>enabled===false,'no initial Off');
        assert.strictEqual(active,0);
        assert(client.toggle());
        await until(()=>enabled && client.target()==='ppfuel' && sampled && frames,'cold-start reader failed');
        app.update(false, { language:'es',shiftDestination:'both',shiftPointEncouragement:true,
            shiftStartRpm:6100,shiftOptimalRpm:7050 });
        const file = path.join(dir,'display.json');
        await until(()=>!active && fs.existsSync(file),'foreground transfer or artwork sync failed');
        assert.strictEqual(JSON.parse(fs.readFileSync(file)).shiftOptimalRpm,7050);
        const previous = sampled;
        app.close();
        await until(()=>active===1 && sampled>previous,'no fresh readings after exit');
        assert(client.toggle());
        await until(()=>!enabled && active===0 && !client.target(),'PP Off did not retire the widget');
        console.log('Four isolated packages passed socket handoff with simulated vehicle inputs.');
    } finally {
        app.close();
        client.close();
        await service.close();
    }
}
verify().catch(error => { console.error(error); process.exitCode=1; });
