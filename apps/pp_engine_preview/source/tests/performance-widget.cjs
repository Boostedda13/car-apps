'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Canvas, rgba } = require('../package/renderer/kit/canvas');
const { COLOR, FONT, METRIC_COLORS } = require('../package/renderer/theme');
const { WIDGET_WIDTH, WIDGET_HEIGHT, drawWidget } = require('../package/renderer/performance-widget');

function pixel(frame, x, y) {
    const offset = (y * WIDGET_WIDTH + x) * 4;
    return Array.from(frame.subarray(offset, offset + 4));
}

function observeText(t, sample) {
    const calls = [];
    const draw = Canvas.prototype.text;
    t.mock.method(Canvas.prototype, 'text', function (text, x, baseline, size, color, style) {
        if (color !== COLOR.background) {
            const width = this.textWidth(text, size, style);
            const left = style.align === 'right' ? x - width : x;
            calls.push({ text, left, right: left + width, baseline, color, font: style.font });
        }
        return draw.apply(this, arguments);
    });
    drawWidget(sample);
    return calls;
}

test('widget frame has a clear background and its bar tracks live boost', () => {
    const empty = drawWidget({ boostMax: 2.5 });
    const half = drawWidget({ boost: 1.25, boostMax: 2.5 });
    const smaller = drawWidget({ boost: 1.25, boostMax: 5 });
    const saturated = drawWidget({ boost: 4, boostMax: 2.5 });
    assert(Buffer.isBuffer(half));
    assert.equal(half.length, 600 * 440 * 4);
    for (const [x, y] of [[0, 0], [WIDGET_WIDTH - 1, WIDGET_HEIGHT - 1], [300, 210], [310, 420]]) {
        assert.deepEqual(pixel(half, x, y), [0, 0, 0, 0]);
    }
    const cyan = rgba(METRIC_COLORS.boost);
    const track = rgba(COLOR.track);
    assert.deepEqual(pixel(empty, 200, 140), track);
    assert.deepEqual(pixel(half, 200, 140), cyan);
    assert.deepEqual(pixel(half, 400, 140), track);
    assert.deepEqual(pixel(smaller, 200, 140), track);
    assert.deepEqual(pixel(saturated, 530, 140), cyan);
    assert.deepEqual(drawWidget({ boost: -0.15 }).subarray(128 * WIDGET_WIDTH * 4, 152 * WIDGET_WIDTH * 4),
        empty.subarray(128 * WIDGET_WIDTH * 4, 152 * WIDGET_WIDTH * 4));
});

test('Spanish labels and SAE values fit with separate hues, glyphs and units', (t) => {
    const calls = observeText(t, { units: 'sae', language: 'es', boost: 1.08, oil: 110, intake: 38, heat: -65 });
    const rows = [
        ['Sobrepresión', '16', 'psi', METRIC_COLORS.boost],
        ['Aceite del motor', '230', '°F', METRIC_COLORS.oil],
        ['Aire de admisión', '100', '°F', METRIC_COLORS.intake],
        ['Admisión sobre exterior', '-117', '°F', METRIC_COLORS.heat],
    ];
    let index = 0;
    for (const [label, value, unit, color] of rows) {
        const labelIndex = calls.findIndex((call) => call.text === label);
        assert(labelIndex >= index, label + ' is missing or misplaced');
        const [caption, readout, units] = calls.slice(labelIndex, labelIndex + 3);
        assert.equal(caption.font, FONT.label);
        assert.equal(caption.color, color);
        assert.equal(readout.text, value);
        assert.equal(readout.font, FONT.value);
        assert.equal(readout.color, COLOR.text);
        assert.equal(units.text, unit);
        assert.equal(units.color, color);
        assert(caption.right + 12 < readout.left, label + ' needs space beside the reading');
        assert(readout.right < units.left);
        assert(units.right < WIDGET_WIDTH);
        index = labelIndex + 3;
    }
});

test('metric display leaves unavailable samples unknown and preserves real zero', (t) => {
    const calls = observeText(t, { boost: 0, boostMax: -1, oil: null, intake: Infinity, heat: '24' });
    assert.deepEqual(calls.map((call) => call.text), [
        'Boost', '0.00', 'bar', '0', '2.50 bar', 'Engine oil', '—',
        'Intake air', '—', 'Intake above outside', '—',
    ]);
    assert.deepEqual(drawWidget(null), drawWidget({}));
});
