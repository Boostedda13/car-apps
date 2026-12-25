'use strict';

// Forward existing Engine readings to the companion. No cluster connection
// belongs to the foreground app, so losing app focus cannot drop the widget.
const net = require('net');
function createWidget(connect = () => net.createConnection('/run/pp-data-overlays/ctl.sock'),
    clock = () => process.uptime() * 1000) {
    let socket, target, expires = 0, due = 0;
    function close() {
        if (socket) socket.destroy();
        target = socket = null;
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
                    target = socket = null;
                    due = clock() + 3000;
                });
                let fragment = '';
                current.on('data', bytes => {
                    if (socket !== current) return;
                    fragment += bytes.toString();
                    if (fragment.length > 65536) return current.destroy();
                    const lines = fragment.split('\n');
                    fragment = lines.pop();
                    for (const line of lines) {
                        if (!line.startsWith('{"widgetTarget":')) continue;
                        try {
                            const name = JSON.parse(line).widgetTarget;
                            target = name === 'ppdata' || name === 'ppfuel' ? name : null;
                            expires = clock() + 1100;
                        } catch (error) { target = null; }
                    }
                });
                current.resume();
            }
            if (!socket.destroyed && !socket.bufferSize) {
                socket.write(JSON.stringify({ op: 'engine-widget', data, at: Date.now() }) + '\n');
            }
        } catch (error) { close(); due = now + 3000; }
    }
    return { update, close, target: () => socket && clock() < expires ? target : null };
}

module.exports = { createWidget };
