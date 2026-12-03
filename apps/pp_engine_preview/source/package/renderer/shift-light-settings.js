'use strict';

const { COLOR, FONT, SIZE, OVERLAY_COLORS, THRESHOLD_COLORS } = require('./theme');

const ACCENT = OVERLAY_COLORS.sections.shiftLights;
const RIGHT_VALUE = { font: FONT.value, align: 'right' };
const CENTER_VALUE = { font: FONT.value, align: 'center' };
const RENDERER = {
    off: 'Idle', unavailable: 'Unavailable', missing: 'Not installed', connecting: 'Connecting', connected: 'Connected', disconnected: 'Disconnected',
};
const LAYER = {
    hidden: 'Hidden', waiting: 'Waiting', shown: 'Visible', suspended: 'Suspended', stalled: 'Stalled', error: 'Error',
};

function drawShiftLights(shift, busy, x, y, width, { card, section, text, button, targets }) {
    const left = x + 24;
    const right = x + width - 24;
    const w = right - left;
    if (!shift || !shift.hasSettings) {
        card(x, y, width, 132, ACCENT);
        section('Shift lights', left, y + 53, w, ACCENT);
        text('Update PP DATA Overlays', left, y + 110, w, SIZE.compact, THRESHOLD_COLORS.warn);
        return;
    }

    const settings = shift.settings;
    const hudHeight = shift.own ? 0 : 62;
    const details = y + 220 + hudHeight;
    const help = shift.editing ? 'Turn to adjust · Press to save · Left to cancel' :
        shift.renderer === 'missing' ? 'Requires Cluster renderer 0.3.6 or newer.' : '';
    card(x, y, width, details - y + (help ? 162 : 110), ACCENT);
    section('Shift lights', left, y + 53, w - 166, ACCENT);
    const toggle = (key, top) => button('shift:' + key + ':toggle', settings[key] ? 'On' : 'Off', right - 136, top, 136,
        { selected: settings[key], enabled: !busy, accent: ACCENT, h: 46 });
    toggle('on', y + 12);

    for (const [index, key] of ['start', 'flash'].entries()) {
        const top = y + 85 + index * 64;
        const field = 'overlay:shift:' + key;
        const limits = shift.controls[key];
        const value = { x: right - 385, y: top, w: 205, h: 48 };
        text(key === 'start' ? 'Lights start at' : 'All flash at', left, top + 34, w - 405, SIZE.label);
        text(settings[key] + ' rpm', value.x + value.w / 2, top + 34, value.w, SIZE.row, COLOR.text, CENTER_VALUE);
        if (!busy && (limits.canMinus || limits.canPlus)) {
            targets.push(Object.assign({ id: 'edit:' + field, field, knobOnly: true }, value));
        }
        const stepButton = (symbol, offset, enabled) => button('shift:' + key + ':' + symbol, symbol, right + offset, top, 74,
            { enabled: !busy && enabled, adjustment: true, accent: ACCENT, h: 48 });
        stepButton('-', -161, limits.canMinus);
        stepButton('+', -74, limits.canPlus);
    }
    if (!shift.own) {
        text('Head-up display', left, y + 247, w - 165, SIZE.label);
        toggle('hud', y + 212);
    }

    const labelWidth = w * 0.44;
    text('Signal source', left, details + 38, labelWidth, SIZE.label);
    text(shift.own ? 'Factory shift lights' : 'Engine speed', right, details + 38, w - labelWidth, SIZE.compact,
        COLOR.text, RIGHT_VALUE);
    text('Cluster renderer', left, details + 90, labelWidth, SIZE.label);
    const state = RENDERER[shift.renderer] || 'Checking availability';
    const layer = shift.renderer === 'connected' && LAYER[shift.layer];
    const problem = ['missing', 'disconnected'].includes(shift.renderer) || ['stalled', 'error'].includes(shift.layer);
    text(layer ? state + ' · ' + layer : state, right, details + 90, w - labelWidth, SIZE.compact,
        problem ? THRESHOLD_COLORS.warn : COLOR.text, RIGHT_VALUE);
    if (help) text(help, left, details + 142, w, SIZE.compact);
}

module.exports = { drawShiftLights };
