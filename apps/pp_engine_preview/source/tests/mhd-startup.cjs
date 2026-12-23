'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const { Features } = require('../package/data/features');
const { readings } = require('../src/telemetry');

test('Engine detects Map 3 on the same visit after TASU drops the first software reply', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-mhd-'));
    fs.writeFileSync(path.join(directory, 'pp-settings.json'), JSON.stringify({ mhdStrip: true }));
    let receive;
    let softwareQueries = 0;
    let slotQueries = 0;
    let commandCount = 0;
    const service = {
        sendTasuResponse: { subscribe(callback) { receive = callback; } },
        sendTasuRequest({ targetAddress, serviceID, udsData }) {
            let reply;
            if (serviceID === 0x22 && udsData.equals(Buffer.from([0xf1, 0x01]))) {
                softwareQueries++;
                if (softwareQueries > 1) {
                    reply = [0x62, 0xf1, 1, ...Array(17).fill(0), 8, 0, 0, 0x5d, 0x55, 1, 0, 0];
                }
            } else if (serviceID === 0x23) {
                slotQueries++;
                reply = [0x63, 2];
            } else if (serviceID === 0x2f) {
                commandCount++;
            } else if (serviceID === 0x01) {
                reply = [0x41, udsData[0], 0];
            } else {
                reply = [0x7f, serviceID, 0x31];
            }
            if (reply) {
                const header = Array(9).fill(0);
                header[6] = targetAddress;
                receive({ errorCode: 'NO_ERROR', udsResponse: header.concat(reply) });
            }
            return 'REQUEST_PENDING';
        },
    };
    const features = new Features(async () => service, directory, undefined, () => true);
    t.after(() => {
        features.pause();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const raw = { rpm: 800, speed: 0, stage: 'P', boost: 0, torque: 0 };
    let observedMap;
    for (let elapsed = 0; elapsed < 20000; elapsed += 125) {
        const engine = features.update(readings(raw), raw, Date.now()).engine;
        const map = engine.mhd.groups[0];
        const active = map.controls.filter(({ active }) => active);
        if (map.status.state === 'read') {
            assert.deepEqual(active.map(({ label }) => label), ['3']);
            observedMap = map.status.label;
        } else {
            assert.equal(observedMap, undefined, 'a successful startup read holds for the visit');
            assert.equal(active.length, 0, 'no selection before the DME confirms the slot');
        }
        await nextTurn();
        t.mock.timers.tick(125);
        await nextTurn();
    }
    assert.equal(softwareQueries, 2);
    assert.equal(slotQueries, 1);
    assert.equal(commandCount, 0);
    assert.equal(observedMap, '3');
});
