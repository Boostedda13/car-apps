'use strict';

const { readFileSync } = require('node:fs');

// The seat's LED strip is screen rows 939–946 and 120 px wide. It belongs to PP DATA Overlays:
// while it is covered, every pixel in it is a lit LED, an unlit LED or the dark strip colour,
// whatever another painter puts underneath. Full-panel and 136 × 10 captures include eight
// guard pixels on each horizontal edge.
const seatX = { driver: 864, passenger: 2486 };
const LED = [255, 48, 59];
const UNLIT = [54, 54, 54];
const STRIP = [1, 4, 8];
const STAGES = ['Off', 'level one', 'level two', 'level three', 'full heat'];

function layoutOf(side, frame, label) {
    if (!Object.hasOwn(seatX, side)) throw new Error('Choose driver or passenger');
    const layouts = [[2880, 960, seatX[side], 938, 8], [136, 10, 8, 0, 8], [120, 120, 0, 98, 0], [120, 10, 0, 0, 0]];
    const layout = layouts.find(([w, h]) => frame.length === w * h * 3 || frame.length === w * h * 4);
    if (!layout) throw new Error(label + ' requires packed RGB or RGBA at 2880×960, 120×120, 136×10 or 120×10');
    return layout;
}

function isRed(r, g, b) {
    return r >= 160 && r - g >= 100 && r - b >= 100;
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
            band.set(frame.subarray(i, i + 3), (width * y + x + margin) * 3);
            // Different red paints can meet over the LEDs and in all three gaps.
            if (x >= 0 && x < 120 && isRed(frame[i], frame[i + 1], frame[i + 2])) redWidth++;
        }
        if (redWidth === 120) throw new Error(label + ' has a continuous red line at screen row ' + (938 + y));
    }
    return band;
}

// level: the confirmed heat level, 0–4.
// options.max: how many LEDs the seat has (1–4, default 4).
// options.covered: whether the strip is painted. It always is while heat is on. At Off it is
// painted only while a tap or the Off report settles; a settled Off shows the clean screen.
function checkSeatFrame(side, level, clean, frame, options = {}) {
    if (!Number.isInteger(level) || level < 0 || level > 4) throw new Error('The seat level must be 0 through 4');
    const max = options.max === undefined ? 4 : options.max;
    if (!Number.isInteger(max) || max < 1 || max > 4 || level > max) throw new Error('The seat has 1 through 4 LEDs');
    const covered = level > 0 || options.covered === true;
    if (level > 0 && options.covered === false) throw new Error('The strip is always covered while heat is on');
    const label = side + ' ' + (level === 0 && covered ? 'covered Off' : STAGES[level]);
    const refLayout = layoutOf(side, clean, side + ' clean reference');
    const frameLayout = layoutOf(side, frame, label);
    const margin = Math.min(refLayout[4], frameLayout[4]);
    const width = 120 + 2 * margin;
    const reference = readBand(clean, refLayout, margin, side + ' clean reference');
    const actual = readBand(frame, frameLayout, margin, label);
    for (let y = 0; y < 10; y++) {
        for (let x = -margin; x < 120 + margin; x++) {
            const i = (y * width + x + margin) * 3;
            const strip = covered && y >= 1 && y <= 8 && x >= 0 && x < 120;
            const face = strip && x % 32 < 24 ? Math.floor(x / 32) : -1;
            let expected = reference.subarray(i, i + 3);
            let part = 'the screen beside the strip';
            if (face >= 0 && face < level) { expected = LED; part = 'a lit LED'; }
            else if (face >= 0 && face < max && level > 0) { expected = UNLIT; part = 'an unlit LED'; }
            else if (strip) { expected = STRIP; part = 'the strip between the LEDs'; }
            else if (y >= 1 && y <= 8 && x >= 0 && x < 120) part = 'the clear strip';
            const got = actual.subarray(i, i + 3);
            if (expected[0] === got[0] && expected[1] === got[1] && expected[2] === got[2]) continue;
            const where = ' at screen (' + (seatX[side] + x) + ', ' + (938 + y) + ')';
            if (part !== 'a lit LED' && isRed(got[0], got[1], got[2])) {
                throw new Error(label + ' shows red outside its lit LEDs' + where + ': RGB ' + got.join(','));
            }
            throw new Error(label + ' changed ' + part + where +
                ': expected RGB ' + Array.from(expected).join(',') + ', got ' + got.join(','));
        }
    }
}

module.exports = { checkSeatFrame };

if (require.main === module) {
    const [side, cleanPath, ...frames] = process.argv.slice(2);
    try {
        if (!frames.length || frames.length % 2 || frames.some((value, i) => i % 2 === 0 && !/^([0-4]|0c)(\/[1-4])?$/.test(value))) throw new Error(
            'Usage: node tests/support/check-seat-frame.cjs driver|passenger CLEAN LEVEL FRAME [LEVEL FRAME ...]\n' +
            'LEVEL is 0 to 4, or 0c for the covered strip shown for a few seconds after a tap or the Off report.\n' +
            'Add /3, /2 or /1 for a seat with fewer than four levels, for example 2/3 or 0c/3.\n' +
            'Use native, aligned, top-down, tightly packed RGB(A) final compositions. CLEAN must be independently ' +
            'known clean in the same display state. Supply full panels, seat crops, or 120×10 / 136×10 bands at row 938 (136 includes eight pixels on either side).');
        const clean = readFileSync(cleanPath);
        for (let i = 0; i < frames.length; i += 2) {
            const [state, levels] = frames[i].split('/');
            const level = Number(state[0]), path = frames[i + 1];
            try {
                checkSeatFrame(side, level, clean, readFileSync(path), { covered: state.length > 1 || level > 0, max: levels ? Number(levels) : 4 });
                console.log(side + ' level ' + frames[i] + ' shows the expected LED strip in ' + path);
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
