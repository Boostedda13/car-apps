'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { hideIterioSeatButtons } = require('../tools/pp-data-overlays/iterio-seats');

const DRIVER = 'driver.heat', PASSENGER = 'passenger.heat';

function state() {
    return {
        slots: [{}, {}, {}, {}],
        settings: { seats: true, shortcuts: true, wheel: true, show: {
            [DRIVER]: 'auto', [PASSENGER]: 'on', 'driver.wheel': 'on', 'driver.cool': 'on', 'passenger.cool': 'auto',
        } },
        car: { seats: { driver: { heat: true, cool: true }, passenger: { heat: true, cool: true } } },
    };
}

async function endpoint(t, snapshot, onMessage) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-iterio-'));
    const socketPath = path.join(directory, 'ctl.sock');
    const requests = [];
    const clients = new Set();
    const server = net.createServer(client => {
        clients.add(client);
        const send = state => client.write(JSON.stringify({ state }) + '\n');
        send(snapshot);
        let buffer = '';
        client.setEncoding('utf8');
        client.on('error', () => {});
        client.on('close', () => clients.delete(client));
        client.on('data', chunk => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf('\n')) >= 0) {
                const message = JSON.parse(buffer.slice(0, index));
                buffer = buffer.slice(index + 1);
                requests.push(message);
                if (onMessage) onMessage(message, send, client);
                else {
                    if (message.op === 'set') Object.assign(snapshot.settings.show, message.settings.show);
                    send(snapshot);
                }
            }
        });
    });
    server.listen(socketPath);
    await once(server, 'listening');
    t.after(async () => {
        for (const client of clients) client.destroy();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(directory, { recursive: true, force: true });
    });
    return { socketPath, requests };
}

test('seat setup changes only the requested live Iterio climate button and verifies its echo', async t => {
    const snapshot = state();
    const before = structuredClone(snapshot);
    const { socketPath, requests } = await endpoint(t, snapshot);
    const result = await hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath, isReady: key => key === DRIVER });
    assert.deepEqual(result, { present: true, changed: [DRIVER] });
    assert.deepEqual(requests, [{ op: 'get' }, { op: 'set', settings: { show: { [DRIVER]: 'off' } } }]);
    before.settings.show[DRIVER] = 'off';
    assert.deepEqual(snapshot, before);

    const second = await hideIterioSeatButtons([DRIVER], { socketPath });
    assert.deepEqual(second, { present: true, changed: [] });
    assert.deepEqual(requests.slice(2), [{ op: 'get' }]);
});

test('one explicit setup disables both seats with one patch and leaves all other buttons available', async t => {
    const snapshot = state();
    const before = structuredClone(snapshot);
    const { socketPath, requests } = await endpoint(t, snapshot);
    assert.deepEqual(await hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath }),
        { present: true, changed: [DRIVER, PASSENGER] });
    before.settings.show[DRIVER] = before.settings.show[PASSENGER] = 'off';
    assert.deepEqual(snapshot, before);
    assert.deepEqual(requests[1], { op: 'set', settings: { show: { [DRIVER]: 'off', [PASSENGER]: 'off' } } });
});

test('hiding both seats survives a late provider and a disabled climate strip being enabled on wake', async t => {
    const snapshot = state();
    snapshot.settings.seats = false;
    snapshot.car.seats.driver.heat = false;
    snapshot.car.seats.passenger.heat = false;
    const original = structuredClone(snapshot);
    const { socketPath, requests } = await endpoint(t, snapshot);
    assert.deepEqual(await hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath }),
        { present: true, changed: [DRIVER, PASSENGER] });
    const patch = { [DRIVER]: 'off', [PASSENGER]: 'off' };
    Object.assign(original.settings.show, patch);
    assert.deepEqual(snapshot, original, 'only the two persisted seat visibility preferences change');

    snapshot.settings.seats = true;
    snapshot.car.seats.driver.heat = snapshot.car.seats.passenger.heat = true;
    assert.deepEqual(await hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath }), { present: true, changed: [] });
    assert.deepEqual(requests, [{ op: 'get' }, { op: 'set', settings: { show: patch } }, { op: 'get' }]);
    assert.deepEqual(await hideIterioSeatButtons([DRIVER], { socketPath: socketPath + '.absent' }),
        { present: false, changed: [] });
});

test('refuse the wrong socket, unverified protocol, and unrelated controls', async t => {
    const { socketPath, requests } = await endpoint(t, { settings: {}, slots: [] });
    await assert.rejects(hideIterioSeatButtons(['driver.wheel'], { socketPath }), /heated-seat buttons/);
    await assert.rejects(hideIterioSeatButtons([DRIVER, 'driver.wheel'], { socketPath }), /heated-seat buttons/);
    await assert.rejects(hideIterioSeatButtons([], { socketPath }), /heated-seat buttons/);
    await assert.rejects(hideIterioSeatButtons([DRIVER], { socketPath }), /Unexpected reply/);
    const wrongFile = socketPath + '.file';
    await fs.writeFile(wrongFile, '{}');
    await assert.rejects(hideIterioSeatButtons([PASSENGER], { socketPath: wrongFile }), /Unexpected IterioDev control socket/);
    assert.deepEqual(requests, []);
});

test('overlapping setup is rejected and a missing verification fails without resending changes', async t => {
    const snapshot = state();
    let seenSet;
    const reading = new Promise(resolve => { seenSet = resolve; });
    const { socketPath, requests } = await endpoint(t, snapshot, (message, send) => {
        if (message.op === 'get') send(snapshot);
        else { seenSet(); send(snapshot); } // Old state or an unacknowledged request.
    });
    const pending = hideIterioSeatButtons([DRIVER], { socketPath, timeoutMs: 1000 });
    const failed = assert.rejects(pending, /did not confirm/);
    await Promise.race([reading, pending]);
    await assert.rejects(hideIterioSeatButtons([DRIVER], { socketPath }), /already in progress/);
    await failed;
    assert.equal(requests.filter(request => request.op === 'set').length, 1);
});

test('only the two seat choices and the side are read from the other tool\'s status', async t => {
    // Nothing else in the status decides whether a seat button is switched off.
    const snapshot = { settings: { show: { [DRIVER]: 'on', [PASSENGER]: 'off' } } };
    const { socketPath, requests } = await endpoint(t, snapshot);
    assert.deepEqual(await hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath }), { present: true, changed: [DRIVER] });
    assert.deepEqual(requests, [{ op: 'get' }, { op: 'set', settings: { show: { [DRIVER]: 'off' } } }]);
    assert.deepEqual(snapshot.settings.show, { [DRIVER]: 'off', [PASSENGER]: 'off' });
});

test('a status without a known choice for both seats changes nothing', async t => {
    for (const settings of [{ seats: true }, { seats: true, show: null }, { seats: true, show: ['off'] }, { seats: true, show: 'off' },
        { show: { [PASSENGER]: 'off', 'driver.wheel': 'on' } }, { show: { [DRIVER]: true, [PASSENGER]: 'off' } },
        { show: { [DRIVER]: 'hidden', [PASSENGER]: 'auto' } }, { show: { [DRIVER]: 'auto' } }]) {
        const { socketPath, requests } = await endpoint(t, { settings });
        await assert.rejects(hideIterioSeatButtons([DRIVER], { socketPath }), /Unexpected reply/);
        assert.deepEqual(requests, [], 'nothing is sent to a tool whose seat buttons cannot be told apart');
    }
});

test('with the other tool set to a right-hand drive car, the button on the spot drawn here is the one switched off', async t => {
    // That tool then draws its passenger button on the left spot and its driver button on the right one.
    const snapshot = state();
    snapshot.settings.side = 'right';
    snapshot.settings.show[DRIVER] = snapshot.settings.show[PASSENGER] = 'auto';
    const { socketPath, requests } = await endpoint(t, snapshot);
    const asked = [];
    const result = await hideIterioSeatButtons([DRIVER], { socketPath, isReady: key => { asked.push(key); return true; } });
    assert.deepEqual(result, { present: true, changed: [PASSENGER] }, 'the answer names the button switched off in that tool');
    assert.deepEqual(asked, [DRIVER], 'the caller is asked about its own seat');
    assert.deepEqual(requests, [{ op: 'get' }, { op: 'set', settings: { show: { [PASSENGER]: 'off' } } }]);
    assert.equal(snapshot.settings.show[DRIVER], 'auto', 'the button on the other spot stays');

    assert.deepEqual(await hideIterioSeatButtons([DRIVER], { socketPath }), { present: true, changed: [] });
    assert.deepEqual(requests.slice(2), [{ op: 'get' }], 'a spot already clear is left alone');
    assert.deepEqual(await hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath }), { present: true, changed: [DRIVER] });
    assert.deepEqual(snapshot.settings.show[DRIVER], 'off', 'both spots are clear once both seats are asked for');
});

test('a tool that applies one of two changes is not taken as confirmed', async t => {
    const snapshot = state();
    const { socketPath, requests } = await endpoint(t, snapshot, (message, send) => {
        if (message.op === 'set') snapshot.settings.show[DRIVER] = message.settings.show[DRIVER];
        send(snapshot);
    });
    await assert.rejects(hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath, timeoutMs: 300 }), /did not confirm/);
    assert.deepEqual(requests[1], { op: 'set', settings: { show: { [DRIVER]: 'off', [PASSENGER]: 'off' } } });
    assert.deepEqual([snapshot.settings.show[DRIVER], snapshot.settings.show[PASSENGER]], ['off', 'on']);
});

test('a request that fails after the change was sent says which buttons that tool was asked to switch off', async t => {
    const snapshot = state();
    // That tool may still apply a change it has received. The journal then shows that its buttons had been on.
    const late = await endpoint(t, snapshot, (message, send) => { if (message.op === 'get') send(snapshot); });
    await assert.rejects(hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath: late.socketPath, timeoutMs: 300 }),
        { message: 'IterioDev Overlays did not confirm seat setup; asked to switch off driver.heat, passenger.heat' });
    snapshot.settings.show[DRIVER] = 'off'; // Off already: not asked for, so not named.
    const gone = await endpoint(t, snapshot, (message, send, client) => { if (message.op === 'get') send(snapshot); else client.destroy(); });
    await assert.rejects(hideIterioSeatButtons([DRIVER, PASSENGER], { socketPath: gone.socketPath, timeoutMs: 300 }),
        { message: 'IterioDev Overlays disconnected before confirming seat setup; asked to switch off passenger.heat' });

    const silent = await endpoint(t, snapshot, () => {}); // It greets and then says nothing: no change is sent.
    await assert.rejects(hideIterioSeatButtons([PASSENGER], { socketPath: silent.socketPath, timeoutMs: 300 }),
        { message: 'IterioDev Overlays did not confirm seat setup' });
    assert.deepEqual(silent.requests, [{ op: 'get' }]);
});
