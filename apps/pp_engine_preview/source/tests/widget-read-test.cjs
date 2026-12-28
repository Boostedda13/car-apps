'use strict';

// Runs the read-only car test exactly as SSH does, on standard input, against a fake car.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const test = require('node:test');
const SCRIPT = path.join(__dirname, '../tools/dev/widget-read-test.js');
const CAR = path.join(__dirname, 'support/read-test-car.cjs');

function drive(scene) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, ['-r', CAR, '-'], { env: Object.assign({}, process.env, { PP_SCENE: scene }) });
        let text = '';
        child.stdout.on('data', data => { text += data; });
        child.stderr.on('data', data => { text += data; });
        child.on('close', code => resolve({ code, text, sent: text.split('\n').filter(line => line.startsWith('SENT ')) }));
        fs.createReadStream(SCRIPT).pipe(child.stdin);
    });
}

const options = { concurrency: true };
test('widget read test', options, async t => {
    await Promise.all([
        t.test('decodes every group and sends reads only', async () => {
            const { code, text, sent } = await drive('');
            assert.strictEqual(code, 0, text);
            // Wire order is 1, 5, 3, 6, 2, 4 and low byte first.
            assert.match(text, /Timing correction, 6 cyl +OK, cyl 1 -1\.5, cyl 2 0\.0, cyl 3 -3\.0, cyl 4 0\.5, cyl 5 0\.0, cyl 6 0\.0/);
            assert.match(text, /MHD values +OK, active ethanol 46%, CAN ethanol 46%, fuel 30 C, map 2/);
            assert.match(text, /Widget ethanol \+ map +OK, CAN ethanol 46%, map 2/);
            assert.match(text, /Boost, retard, air +OK, boost, absolute 1300\.0 hPa, average retard -1\.5 deg, air pressure 1010\.0 hPa/);
            assert.match(text, /PP HEAT group +OK, .*gearbox oil 78\.0 C, engine oil 96\.0 C/);
            assert.match(text, /PP BOOST group +OK, boost, absolute 1300\.0 hPa, boost target, absolute 1440\.0 hPa, wastegate duty 12\.5 %, average retard -1\.5 deg/);
            assert.match(text, /PP PULL fuel group +OK, rail 2900\.8 psi, rail target 3000\.8 psi, lambda x100 87\.5/);
            assert.match(text, /OBD 70 boost pair +OK, target 114\.0 kPa, actual 108\.0 kPa/);
            assert.match(text, /Gearbox D9D0 +OK, .*oil 60 C/);
            assert.match(text, /Speed, boost only +stopped early, refused, code 21, .*replies a second/);
            assert.match(text, /SHUTDOWN/);
            for (const line of sent) assert.match(line, /^SENT (12 (1|22|23)|18 22) /);
        }),
        t.test('asks for each reading when a group is refused', async () => {
            const { code, text } = await drive('refuses heat');
            assert.strictEqual(code, 0, text);
            assert.match(text, /PP HEAT group +refused, code 31/);
            assert.match(text, /4650 alone +OK, gearbox oil 78\.0 C/);
        }),
        t.test('skips memory reads on unlisted software', async () => {
            const { code, text, sent } = await drive('other software');
            assert.strictEqual(code, 0, text);
            assert.ok(!sent.some(line => line.startsWith('SENT 12 23 ')), text);
        }),
        t.test('stops before any group read when the car is moving', async () => {
            const { code, text, sent } = await drive('moving');
            assert.strictEqual(code, 1);
            assert.match(text, /Stopped: the car is moving/);
            assert.strictEqual(sent.length, 2);
        }),
        t.test('sends nothing while something else is reading', async () => {
            const { code, text, sent } = await drive('another reader');
            assert.strictEqual(code, 1);
            assert.match(text, /something else is reading the car/);
            assert.strictEqual(sent.length, 0);
        }),
    ]);
});
