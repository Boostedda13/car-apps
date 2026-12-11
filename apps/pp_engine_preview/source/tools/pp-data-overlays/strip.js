'use strict';

const { Buffer } = require('buffer');
const { Recorder, makeImage, dropImage } = require('../../package/renderer/kit/record');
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
const SEAT_LED_Y = 99;
const SEAT_LED_WIDTH = 24;
const SEAT_LED_HEIGHT = 8;
const SEAT_LED_GAP = 8;
const SEAT_WIDTH = 120;
const SEAT_ACCENT_HEIGHT = 6;
// Iterio's provisional heat level can remain visible for 3 seconds after the car reports Off.
const SEAT_OFF_RESTORE_MS = 3200;

function seatTrimParts(bytes) {
    const parts = [];
    const pitch = SEAT_LED_WIDTH + SEAT_LED_GAP;
    for (let x = 0; x < SEAT_WIDTH;) {
        const face = x % pitch === 0;
        const width = face ? SEAT_LED_WIDTH : SEAT_LED_GAP;
        const data = Buffer.alloc(width * SEAT_ACCENT_HEIGHT * 4);
        for (let row = 0; row < SEAT_ACCENT_HEIGHT; row++) {
            const start = (row * SEAT_WIDTH + x) * 4;
            bytes.copy(data, row * width * 4, start, start + width * 4);
        }
        parts.push({ x, face: face ? x / pitch + 1 : 0, image: makeImage(width, SEAT_ACCENT_HEIGHT, data) });
        x += width;
    }
    return parts;
}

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

function clockJumped(now, previous) {
    return now < previous || now - previous > 10000;
}

function drawControl(record, box, slot, heat, pictures, picture, pressed, trim) {
    const { x, y, w } = box;
    if (typeof box.key === 'string') {
        if (!pictures || !heat) return;
        if (box.key !== 'driver.wheel') {
            record.image(pictures[heat.level > 0 ? 1 : 0], x + 84 - OEM_SIZE / 2, y + 55 - OEM_SIZE / 2, OEM_SIZE, OEM_SIZE);
            if (trim) {
                for (const part of trim.parts) {
                    if (part.face && part.face <= heat.level) continue;
                    record.image(part.image, x + part.x, y + SEAT_LED_Y, part.image.w, part.image.h);
                }
            }
            for (let i = 0; i < heat.level; i++) {
                const left = x + i * (SEAT_LED_WIDTH + SEAT_LED_GAP);
                record.fillRect(left, y + SEAT_LED_Y, SEAT_LED_WIDTH, SEAT_LED_HEIGHT, OVERLAY_COLORS.strip.heat);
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

function startStrip(createClient, onGesture, onStatus, clock = Date.now, heatRevision = () => undefined) {
    const controls = new Map();
    const seatTrims = new Map();
    let bootUntil = clock() + 15000;
    let previousTick = clock();
    let slots = [];
    let destinations = [];
    let climate = {};
    let icons = {};
    let appIcons = [];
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
        if (control.offTrimUntil > 0 && now >= control.offTrimUntil) {
            control.offTrimUntil = null;
            control.dirty = true;
        }
        if (control.dirty) {
            const key = box.key;
            const heat = climate[key];
            const trim = heat && (heat.level > 0 || control.offTrimUntil !== null) && seatTrims.get(key);
            record.reset().clear();
            drawControl(record, { key, x: 0, y: 0, w: box.w },
                slots[key], heat, icons[key], appIcons[key], !!control.gesture, trim);
            control.recordIsCleanOff = !!(heat && heat.level === 0 && !trim);
            control.dirty = false;
        } else if (now - control.lastFrame < 1600) {
            return;
        }
        // A false socket.write with a frame in flight is backpressure. No in-flight
        // frame means the client rejected submission (for example, no placement).
        if (client.frame(record) === false && !client.waiting) {
            control.frameData = control.presentedData = null;
            control.cleanOffPresented = false;
            control.dirty = true;
            return;
        }
        if (control.offTrimUntil === -1) control.offTrimUntil = now + SEAT_OFF_RESTORE_MS;
        if (typeof box.key === 'string') {
            if (client.waiting) control.frameData = control.data;
            else {
                control.presentedData = control.data;
                control.cleanOffPresented = control.recordIsCleanOff;
            }
        }
        if (control.retiredImages) {
            for (const image of control.retiredImages) client.dropImage(image);
            control.retiredImages = null;
        }
        control.lastFrame = now;
        control.blockedAt = awaitingRenderer(client) ? now : null;
    }

    function pressChanged(control) {
        // A seat's glyph and bars change only on a confirmed report. Leave the next frame free for it.
        if (typeof control.box.key === 'string' && control.box.key !== 'driver.wheel') return;
        control.dirty = true;
        frame(control);
    }

    function cancel(control) {
        if (!control.gesture) return;
        clearTimeout(control.gesture.timer);
        control.gesture = null;
        pressChanged(control);
    }

    function setVisible(control, now = clock()) {
        const next = control.status === 'ready' && now >= bootUntil;
        if (next === control.visible) return;
        control.visible = next;
        const { client, box } = control;
        client.claim(next ? [touchBounds(box)] : []);
        client.show(next);
        if (next) {
            control.shownAt = now;
            control.dirty = true;
            frame(control, now);
        } else {
            control.frameData = control.presentedData = null;
            control.cleanOffPresented = false;
            control.offTrimUntil = null;
            cancel(control);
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
            handshakeAt: null, blockedAt: null, gesture: null, frameData: null, presentedData: null,
            cleanOffPresented: false, offTrimUntil: null,
            data: JSON.stringify(typeof box.key === 'string' ? climate[box.key] : slots[box.key]) };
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
            control.onScreen = null;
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
        // mgu-render sends CLOSED for a non-overlay layer on an outside touch. Wait for a configured renderer.
        client.on('closed', () => unavailable('restart-needed'));
        client.on('state', (state) => {
            if (!current() || !state || typeof state.onScreen !== 'boolean') return;
            control.onScreen = state.onScreen;
            if (!state.onScreen) cancel(control);
        });
        client.on('renderer-error', () => unavailable('unsupported'));
        client.on('tick', () => {
            if (!current()) return;
            if (control.frameData !== null) {
                control.presentedData = control.frameData;
                control.cleanOffPresented = control.recordIsCleanOff;
                control.frameData = null;
            }
            control.blockedAt = null;
            if (control.dirty) frame(control);
        });

        function touch(phase, x, y, finger) {
            if (!current() || !control.visible) return;
            // A release buffered before suspend can run before the interval observes the new session.
            const now = clock();
            if (clockJumped(now, Math.max(previousTick, control.shownAt))) {
                beginWake(now);
                return;
            }
            const press = control.gesture;
            if (press && press.finger !== null && finger !== null && press.finger !== finger) return;
            const hit = touchBounds(control.box);
            const inside = x >= hit.x && x < hit.x + hit.w && y >= hit.y && y < hit.y + hit.h;
            if (phase === 'down') {
                cancel(control);
                if (!inside) return;
                if (typeof box.key === 'string' && control.presentedData !== control.data) return;
                // A provider can change while the same seat level stays on screen.
                // Numeric shortcut keys have no climate revision.
                const next = { held: false, finger, revision: heatRevision(box.key) };
                control.gesture = next;
                pressChanged(control);
                if (typeof box.key === 'number') {
                    next.timer = setTimeout(() => { next.held = true; }, PRESS_MS);
                }
            } else if (press) {
                if (phase === 'move' && inside) return;
                cancel(control);
                if (phase === 'up' && inside && press.revision === heatRevision(box.key)) {
                    onGesture(box.key, press.held);
                }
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
        cancel(control);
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

    function beginWake(now) {
        previousTick = now;
        bootUntil = now + 15000;
        for (const control of controls.values()) {
            control.openedAt = now;
            setVisible(control, now);
        }
    }

    const timer = setInterval(() => {
        const now = clock();
        if (clockJumped(now, previousTick)) beginWake(now);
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
        setSeatTrim(key, bytes) {
            if (closed || (key !== 'driver.heat' && key !== 'passenger.heat')) return false;
            if (bytes !== null && (!Buffer.isBuffer(bytes) || bytes.length !== SEAT_WIDTH * SEAT_ACCENT_HEIGHT * 4 ||
                !bytes.every((value, i) => i % 4 !== 3 || value === 255))) return false;
            const previous = seatTrims.get(key);
            if (bytes ? previous && previous.bytes.equals(bytes) : !previous) return true;
            const control = controls.get(key);
            if (bytes) seatTrims.set(key, { bytes: Buffer.from(bytes), parts: seatTrimParts(bytes) });
            else seatTrims.delete(key);
            if (previous) {
                for (const part of previous.parts) {
                    dropImage(part.image);
                    if (control && typeof control.client.dropImage === 'function') {
                        if (!control.retiredImages) control.retiredImages = [];
                        control.retiredImages.push(part.image);
                    }
                }
            }
            if (control) {
                if (!bytes) control.offTrimUntil = null;
                control.dirty = true;
                frame(control);
            }
            return true;
        },
        canSampleSeatTrim(key) {
            const control = controls.get(key);
            return !!(!closed && (key === 'driver.heat' || key === 'passenger.heat') && control &&
                control.visible && control.onScreen !== false && control.status === 'ready' && control.client.ready && climate[key] &&
                climate[key].level === 0 && !clockJumped(clock(), Math.max(previousTick, control.shownAt)) &&
                control.offTrimUntil === null && control.cleanOffPresented &&
                control.presentedData === control.data && !control.dirty);
        },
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
            const previousClimate = climate;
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
                if (moved || (typeof key === 'number' && oldDestinations[key] !== destinations[key])) {
                    cancel(control);
                }
                control.box = box;
                if (moved && control.status === 'ready') place(control);
                const data = JSON.stringify(typeof key === 'string' ? climate[key] : slots[key]);
                if (data !== control.data) {
                    control.data = data;
                    control.dirty = true;
                    if (typeof key === 'string') {
                        // Start the grace period when the first Off frame can actually be submitted.
                        control.offTrimUntil = previousClimate[key] && previousClimate[key].level > 0 &&
                            climate[key].level === 0 && seatTrims.has(key) ? -1 : null;
                        control.presentedData = null;
                        cancel(control);
                    }
                }
                setVisible(control);
            }
            refreshPictures();
            for (const control of controls.values()) frame(control);
            report();
        },
        close() {
            closed = true;
            clearInterval(timer);
            for (const [key, control] of controls) remove(key, control);
            for (const trim of seatTrims.values()) for (const part of trim.parts) dropImage(part.image);
            seatTrims.clear();
        },
    };
}

module.exports = { APP, WIDTH, TOP, HEIGHT, hitAreas, paint, startStrip };
