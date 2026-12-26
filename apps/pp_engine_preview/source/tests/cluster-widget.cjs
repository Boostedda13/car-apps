const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createWidget } = require('../tools/pp-data-overlays/widget-layer');
function mock() {
    const c = new EventEmitter();
    return Object.assign(c, {
        targets: 'map:874x749,ppdata:2240x896', backend: 'id8', layers: [], frames: [],
        image(o) { this.layers.push(o); return this.layers.length; },
        pixels(ref, rects, bytes) { this.frames.push({ref, rects, bytes}); return true; },
        close() { this.closed = true; },
        drop(ref) { this.dropped = ref; },
        connect() { this.emit('ready'); },
    });
}

test('Companion offers only the selectable PP widget, draws on selection, caps rate and clears parked pixels', () => {
    const c = mock();
    let time = 0;
    const widget = createWidget(() => c, undefined, () => time);
    widget.update({boost: 0});
    assert.deepEqual(c.layers.map(l => [l.target,l.remember,l.prewarm]), [['ppdata',1,1]]);
    c.emit('target','map','shown');
    widget.update({boost: 1});
    assert.equal(c.frames.length,0);
    c.emit('target','ppdata','shown');
    widget.update({boost: 1});
    assert.equal(c.frames[0].bytes.length,600*440*4);
    widget.update({boost: 2});
    assert.equal(c.frames.length,1);
    time = 250;
    widget.update({boost: 2});
    assert.ok(c.frames[1].bytes.length < c.frames[0].bytes.length);
    time = 500;
    widget.update({boost: 2});
    assert.equal(c.frames.length,2);
    c.emit('target','ppdata','parked');
    assert.ok(c.frames[2].bytes.every(v => v === 0));
    widget.update(null);
    assert.ok(c.closed);
    c.emit('ready');
    assert.equal(c.layers.length,1);
});

test('Readings that look the same on screen do not repaint the widget', () => {
    const c = mock();
    c.targets += ',ppfuel:2240x896';
    let time = 0;
    let draws = 0;
    const { drawWidget } = require('../package/renderer/performance-widget');
    const widget = createWidget(() => c, (data, canvas) => { draws++; return drawWidget(data, canvas); }, () => time);
    const paints = (data) => {
        const before = draws;
        time += 125;
        widget.update(data);
        return draws - before;
    };
    widget.offer();
    c.emit('target','ppdata','shown');
    const engine = { boost: 1.2, preBoost: 1.241, retard: -1.5, heat: 12.1, ethanol: 46.1, angles: [8, 8, 8, 8, 8, 8] };
    assert.equal(paints(engine), 1);
    assert.equal(paints({ ...engine, boost: 1.3, preBoost: 1.2412, heat: 12.15, ethanol: 46.4, rpm: 900 }), 0);
    // Everything the widget shows still repaints it.
    let shown = engine;
    for (const change of [{ preBoost: 1.35 }, { preBoost: null }, { boost: 0.4 }, { retard: -1.9 }, { heat: 14 }, { ethanol: 47 },
        { angles: [8, 8, 8, 8, 8, 8.1] }, { angles: [8, 8, 8, 8, 8, -8.1] }, { angles: [0.04, 0, 0, 0, 0, 0] },
        { angles: [0, 0, 0, 0, 0, 0] }, { angles: null }, { language: 'es' }, { status: 'Reader offline' }]) {
        shown = { ...shown, ...change };
        assert.equal(paints(shown), 1, JSON.stringify(change));
        assert.equal(paints({ ...shown }), 0);
    }
    c.emit('target','ppfuel','shown');
    const fuel = { fuel: true, rail: 3000.2, railTarget: 3050, lambda: 0.9, lambdaTarget: 0.88, lowPsi: 72.1, ethanol: 46 };
    assert.equal(paints(fuel), 1);
    assert.equal(paints({ ...fuel, rail: 3000.4, lambda: 0.9001, lowPsi: 72.3 }), 0);
    for (const change of [{ rail: 3001 }, { railTarget: 3051 }, { lambda: 0.91 }, { lambdaTarget: 0.89 }, { lowPsi: 73 }, { ethanol: null }])
        assert.equal(paints({ ...fuel, ...change }), 1, JSON.stringify(change));
    widget.close();
});

test('Reconnect drops cached telemetry and needs a new selection, missing target fails closed', () => {
    const c = mock();
    const widget = createWidget(() => c);
    widget.update({});
    c.emit('target','ppdata','shown');
    widget.update({});
    c.emit('disconnected');
    assert.equal(c.dropped,1);
    c.emit('ready');
    widget.update({});
    assert.equal(c.frames.length,1);
    c.emit('disconnected');
    c.targets = 'map:874x749';
    c.emit('ready');
    assert.ok(c.closed);
    assert.equal(c.layers.length,2);
});

test('All eight original images render centered and return immediately to gauges', async t => {
    const art = require('../package/renderer/shift-artwork').createShiftArtwork();
    const c = mock();
    const layer = createWidget(() => c);
    t.after(() => { art.close(); layer.close(); });
    layer.offer();
    c.emit('target', 'ppdata', 'shown');
    const output = Buffer.alloc(600 * 440 * 4);
    for (let i = 0; i < 8; i++) {
        await art.load(i);
        const picture = art.picture(i);
        layer.update({}, picture);
        const frame = c.frames[i];
        let offset = 0;
        for (const r of frame.rects || [{y:0,h:440}]) {
            const end = offset + r.h * 2400;
            frame.bytes.copy(output, r.y * 2400, offset, end);
            offset = end;
        }
        const expected = Buffer.alloc(output.length);
        for (let y = 0; y < 384; y++)
            picture.data.copy(expected, ((28 + y) * 600 + 108) * 4, y * 1536, (y+1)*1536);
        assert.ok(output.equals(expected));
    }
    layer.update({boost: 1});
    assert.equal(c.frames.length, 9);
});

test('PP DATA and PP FUEL share one client and tolerate out-of-order parking', () => {
    const c = mock();
    c.targets += ',ppfuel:2240x896';
    const changes = [];
    const layer = createWidget(() => c, undefined, undefined, (active,name) => changes.push(active && name));
    layer.offer();
    assert.deepEqual(c.layers.map(l=>l.target), ['ppdata','ppfuel']);
    c.emit('target','ppdata','shown');
    layer.update({boost:1});
    c.emit('target','ppfuel','shown');
    c.emit('target','ppdata','parked');
    layer.update({fuel:true,rail:3000});
    assert.deepEqual(changes,['ppdata','ppfuel']);
    assert.deepEqual(c.frames.map(f=>f.ref),[1,1,2]);
    assert(c.frames[1].bytes.every(v=>!v));
    c.emit('target','ppfuel','parked');
    assert.equal(changes.at(-1),false);
    layer.close();
});
