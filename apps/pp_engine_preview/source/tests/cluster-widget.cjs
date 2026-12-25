const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createWidget } = require('../package/renderer/cluster-widget');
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

test('Engine offers only the selectable PP widget, draws on selection, caps rate and clears parked pixels', () => {
    const c = mock();
    let time = 0;
    const widget = createWidget(() => c, undefined, () => time);
    widget.update({boost: 0});
    assert.deepEqual(c.layers.map(l => [l.target,l.remember,l.prewarm]), [['ppdata',0,1]]);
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
