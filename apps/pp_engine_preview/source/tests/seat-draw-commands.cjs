'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Recorder, makeImage, dropImage } = require('../package/renderer/kit/record');
const { paint } = require('../tools/pp-data-overlays/strip');

test('the seat painter sends a clear, its glyph and, while heat is on, one opaque strip under its LED faces', (t) => {
    const glyphs = [0, 1].map(() => makeImage(84, 84, Buffer.alloc(84 * 84 * 4)));
    t.after(() => glyphs.forEach(dropImage));
    const actual = new Recorder(120, 120);
    const expected = new Recorder(120, 120);
    for (const key of ['driver.heat', 'passenger.heat']) {
        const box = { key, x: 0, y: 0, w: 120, h: 120 };
        for (const max of [1, 2, 3, 4]) {
            for (let level = max; level >= 0; level--) {
                expected.reset().clear().image(glyphs[level ? 1 : 0], 42, 13, 84, 84);
                if (level) {
                    // The whole strip first, so no pixel of it stays see-through. Then one face per level the seat has.
                    expected.fillRect(0, 99, 120, 8, '#010408');
                    [0, 32, 64, 96].slice(0, max).forEach((left, i) => {
                        expected.fillRect(left, 99, 24, 8, i < level ? '#ff303b' : '#363636');
                    });
                }
                for (const pressed of [null, key]) {
                    paint(actual, [], [box], pressed, { [key]: { level, max } }, { [key]: glyphs });
                    assert.deepEqual(actual.words(), expected.words(), key + ' level ' + level + '/' + max);
                }
            }
        }
    }
});
