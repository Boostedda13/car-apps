'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Recorder, makeImage, dropImage } = require('../package/renderer/kit/record');
const { paint } = require('../tools/pp-data-overlays/strip');

for (const [key, height, x, y] of [['driver.heat', 120, 42, 13], ['passenger.heat', 120, 42, 13], ['driver.wheel', 94, 36, 0]]) {
    test(key + ' is drawn as its symbol alone: red at every heat level, white at Off, with no bar', (t) => {
        const glyphs = [0, 1].map(() => makeImage(84, 84, Buffer.alloc(84 * 84 * 4)));
        t.after(() => glyphs.forEach(dropImage));
        const actual = new Recorder(120, height);
        const expected = new Recorder(120, height);
        for (const max of [1, 2, 3, 4]) {
            for (let level = max; level >= 0; level--) {
                expected.reset().clear().image(glyphs[level ? 1 : 0], x, y, 84, 84);
                paint(actual, [], [{ key, x: 0, y: 0, w: 120, h: height }], null, { [key]: { level, max } }, { [key]: glyphs });
                assert.deepEqual(actual.words(), expected.words(), key + ' level ' + level + '/' + max);
            }
        }
    });
}
