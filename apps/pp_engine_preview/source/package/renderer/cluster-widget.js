'use strict';

// Forward active page readings and ownership to PP Widgets via Overlays. No cluster connection
// belongs to the foreground app, so losing app focus cannot drop the widget.
const net = require('net');
const { WIDGET_VIEWS } = require('../data/widget-views');
function createWidget(connect = () => net.createConnection('/run/pp-data-overlays/ctl.sock'),
    clock = () => process.uptime() * 1000) {
    let socket, target, expires = 0, due = 0;
    const selected = () => socket && clock() < expires ? target : null;
    function close() {
        if (socket) socket.destroy();
        target = socket = null;
        due = 0;
    }
    function update(data, display) {
        if (data == null) return close();
        const now = clock();
        if (now < due) return;
        // Pass every 100 ms Engine update. With no widget selected, only check for a selection.
        due = now + (data || selected() ? 90 : 450);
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
                            target = WIDGET_VIEWS.includes(name) ? name : null;
                            expires = clock() + 1100;
                        } catch (error) { target = null; }
                    }
                });
                current.resume();
            }
            if (!socket.destroyed && !socket.bufferSize) {
                // Forward only committed artwork settings. Simulation stays in transient data.
                const artwork = display ? {
                    language: display.language, shiftDestination: display.shiftDestination,
                    shiftPointEncouragement: display.shiftPointEncouragement,
                    widgets: display.enabledWidgets,
                    shiftStartRpm: display.shiftStartRpm, shiftOptimalRpm: display.shiftOptimalRpm,
                } : undefined;
                socket.write(JSON.stringify({ op: 'engine-widget', data, artwork, at: Date.now() }) + '\n');
            }
        } catch (error) { close(); due = now + 3000; }
    }
    return { update, close, target: selected };
}

module.exports = { createWidget };
