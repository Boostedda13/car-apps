'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Canvas, rgba, withAlpha } = require('../package/renderer/kit/canvas');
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
        const width = this.textWidth(text, size, style);
        const left = x - (style.align === 'right' ? width : style.align === 'center' ? width / 2 : 0);
        calls.push({ text, left, right: left + width, baseline, color, font: style.font, size });
        return draw.apply(this, arguments);
    });
    drawWidget(sample);
    return calls;
}

test('widget frame is transparent and the segmented wings track live boost', () => {
    const empty = drawWidget({ boostMax: 2.5 });
    const half = drawWidget({ boost: 1.25, boostMax: 2.5 });
    const across = drawWidget({ boost: 1.75, boostMax: 2.5 });
    const smaller = drawWidget({ boost: 1.25, boostMax: 5 });
    const saturated = drawWidget({ boost: 4, boostMax: 2.5 });
    assert(Buffer.isBuffer(half));
    assert.equal(half.length, 600 * 440 * 4);
    for (const [x, y] of [[0, 0], [WIDGET_WIDTH - 1, WIDGET_HEIGHT - 1], [300, 207], [310, 430], [57, 150]]) {
        assert.deepEqual(pixel(half, x, y), [0, 0, 0, 0]);
    }
    const cyan = rgba(METRIC_COLORS.boost);
    const track = withAlpha(METRIC_COLORS.boost, 0.18);
    const assertTrack = (frame, x, y) => {
        const [r, g, b, a] = pixel(frame, x, y);
        assert.equal(a, track[3]);
        for (const [channel, expected] of [[r, track[0]], [g, track[1]], [b, track[2]]]) {
            assert(Math.abs(channel - expected) <= 1);
        }
    };
    assertTrack(empty, 47, 140);
    assert.deepEqual(pixel(half, 165, 186), cyan);
    assertTrack(half, 435, 186);
    assert.deepEqual(pixel(across, 435, 186), cyan);
    assertTrack(smaller, 165, 186);
    assert.deepEqual(pixel(saturated, 551, 140), cyan);
    assertTrack(drawWidget({ boost: -0.15 }), 47, 140);
});

test('the wordmark and Spanish SAE boost are centered and thermal labels fit their rows', (t) => {
    const calls = observeText(t, { units: 'sae', language: 'es', boost: 1.08, oil: 110, intake: 38, heat: -65 });
    const [mark, name, boost, pressure, pressureUnit] = calls;
    assert.deepEqual([mark.text, name.text, boost.text, pressure.text, pressureUnit.text],
        ['PP', 'TUNED', 'Sobrepresión', '16', 'psi']);
    assert.equal(mark.font, FONT.label);
    assert.equal(mark.color, COLOR.selected);
    assert.equal(name.color, COLOR.text);
    assert.equal((mark.left + name.right) / 2, WIDGET_WIDTH / 2);
    assert.equal(boost.color, METRIC_COLORS.boost);
    assert.equal(pressure.font, FONT.number);
    assert.equal(pressure.color, COLOR.text);
    assert.equal((pressure.left + pressure.right) / 2, WIDGET_WIDTH / 2);
    assert(pressure.size >= 85);
    assert(pressure.baseline < pressureUnit.baseline);
    const rows = [
        ['Aceite del motor', '230', '°F', METRIC_COLORS.oil],
        ['Aire de admisión', '100', '°F', METRIC_COLORS.intake],
        ['Admisión sobre exterior', '-117', '°F', METRIC_COLORS.heat],
    ];
    let lastBaseline = pressureUnit.baseline;
    for (const [label, value, unit, color] of rows) {
        const labelIndex = calls.findIndex((call) => call.text === label);
        assert(labelIndex >= 0, label + ' is missing');
        const [caption, readout, units] = calls.slice(labelIndex, labelIndex + 3);
        assert(caption.baseline > lastBaseline);
        assert.equal(caption.left, 59);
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
        lastBaseline = caption.baseline;
    }
});

test('metric display leaves unavailable samples unknown and preserves real zero', (t) => {
    const calls = observeText(t, { boost: 0, boostMax: -1, oil: null, intake: Infinity, heat: '24' });
    assert.deepEqual(calls.map((call) => call.text), [
        'PP', 'TUNED', 'Boost', '0.00', 'bar', '0', '1.25', '2.50', 'Engine oil', '—',
        'Intake air', '—', 'Intake above outside', '—',
    ]);
    assert.deepEqual(drawWidget(null), drawWidget({}));
});

test('background thermal readings fall back only when intake or delta is absent', (t) => {
    const values = { background: true, units: 'sae', language: 'es', oil: 96, intake: 35,
        coolant: 90, outside: 10 };
    const { mock } = t;
    const captured = () => {
        const calls = observeText(t, values).map((call) => call.text).slice(8);
        mock.restoreAll();
        return calls;
    };
    assert.deepEqual(captured(), ['Aceite del motor', '205', '°F', 'Aire de admisión', '95', '°F', 'Exterior', '50', '°F']);
    values.intake = undefined;
    values.heat = 0;
    assert.deepEqual(captured(), ['Aceite del motor', '205', '°F', 'Refrigerante', '194', '°F', 'Admisión sobre exterior', '0', '°F']);
    values.background = false;
    assert.deepEqual(captured(), ['Aceite del motor', '205', '°F', 'Aire de admisión', '—', 'Admisión sobre exterior', '0', '°F']);
});
