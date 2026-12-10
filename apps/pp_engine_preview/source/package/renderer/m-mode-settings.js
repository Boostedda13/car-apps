'use strict';

const { COLOR, FONT, SIZE, OVERLAY_COLORS, THRESHOLD_COLORS } = require('./theme');

const ACCENT = OVERLAY_COLORS.sections.mMode;
const MODES = { road: 'ROAD', sport: 'SPORT', track: 'TRACK' };
const STATUS = {
    checking: 'Checking vehicle support',
    unavailable: 'M Mode unavailable',
    unchanged: 'M Mode unchanged',
    requested: 'Waiting for M Mode confirmation',
    'use-factory-track': 'Select TRACK in BMW M Mode',
    'request-failed': 'M Mode request failed',
};
const WAITING = new Map([
    ['worker', 'Reconnecting to vehicle services'],
    ['power-provider', 'Waiting for BMW vehicle status service'],
    ['vehicle-condition', 'Waiting for vehicle status'],
    ['drive-ready', 'Waiting for drive-ready state'],
    ['m-drive', 'Waiting for BMW M Drive service'],
    ['m-drive-interface', 'Unrecognized BMW M Mode interface'],
    ['mode', 'Waiting for current M Mode'],
    ['setup', 'Waiting for M1/M2 status'],
]);

function drawMMode(mode, busy, x, y, width, { wrap, button, labelGroup, divider }) {
    if (!mode) return;
    const shared = mode.capability === 'shared';
    const active = mode.active ? (shared ? 'M1 / M2 active' : (mode.active === 2 ? 'M2 active' : 'M1 active')) :
        mode.active === 0 ? 'M1 / M2 off' : '';
    const waiting = mode.status === 'checking' || mode.status === 'unavailable';
    const status = (waiting && WAITING.get(mode.reason)) || STATUS[mode.status];
    const context = [active, MODES[mode.mode], status].filter(Boolean).join(' · ');
    const statusColor = mode.status === 'request-failed' ? THRESHOLD_COLORS.alarm :
        (mode.status === 'ready' || mode.status === 'unchanged') ? COLOR.text : THRESHOLD_COLORS.warn;

    if (!mode.hasSettings) {
        wrap(context || 'M Mode unavailable', x, y + 111, width, SIZE.compact, statusColor, { font: FONT.value });
        return;
    }
    const toggles = labelGroup(['Link to M1 / M2', 'Start in SPORT'], x);
    const toggle = (key, label, top) => {
        const selected = mode.settings[key];
        toggles.label(label, top + 34);
        button('m-mode:' + key + ':toggle', selected ? 'On' : 'Off', toggles.controlX, top, 92,
            { selected, enabled: !busy, accent: ACCENT });
    };
    toggle('enabled', 'Link to M1 / M2', y + 78);
    toggle('bootSport', 'Start in SPORT', y + 138);
    divider(x, y + 203, width, ACCENT);

    const rows = shared ? [['m1', 'M1 / M2 on'], ['off', 'M1 / M2 off']] :
        [['m1', 'M1 on'], ['m2', 'M2 on'], ['off', 'M1 / M2 off']];
    const mappings = labelGroup(rows.map((row) => row[1]), x);
    rows.forEach(([key, label], index) => {
        const top = y + 219 + index * 58;
        mappings.label(label, top + 34);
        const start = mappings.controlX;
        Object.entries(MODES).forEach(([value, name], choice) => {
            button('m-mode:' + key + ':' + value, name, start + choice * 132, top, 122,
                { selected: mode.settings[key] === value, enabled: !busy, accent: ACCENT });
        });
    });
    const lastRow = y + 219 + (rows.length - 1) * 58;
    const statusEnd = wrap(context || 'Ready', x, lastRow + 91, width, SIZE.compact, statusColor, { font: FONT.value });
    const cautionEnd = wrap('SPORT can change driver assistance.', x, statusEnd + 40, width, SIZE.compact);
    wrap('Select TRACK in BMW M Mode.', x, cautionEnd + SIZE.compact + 5, width, SIZE.compact);
}

module.exports = { drawMMode };
