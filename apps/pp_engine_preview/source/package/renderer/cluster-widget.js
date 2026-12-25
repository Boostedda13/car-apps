'use strict';

// Forward existing Engine readings to the companion. No cluster connection
// belongs to the foreground app, so losing app focus cannot drop the widget.
const net = require('net');
function createWidget(connect = () => net.createConnection('/run/pp-data-overlays/ctl.sock'),
    clock = () => process.uptime() * 1000) {
    let socket, due = 0;
    function close() {
        if (socket) socket.destroy();
        socket = null;
        due = 0;
    }
    function update(data) {
        if (data == null) return close();
        const now = clock();
        if (now < due) return;
        due = now + 250;
        try {
            if (!socket) {
                const current = socket = connect();
                current.on('error', () => current.destroy());
                current.on('close', () => {
                    if (socket !== current) return;
                    socket = null;
                    due = clock() + 3000;
                });
                current.resume();
            }
            if (!socket.destroyed && !socket.bufferSize) {
                socket.write(JSON.stringify({ op: 'engine-widget', data, at: Date.now() }) + '\n');
            }
        } catch (error) { close(); due = now + 3000; }
    }
    return { update, close };
}

module.exports = { createWidget };
