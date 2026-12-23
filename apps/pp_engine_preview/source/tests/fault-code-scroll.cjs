'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Faults = require('../package/data/faults');
const { PAGES } = require('../package/data/catalog');
const { EngineDashboard, SCREEN } = require('../package/renderer/dashboard');
const { MODULE_LIST, CODE_LIST } = require('../package/renderer/pages');
const { bindControls } = require('../package/renderer/tab-controls');
const { RenderClient } = require('../package/renderer/kit/renderd');
const { play } = require('../package/renderer/kit/record');
const { Canvas } = require('../package/renderer/kit/canvas');

async function open(t) {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-code-scroll-'));
    t.after(() => fs.rmSync(data, { recursive: true, force: true }));
    const report = [0x59, 0x02, 0xff];
    for (let i = 0; i < 20; i++) report.push(0x12, 0x31, i, i === 19 ? 0x50 : 0x08);
    const replies = new Map([[0x12, report]]);
    for (let address = 0x20; address < 0x30; address++) replies.set(address, [0x59, 0x02, 0xff, 0x56, 0x78, address, 0x08]);
    const faults = new Faults({ faultScanReadyAt: 0, async identifyFaultUnits() { return new Map(); },
        async scanFaults() { return replies; } }, data, () => null);
    await faults.start();
    const actions = [];
    const dashboard = new EngineDashboard('fixture', (id) => {
        actions.push(id);
        faults.action(id);
        repaint();
    });
    function repaint() {
        dashboard.update({ page: 'faults', language: 'en', pages: PAGES, content: faults.update(Date.now()) });
    }
    t.mock.method(RenderClient.prototype, 'connect', function () {
        this.version = 3;
        this.ready = true;
        this.emit('ready', SCREEN);
    });
    t.mock.method(RenderClient.prototype, 'frame', () => true);
    t.after(() => dashboard.hide());
    dashboard.show();
    repaint();
    const touch = (phase, x, y) => dashboard.client.emit('touch', phase, x, y);
    function tap(id) {
        const target = dashboard.rendered.targets.find((item) => item.id === id);
        assert(target && !target.offscreen, 'target ' + id);
        touch('down', target.x + target.w / 2, target.y + target.h / 2);
        touch('up', target.x + target.w / 2, target.y + target.h / 2);
    }
    const view = () => dashboard.frame.content.faults;
    return { dashboard, faults, actions, repaint, touch, tap, view };
}

test('right touch pane scrolls intersections across the old page boundary without changing pixels outside its viewport', async (t) => {
    const { dashboard, touch, tap, view } = await open(t);
    const { x, y, w, h, step } = CODE_LIST;
    function swipeUp(distance) {
        touch('down', x + 80, y + 300);
        touch('up', x + 80, y + 300 - distance);
    }
    function raster() {
        const image = play(dashboard.content.recording.words(), new Canvas(SCREEN.w, SCREEN.h));
        const outside = createHash('sha256'), inside = createHash('sha256');
        for (let i = 0; i < image.h; i++) {
            const start = i * image.w * 4, end = start + image.w * 4;
            if (i < y || i >= y + h) outside.update(image.d.subarray(start, end));
            else {
                outside.update(image.d.subarray(start, start + (x - 2) * 4));
                inside.update(image.d.subarray(start + (x - 2) * 4, start + (x + w + 2) * 4));
                outside.update(image.d.subarray(start + (x + w + 2) * 4, end));
            }
        }
        return [outside.digest('hex'), inside.digest('hex')];
    }
    touch('down', MODULE_LIST.x + 15, MODULE_LIST.y + 300);
    touch('up', MODULE_LIST.x + 15, MODULE_LIST.y + 135);
    assert.equal(dashboard.content.moduleOffset, 165);
    assert.equal(view().codeOffset, 0);
    swipeUp(step * 3);
    assert.equal(view().codeOffset, 3);
    const [fixed, whole] = raster();
    const clip = t.mock.method(dashboard.content.recording, 'clip');
    const unclip = t.mock.method(dashboard.content.recording, 'noclip');
    for (const pixels of [21, 34, 41, 35]) {
        swipeUp(pixels);
        assert.equal(view().codes.length, 5);
        assert.equal(view().codes[0].code, '123103');
        const [after, cropped] = raster();
        assert.equal(after, fixed, 'headers, pager, module pane and footer keep every pixel');
        assert.notEqual(cropped, whole);
    }
    assert(clip.mock.callCount() >= 4);
    assert.equal(unclip.mock.callCount(), clip.mock.callCount());
    assert(clip.mock.calls.every(({ arguments: args }) => args.join() === [x - 2, y, w + 4, h].join()));
    swipeUp(step + 1);
    assert.equal(view().codeOffset, 5);
    assert.equal(view().codes[0].code, '123105');
    assert.equal(view().codes.length, 4);
    swipeUp(step * 100);
    assert.equal(view().codeNext, false);
    assert.equal(view().codes[3].code, '123112');
    assert.equal(dashboard.content.moduleOffset, 165);
    tap('toggle-entries');
    assert.equal(view().codeOffset, 0);
    swipeUp(step * 100);
    assert.deepEqual(view().codes.slice(-1).map(({ code, flag }) => [code, flag]), [['123113', '0x50']]);
    assert.equal(dashboard.content.moduleOffset, 165);
});

test('knob paging starts at the swiped position and cancels stale releases after a page, module, filter or scan change', async (t) => {
    const { dashboard, faults, touch, tap, repaint, view, actions } = await open(t);
    const rhmi = new EventEmitter();
    const buttons = [];
    rhmi.getByName = (name) => {
        const match = /^CONTROL_(\d+)$/.exec(name);
        if (!match) return null;
        const i = Number(match[1]), button = new EventEmitter();
        button.getId = () => 100 + i;
        button.setProperty = async () => {};
        buttons[i] = button;
        return button;
    };
    const controls = bindControls(rhmi, [], {
        canNavigate: () => true, focus: (id) => dashboard.focusControl(id),
        select: ({ id }) => { faults.action(id); repaint(); },
    });
    dashboard.onTargets = (targets) => controls.update(targets, 'faults', false);
    dashboard.onTargets(dashboard.rendered.targets);
    function knob(id) {
        const button = buttons.find((item) => { item.emit('focus', { value: true }); return dashboard.controlFocus === id; });
        assert(button, 'reachable native button ' + id);
        button.emit('action');
    }
    const begin = () => {
        touch('down', CODE_LIST.x + 200, CODE_LIST.y + 300);
        touch('move', CODE_LIST.x + 200, CODE_LIST.y + 234);
    };
    const endOver = (id) => {
        const target = dashboard.rendered.targets.find((item) => item.id === id);
        touch('up', target.x + 8, target.y + 5);
    };
    begin();
    assert.equal(view().codeOffset, 0.5);
    knob('next');
    endOver('clear-all');
    assert.equal(view().codeOffset, 4.5);
    assert(!actions.includes('clear-all'));
    tap('previous');
    assert.equal(view().codeOffset, 0.5);
    begin();
    knob('toggle-entries');
    endOver('clear-all');
    assert.equal(view().codeOffset, 0);
    begin();
    knob('fault-unit:32');
    endOver('scan');
    assert.equal(view().codeOffset, 0);
    assert.equal(view().codes[0].code, '567820');
    knob('fault-unit:18');
    begin();
    await faults.start();
    repaint();
    endOver('scan');
    assert.equal(view().codeOffset, 0);
    assert(!actions.includes('scan'));
    begin();
    const atPause = view().codeOffset;
    dashboard.pauseInput();
    endOver('clear-all');
    assert.equal(view().codeOffset, atPause);
    assert(!actions.includes('clear-all'));
});
