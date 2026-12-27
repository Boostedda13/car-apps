'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Canvas, rgba } = require('../package/renderer/kit/canvas');
const { translator } = require('../package/data/language');
const { WIDGET_WIDTH, WIDGET_HEIGHT, panelLeft, panelRight, drawWidget, widgetSignature } = require('../package/renderer/performance-widget');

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

const rows = (frame, color, y0, y1) => {
    const wanted = rgba(color).slice(0, 3).join();
    let count = 0;
    for (let y = y0; y < y1; y++) for (let x = 0; x < WIDGET_WIDTH; x++) if (pixel(frame, x, y).slice(0, 3).join() === wanted) count++;
    return count;
};
const SCALE = ['0', '10', '20', '30', '40'];
const PULLING = { map: 3, preBoost: 1.8064, peak: 1.8685, retard: -0.75, ethanol: 46, intake: 36.7, heat: 13.3 };

test('PP DATA shows boost to a tenth, peak, map, ethanol, retard and intake temperature in SAE', t => {
    for (const units of ['metric', 'sae']) {
        const calls = observeText(t, { ...PULLING, units });
        t.mock.restoreAll();
        assert.deepEqual(calls.map(c => c.text).sort(),
            [...SCALE, '26.2', 'psi', 'peak 27.1', 'Map 3', 'E46', '-0.8°', '98°', '+24'].sort());
    }
});

test('every reading stays inside its own space at its widest, in both languages', t => {
    for (const language of ['en', 'es']) {
        const calls = observeText(t, { language, map: 4, preBoost: 2.4, peak: 2.41, retard: -48, ethanol: 100, intake: 120, heat: 100 });
        t.mock.restoreAll();
        const at = text => calls.find(c => c.text === text);
        const lean = c => c.right + c.size * 0.16;
        const row = [at('E100'), at('-48.0°'), at('248°'), at('+180')];
        assert.ok(row.every(Boolean), calls.map(c => c.text).join());
        assert.ok(row[0].left >= 122 && lean(row[0]) <= 240);
        assert.ok(row[1].left >= 292 && lean(row[1]) <= 422);
        assert.ok(row[2].left >= 474 && lean(row[2]) <= row[3].left + 4);
        assert.ok(row[3].right <= 610);
        assert.ok(row[3].size < row[2].size * 0.75);
        const map = at(language === 'es' ? 'Mapa 4' : 'Map 4');
        assert.ok(map.left >= 655 && map.right <= 789);
    }
});

test('missing readings show a dash, real zeros stay zero and an unknown map draws no tag', t => {
    const texts = values => { const out = observeText(t, values).map(c => c.text); t.mock.restoreAll(); return out; };
    assert.deepEqual(texts({}).sort(), [...SCALE, '—', 'peak —', '—', '—', '—'].sort());
    const zero = texts({ preBoost: 0, peak: 0, ethanol: 0, retard: 0, intake: 0, heat: 0, angles: [1, 2, 3], rpm: 6000, torque: 500 });
    assert.deepEqual(zero.sort(), [...SCALE, '0.0', 'psi', 'peak 0.0', 'E0', '0.0°', '32°', '+0'].sort());
    assert.ok(!texts({ map: NaN }).some(text => /map/i.test(text)));
    assert.ok(texts({ intake: 20, heat: null }).includes('68°'));
    assert.deepEqual(texts({ preBoost: null, boost: 1 }), texts({}), 'boost after the throttle never stands in');
    assert(drawWidget(null).equals(drawWidget({})));
});

const PSI = 14.5037738;
const slats = (boost, peak) => {
    const frame = drawWidget({ preBoost: boost / PSI, peak: peak == null ? null : peak / PSI });
    return Array.from({ length: 20 }, (_, i) => {
        const y = 311, x = Math.round(28 + 29.6 * i + 11.3 + (322 - y) * 0.587);
        return { '#8c00ff': 'V', '#ffffff': 'W', '#2a0057': '.' }['#' + Buffer.from(pixel(frame, x, y).slice(0, 3)).toString('hex')] || '?';
    }).join('');
};

test('each slat is 2 psi of a fixed 40 psi scale', () => {
    assert.equal(slats(0), '.'.repeat(20));
    assert.equal(slats(26), 'V'.repeat(13) + '.'.repeat(7));
    assert.equal(slats(27.8), 'V'.repeat(14) + '.'.repeat(6), 'a slat fills from the left');
    assert.equal(slats(26.4), 'V'.repeat(13) + '.'.repeat(7));
    assert.equal(slats(47), 'V'.repeat(20));
    assert.equal(slats(NaN), '.'.repeat(20));
    assert.equal(slats(-0.4), '.'.repeat(20));
});

test('the peak slat is white once boost falls below it', () => {
    assert.equal(slats(2, 29.6), 'V' + '.'.repeat(13) + 'W' + '.'.repeat(5));
    assert.equal(slats(29.6, 29.6).includes('W'), false);
    assert.equal(slats(28.6, 29.6).includes('W'), false, 'same slat');
    assert.equal(slats(10, 30), 'V'.repeat(5) + '.'.repeat(9) + 'W' + '.'.repeat(5), 'a whole step belongs to the slat it filled');
    assert.equal(slats(30, 46), 'V'.repeat(15) + '....W');
});

test('slats stay between the header and the bottom row', () => {
    const frame = drawWidget({ preBoost: 45 / PSI });
    const violet = rgba('#8c00ff').slice(0, 3).join();
    let top = 440, bottom = 0;
    for (let y = 70; y < 356; y++) for (let x = 0; x < WIDGET_WIDTH; x++) {
        if (pixel(frame, x, y).slice(0, 3).join() === violet) { top = Math.min(top, y); bottom = y; }
    }
    assert.ok(top > 95 && bottom < 325, top + '-' + bottom);
});

test('the scale marks every fifth slat and a line separates the bottom row', t => {
    const calls = observeText(t, { preBoost: 1 });
    t.mock.restoreAll();
    SCALE.forEach((text, i) => {
        const mark = calls.find(c => c.text === text);
        assert.ok(Math.abs((mark.left + mark.right) / 2 - (28 + 148 * i + (i ? -6 : 4))) < 2, text);
        assert.ok(mark.right < WIDGET_WIDTH);
    });
    for (const values of [{ preBoost: 1 }, { map: 2, mapChanged: true }]) {
        const frame = drawWidget(values);
        for (const x of [42, 300, 615]) assert.ok(pixel(frame, x, 357)[3] > 100, 'line at ' + x);
    }
});

test('the spark plug turns red from three degrees of average retard', () => {
    const red = '#ff0020', amber = '#ff9900';
    for (const [retard, color, other] of [[-2.625, amber, red], [-3, red, amber], [null, amber, red]]) {
        const frame = drawWidget({ retard });
        assert.ok(rows(frame, color, 366, 424) > 100, retard + ' ' + color);
        assert.equal(rows(frame, other, 366, 424), 0);
    }
});

test('a map switch replaces boost with the new map and keeps the bottom row', t => {
    const texts = observeText(t, { ...PULLING, mapChanged: true }).map(c => c.text);
    assert.deepEqual(texts.sort(), ['E46', '-0.8°', '98°', '+24'].sort());
    const digit = map => rows(drawWidget({ map, mapChanged: true }), '#8c00ff', 70, 350);
    assert.equal(new Set([1, 2, 3, 4].map(digit)).size, 4);
    assert.ok(rows(drawWidget({ map: 1, mapChanged: true }), '#ffffff', 170, 275) > 3000, 'the word Map');
});

test('the large map number and its caption have sharp edges', () => {
    for (const map of [1, 2, 3, 4]) {
        const frame = drawWidget({ map, mapChanged: true });
        let edge = 0, full = 0, soft = 0;
        for (let y = 80; y < 350; y++) for (let x = 40, run = 0; x < WIDGET_WIDTH; x++) {
            const alpha = pixel(frame, x, y)[3];
            if (alpha === 255) full++;
            if (alpha > 12 && alpha < 243) { edge++; run++; } else { if (run > 3) soft++; run = 0; }
        }
        assert.ok(full > 20000, 'map ' + map + ' fills ' + full);
        assert.ok(edge < full * 0.07, 'map ' + map + ' has ' + edge + ' blurred pixels for ' + full);
        assert.ok(soft < 80, 'map ' + map + ' has ' + soft + ' wide edges');
    }
});

test('a status caption replaces the logo and the map tag', t => {
    const texts = observeText(t, { map: 2, mapChanged: true, status: 'Reader offline' }).map(c => c.text);
    assert.ok(texts.includes('Reader offline') && !texts.some(text => /^Map/.test(text)));
});

const FUEL = { view: 'ppfuel', units: 'metric', rail: 4961.2, railTarget: 4999.7, lambda: 0.819,
    lambdaTarget: 0.84, lowPsi: 72.6, ethanol: 67.2, boost: 1.3, heat: 23 };

test('PP FUEL prints actual, target, low-side pressure and ethanol with fixed precision and no words but psi', t => {
    const calls = observeText(t, FUEL);
    t.mock.restoreAll();
    assert.deepEqual(calls.map(c => c.text).sort(), ['Fuel', '4961', '5000', '0.82', '0.84', '73', 'psi', 'E67'].sort());
    const at = text => calls.find(c => c.text === text);
    assert.ok(at('4961').size > at('5000').size && at('0.82').size > at('0.84').size);
    const canvas = new Canvas(WIDGET_WIDTH, WIDGET_HEIGHT);
    drawWidget(PULLING, canvas);
    assert(drawWidget(FUEL, canvas).equals(drawWidget(FUEL)));
    assert(drawWidget({}, canvas).equals(drawWidget({})));
});

test('PP FUEL keeps missing channels separate from zero', t => {
    const texts = observeText(t, { view: 'ppfuel', language: 'es', rail: 0, railTarget: null, lambda: Infinity,
        lambdaTarget: 1, lowPsi: '60', ethanol: 0 }).map(c => c.text);
    assert.deepEqual(texts.sort(), ['Combustible', '0', '—', '—', '1.00', '—', 'E0'].sort());
});

test('PP FUEL values stay clear of the gauges and of each other at their widest', t => {
    const calls = observeText(t, { view: 'ppfuel', language: 'es', rail: 5076, railTarget: 5080, lambda: 16.23, lambdaTarget: 1.27, lowPsi: 145, ethanol: 100 });
    t.mock.restoreAll();
    const at = text => calls.find(c => c.text === text);
    const lean = c => c.right + c.size * 0.16;
    assert.ok(lean(at('5076')) <= 446 && lean(at('16.23')) <= 370);
    assert.ok(lean(at('5080')) <= 700 && lean(at('1.27')) <= 624);
    assert.ok(lean(at('145')) <= at('psi').left + 4 && at('psi').right <= 374);
    assert.ok(lean(at('E100')) <= 600);
    assert.ok(at('Combustible').left >= 595 && at('Combustible').right <= 789);
});

const fuelBar = (values, y, left) => {
    const frame = drawWidget({ view: 'ppfuel', ...values });
    return Array.from({ length: 12 }, (_, i) => {
        const hex = Buffer.from(pixel(frame, Math.round(left + i * 23 + 8.5 + 23 * 0.587), y).slice(0, 3)).toString('hex');
        return { ff0080: 'R', ffd500: 'L', ffffff: 'W', '2a0057': '.' }[hex] || '?';
    }).join('');
};

test('PP FUEL gauges show actual against a white target slat', () => {
    const rail = (rail, railTarget) => fuelBar({ rail, railTarget }, 133, 446);
    assert.equal(rail(3000, null), 'RRRRRR......', '500 psi a slat');
    assert.equal(rail(2500, 3000), 'RRRRRW......');
    assert.equal(rail(3500, 3000), 'RRRRRWR.....', 'the target shows through a higher actual');
    assert.equal(rail(null, 3000), '.....W......');
    assert.equal(rail(9000, null), 'RRRRRRRRRRRR');
    const lambda = (lambda, lambdaTarget) => fuelBar({ lambda, lambdaTarget }, 263, 370);
    assert.equal(lambda(0.85, null), 'LLLLL.......', '0.05 a slat from 0.60');
    assert.equal(lambda(1, 0.85), 'LLLLWLLL....');
    assert.equal(lambda(0.5, null), '............');
    assert.equal(lambda(16, 1), 'LLLLLLLWLLLL');
});

test('PP FUEL draws its own icons and hides its tag behind a status', t => {
    const frame = drawWidget(FUEL);
    for (const [color, x0, y0] of [['#ff0080', 104, 103], ['#ffd500', 28, 233], ['#ffffff', 430, 160], ['#ffffff', 354, 290], ['#0a7bff', 66, 368], ['#00f050', 374, 368]]) {
        let n = 0;
        for (let y = y0; y < y0 + 56; y++) for (let x = x0; x < x0 + 50; x++) if (pixel(frame, x, y).slice(0, 3).join() === rgba(color).slice(0, 3).join()) n++;
        assert.ok(n > 150, color + ' at ' + x0 + ',' + y0 + ': ' + n);
    }
    const texts = observeText(t, { ...FUEL, status: 'Reader offline' }).map(c => c.text);
    assert.ok(texts.includes('Reader offline') && !texts.includes('Fuel'));
});

const texts = (t, values) => {
    const out = observeText(t, values).map(c => c.text);
    t.mock.restoreAll();
    return out.sort();
};
const lean = c => c.right + c.size * 0.16;
const color = (frame, x, y) => '#' + Buffer.from(pixel(frame, Math.round(x), y).slice(0, 3)).toString('hex');
const inked = (frame, wanted, x0, y0) => {
    let n = 0;
    for (let y = y0; y < y0 + 56; y++) for (let x = x0; x < x0 + 56; x++) if (color(frame, x, y) === wanted) n++;
    return n;
};

const BOOST = { view: 'ppboost', preBoost: 22.8 / PSI, boostTarget: 26 / PSI, wastegate: 12.4, retard: 0, intake: 47.8, heat: 22.2 };

test('PP BOOST prints boost, target, wastegate, retard and intake temperature', t => {
    assert.deepEqual(texts(t, BOOST), [...SCALE, 'Boost', '22.8', 'psi', '26.0', '12%', '0.0°', '118°', '+40'].sort());
    assert.deepEqual(texts(t, { view: 'ppboost', wastegate: 0, boostTarget: 0 }),
        [...SCALE, 'Boost', '—', '0.0', '0%', '—', '—'].sort());
    const frame = drawWidget(BOOST);
    assert.ok(inked(frame, '#ffffff', 66, 190) > 150, 'crosshair');
    assert.ok(inked(frame, '#0a7bff', 66, 368) > 500, 'wastegate');
    assert.ok(!texts(t, { ...BOOST, status: 'Reader offline' }).includes('Boost'));
});

test('PP BOOST marks the target in white above or below actual boost', () => {
    const bars = (boost, target) => {
        const frame = drawWidget({ view: 'ppboost', preBoost: boost / PSI, boostTarget: target / PSI });
        return Array.from({ length: 20 }, (_, i) => ({ '#8c00ff': 'V', '#ffffff': 'W', '#2a0057': '.' })[
            color(frame, 28 + 29.6 * i + 11.3 + 11 * 0.587, 311)] || '?').join('');
    };
    assert.equal(bars(20, 26), 'V'.repeat(10) + '..W' + '.'.repeat(7));
    assert.equal(bars(26, 20), 'V'.repeat(9) + 'WVVV' + '.'.repeat(7));
    assert.equal(bars(20, NaN), 'V'.repeat(10) + '.'.repeat(10));
});

const HEAT = { view: 'ppheat', oil: 103, coolant: 94, gearbox: 80, oilPressure: 4.9, intake: 47.8, heat: 22.2 };

test('PP HEAT prints three temperatures, oil pressure and intake temperature', t => {
    assert.deepEqual(texts(t, HEAT), ['Heat', '217', '°', '201', '°', '176', '°', '71', 'psi', '118°', '+40'].sort());
    assert.deepEqual(texts(t, { view: 'ppheat', oil: 0, oilPressure: 0 }), ['Heat', '32', '°', '—', '—', '0', 'psi', '—'].sort());
});

test('PP HEAT rows are blue while cold, green when ready and red when hot', () => {
    const [cold, ready, hot, unknown] = ['#0a7bff', '#00f050', '#ff0020', '#8c00ff'];
    const cases = { oil: [0, [69.9, cold], [70, ready], [124.9, ready], [125, hot]],
        coolant: [1, [69.9, cold], [70, ready], [114.9, ready], [115, hot]],
        gearbox: [2, [49.9, cold], [50, ready], [114.9, ready], [115, hot]] };
    for (const key of Object.keys(cases)) {
        const [row, ...steps] = cases[key];
        for (const [value, wanted] of steps.concat([[null, unknown]])) {
            const frame = drawWidget({ view: 'ppheat', [key]: value });
            assert.ok(inked(frame, wanted, 116 - 52 * row, 88 + row * 89) > 150, key + ' ' + value);
            assert.equal(color(frame, 392 - 52 * row + 9 + 23 * 0.587, 119 + row * 89), value === null ? '#2a0057' : wanted, key + ' ' + value);
        }
    }
});

test('PP HEAT gauges fill 15 degrees Fahrenheit a slat from 60', () => {
    const lit = value => {
        const frame = drawWidget({ view: 'ppheat', oil: (value - 32) / 1.8 });
        return Array.from({ length: 14 }, (_, i) => color(frame, 392 + 24 * i + 9 + 23 * 0.587, 119) === '#2a0057' ? '.' : 'X').join('');
    };
    assert.equal(lit(60), '.'.repeat(14));
    assert.equal(lit(210), 'X'.repeat(10) + '....');
    assert.equal(lit(300), 'X'.repeat(14));
});

const KNOCK = { view: 'ppknock', cylinders: [0, -0.4, -3, 0, -0.8, 0.5], worst: -3.4, worstCylinder: 3, preBoost: 26.2 / PSI, retard: -0.75 };

test('PP KNOCK prints each cylinder, boost, average retard and the worst cylinder', t => {
    assert.deepEqual(texts(t, KNOCK), ['Knock', '1', '2', '3', '4', '5', '6', '0.0', '-0.4', '-3.0', '0.0', '-0.8', '+0.5',
        '26.2', '-0.8°', '-3.4°', '#3'].sort());
    const none = ['Knock', '1', '2', '3', '4', '5', '6'];
    assert.deepEqual(texts(t, { view: 'ppknock' }), [...none, ...Array(9).fill('—')].sort());
    assert.deepEqual(texts(t, { view: 'ppknock', cylinders: [0, null, 0, 0, 0, 0], preBoost: 0, retard: 0, worst: 0, worstCylinder: null }),
        [...none, ...Array(5).fill('0.0'), '—', '0.0', '0.0°', '0.0°'].sort());
});

test('PP KNOCK bars hang from the top to five degrees and turn red from three', () => {
    const depth = angle => {
        const frame = drawWidget({ view: 'ppknock', cylinders: [0, angle, 0, 0, 0, 0] });
        const seen = {};
        for (let y = 148; y < 252; y++) {
            const c = color(frame, 40 + 115 + 36 + (254 - y) * 0.587, y);
            seen[c] = (seen[c] || 0) + 1;
        }
        return seen;
    };
    assert.deepEqual(depth(0), { '#2a0057': 104 });
    assert.deepEqual(depth(2), { '#2a0057': 104 });
    assert.deepEqual(depth(null), { '#2a0057': 104 });
    assert.ok(Math.abs(depth(-2.5)['#8c00ff'] - 52) <= 2);
    assert.ok(Math.abs(depth(-3)['#ff0020'] - 63) <= 2);
    assert.equal(depth(-12)['#ff0020'], 104);
    const frame = drawWidget({ view: 'ppknock', cylinders: [-3, 0, 0, 0, 0, 0], worst: -3 });
    assert.ok(inked(frame, '#ff0020', 132, 82) > 300 && inked(frame, '#ff0020', 404, 368) > 300);
    assert.equal(inked(drawWidget({ view: 'ppknock', worst: -2.9 }), '#ff0020', 404, 368), 0);
});

const PULL = { view: 'pppull', pull: { peak: 26.8 / PSI, from: 3104, to: 6951, retard: -1.5, railDrop: -140.4, lambda: 0.841, intakeRise: 12.2 } };

test('PP PULL sums up the last pull', t => {
    assert.deepEqual(texts(t, PULL), ['Last pull', '26.8', 'psi', 'peak', '3100 to 6950 rpm', 'avg', '-1.5°', 'psi', '-140',
        'lean', '0.84', 'IAT', '+22°'].sort());
    assert.deepEqual(texts(t, { view: 'pppull', pull: { peak: 1, from: null, to: 5000, retard: null, railDrop: 0, lambda: null, intakeRise: 0 } }),
        ['Last pull', '14.5', 'psi', 'peak', '—', 'avg', '—', 'psi', '0', 'lean', '—', 'IAT', '+0°'].sort());
    assert.ok(inked(drawWidget({ view: 'pppull', pull: { retard: -3 } }), '#ff0020', 64, 314) > 100);
});

test('PP PULL says when there has been no pull instead of showing dashes', t => {
    for (const pull of [null, undefined]) {
        assert.deepEqual(texts(t, { view: 'pppull', pull }), ['Last pull', 'No pull yet', 'Starts above 10 psi'].sort());
    }
    assert.deepEqual(texts(t, { view: 'pppull', pull: null, language: 'es' }),
        ['Última pasada', 'Aún sin pasadas', 'Empieza a más de 10 psi'].sort());
});

const WIDEST = {
    ppboost: { preBoost: 2.8, boostTarget: 2.7, wastegate: 100, retard: -48, intake: 120, heat: 100 },
    ppheat: { oil: 150, coolant: 140, gearbox: -40, oilPressure: 10, intake: 120, heat: 100 },
    ppknock: { cylinders: [-12.8, -48.5, -10.1, -22.2, -33.3, -44.4], worst: -48.5, worstCylinder: 6, preBoost: 2.8, retard: -48 },
    pppull: { pull: { peak: 2.8, from: 2850, to: 7200, retard: -48, railDrop: -5080, lambda: 1.27, intakeRise: 88 } },
};

// Texts that share a line, left to right. A number is the space the next one's icon needs.
const LINES = {
    ppboost: [['40.6', 0, 'psi'], ['100%', 50, '-48.0°', 50, '248°', 0, '+180']],
    ppheat: [['145', 0, 'psi', 50, '248°', 0, '+180']],
    ppknock: [['-12.8', 0, '-48.5', 0, '-10.1', 0, '-22.2', 0, '-33.3', 0, '-44.4'], ['40.6', 50, '-48.0°', 50, '-48.5°', 0, '#6']],
    pppull: [['40.6', 0, 'psi'], ['-48.0°', 0, '-5080', 0, '1.27', 0, '+158°'], ['avg', 50, 'psi', 50, 'lean', 50, 'IAT']],
};

test('the four newer widgets keep every text apart at its widest, in both languages', t => {
    for (const language of ['en', 'es']) for (const view of Object.keys(WIDEST)) {
        const calls = observeText(t, { view, language, ...WIDEST[view] });
        t.mock.restoreAll();
        for (const c of calls) {
            assert.ok(c.size >= 18, language + ' ' + view + ' ' + c.text + ' size ' + c.size);
        }
        for (const line of LINES[view]) for (let i = 0; i + 2 < line.length; i += 2) {
            // The large pressure has a larger psi than the captions.
            const find = (text, after, size) => calls.filter(c => c.left > after && c.size > size && c.text === translator(language)(text))
                .sort((c, d) => c.left - d.left)[0];
            const a = find(line[i], 0, 0), b = find(line[i + 2], a.left, a.size > 100 ? 25 : 0);
            assert.ok(lean(a) <= b.left - line[i + 1] + 5, [language, view, a.text, lean(a), b.text, b.left].join(' '));
        }
        const line = view === 'pppull' ? 301 : 357;
        for (const x of [42, 300, 615]) assert.equal(color(drawWidget({ view, ...WIDEST[view] }), x, line), '#8c00ff');
    }
    const heat = observeText(t, { view: 'ppheat', ...WIDEST.ppheat }).filter(c => ['302', '284', '-40', '°'].includes(c.text));
    assert.ok(heat.length === 6 && heat.every(c => lean(c) <= 392 - 52 * Math.round((c.baseline - 144) / 89)), 'temperatures stay left of their gauges');
});

const inside = (values) => {
    const frame = drawWidget(values), name = JSON.stringify(values);
    let left = WIDGET_WIDTH, right = WIDGET_WIDTH;
    for (let y = 0; y < WIDGET_HEIGHT; y++) for (let x = 0; x < WIDGET_WIDTH; x++) {
        if (frame[(y * WIDGET_WIDTH + x) * 4 + 3] < 40) continue;
        left = Math.min(left, x - panelLeft(y));
        right = Math.min(right, panelRight(y) - x - 1);
    }
    assert.ok(left >= 8 && right >= 8, name + ' clears the panel by ' + left.toFixed(1) + ' and ' + right.toFixed(1));
};

test('every widget stays inside the slanted BMW panel, at its widest and without readings', () => {
    const widest = { ...WIDEST,
        ppdata: { map: 4, preBoost: 2.8, peak: 2.8, retard: -48, ethanol: 100, intake: 120, heat: 100 },
        ppfuel: { rail: 5076, railTarget: 5080, lambda: 16.23, lambdaTarget: 1.27, lowPsi: 145, ethanol: 100 } };
    for (const language of ['en', 'es']) for (const view of Object.keys(widest)) {
        inside({ view, language, ...widest[view] });
        inside({ view, language });
        inside({ view, language, status: 'Waiting for TASU' });
    }
    for (const map of [1, 2, 3, 4]) inside({ ...PULLING, language: 'es', map, mapChanged: true });
});

test('every widget repaints for what it shows and for nothing else', () => {
    const base = { ppdata: PULLING, ppfuel: FUEL, ppboost: BOOST, ppheat: HEAT, ppknock: KNOCK, pppull: PULL };
    const changes = {
        ppboost: { preBoost: 1, boostTarget: 1, wastegate: 50, retard: -1, intake: 10, heat: 1 },
        ppheat: { oil: 60, coolant: 60, gearbox: 20, oilPressure: 1, intake: 10, heat: 1 },
        ppknock: { cylinders: [0, 0, 0, 0, 0, 0], worst: -9, worstCylinder: 5, preBoost: 1, retard: -2 },
        pppull: { pull: null },
    };
    for (const view of Object.keys(base)) {
        const values = { ...base[view], view }, same = widgetSignature(values);
        for (const other of Object.keys(base)) if (other !== view) assert.notEqual(widgetSignature({ ...values, view: other }), same);
        assert.equal(widgetSignature({ ...values, rpm: 900, at: 5, outside: 4 }), same);
        assert.notEqual(widgetSignature({ ...values, language: 'es' }), same);
        assert.notEqual(widgetSignature({ ...values, status: 'Reader offline' }), same);
        for (const key of Object.keys(changes[view] || {})) {
            const changed = { ...values, [key]: changes[view][key] };
            assert.notEqual(widgetSignature(changed), same, view + ' ' + key);
            assert.ok(!drawWidget(changed).equals(drawWidget(values)), view + ' ' + key);
        }
    }
    assert.equal(widgetSignature({ ...HEAT, oil: 103.05 }), widgetSignature(HEAT));
    for (const key of Object.keys(PULL.pull)) {
        assert.notEqual(widgetSignature({ view: 'pppull', pull: { ...PULL.pull, [key]: null } }), widgetSignature(PULL), key);
    }
    // A reading that prints the same but crosses a color step must repaint.
    assert.notEqual(widgetSignature({ ...HEAT, oil: 69.95 }), widgetSignature({ ...HEAT, oil: 70 }));
});

test('an unknown or missing view draws PP DATA', () => {
    for (const view of [undefined, null, 'constructor', 'other']) {
        assert(drawWidget({ ...PULLING, view }).equals(drawWidget({ ...PULLING, view: 'ppdata' })));
    }
});
