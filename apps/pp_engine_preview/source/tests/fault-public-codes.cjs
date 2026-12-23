'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Faults = require('../package/data/faults');

// Field identifiers checked against the cited BMW service bulletins and the scanner
// catalogs. Keep these expectations independent of the shipped lookup table.
const cases = [
    [0x01, '930AB3', 'Passenger airbag off lamp - short circuit'],
    [0x12, '035601', 'Exhaust cam follower 1 - open circuit'],
    [0x12, '24BF00', 'Cylinder 2 injector - zero-quantity adaptation'],
    [0x12, '1C4002', 'Engine oil level - too low'],
    [0x18, '420893', 'Second microcontroller - excessive gradient'],
    [0x29, '4806F0', 'TPMS - no signal from rear left wheel'],
    [0x40, '804201', 'Right headlight - DRL/side light short'],
    [0x43, '43010C', 'Light module - watchdog reset (left)'],
    [0x44, '44010C', 'Light module - watchdog reset (right)'],
    [0x56, '030220', 'Sunroof - system not normalised'],
    [0x5d, '800AC0', 'KAFAS camera - shut off for overtemperature'],
    [0x60, 'B7F6AA', 'Cluster - display switch-off error at start'],
    [0x61, 'B7F341', 'Telematics - emergency battery faulty'],
    [0x63, 'B7F87A', 'Head unit - component protection active'],
    [0x63, 'B7F8C3', 'Center display - no response'],
    [0x78, '8013FE', 'Climate - software run time error'],
];

test('a clean installation shows scoped public meanings on the results screen without identification or imported files', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-public-faults-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const data = path.join(root, 'oap_12209', 'data');
    fs.mkdirSync(data, { recursive: true });
    const replies = new Map();
    for (const [address, code] of cases) {
        if (!replies.has(address)) replies.set(address, [0x59, 0x02, 0xff]);
        replies.get(address).push(...Buffer.from(code, 'hex'), 0x08);
    }
    replies.get(0x43).push(0x44, 0x01, 0x0c, 0x08);
    const faults = new Faults({
        faultScanReadyAt: 0,
        async scanFaults(check) { check(); return replies; },
        async identifyFaultUnits(check) { check(); return new Map(); },
    }, data, () => null);
    await faults.start();
    for (const [address, code, expected] of cases) {
        faults.action('fault-unit:' + address);
        const screen = faults.view(Date.now(), null, null).faults;
        assert.equal(screen.codes.find((row) => row.code === code).meaning, expected, 'ECU 0x' + address.toString(16));
        if (address === 0x43) {
            assert.equal(screen.codes.find((row) => row.code === '44010C').meaning, 'Description unavailable',
                'A left lighting controller cannot borrow the right controller’s fault meaning.');
        }
    }
});
