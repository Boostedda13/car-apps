'use strict';

// A real forked helper. It answers on IPC and leaves when its owner disconnects.
// Node then emits 'exit' on the owner's side, but never 'close'.
setInterval(() => {
    if (process.connected) process.send({ event: { type: 'availability', ready: true }, revision: 1 }, () => {});
}, 50);
process.on('message', (m) => {
    if (process.connected) process.send({ view: m.view, at: Date.now(), rail: 1800, preBoost: 1 }, () => {});
});
process.on('disconnect', () => process.exit(0));
