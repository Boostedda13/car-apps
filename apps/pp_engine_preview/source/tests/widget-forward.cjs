const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const {createWidget} = require('../package/renderer/cluster-widget');

test('Engine sends bounded samples on one connection, suspends diagnostics on other tabs and releases on exit', () => {
    let time = 0;
    const sent = [];
    const socket = Object.assign(new EventEmitter(), { resume() {}, write(s) { sent.push(JSON.parse(s)); },
        destroy() { this.destroyed = true; this.emit('close'); } });
    const widget = createWidget(() => socket, () => time);
    widget.update({boost: 1});
    widget.update({boost: 2});
    assert.equal(sent.length, 1);
    time = 260;
    widget.update(false);
    assert.equal(sent[1].op,'engine-widget');
    assert.equal(sent[1].data,false);
    widget.update(null);
    assert.ok(socket.destroyed);
});
