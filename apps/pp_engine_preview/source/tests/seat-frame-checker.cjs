'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const CHECKER = path.join(__dirname, 'support', 'check-seat-frame.cjs');
const SCREEN = [20, 26, 34], RED = [255, 48, 59], GRAY = [54, 54, 54], STRIP = [1, 4, 8];

// A 120 × 10 capture at screen row 938: one row of screen, the eight rows of the strip, one row of screen.
function band(strip) {
    const pixels = Buffer.alloc(120 * 10 * 3);
    for (let y = 0; y < 10; y++) {
        for (let x = 0; x < 120; x++) pixels.set(y >= 1 && y <= 8 ? strip(x) : SCREEN, (y * 120 + x) * 3);
    }
    return pixels;
}

function leds(lit, positions) {
    return x => (x % 32 >= 24 || x >= positions * 32 ? STRIP : x < lit * 32 ? RED : GRAY);
}

test('the capture checker run by hand takes the number of heat levels the seat has', t => {
    const folder = mkdtempSync(path.join(tmpdir(), 'pp-seat-captures-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const save = (name, pixels) => {
        const file = path.join(folder, name);
        writeFileSync(file, pixels);
        return file;
    };
    const clean = save('clean.rgb', band(() => SCREEN));
    const twoOfThree = save('two-of-three.rgb', band(leds(2, 3)));
    const plain = save('plain-strip.rgb', band(() => STRIP));
    const check = (...frames) => spawnSync(process.execPath, [CHECKER, 'driver', clean, ...frames], { encoding: 'utf8' });

    let run = check('2/3', twoOfThree, '0c/3', plain);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /driver level 2\/3 shows the expected LED strip/);
    assert.match(run.stdout, /driver level 0c\/3 shows the expected LED strip/);

    run = check('2', twoOfThree);
    assert.equal(run.status, 1, 'a seat with four levels has a fourth, unlit LED');
    assert.match(run.stderr, /changed an unlit LED at screen \(960, 939\): expected RGB 54,54,54, got 1,4,8/);

    run = check('0', plain);
    assert.equal(run.status, 1, 'a settled Off shows the clean screen');
    assert.match(run.stderr, /changed the clear strip at screen \(864, 939\)/);

    run = check('4/4', save('four-of-four.rgb', band(leds(4, 4))));
    assert.equal(run.status, 0, run.stderr);

    run = check('5', plain);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^Usage:/);

    run = check('2/3', twoOfThree, '0c/3');
    assert.equal(run.status, 1, 'every level needs its capture');
    assert.match(run.stderr, /^Usage:/);
});
