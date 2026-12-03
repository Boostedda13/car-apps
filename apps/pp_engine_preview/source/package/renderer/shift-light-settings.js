'use strict';

const { COLOR, FONT, SIZE, OVERLAY_COLORS, THRESHOLD_COLORS } = require('./theme');

const ACCENT = OVERLAY_COLORS.sections.shiftLights;
const VALUE = { font: FONT.value };
const RENDERER = {
    off: 'Idle', unavailable: 'Unavailable', missing: 'Not installed', connecting: 'Connecting', connected: 'Connected', disconnected: 'Disconnected',
};
const LAYER = {
    hidden: 'Hidden', waiting: 'Waiting', shown: 'Visible', suspended: 'Suspended', stalled: 'Stalled', error: 'Error',
};

function drawShiftLights(shift, busy, x, y, width, { text, button, wrap, afterLabel, labelGroup, divider, targets, canvas }) {
    if (!shift || !shift.hasSettings) {
        wrap('Update PP DATA Overlays', x, y + 111, width, SIZE.compact, THRESHOLD_COLORS.warn);
        return;
    }

    const settings = shift.settings;
    const toggle = (key, left, top) => button('shift:' + key + ':toggle', settings[key] ? 'On' : 'Off', left, top, 92,
        { selected: settings[key], enabled: !busy, accent: ACCENT });
    toggle('on', afterLabel('Shift lights', x + 15, SIZE.section), y + 6);

    const thresholds = labelGroup(['Lights start at', 'All flash at'], x);
    const valueWidth = Math.ceil(canvas.textWidth('10000 rpm', SIZE.row, VALUE)) + 16;
    for (const [index, key] of ['start', 'flash'].entries()) {
        const top = y + 78 + index * 60;
        const label = key === 'start' ? 'Lights start at' : 'All flash at';
        const field = 'overlay:shift:' + key;
        const limits = shift.controls[key];
        const value = { x: thresholds.controlX, y: top, w: valueWidth, h: 50 };
        thresholds.label(label, top + 34);
        text(settings[key] + ' rpm', value.x + 8, top + 34, value.w - 8, SIZE.row, COLOR.text, VALUE);
        if (!busy && (limits.canMinus || limits.canPlus)) {
            targets.push(Object.assign({ id: 'edit:' + field, field, knobOnly: true }, value));
        }
        const stepButton = (symbol, offset, enabled) => button('shift:' + key + ':' + symbol, symbol,
            value.x + value.w + offset, top, 66, { enabled: !busy && enabled, adjustment: true, accent: ACCENT });
        stepButton('-', 6, limits.canMinus);
        stepButton('+', 82, limits.canPlus);
    }

    const hudHeight = shift.own ? 0 : 60;
    if (!shift.own) {
        text('Head-up display', x, y + 232, width - 130, SIZE.label);
        toggle('hud', afterLabel('Head-up display', x), y + 198);
    }
    const details = y + 203 + hudHeight;
    divider(x, details, width, ACCENT);
    const statuses = labelGroup(['Signal source', 'Cluster renderer'], x);
    const status = (label, value, top, shade = COLOR.text) => {
        statuses.label(label, top);
        wrap(value, statuses.controlX, top, width - (statuses.controlX - x), SIZE.compact, shade, VALUE);
    };
    status('Signal source', shift.own ? 'Factory shift lights' : 'Engine speed', details + 45);
    const state = RENDERER[shift.renderer] || 'Checking availability';
    const layer = shift.renderer === 'connected' && LAYER[shift.layer];
    const problem = ['missing', 'disconnected'].includes(shift.renderer) || ['stalled', 'error'].includes(shift.layer);
    status('Cluster renderer', layer ? state + ' · ' + layer : state, details + 97,
        problem ? THRESHOLD_COLORS.warn : COLOR.text);
    const help = shift.editing ? 'Turn to adjust · Press to save · Left to cancel' :
        shift.renderer === 'missing' ? 'Requires Cluster renderer 0.3.6 or newer.' : '';
    if (help) wrap(help, x, details + 161, width, SIZE.compact);
}

module.exports = { drawShiftLights };
