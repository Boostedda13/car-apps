'use strict';

// PP DATA display palette in one place. The font keys select the bundled glyph atlases.
const PALETTE = {
    black: '#000000', white: '#ffffff', violet: '#b34fff', cyan: '#00d9ff',
    blue: '#529aff', teal: '#00d6b7', green: '#00e676', pink: '#ff3b9e',
    amber: '#ffb000', orange: '#ff7a00', red: '#ff303b', alarm: '#ff3030',
    yellow: '#f5f000', warning: '#ffe100', gold: '#e5ad33', brightGold: '#ffcf58',
    border: '#282828', track: '#292929', rowBorder: '#8c8c8c', disabled: '#888888',
};

const FONT = { label: 'label', value: 'value', number: 'num' };

const SIZE = {
    peakSmall: 24, caption: 25, scaleTick: 26, small: 27, compact: 28, target: 29, label: 30,
    description: 31, row: 32, unit: 34, section: 36, gaugeLabel: 37, faultCode: 43,
    dialog: 48, intake: 50, footer: 65, smallGauge: 70, cardValue: 72,
    footerReadout: 78, mainGauge: 89, speed: 119,
};

const COLOR = {
    background: PALETTE.black, text: PALETTE.white, border: PALETTE.border, rowBorder: PALETTE.rowBorder,
    disabled: PALETTE.disabled, track: PALETTE.track, map: PALETTE.gold, mapSelected: PALETTE.brightGold,
    selected: PALETTE.violet, tabFocus: PALETTE.brightGold,
};

const METRIC_COLORS = {
    rpm: PALETTE.violet, boost: PALETTE.cyan, power: PALETTE.pink, torque: PALETTE.amber, speed: PALETTE.blue,
    oil: PALETTE.red, coolant: PALETTE.green, intake: PALETTE.teal, voltage: PALETTE.yellow,
    heat: PALETTE.orange, hp: PALETTE.pink, lp: PALETTE.amber, timing: PALETTE.violet, flow: PALETTE.green,
};

const PAGE_COLORS = {
    fuel: PALETTE.teal, transmission: PALETTE.amber, details: PALETTE.violet,
    faults: PALETTE.cyan, settings: PALETTE.cyan,
};

const THRESHOLD_COLORS = { warn: PALETTE.warning, alarm: PALETTE.alarm };

const OVERLAY_COLORS = {
    sections: {
        Shortcuts: PALETTE.teal, Climate: PALETTE.blue,
        'Shift lights': PALETTE.amber, 'M Mode': PALETTE.violet,
    },
    settings: {
        'driver.heat': PALETTE.red, 'passenger.heat': PALETTE.red, 'driver.wheel': PALETTE.red,
        'shift.flash': PALETTE.red, 'mmode.m1': PALETTE.violet, 'mmode.m2': PALETTE.violet,
    },
    selectionAlpha: '21',
    strip: {
        heat: PALETTE.red, heatTrack: '#363636',
    },
};

const FAULT_TONES = {
    ready: { text: PALETTE.green, fill: '#052717' },
    error: { text: PALETTE.alarm, fill: '#2c0707', disabled: '#843020' },
    warning: { text: PALETTE.amber, fill: '#291c00', disabled: '#a77722' },
    info: { text: PALETTE.cyan, fill: '#052530' },
};

module.exports = { COLOR, FONT, SIZE, METRIC_COLORS, PAGE_COLORS, THRESHOLD_COLORS, OVERLAY_COLORS, FAULT_TONES };
