'use strict';

// Run with a trusted checkout of IterioDev/car-apps/tools/iteriodev-overlays.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { Canvas } = require('../../package/renderer/kit/canvas');
const { play } = require('../../package/renderer/kit/record');
const { makeIcons, dropIcons, SIZE } = require('../pp-data-overlays/oe-icons');
const { startStrip } = require('../pp-data-overlays/strip');
const { checkSeatFrame } = require('../../tests/support/check-seat-frame.cjs');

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
    const painter = vm.runInNewContext(declarations.join('\n') + '\n({ drawButton, LAYOUT })', { Buffer }, opts);
    const decoder = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(folder, 'png.js'), 'utf8'), {
        Buffer, module: decoder, require(name) {
            assert.equal(name, 'zlib', 'Unexpected upstream PNG decoder dependency');
            return zlib;
        },
    }, opts);
    return { ...painter, decode: decoder.exports.decode };
}

class PixelClient extends EventEmitter {
    connect() { this.ready = true; this.emit('ready', { w: 2880, h: 960 }, { touch: true }); }
    place(box) { this.placement = box; }
    close() {}
    claim() {}
    show() {}
    frame(record) { this.pixels = play(record.words(), new Canvas(record.w, record.h)); }
}

function compareSeat(folder, upstream, side) {
    const key = side + '.heat';
    const layout = upstream.LAYOUT;
    const image = upstream.decode(fs.readFileSync(path.join(folder, 'icons', 'hmi-heat-' + side + '.png')));
    assert.deepEqual([image.w, image.h], [SIZE, SIZE]);
    const alpha = Buffer.alloc(SIZE * SIZE);
    for (let i = 0; i < alpha.length; i++) alpha[i] = image.data[4 * i + 3];
    const artwork = makeIcons({ [key]: alpha });
    const clean = new Canvas(120, 120);
    for (let y = 0; y < 120; y++) for (let x = 0; x < 120; x++) {
        const shade = (x * 3 + y * 7) % 40 + (side === 'driver' ? 22 : 41);
        clean.d.set([shade, shade + 8, shade + 20, 255], (120 * y + x) * 4);
    }
    const native = new Canvas(120, 120).blit(clean, 0, 0).fillRect(0, 99, 120, 6, '#ff0000');
    let now = 0;
    const client = new PixelClient();
    const strip = startStrip(() => client, () => {}, () => {}, () => now);
    const report = [];
    try {
        strip.setHeatIcons(artwork);
        assert.equal(strip.setSeatTrim(key, Buffer.from(clean.d.subarray(120 * 99 * 4, 120 * 105 * 4))), true);
        now = 16000;
        for (const level of [1, 2, 3, 4, 0]) {
            strip.replace(0, [], { [key]: { level, max: 4 } });
            assert.deepEqual(client.placement, { x: layout.buttons[key], y: layout.y, w: layout.buttonW, h: layout.h, scale: 1 });
            for (const max of [1, 2, 3, 4]) {
                const external = new Canvas(120, 120);
                upstream.drawButton(external.d, layout, 'heat', image, max, false, max);
                const ppAbove = new Canvas(120, 120).blit(native, 0, 0).blit(external, 0, 0).blit(client.pixels, 0, 0);
                checkSeatFrame(side, level, clean.d, ppAbove.d);
                // An upper independently drawn button can overwrite PP. Setup removes that button.
                const upperHidden = new Canvas(120, 120).blit(native, 0, 0).blit(client.pixels, 0, 0);
                checkSeatFrame(side, level, clean.d, upperHidden.d);
                const upperVisible = new Canvas(120, 120).blit(upperHidden, 0, 0).blit(external, 0, 0);
                let upperState = 'matches';
                try { checkSeatFrame(side, level, clean.d, upperVisible.d); }
                catch (error) {
                    if (!/has a continuous red line|changed (an LED face|the trim)/.test(error.message)) throw error;
                    upperState = 'overwrites PP';
                }
                report.push([level, max + '/' + max, 'exact', 'exact', upperState].join('\t'));
            }
        }
    } finally {
        strip.close();
        dropIcons(artwork);
    }
    return report;
}

function main(folder) {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'component.json'), 'utf8'));
    assert.equal(manifest.id, 'iteriodev-overlays', 'Expected the IterioDev overlay tool directory');
    const upstream = loadPainter(folder);
    const driver = compareSeat(folder, upstream, 'driver');
    assert.deepEqual(compareSeat(folder, upstream, 'passenger'), driver, 'Driver and passenger differ');
    console.log('Calibrated PP strip, native-size red underline, IterioDev ' + manifest.version + ' held at maximum.');
    console.log('Exact checks compare every pixel of each 120 × 10 band with the lit LEDs and that seat’s clean trim.');
    console.log('Both seats checked. Zero is the first confirmed Off frame while the external line is still present.');
    console.log('PP level\tIterio level/max\tPP above\tUpper button hidden\tUpper button visible');
    console.log(driver.join('\n'));
}

if (process.argv.length !== 3) {
    console.error('Usage: node tools/dev/seat-composition.cjs <IterioDev/car-apps/tools/iteriodev-overlays>');
    process.exitCode = 2;
} else {
    main(process.argv[2]);
}
