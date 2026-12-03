'use strict';

const { Recorder } = require('../../package/renderer/kit/record');
const { COLOR, OVERLAY_COLORS } = require('../../package/renderer/theme');
const { positions } = require('../../package/data/shortcut-layout');
const { drawShortcutIcon } = require('../../package/renderer/shortcut-icons');
const { SIZE: OEM_SIZE } = require('./oe-icons');

const APP = 'pp-data-overlays';
const WIDTH = 2880;
const TOP = 840;
const HEIGHT = 120;
const FULL = [1055, 1200, 1540, 1685];
const BUTTON_W = 140;
const PRESS_MS = 950;
const HEAT_SPOTS = { 'driver.wheel': 20, 'driver.heat': 864, 'passenger.heat': 2486 };
const SEAT_SEGMENT = { w: 14, h: 8, gap: 14, y: 85 };

function hitAreas(count, climate = {}) {
    const areas = positions(FULL, count).map((x, key) => ({ key, x: x + 4, y: 13, w: BUTTON_W - 8, h: HEIGHT - 26 }));
    for (const key of Object.keys(HEAT_SPOTS)) {
        if (climate[key] && climate[key].max > 0) {
            areas.push({ key, x: HEAT_SPOTS[key], y: 13, w: 120, h: HEIGHT - 26 });
        }
    }
    return areas;
}

function drawControl(record, box, slot, heat, pictures, picture, pressed) {
    const { x, y, w } = box;
    if (typeof box.key === 'string') {
        if (!pictures || !heat) return;
        const size = pressed ? OEM_SIZE - 6 : OEM_SIZE;
        const center = x + Math.min(w / 2 + 24, w - OEM_SIZE / 2);
        record.image(pictures[heat.level > 0 ? 1 : 0], center - size / 2, y + 42 - size / 2, size, size);
        if (heat.level) {
            if (box.key === 'driver.wheel') {
                const step = w / heat.max;
                for (let level = 0; level < heat.max; level++) {
                    record.roundRect(x + level * step + 1.5, y + 86, step - 3, 6, 2,
                        level < heat.level ? OVERLAY_COLORS.strip.heat : OVERLAY_COLORS.strip.heatTrack);
                }
            } else {
                const bar = SEAT_SEGMENT;
                const span = heat.max * (bar.w + bar.gap) - bar.gap;
                const left = x + Math.floor((w - span) / 2);
                // Keep the gaps dark even if the factory indicator is visible underneath this button.
                record.fillRect(x, y + bar.y - 1, w, bar.h + 2, COLOR.background);
                for (let level = 0; level < heat.max; level++) {
                    record.fillRect(left + level * (bar.w + bar.gap), y + bar.y, bar.w, bar.h,
                        level < heat.level ? OVERLAY_COLORS.strip.heat : OVERLAY_COLORS.strip.heatTrack);
                }
            }
        }
    } else if (picture) {
        const scale = Math.min(1, (pressed ? 62 : 68) / Math.max(picture.w, picture.h));
        const iw = picture.w * scale;
        const ih = picture.h * scale;
        record.image(picture, x + (w - iw) / 2, y + 41 - ih / 2, iw, ih);
    } else {
        const color = pressed ? OVERLAY_COLORS.sections.Shortcuts : slot.missing ? COLOR.disabled : COLOR.text;
        drawShortcutIcon(record, slot.empty ? 'add' : slot.symbol || 'apps', x + w / 2, y + 44, color);
    }
}

function paint(record, slots, areas, pressed, climate = {}, icons = {}, appIcons = []) {
    record.reset().clear();
    for (const box of areas) {
        const i = box.key;
        drawControl(record, box, slots[i], climate[i], icons[i], appIcons[i], i === pressed);
    }
    return record;
}

function startStrip(createClient, onGesture, onStatus, clock = Date.now) {
    const controls = new Map();
    let bootUntil = clock() + 15000;
    let previousTick = clock();
    let slots = [];
    let climate = {};
    let icons = {};
    let appIcons = [];
    let gesture = null;
    let pressTimer;
    let status;
    let closed = false;

    function report() {
        if (closed) return;
        const states = Array.from(controls.values()).map((control) => control.status);
        const value = ['restart-needed', 'unsupported', 'unavailable', 'connecting']
            .find((name) => states.includes(name)) || 'ready';
        if (value !== status) { status = value; onStatus(value); }
    }

    function frame(control, now = clock()) {
        const { client, record, box } = control;
        if (closed || !control.visible || !client.ready || client.waiting || (client.sock && client.sock.bufferSize > 0)) return;
        if (control.dirty) {
            const key = box.key;
            record.reset().clear();
            drawControl(record, { key, x: 0, y: 0, w: box.w },
                slots[key], climate[key], icons[key], appIcons[key], !!gesture && gesture.control === control);
            control.dirty = false;
        } else if (now - control.lastFrame < 1600) {
            return;
        }
        client.frame(record);
        control.lastFrame = now;
    }

    function cancel() {
        clearTimeout(pressTimer);
        pressTimer = null;
        const previous = gesture;
        gesture = null;
        if (previous) {
            previous.control.dirty = true;
            frame(previous.control);
        }
    }

    function setVisible(control, now = clock()) {
        const next = control.status === 'ready' && now >= bootUntil;
        if (next === control.visible) return;
        control.visible = next;
        const { client, box } = control;
        client.claim(next ? [{ x: 0, y: 0, w: box.w, h: box.h }] : []);
        client.show(next);
        if (next) {
            control.dirty = true;
            frame(control, now);
        } else if (gesture && gesture.control === control) {
            cancel();
        }
    }

    function place(control) {
        const { client, box } = control;
        // Climate Menu and temperature controls belong to the HMI. Each overlay
        // buffer covers only its own button, even if the compositor ignores alpha.
        client.place({ x: box.x, y: TOP + box.y, w: box.w, h: box.h, scale: 1 });
    }

    function add(box) {
        const client = createClient();
        const control = { box, client, record: new Recorder(box.w, box.h), dirty: true,
            visible: false, status: 'connecting', lastFrame: -Infinity };
        controls.set(box.key, control);
        const current = () => !closed && controls.get(box.key) === control;
        const unavailable = (value) => {
            if (!current()) return;
            control.status = value;
            setVisible(control);
            report();
        };
        client.on('ready', (screen, info) => {
            if (!current()) return;
            const supported = screen.w === WIDTH && screen.h === TOP + HEIGHT && !!(info && info.touch);
            control.status = supported ? 'ready' : 'unsupported';
            if (supported) place(control);
            setVisible(control);
            report();
        });
        client.on('close', () => unavailable('unavailable'));
        client.on('closed', () => unavailable('restart-needed'));
        client.on('renderer-error', () => unavailable('unsupported'));
        client.on('tick', () => { if (current() && control.dirty) frame(control); });

        client.on('touch', (phase, x, y) => {
            if (!current() || !control.visible) return;
            const inside = x >= 0 && x < control.box.w && y >= 0 && y < control.box.h;
            if (phase === 'down') {
                cancel();
                if (!inside) return;
                const press = { control, held: false };
                gesture = press;
                control.dirty = true;
                frame(control);
                if (typeof box.key === 'number') {
                    pressTimer = setTimeout(() => {
                        if (gesture !== press) return;
                        pressTimer = null;
                        press.held = true;
                        onGesture(box.key, true);
                    }, PRESS_MS);
                }
            } else if (gesture && gesture.control === control) {
                if (phase === 'move' && inside) return;
                const press = gesture;
                cancel();
                if (phase === 'up' && inside && !press.held) onGesture(box.key, false);
            }
        });
        client.connect();
        return control;
    }

    function remove(key, control) {
        controls.delete(key);
        control.visible = false;
        if (gesture && gesture.control === control) cancel();
        control.client.claim([]);
        control.client.show(false);
        control.client.close();
    }

    function refreshPictures() {
        for (const control of controls.values()) {
            const key = control.box.key;
            const picture = typeof key === 'string' ? icons[key] : appIcons[key];
            if (picture !== control.picture) {
                control.picture = picture;
                control.dirty = true;
                frame(control);
            }
        }
    }

    const timer = setInterval(() => {
        const now = clock();
        if (now - previousTick > 10000) {
            bootUntil = now + 15000;
            cancel();
        }
        previousTick = now;
        for (const control of controls.values()) {
            setVisible(control, now);
            frame(control, now);
        }
    }, 800);

    return {
        setAppIcons(value) { appIcons = value; refreshPictures(); },
        setHeatIcons(value) { icons = value; refreshPictures(); },
        dropImage(image) {
            for (const { client } of controls.values()) {
                if (typeof client.dropImage === 'function') client.dropImage(image);
            }
        },
        replace(count, descriptions, confirmedClimate = {}, shortcutPictures = []) {
            const next = hitAreas(count, confirmedClimate);
            const keys = new Set(next.map(({ key }) => key));
            const oldSlots = slots;
            slots = descriptions;
            climate = confirmedClimate;
            appIcons = shortcutPictures;
            for (const [key, control] of controls) {
                if (!keys.has(key)) remove(key, control);
            }
            for (const box of next) {
                const key = box.key;
                const control = controls.get(key) || add(box);
                const moved = control.box.x !== box.x;
                if (gesture && gesture.control === control && (moved ||
                    (typeof key === 'number' && JSON.stringify(oldSlots[key]) !== JSON.stringify(slots[key])))) {
                    cancel();
                }
                control.box = box;
                if (moved && control.status === 'ready') place(control);
                const data = JSON.stringify(typeof key === 'string' ? climate[key] : slots[key]);
                if (data !== control.data) { control.data = data; control.dirty = true; }
                setVisible(control);
            }
            refreshPictures();
            for (const control of controls.values()) frame(control);
            report();
        },
        close() {
            closed = true;
            clearInterval(timer);
            cancel();
            for (const [key, control] of controls) remove(key, control);
        },
    };
}

module.exports = { APP, WIDTH, TOP, HEIGHT, hitAreas, paint, startStrip };
