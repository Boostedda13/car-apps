'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EngineDashboard, SCREEN } = require('../package/renderer/dashboard');
const { RenderClient } = require('../package/renderer/kit/renderd');
const { ContentGrid, MODULE_LIST } = require('../package/renderer/pages');
const { bindControls } = require('../package/renderer/tab-controls');
const { PAGES } = require('../package/data/catalog');
const Faults = require('../package/data/faults');

function open(t, count) {
    const units = Array.from({ length: count }, (_, address) => ({
        address, addressLabel: '0x' + address.toString(16).toUpperCase().padStart(2, '0'),
        name: 'Module ' + address, status: 'Reading fault memory...', tone: 'info', count: 0, selected: false,
    }));
    const faults = { units, heading: '', controls: [{ id: 'scan', label: 'Scan', tone: 'info' }], codes: [] };
    const view = { page: 'faults', language: 'en', pages: PAGES, content: { faults } };
    const actions = [];
    const dashboard = new EngineDashboard('fixture', (id) => actions.push(id));
    t.mock.method(RenderClient.prototype, 'connect', function () {
        this.version = 3;
        this.ready = true;
        this.emit('ready', SCREEN);
    });
    t.mock.method(RenderClient.prototype, 'frame', () => true);
    t.after(() => dashboard.hide());
    dashboard.show();
    dashboard.update(view);
    return { view, dashboard, actions };
}

test('touch pans module cards by the drag distance; releasing a swipe cannot select or clear anything', (t) => {
    const { dashboard, actions, view } = open(t, 96);
    const { x, y, h } = MODULE_LIST;
    const touch = (phase, at) => dashboard.client.emit('touch', phase, x + 130, at);
    touch('down', y + 190);
    touch('move', y + 153);
    assert.equal(dashboard.content.moduleOffset, 37);
    touch('up', y + 148);
    assert.equal(dashboard.content.moduleOffset, 42);
    assert.deepEqual(actions, []);
    assert(!dashboard.rendered.targets.some(({ id }) => /^unit-(?:previous|next)$/.test(id)));

    touch('down', y + 190);
    touch('move', y + h + 150);
    touch('up', y + 190);
    assert.deepEqual(actions, [], 'dragging onto an action or back over the first row never taps it');
    touch('down', y + 190);
    touch('up', y - 12000);
    const last = dashboard.rendered.targets.find(({ id }) => id === 'fault-unit:95');
    assert(last.h > 0 && last.y + last.h <= y + h);
    touch('down', last.y + last.h / 2);
    touch('up', last.y + last.h / 2);
    assert.deepEqual(actions, ['fault-unit:95']);

    touch('down', last.y + 20);
    dashboard.pauseInput();
    touch('up', last.y + 20);
    assert.equal(actions.length, 1);
    view.content.faults.units.splice(1);
    dashboard.update(view);
    assert.equal(dashboard.content.moduleOffset, 0, 'shorter lists cannot strand the viewport');
});

test('touch and native knob can alternate across every source address, detail filter and scan actions', async (t) => {
    const { dashboard, view, actions } = open(t, 256);
    const faults = view.content.faults;
    faults.controls.push({ id: 'clear-unit', label: 'Clear unit', tone: 'info' },
        { id: 'clear-all', label: 'Clear all', tone: 'info' });
    Object.assign(faults, { codePaginated: true, codePrevious: true, codeNext: true });
    faults.entryToggle = { id: 'toggle-entries', label: 'All entries' };
    dashboard.update(view);
    const rhmi = new EventEmitter();
    const slots = [];
    rhmi.getByName = (name) => {
        const match = /^CONTROL_(\d+)$/.exec(name);
        if (!match) return null;
        const index = Number(match[1]);
        const button = new EventEmitter();
        button.getId = () => 100 + index;
        button.setProperty = async (property, value) => { if (property === 'Visible') button.visible = value; };
        slots[index] = button;
        return button;
    };
    const controls = bindControls(rhmi, [], {
        canNavigate: () => true, focus: (id) => dashboard.focusControl(id), select: ({ id }) => actions.push(id),
    });
    const map = (targets) => controls.update(targets, 'faults', false);
    dashboard.onTargets = map;
    map(dashboard.rendered.targets);
    await Promise.resolve();
    assert.equal(slots.length, 63, '56 modules, scroll down and six actions');
    const ids = view.content.faults.units.map(({ address }) => 'fault-unit:' + address);
    const fullRowHeight = dashboard.rendered.targets.find(({ id }) => id === ids[0]).h;
    for (const index of ids.keys()) {
        if (index && index % 56 === 0) {
            const scroll = slots[index === 56 ? 56 : 57];
            scroll.emit('focus', { value: true });
            assert.equal(dashboard.controlFocus, 'modules-down');
            scroll.emit('action');
        }
        slots[index % 56 + Number(index >= 56)].emit('focus', { value: true });
        const box = dashboard.rendered.targets.find(({ id }) => id === dashboard.controlFocus);
        assert.equal(box.id, ids[index]);
        assert(box.h === fullRowHeight && box.y >= MODULE_LIST.y && box.y + box.h <= MODULE_LIST.y + MODULE_LIST.h);
    }
    const endOffset = dashboard.content.moduleOffset;
    dashboard.client.emit('touch', 'down', MODULE_LIST.x + 10, MODULE_LIST.y + 50);
    dashboard.client.emit('touch', 'up', MODULE_LIST.x + 10, MODULE_LIST.y + 600);
    assert.deepEqual(actions, []);
    assert.equal(dashboard.controlFocus, null);
    assert(dashboard.content.moduleOffset < endOffset);
    // The physical knob was already focused on the last slot before the swipe.
    // A press without a new FOCUS event must reveal that same module before selecting it.
    rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: 132 });
    assert.equal(dashboard.content.moduleOffset, endOffset);
    assert.equal(slots.length, 64);
    for (let index = 254; index >= 0; index--) {
        if (index % 56 === 55) {
            slots[0].emit('focus', { value: true });
            assert.equal(dashboard.controlFocus, 'modules-up');
            slots[0].emit('action');
        }
        slots[index % 56 + Number(index >= 56)].emit('focus', { value: true });
        assert.equal(dashboard.controlFocus, ids[index]);
    }
    slots[0].emit('action');
    assert.deepEqual(actions, ['fault-unit:255', 'fault-unit:0']);
    assert.equal(dashboard.content.moduleOffset, 0);
    for (let index = 57; index < 63; index++) {
        rhmi.emit('userEvent', { eventType: 'FOCUS', sourceId: 100 + index, parameterMap: { 0: '1' } });
        slots[index].emit('action');
    }
    assert.deepEqual(actions.slice(2), ['previous', 'next', 'toggle-entries', 'scan', 'clear-unit', 'clear-all']);
    view.content.faults.units.splice(25);
    dashboard.update(view);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(slots.filter((slot) => slot.visible).length, 31, 'slots for the old roster are hidden');
    rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: 162 });
    assert.equal(actions.length, 8, 'a late press on a removed native target cannot trigger any action');
});

test('head unit and roof UDS reports render faults and incomplete tests separately on each module card', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-card-counts-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const reply = (count, lastFlags) => {
        const data = Buffer.alloc(3 + 4 * count);
        data.set([0x59, 0x02, 0xff]);
        for (let i = 0; i < count; i++) {
            data.writeUIntBE(0x100 + i, 3 + 4 * i, 3);
            data[6 + 4 * i] = i < count - lastFlags.length ? 0x50 : lastFlags[i - count + lastFlags.length];
        }
        return data;
    };
    const faults = new Faults({
        faultScanReadyAt: 0,
        async identifyFaultUnits() { return new Map([[0x63, [0x62, 0xf1, 0x50, 0, 0, 1]],
            [0x56, [0x62, 0xf1, 0x50, 0, 0, 2]], [0x40, [0x62, 0xf1, 0x50, 0, 0, 3]]]); },
        async scanFaults() { return new Map([[0x63, reply(110, [])], [0x56, reply(146, [0x08, 0x23])]]); },
    }, dir, () => null);
    await faults.start();
    const grid = new ContentGrid(1);
    const draws = t.mock.method(grid.recording, 'text');
    function paint(language, content = faults.update(Date.now())) {
        draws.mock.resetCalls();
        grid.update({ page: 'faults', pages: PAGES, language, content });
        return draws.mock.calls.map(({ arguments: [text, x, y, size, color, style] }) => ({ text, x, y, size, style }));
    }
    function cardText(words, address) {
        const box = grid.targets.find(({ id }) => id === 'fault-unit:' + address);
        return words.filter(({ x, y }) => x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h);
    }
    const defaultWords = paint('en');
    assert(cardText(defaultWords, 0x63).some(({ text }) => text === '0 faults'));
    assert(cardText(defaultWords, 0x56).some(({ text }) => text === '1 fault'));
    assert(defaultWords.some(({ text }) => text === 'No pending or confirmed faults'));
    assert(!defaultWords.some(({ text }) => /110|146|144/.test(text)), 'monitor totals stay out of the default dashboard');
    faults.action('fault-unit:86');
    const roofDetail = paint('en');
    assert(roofDetail.some(({ text }) => text === 'CONFIRMED'));
    assert(!roofDetail.some(({ text }) => text === '0x50' || text === '0x23'));
    const toggle = grid.targets.find(({id}) => id === 'toggle-entries');
    assert(toggle && roofDetail.some(({ text }) => text === 'All entries'));
    faults.action(toggle.id);
    for (const [lang, huSummary, roofSummary] of [
        ['en', '0 faults · 110 incomplete tests', '1 fault · 144 incomplete tests · 1 other code'],
        ['es', '0 fallas · 110 pruebas incompletas', '1 falla · 144 pruebas incompletas · 1 otro código'],
    ]) {
        const words = paint(lang);
        const head = cardText(words, 0x63), roof = cardText(words, 0x56), unread = cardText(words, 0x40);
        assert(head.some(({ text }) => text === huSummary), lang + ' HU');
        assert(roof.some(({ text }) => text === roofSummary), lang + ' roof');
        assert(!unread.some(({ text }) => /0 (faults|fallas)/.test(text)), 'no response must not appear as a clean scan');
        assert(!words.some(({ text }) => /110 (faults|fallas)|146 (faults|fallas)/.test(text)));
        const toggleText = words.find(({text}) => text === (lang === 'en' ? 'Pending / confirmed' : 'Pendientes / confirmadas'));
        assert(toggleText && grid.recording.textWidth(toggleText.text, toggleText.size) <= toggle.w - 20);
    }
    const extreme = faults.update(Date.now());
    Object.assign(extreme.faults.units[0], { count: 65535, incompleteTests: 65535, otherCodes: 65535 });
    const words = paint('es', extreme);
    const totals = cardText(words, 0x63).find(({ text }) => text.startsWith('65535 fallas'));
    assert.equal(totals.text, '65535 fallas · 65535 pruebas incompletas · 65535 otros códigos');
    assert(totals.x + grid.recording.textWidth(totals.text, totals.size, totals.style) <= MODULE_LIST.x + MODULE_LIST.w - 16);

    extreme.faults.lastScan = { at: Date.UTC(2026, 0, 1), count: null, codeCount: 256, modules: 2 };
    assert(paint('en', extreme).some(({ text }) => text === '256 codes · 2 modules read · 2026-01-01 00:00 UTC'),
        'an older saved total has no evidence that its reported codes were faults');
});
