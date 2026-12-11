'use strict';

const { readFileSync } = require('node:fs');

// Full-panel and 136 × 10 captures include eight guard pixels on each horizontal edge.
const seatX = { driver: 864, passenger: 2486 };
const led = [255, 48, 59];

function layoutOf(side, frame, label) {
    if (!Object.hasOwn(seatX, side)) throw new Error('Choose driver or passenger');
    const layouts = [[2880, 960, seatX[side], 938, 8], [136, 10, 8, 0, 8], [120, 120, 0, 98, 0], [120, 10, 0, 0, 0]];
    const layout = layouts.find(([w, h]) => frame.length === w * h * 3 || frame.length === w * h * 4);
    if (!layout) throw new Error(label + ' requires packed RGB or RGBA at 2880×960, 120×120, 136×10 or 120×10');
    return layout;
}

function readBand(frame, layout, margin, label) {
    const [w, h, left, top] = layout;
    const width = 120 + 2 * margin;
    const channels = frame.length / (w * h);
    const band = Buffer.alloc(width * 10 * 3);
    for (let y = 0; y < 10; y++) {
        let redWidth = 0;
        for (let x = -margin; x < 120 + margin; x++) {
            const i = ((top + y) * w + left + x) * channels;
            if (channels === 4 && frame[i + 3] !== 255) {
                throw new Error(label + ' requires opaque pixels from the final composition');
            }
            const j = (width * y + x + margin) * 3;
            band.set(frame.subarray(i, i + 3), j);
            const r = frame[i], g = frame[i + 1], b = frame[i + 2];
            // Different red paints can meet over the blocks and in all three gaps.
            if (x >= 0 && x < 120 && r >= 160 && r - g >= 100 && r - b >= 100) redWidth++;
        }
        if (redWidth === 120) throw new Error(label + ' has a continuous red line at screen row ' + (938 + y));
    }
    return band;
}

function checkSeatFrame(side, level, clean, frame) {
    if (!Number.isInteger(level) || level < 0 || level > 4) throw new Error('The seat level must be 0 through 4');
    const stage = ['first Off', 'level one', 'level two', 'level three', 'full heat'][level];
    const label = side + ' ' + stage;
    const refLayout = layoutOf(side, clean, side + ' clean reference');
    const frameLayout = layoutOf(side, frame, label);
    const margin = Math.min(refLayout[4], frameLayout[4]);
    const trim = readBand(clean, refLayout, margin, side + ' clean reference');
    const actual = readBand(frame, frameLayout, margin, label);
    for (let y = 0; y < 10; y++) {
        for (let x = -margin; x < 120 + margin; x++) {
            const i = (y * (120 + 2 * margin) + x + margin) * 3;
            const face = y >= 1 && y <= 8 && x >= 0 && x < level * 32 && x % 32 < 24;
            const expected = face ? led : trim.subarray(i, i + 3);
            if (!expected.every((value, channel) => value === actual[i + channel])) {
                throw new Error(label + ' changed ' + (face ? 'an LED face' : 'the trim') +
                    ' at screen (' + (seatX[side] + x) + ', ' + (938 + y) + ')' +
                    ': expected RGB ' + expected.join(',') + ', got ' + actual.subarray(i, i + 3).join(','));
            }
        }
    }
}

module.exports = { checkSeatFrame };

if (require.main === module) {
    const [side, cleanPath, ...frames] = process.argv.slice(2);
    try {
        if (!frames.length || frames.length % 2 || frames.some((value, i) => i % 2 === 0 && !/^[0-4]$/.test(value))) throw new Error(
            'Usage: node tests/support/check-seat-frame.cjs driver|passenger CLEAN LEVEL FRAME [LEVEL FRAME ...]\n' +
            'Use native, aligned, top-down, tightly packed RGB(A) final compositions. CLEAN must be independently ' +
            'known clean in the same display state. Supply full panels, seat crops, or 120×10 / 136×10 bands at row 938 (136 includes eight pixels on either side).');
        const clean = readFileSync(cleanPath);
        for (let i = 0; i < frames.length; i += 2) {
            const level = Number(frames[i]), path = frames[i + 1];
            try {
                checkSeatFrame(side, level, clean, readFileSync(path));
                console.log(side + ' level ' + level + ' matches the clean trim and expected LEDs in ' + path);
            } catch (error) {
                console.error(error.message);
                process.exitCode = 1;
            }
        }
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
