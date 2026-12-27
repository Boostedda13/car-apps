'use strict';

const assert = require('node:assert/strict');
const { Canvas } = require('../../package/renderer/kit/canvas');

// A seat surface holds its glyph and nothing else. Every byte is compared, alpha included, so
// a bar, a dark patch or a stray pixel anywhere on the 120 x 120 px fails.
function assertSeatSurface(frame, glyph, label) {
    assert.deepEqual([frame.w, frame.h], [120, 120]);
    const expected = new Canvas(120, 120).image(glyph, 42, 13, 84, 84);
    const i = frame.d.findIndex((value, index) => value !== expected.d[index]);
    if (i === -1) return;
    const pixel = Math.floor(i / 4);
    assert.fail(label + ' has a wrong pixel at (' + pixel % 120 + ', ' + Math.floor(pixel / 120) + ')');
}

module.exports = { assertSeatSurface };
