'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { catalogPresentation } = require('../tools/dev/verify-fault-catalog.cjs');

test('the catalog audit permits a real clipped word and rejects a changed diagnosis', () => {
    const raw = '0x123456 Left temperature sensor: reading not plausible compared to the right sensor below -12.5 C';
    const check = (text) => catalogPresentation(text, raw, '123456');
    assert(check('Left temperature sensor - reading not plausible compared to th…'));
    assert(check('Left … sensor - reading not plausible compared to the right sensor below -12.5 C'));
    assert(!check('Left temperature sensor - reading not plausible compared to wr…'));
    assert(!check('Right temperature sensor - reading not plausible compared to th…'));
    assert(!check('Left temperature sensor - reading plausible compared to th…'));
    assert(!check('Left temperature sensor - reading not plausible compared to the right sensor below 12.5 C'));
    assert(!check('Left … sensor - reading not plausible compared to the right sensor above -12.5 C'));
    assert(!check('Left temperature sensor … - plausible compared to the right sensor below -12.5 C'));
});
