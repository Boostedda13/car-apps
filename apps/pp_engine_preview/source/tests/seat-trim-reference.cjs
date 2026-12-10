'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Canvas } = require('../package/renderer/kit/canvas');
const { Recorder, play } = require('../package/renderer/kit/record');
const { SIZE, makeIcons, dropIcons } = require('../tools/pp-data-overlays/oe-icons');
const { paint } = require('../tools/pp-data-overlays/strip');

const width = 120, height = 120, accentY = 99, accentHeight = 6;

function factoryTrim(side) {
    const trim = new Canvas(width, height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const across = side === 'driver' ? x : width - 1 - x;
            trim.d.set([24 + across, 18 + y, 37 + Math.floor(across / 2), 255], 4 * (y * width + x));
        }
    }
    return trim;
}

// Include the two rows below the factory accent and one guard row on each side.
function indicatorRows(frame) {
    return Buffer.from(frame.d.subarray((accentY - 1) * width * 4, (accentY + 9) * width * 4));
}

test('a supplied clean trim sample restores the spaced indicators and Off over a lingering factory line', (t) => {
    const sides = ['driver', 'passenger'];
    const trims = sides.map(factoryTrim);
    const samples = trims.map(trim => new Canvas(width, accentHeight).copyRows(trim, 0, -accentY));
    const icons = makeIcons(Object.fromEntries(sides.map(side => [side + '.heat', Buffer.alloc(SIZE * SIZE, 255)])));
    t.after(() => dropIcons(icons));

    for (const [index, side] of sides.entries()) {
        const trim = trims[index], key = side + '.heat';
        const factory = new Canvas(width, height).blit(trim, 0, 0).fillRect(0, accentY, width, accentHeight, '#ff303b');
        const box = { key, x: 0, y: 0, w: width, h: height };
        const record = new Recorder(width, height);
        for (const level of [0, 1, 2, 3, 4, 0]) {
            paint(record, [], [box], null, { [key]: { level, max: 4 } }, icons);
            const overlay = play(record.words(), new Canvas(width, height));
            // The fixture supplies this image. Obtaining a clean, registered sample on a car is a separate requirement.
            function composite(sample, x = 0) {
                return new Canvas(width, height).blit(factory, 0, 0)
                    .image(sample, x, accentY, width, accentHeight).blit(overlay, 0, 0);
            }

            const expected = new Canvas(width, height).blit(trim, 0, 0);
            if (level) {
                for (const [i, x] of [0, 32, 64, 96].entries()) {
                    expected.fillRect(x, accentY, 24, 8, i < level ? '#ff303b' : '#363636');
                }
            }
            const reference = indicatorRows(expected);
            assert(reference.equals(indicatorRows(composite(samples[index]))),
                side + ' level ' + level + ' must match the clean reference with the correct trim sample');
            if (!level) {
                assert(!reference.equals(indicatorRows(composite(samples[1 - index]))), 'wrong seat');
                assert(!reference.equals(indicatorRows(composite(samples[index], 1))), 'one pixel to the right');
            }
        }
    }
});
