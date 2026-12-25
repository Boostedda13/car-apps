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
        assert.ok(color, "Missing visible color for " + text);
        const width = this.textWidth(text, size, style);
        const left = x - (style.align === 'right' ? width : style.align === 'center' ? width / 2 : 0);
        calls.push({ text, left, right: left + width, baseline, color, font: style.font, size });
        return draw.apply(this, arguments);
    });
    drawWidget(sample);
    return calls;
}

test('turbo stays clear of pressure and the ignition divider', () => {
    for (const boost of [undefined, 0, 1.8, 4, 10]) {
        const frame = drawWidget({boost});
        assert.equal(frame.length, WIDGET_WIDTH * WIDGET_HEIGHT * 4);
        assert(pixel(frame,184,116)[3] > 0);
        for (let y = 70; y < 158; y++) {
            const start = (y * WIDGET_WIDTH + 256) * 4;
            assert(frame.subarray(start, start + 9 * 4).every(v => v === 0));
        }
        for (let x = 36; x < 564; x++) assert(pixel(frame,x,166)[3] > 0);
    }
});

test('logo, pre-throttle pressure and six signed cylinder angles fit in Spanish', (t) => {
    const sample = { units: 'metric', language: 'es', preBoost: 1.08, boost: 0.02, retard: -2.4, ethanol: 78,
        heat: -65, angles: [12.5, -20.5, 40, 0, null, -1.5] };
    const calls = observeText(t, sample);
    const [pressure, unit, ignition] = calls;
    assert.deepEqual(calls.map(c => c.text), [
        '16', 'psi', 'Encendido °', '+12.5', '-20.5', '+40.0', '0.0', '—', '-1.5',
        'Retardo', '-2.4°', 'Etanol', '78%', 'Dif. IAT', '-117°F',
    ]);
    const logo = drawWidget({}).subarray(16 * 2400, 65 * 2400);
    assert(logo.includes(Buffer.from([117, 50, 229, 255])));
    assert(logo.includes(Buffer.from([255, 255, 255, 255])));
    assert.equal(pressure.font, FONT.number);
    assert.equal(pressure.color, COLOR.text);
    assert.equal((pressure.left + pressure.right) / 2, 357);
    assert(unit.left > pressure.right && unit.right < 564 && unit.size < pressure.size / 2);
    assert(pressure.size >= 85);
    assert(ignition.left > 205 && ignition.right < 395);
    for (const [index, angle] of calls.slice(3, 9).entries()) {
        assert(angle.left > 36 + index * 88 && angle.right < 36 + (index + 1) * 88);
    }
    for (const [index, bounds] of [[36, 185], [185, 336], [336, 564]].entries()) {
        const [caption, value] = calls.slice(9 + index * 2);
        assert(caption.left > bounds[0] && caption.right < bounds[1]);
        assert(value.left > bounds[0] && value.right < bounds[1]);
        assert.equal(caption.font, FONT.label);
        assert.equal(value.font, FONT.value);
        assert.equal(value.color, COLOR.text);
    }
});

test('six bars stay clear of signed numbers and the bottom row at maximum height', () => {
    for (const language of ['en','es']) {
        const frame = drawWidget({language, angles:[30,-30,80,-80,90,-90],heat:100,ethanol:100,retard:-48});
        for (let i=0; i<6; i++) {
            const color=rgba(i%2 ? METRIC_COLORS.oil : METRIC_COLORS.speed);
            const x=80+i*88;
            for (const y of [218,247,272]) assert.deepEqual(pixel(frame,x,y),color);
            assert.equal(pixel(frame,x+30,257)[3],0);
        }
        for (const [start,end] of [[158,166],[168,179],[209,215],[275,285],[318,329],[332,340]]) {
            assert(frame.subarray(start*2400,end*2400).every(v=>v===0), 'clearance at '+start);
        }
    }
});

test('startup distinguishes missing sensors and real zero without unrelated fallback metrics', (t) => {
    const calls = observeText(t, { preBoost: 0, boost: 1, torque: 500, rpm: 6000, angles: [0, NaN, Infinity, '2'],
        retard: 0, ethanol: 0, heat: null, outside: 10, intake: 50 });
    assert.deepEqual(calls.map(call => call.text), [
        '0', 'psi', 'Ignition °', '0.0', '—', '—', '—', '—', '—',
        'Avg pull', '0.0°', 'Ethanol', '0%', 'IAT diff', '—',
    ]);
    assert(drawWidget(null).equals(drawWidget({})));
});

test('fallback boost and temperature difference always use SAE for both telemetry paths', (t) => {
    for (const language of ['en', 'es']) {
        for (const background of [true, false]) {
            const sample = { language, background, preBoost: NaN, boost: 1, boostMax: 2, heat: 10 };
            const calls = observeText(t, { ...sample, units: 'metric' }).map(call => call.text);
            t.mock.restoreAll();
            assert.equal(calls[0], '15');
            assert.equal(calls.at(-1), '18°F');
            const expected = drawWidget({ ...sample, units: 'sae' });
            assert(expected.equals(drawWidget({ ...sample, units: 'metric' })));
            assert(expected.equals(drawWidget(sample)));
        }
    }
});

test('PP FUEL compares actual and target on one row each, with fixed psi and precision', t => {
    const sample = { fuel: true, units: 'metric', rail: 4961.2, railTarget: 4999.7, lambda: 0.819,
        lambdaTarget: 0.84, lowPsi: 72.6, ethanol: 67.2, boost: 1.3, heat: 23 };
    const calls = observeText(t, sample);
    assert.deepEqual(calls.map(c => c.text), ['Target',
        'HPFP', '4961', '5000', 'LPFP', '73',
        'Lambda', '0.82', '0.84', 'Ethanol', '67%']);
    assert.equal(calls[2].baseline, calls[7].baseline);
    assert.equal(calls[3].baseline, calls[8].baseline);
    assert(calls[3].right < calls[0].left && calls[0].right < calls[8].left);
    assert(calls[0].baseline > calls[3].baseline - calls[3].size / 2);
    assert(calls[0].baseline < calls[3].baseline);
    assert(calls[2].size > calls[3].size);
    const canvas = new Canvas(WIDGET_WIDTH, WIDGET_HEIGHT);
    drawWidget({ boost: 1.2, angles: [1, 2, 3, 4, 5, 6] }, canvas);
    assert(drawWidget(sample, canvas).equals(drawWidget(sample)));
    assert(drawWidget({}, canvas).equals(drawWidget({})));
});

test('PP FUEL keeps missing channels separate from zero and fits Spanish headings', t => {
    const calls = observeText(t, { fuel: true, language: 'es', rail: 0, railTarget: null, lambda: Infinity,
        lambdaTarget: 1, lowPsi: '60', ethanol: 0 });
    assert.deepEqual(calls.slice(2, 4).map(c => c.text), ['0', '—']);
    assert.deepEqual(calls.slice(7, 9).map(c => c.text), ['—', '1.00']);
    assert.equal(calls[5].text, '—');
    assert.equal(calls[10].text, '0%');
    assert.equal(calls[0].text, 'Objetivo');
    assert.equal(calls[9].text, 'Etanol');
    for (const label of calls.slice(0, 1)) assert(label.left > 223 && label.right < 377);
    for (const left of calls.slice(1, 6)) assert(left.left > 36 && left.right < 300);
    for (const right of calls.slice(6)) assert(right.left > 300 && right.right < 564);
});
