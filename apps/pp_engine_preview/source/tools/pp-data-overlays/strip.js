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
const HANDSHAKE_MS = 6000;
const FRAME_ACK_MS = 4000;
const HEAT_SPOTS = { 'driver.wheel': 20, 'driver.heat': 864, 'passenger.heat': 2486 };
const SEAT_LINE_Y = 99;
const CLIMATE_ACCENT_HEIGHT = 6;
const SEAT_GAP = 8;

function hitAreas(count, climate = {}) {
    const areas = positions(FULL, count).map((x, key) => ({ key, x: x + 4, y: 13, w: BUTTON_W - 8, h: HEIGHT - 26 }));
    for (const key of Object.keys(HEAT_SPOTS)) {
        if (climate[key] && climate[key].max > 0) {
            const x = HEAT_SPOTS[key];
            if (key === 'driver.wheel') areas.push({ key, x, y: 13, w: 120, h: HEIGHT - 26 });
            else areas.push({ key, x, y: 0, w: 120, h: HEIGHT, touch: { x: 0, y: 13, w: 120, h: HEIGHT - 26 } });
        }
    }
    return areas;
}

function touchBounds(box) {
    return box.touch || { x: 0, y: 0, w: box.w, h: box.h };
}

function awaitingRenderer(client) {
    return client.waiting || (client.sock && client.sock.bufferSize > 0);
}

function drawControl(record, box, slot, heat, pictures, picture, pressed) {
    const { x, y, w } = box;
    if (typeof box.key === 'string') {
        if (!pictures || !heat) return;
        if (box.key !== 'driver.wheel') {
            record.image(pictures[heat.level > 0 ? 1 : 0], x + 84 - OEM_SIZE / 2, y + 55 - OEM_SIZE / 2, OEM_SIZE, OEM_SIZE);
            if (!heat.level) return;
            const barWidth = (w - (heat.max - 1) * SEAT_GAP) / heat.max;
            const fourBarsLit = heat.max === 4 && heat.level === 4;
            for (let level = 0; level < heat.max; level++) {
                const start = level * (barWidth + SEAT_GAP);
                const left = Math.round(start);
                if (fourBarsLit && level > 0) {
                    // The climate accent crosses the three gaps at rows 99–104.
                    record.fillRect(x + left - SEAT_GAP, y + SEAT_LINE_Y, SEAT_GAP, CLIMATE_ACCENT_HEIGHT,
                        OVERLAY_COLORS.strip.climateBarBackground);
                }
                record.fillRect(x + left, y + SEAT_LINE_Y, Math.round(start + barWidth) - left, 8,
                    level < heat.level ? OVERLAY_COLORS.strip.heat : OVERLAY_COLORS.strip.heatTrack);
            }
            return;
        }
        const size = pressed ? OEM_SIZE - 6 : OEM_SIZE;
        const center = x + Math.min(w / 2 + 24, w - OEM_SIZE / 2);
        record.image(pictures[heat.level > 0 ? 1 : 0], center - size / 2, y + 42 - size / 2, size, size);
        if (heat.level) {
            const step = w / heat.max;
            for (let level = 0; level < heat.max; level++) {
                record.roundRect(x + level * step + 1.5, y + 86, step - 3, 6, 2,
                    level < heat.level ? OVERLAY_COLORS.strip.heat : OVERLAY_COLORS.strip.heatTrack);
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
    let destinations = [];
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
        if (closed || !control.visible || !client.ready || awaitingRenderer(client)) return;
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
        control.blockedAt = awaitingRenderer(client) ? now : null;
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
        client.claim(next ? [touchBounds(box)] : []);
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
        // Climate Menu and temperature controls belong to the HMI and stay outside each overlay surface.
        client.place({ x: box.x, y: TOP + box.y, w: box.w, h: box.h, scale: 1 });
    }

    function add(box, initialStatus = 'connecting') {
        const client = createClient();
        const control = { box, client, record: new Recorder(box.w, box.h), dirty: true,
            visible: false, status: initialStatus, lastFrame: -Infinity, openedAt: clock(),
            handshakeAt: null, blockedAt: null };
        controls.set(box.key, control);
        const current = () => !closed && controls.get(box.key) === control;
        const unavailable = (value) => {
            if (!current()) return;
            control.status = value;
            control.handshakeAt = control.blockedAt = null;
            setVisible(control);
            report();
        };
        let fingerEvents = false;
        client.on('ready', (screen, info) => {
            if (!current()) return;
            const supported = screen.w === WIDTH && screen.h === TOP + HEIGHT && !!(info && info.touch);
            fingerEvents = supported && typeof box.key === 'number' && !!info.fingers && typeof client.fingers === 'function';
            if (fingerEvents) client.fingers(true);
            control.status = supported ? 'ready' : 'unsupported';
            control.handshakeAt = null;
            if (supported) place(control);
            setVisible(control);
            report();
        });
        client.on('close', () => unavailable('unavailable'));
        client.on('closed', () => unavailable('restart-needed'));
        client.on('renderer-error', () => unavailable('unsupported'));
        client.on('tick', () => {
            if (!current()) return;
            control.blockedAt = null;
            if (control.dirty) frame(control);
        });

        function touch(phase, x, y, finger) {
            if (!current() || !control.visible) return;
            if (gesture && gesture.finger !== null && finger !== null && gesture.finger !== finger) return;
            const hit = touchBounds(control.box);
            const inside = x >= hit.x && x < hit.x + hit.w && y >= hit.y && y < hit.y + hit.h;
            if (phase === 'down') {
                cancel();
                if (!inside) return;
                const press = { control, held: false, finger };
                gesture = press;
                control.dirty = true;
                frame(control);
                if (typeof box.key === 'number') {
                    pressTimer = setTimeout(() => {
                        if (gesture !== press) return;
                        pressTimer = null;
                        press.held = true;
                    }, PRESS_MS);
                }
            } else if (gesture && gesture.control === control) {
                if (phase === 'move' && inside) return;
                const press = gesture;
                cancel();
                if (phase === 'up' && inside) onGesture(box.key, press.held);
            }
        }
        client.on('touch', (phase, x, y) => { if (!fingerEvents) touch(phase, x, y, null); });
        client.on('finger', (phase, finger, x, y) => { if (fingerEvents) touch(phase, x, y, finger); });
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

    function stalled(control, now) {
        const { client } = control;
        if (now < bootUntil) {
            control.handshakeAt = control.blockedAt = null;
            return false;
        }
        if (!client.ready) {
            // Let RenderClient handle refused/disconnected sockets. Only replace one that accepts and goes silent.
            if (!client.connected) {
                control.handshakeAt = null;
                if (control.status === 'connecting' && now - control.openedAt >= HANDSHAKE_MS) control.status = 'unavailable';
                return false;
            }
            if (control.handshakeAt === null) control.handshakeAt = now;
            return now - control.handshakeAt >= HANDSHAKE_MS;
        }
        if (!control.visible || !awaitingRenderer(client)) {
            control.blockedAt = null;
            return false;
        }
        if (control.blockedAt === null) control.blockedAt = now;
        return now - control.blockedAt >= FRAME_ACK_MS;
    }

    const timer = setInterval(() => {
        const now = clock();
        if (now - previousTick > 10000) {
            bootUntil = now + 15000;
            cancel();
        }
        previousTick = now;
        let replaced = false;
        for (const control of Array.from(controls.values())) {
            setVisible(control, now);
            if (stalled(control, now) && !replaced) {
                const { box } = control;
                remove(box.key, control);
                add(box, 'unavailable');
                replaced = true;
                continue;
            }
            frame(control, now);
        }
        report();
    }, 800);

    return {
        setAppIcons(value) { appIcons = value; refreshPictures(); },
        setHeatIcons(value) { icons = value; refreshPictures(); },
        dropImage(image) {
            for (const { client } of controls.values()) {
                if (typeof client.dropImage === 'function') client.dropImage(image);
            }
        },
        replace(count, descriptions, confirmedClimate = {}, shortcutPictures = [], nextDestinations = []) {
            const next = hitAreas(count, confirmedClimate);
            const keys = new Set(next.map(({ key }) => key));
            const oldDestinations = destinations;
            slots = descriptions;
            destinations = nextDestinations;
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
                    (typeof key === 'number' && oldDestinations[key] !== destinations[key]))) {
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
