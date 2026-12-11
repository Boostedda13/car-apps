'use strict';

// Run with a trusted checkout of IterioDev/car-apps/tools/iteriodev-overlays.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { Canvas } = require('../../package/renderer/kit/canvas');
const { Recorder, play } = require('../../package/renderer/kit/record');
const { makeIcons, dropIcons, SIZE } = require('../pp-data-overlays/oe-icons');
const { paint, hitAreas, TOP, HEIGHT } = require('../pp-data-overlays/strip');
const { OVERLAY_COLORS } = require('../../package/renderer/theme');

function unique(source, pattern) {
    const matches = source.match(pattern);
    assert.equal(matches && matches.length, 1, 'Upstream source changed. Review ' + pattern);
    return matches[0];
}

function loadPainter(folder) {
    const source = fs.readFileSync(path.join(folder, 'overlays.js'), 'utf8');
    const opts = { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } };
    // Extract only the upstream declarations used by its painter. The service entry point is never evaluated.
    const declarations = [
        unique(source, /^const LAYOUT = \{[\s\S]*?^const ICON_DX = [^\n]+$/gm),
        unique(source, /^const RED = [^\n]+\nconst OFF_ALPHA = [^\n]+$/gm),
        unique(source, /^\/\* ---- drawing: premultiplied RGBA ---- \*\/[\s\S]*?(?=^\/\* ---- the service ---- \*\/)/gm),
    ];
    const painter = vm.runInNewContext(declarations.join('\n') + '\n({ drawButton, LAYOUT, RED })', { Buffer }, opts);
    const decoder = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(folder, 'png.js'), 'utf8'), {
        Buffer, module: decoder, require(name) {
            assert.equal(name, 'zlib', 'Unexpected upstream PNG decoder dependency');
            return zlib;
        },
    }, opts);
    return { ...painter, decode: decoder.exports.decode };
}

// Count contiguous red pixels and list every non-red interval, including an unlit end of the row.
function measureRow(canvas, y, colors) {
    const gaps = [];
    let gapStart = 0, run = 0, longest = 0;
    for (let x = 0; x < canvas.w; x++) {
        const i = 4 * (y * canvas.w + x);
        const rgb = (canvas.d[i] << 16) | (canvas.d[i + 1] << 8) | canvas.d[i + 2];
        if (canvas.d[i + 3] === 255 && colors.has(rgb)) {
            if (gapStart !== null) {
                if (x > gapStart) gaps.push(gapStart + '–' + (x - 1));
                gapStart = null;
            }
            longest = Math.max(longest, ++run);
        } else {
            if (gapStart === null) gapStart = x;
            run = 0;
        }
    }
    if (gapStart !== null) gaps.push(gapStart + '–' + (canvas.w - 1));
    return longest + ' px / ' + (gaps.join(',') || 'none');
}

function measureRows(canvas, start, end, colors) {
    const description = measureRow(canvas, start, colors);
    for (let y = start + 1; y <= end; y++) {
        assert.equal(measureRow(canvas, y, colors), description, 'Unequal indicator scanlines at row ' + y);
    }
    return description;
}

function compareSeat(folder, upstream, key, colors) {
    const { LAYOUT: layout } = upstream;
    const box = hitAreas(0, { [key]: { level: 4, max: 4 } }).find(area => area.key === key);
    assert.deepEqual([box.x, TOP + box.y, box.w, box.h], [layout.buttons[key], layout.y, layout.buttonW, layout.h]);
    assert.deepEqual([box.w, box.h, layout.lineY, layout.lineH], [120, HEIGHT, 99, 6], 'Review the geometry before comparing rows');
    const side = key.split('.')[0];
    const image = upstream.decode(fs.readFileSync(path.join(folder, 'icons', 'hmi-heat-' + side + '.png')));
    assert.deepEqual([image.w, image.h], [SIZE, SIZE]);
    const alpha = Buffer.alloc(SIZE * SIZE);
    for (let i = 0; i < alpha.length; i++) alpha[i] = image.data[4 * i + 3];
    const artwork = makeIcons({ [key]: alpha });
    const report = [];
    try {
        for (const level of [3, 4, 0]) {
            const recording = new Recorder(box.w, box.h);
            paint(recording, [], [{ ...box, x: 0, y: 0 }], null, { [key]: { level, max: 4 } }, artwork);
            const pp = new Canvas(box.w, box.h);
            play(recording.words(), pp);
            for (const max of [1, 2, 3, 4]) {
                const external = new Canvas(box.w, box.h);
                upstream.drawButton(external.d, layout, 'heat', image, max, false, max);
                for (const [top, bottom, label] of [[pp, external, 'PP'], [external, pp, 'Iterio']]) {
                    const composite = new Canvas(box.w, box.h).blit(bottom, 0, 0).blit(top, 0, 0);
                    report.push([level, max + '/' + max, label, measureRows(composite, 99, 104, colors),
                        measureRows(composite, 105, 106, colors)].join('\t'));
                }
            }
        }
    } finally {
        dropIcons(artwork);
    }
    return report;
}

function main(folder) {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'component.json'), 'utf8'));
    assert.equal(manifest.id, 'iteriodev-overlays', 'Expected the IterioDev overlay tool directory');
    const upstream = loadPainter(folder);
    const colors = new Set([parseInt(OVERLAY_COLORS.strip.heat.slice(1), 16), Buffer.from(upstream.RED).readUIntBE(0, 3)]);
    const driver = compareSeat(folder, upstream, 'driver.heat', colors);
    assert.deepEqual(compareSeat(folder, upstream, 'passenger.heat', colors), driver, 'Driver and passenger differ');
    console.log('IterioDev ' + manifest.version + ' held at its reported maximum. Both seats checked on a transparent base.');
    console.log('Columns give longest red run / non-red x intervals. PP Off here precedes the other layer clearing.');
    console.log('PP level\tIterio level/max\tTop\tRows 939–944\tRows 945–946');
    console.log(driver.join('\n'));
}

if (process.argv.length !== 3) {
    console.error('Usage: node tools/dev/seat-composition.cjs <IterioDev/car-apps/tools/iteriodev-overlays>');
    process.exitCode = 2;
} else {
    main(process.argv[2]);
}
