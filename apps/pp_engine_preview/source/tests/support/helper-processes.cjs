'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

function helper(list) {
    const child = Object.assign(new EventEmitter(), {
        connected: true, startedAt: Date.now(), kill() {}, send(message, done) { if (done) done(); },
        disconnect() { this.connected = false; },
    });
    list.push(child);
    return child;
}

// Each start loads the BMW database and generator, which can take the head unit seconds.
function crashing(t, start) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1e6 });
    t.mock.method(console, 'warn', () => {});
    const children = [];
    start(t, () => helper(children));
    return { children, run(ms, lifetime) {
        const first = children.length;
        for (let i = 0; i < ms; i += 125) {
            t.mock.timers.tick(125);
            const child = children.at(-1);
            if (child && !child.ended && Date.now() - child.startedAt >= lifetime) {
                child.ended = true;
                child.connected = false;
                child.emit('exit', 1);
                child.emit('close', 1);
            }
        }
        return children.length - first;
    } };
}

// start(t, spawn) runs the owner of one helper process.
function checkBackoff(t, start) {
    const { children, run } = crashing(t, start);
    run(1000, Infinity);
    assert.equal(children.length, 1);
    run(120000, 0);
    const repeated = run(600000, 3000);
    assert(repeated >= 15 && repeated <= 22, repeated + ' starts in ten minutes');
    run(90000, Infinity);
    const before = children.length;
    run(125, 0);
    run(11000, Infinity);
    assert.equal(children.length, before + 1, 'one crash after a long healthy run is retried quickly');
}

module.exports = { helper, checkBackoff };
