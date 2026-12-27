const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createWidget } = require('../tools/pp-data-overlays/widget-layer');
function mock() {
    const c = new EventEmitter();
    return Object.assign(c, {
        targets: 'map:874x749,ppdata:2240x896', backend: 'id8', layers: [], frames: [], dropped: [],
        image(o) { this.layers.push(o); return this.layers.length; },
        pixels(ref, rects, bytes) { this.frames.push({ref, rects, bytes}); return true; },
        close() { this.closed = true; },
        drop(ref) { this.dropped.push(ref); },
        connect() { this.emit('ready'); },
    });
}

test('Companion offers only the selectable PP widget, draws on selection, caps rate and frees the parked picture', () => {
    const c = mock();
    let time = 0;
    const widget = createWidget(() => c, undefined, () => time);
    widget.update({preBoost: 0});
    assert.deepEqual(c.layers.map(l => [l.target,l.remember,l.prewarm,l.w*l.h]), [['ppdata',1,1,4]], 'an empty entry in the menu');
    c.emit('target','map','shown');
    widget.update({preBoost: 1});
    assert.equal(c.frames.length,0);
    c.emit('target','ppdata','shown');
    widget.update({preBoost: 1});
    assert.deepEqual([c.layers[1].w,c.layers[1].h,c.frames[0].ref],[820,440,2]);
    assert.equal(c.frames[0].bytes.length,820*440*4);
    widget.update({preBoost: 2});
    assert.equal(c.frames.length,1);
    time = 250;
    widget.update({preBoost: 2});
    assert.ok(c.frames[1].bytes.length < c.frames[0].bytes.length);
    time = 500;
    widget.update({preBoost: 2});
    assert.equal(c.frames.length,2);
    c.emit('target','ppdata','parked');
    assert.deepEqual(c.dropped,[2],'only the full picture goes');
    widget.update(null);
    assert.ok(c.closed);
    c.emit('ready');
    assert.equal(c.layers.length,2);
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
    const engine = { preBoost: 1.241, retard: -1.5, intake: 36.7, heat: 12.1, ethanol: 46.1, map: 1, peak: 1.5 };
    assert.equal(paints(engine), 1);
    assert.equal(paints({ ...engine, boost: 1.3, preBoost: 1.2412, peak: 1.5002, heat: 12.15, ethanol: 46.4, rpm: 900 }), 0);
    // Everything the widget shows still repaints it.
    let shown = engine;
    for (const change of [{ preBoost: 1.35 }, { preBoost: null }, { retard: -1.9 }, { heat: 14 }, { intake: 40 },
        { ethanol: 47 }, { map: 2 }, { mapChanged: true }, { mapChanged: false }, { peak: 1.7 },
        { language: 'es' }, { status: 'Reader offline' }]) {
        shown = { ...shown, ...change };
        assert.equal(paints(shown), 1, JSON.stringify(change));
        assert.equal(paints({ ...shown }), 0);
    }
    c.emit('target','ppfuel','shown');
    const fuel = { view: 'ppfuel', rail: 3000.2, railTarget: 3050, lambda: 0.9, lambdaTarget: 0.88, lowPsi: 72.1, ethanol: 46 };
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
    assert.deepEqual(c.dropped,[2,1]);
    c.emit('ready');
    widget.update({});
    assert.equal(c.frames.length,1);
    c.emit('disconnected');
    c.targets = 'map:874x749';
    c.emit('ready');
    assert.ok(c.closed);
    assert.equal(c.layers.length,3);
});

test('All eight original images render centered and return immediately to gauges', async t => {
    const art = require('../package/renderer/shift-artwork').createShiftArtwork();
    const c = mock();
    const layer = createWidget(() => c);
    t.after(() => { art.close(); layer.close(); });
    layer.offer();
    c.emit('target', 'ppdata', 'shown');
    const output = Buffer.alloc(820 * 440 * 4);
    for (let i = 0; i < 8; i++) {
        await art.load(i);
        const picture = art.picture(i);
        layer.update({}, picture);
        const frame = c.frames[i];
        let offset = 0;
        for (const r of frame.rects || [{y:0,h:440}]) {
            const end = offset + r.h * 3280;
            frame.bytes.copy(output, r.y * 3280, offset, end);
            offset = end;
        }
        const expected = Buffer.alloc(output.length);
        for (let y = 0; y < 384; y++)
            picture.data.copy(expected, ((28 + y) * 820 + 188) * 4, y * 1536, (y+1)*1536);
        assert.ok(output.equals(expected));
    }
    layer.update({preBoost: 1});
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
    layer.update({preBoost: 1});
    c.emit('target','ppfuel','shown');
    c.emit('target','ppdata','parked');
    layer.update({view:'ppfuel',rail:3000});
    assert.deepEqual(changes,['ppdata','ppfuel']);
    assert.deepEqual(c.frames.map(f=>f.ref),[3,4]);
    assert.deepEqual(c.dropped,[3],'the first picture is gone before the second is drawn');
    c.emit('target','ppfuel','parked');
    assert.equal(changes.at(-1),false);
    layer.close();
});

const { WIDGET_VIEWS } = require('../package/data/widget-views');
function six() {
    const c = mock();
    c.targets = 'map:874x749,' + WIDGET_VIEWS.map(name => name + ':2240x896').join();
    const live = new Map();
    c.image = function (o) { this.layers.push(o); live.set(this.layers.length, o); return this.layers.length; };
    c.drop = ref => { assert.ok(live.delete(ref), 'dropped once'); };
    c.held = () => Array.from(live.values());
    return c;
}

test('Six widgets hold one full picture between them, whichever is shown', () => {
    const c = six();
    const layer = createWidget(() => c);
    layer.offer();
    assert.deepEqual(c.held().map(l => l.target), WIDGET_VIEWS);
    for (const [i, name] of WIDGET_VIEWS.entries()) {
        c.emit('target', name, 'shown');
        if (i) c.emit('target', WIDGET_VIEWS[i - 1], 'parked');
        layer.update({ view: name });
        const pixels = c.held().map(l => l.w * l.h);
        assert.equal(pixels.filter(size => size === 820 * 440).length, 1, name);
        assert.equal(c.held().length, 7);
    }
    layer.close();
});

test('The driver chooses which widgets the cluster lists, while one is on screen or not', () => {
    const c = six(), changes = [];
    const layer = createWidget(() => c, undefined, undefined, (active, name) => changes.push(active && name));
    layer.choose(['ppdata', 'ppheat']);
    layer.offer();
    const listed = () => c.held().filter(l => l.w === 2).map(l => l.target);
    assert.deepEqual(listed(), ['ppdata', 'ppheat']);
    c.emit('target', 'ppheat', 'shown');
    layer.choose(['ppdata', 'pppull']);
    assert.deepEqual(listed(), ['ppdata', 'pppull']);
    assert.equal(c.held().length, 2, 'the picture of a removed widget is freed');
    assert.deepEqual(changes, ['ppheat', false]);
    c.emit('target', 'ppheat', 'shown');
    assert.equal(changes.length, 2, 'a removed widget cannot start the reader');
    layer.close();
});
