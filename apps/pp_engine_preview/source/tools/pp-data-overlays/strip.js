'use strict';

const { Recorder, makeImage } = require('../../package/renderer/kit/record');
const { COLOR, FONT, OVERLAY_COLORS } = require('../../package/renderer/theme');
const { positions } = require('../../package/data/shortcut-layout');
const { mark } = require('../../package/renderer/wordmark');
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
// PP DASH fills the gap between the wheel button and x 222, where BMW puts seat ventilation on
// cars that have it. Its whole surface takes the touch, from the top of the bar to the bottom.
const DASH = { x: 141, y: 0, w: 80, h: HEIGHT };
const SEAT_LED_Y = 99;
const SEAT_LED_WIDTH = 24;
const SEAT_LED_HEIGHT = 8;
const SEAT_LED_GAP = 8;
const SEAT_LEDS = 4;
const SEAT_STRIP_WIDTH = SEAT_LEDS * (SEAT_LED_WIDTH + SEAT_LED_GAP) - SEAT_LED_GAP;
// The opaque strip stays this long after a seat tap or a change of heat level, so nothing
// drawn underneath can show while the car and the display settle.
const SEAT_COVER_MS = 3200;

function hitAreas(count, climate = {}) {
    const areas = positions(FULL, count).map((x, key) => ({ key, x: x + 4, y: 13, w: BUTTON_W - 8, h: HEIGHT - 26 }));
    for (const key of Object.keys(HEAT_SPOTS)) {
        if (climate[key] && climate[key].max > 0) {
            const x = HEAT_SPOTS[key];
            if (key === 'driver.wheel') areas.push({ key, x, y: 13, w: 120, h: HEIGHT - 26 });
            else areas.push({ key, x, y: 0, w: 120, h: HEIGHT, touch: { x: 0, y: 13, w: 120, h: HEIGHT - 26 } });
        }
    }
    if (typeof climate.widget === 'boolean') areas.push(Object.assign({ key: 'widget' }, DASH));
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

function isSeat(key) {
    return key === 'driver.heat' || key === 'passenger.heat';
}

let ppMark;
/** The PP logo over DASH. The word is green while the dash widgets run and red while they are off. */
function drawDash(record, { x, y, w }, on, pressed) {
    if (!ppMark) {
        const { w: width, h, data } = mark();
        ppMark = makeImage(width, h, data);
    }
    const width = pressed ? 66 : 74, height = width * ppMark.h / ppMark.w;
    const style = { align: 'center', font: FONT.value };
    const size = 28 * width / record.textWidth('DASH', 28, style);
    record.image(ppMark, x + (w - width) / 2, y + 40 - height / 2, width, height);
    record.text('DASH', x + w / 2, y + 95, size, OVERLAY_COLORS.strip[on ? 'dashOn' : 'dashOff'], style);
}

function drawControl(record, box, slot, heat, pictures, picture, pressed, covered) {
    const { x, y, w } = box;
    if (box.key === 'widget') {
        drawDash(record, box, heat, pressed);
        return;
    }
    if (typeof box.key === 'string') {
        if (!pictures || !heat) return;
        if (box.key !== 'driver.wheel') {
            record.image(pictures[heat.level > 0 ? 1 : 0], x + 84 - OEM_SIZE / 2, y + 55 - OEM_SIZE / 2, OEM_SIZE, OEM_SIZE);
            if (!(heat.level > 0) && !covered) return;
            // The LED strip is this overlay's own. Paint every pixel of it, so the LEDs
            // drawn here are the only thing that can show in it.
            const top = y + SEAT_LED_Y;
            record.fillRect(x, top, SEAT_STRIP_WIDTH, SEAT_LED_HEIGHT, OVERLAY_COLORS.strip.heatStrip);
            if (!(heat.level > 0)) return;
            const leds = Math.min(SEAT_LEDS, heat.max);
            for (let i = 0; i < leds; i++) {
                record.fillRect(x + i * (SEAT_LED_WIDTH + SEAT_LED_GAP), top, SEAT_LED_WIDTH, SEAT_LED_HEIGHT,
                    i < heat.level ? OVERLAY_COLORS.strip.heat : OVERLAY_COLORS.strip.heatTrack);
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

function startStrip(createClient, onGesture, onStatus, clock = Date.now, heatRevision = () => undefined,
    heatPending = () => false, onSeatShown = () => {}) {
    const controls = new Map();
    let bootUntil = clock() + 15000;
    let previousTick = clock();
    let slots = [];
    let destinations = [];
    let climate = {};
    let icons = {};
    let appIcons = [];
    let status;
    let closed = false;
    // A timed hold belongs to the seat. It is kept while the seat has no surface.
    const holds = new Map();

    function report() {
        if (closed) return;
        const states = Array.from(controls.values()).map((control) => control.status);
        const value = ['restart-needed', 'unsupported', 'unavailable', 'connecting']
            .find((name) => states.includes(name)) || 'ready';
        if (value !== status) { status = value; onStatus(value); }
    }

    // At Off the seat's strip is painted while its heat request is with the car, and while a
    // tap or the Off report settles.
    function coverShown(control, now) {
        const key = control.box.key;
        const heat = climate[key];
        return isSeat(key) && !!heat && !(heat.level > 0) && (heatPending(key) || now < control.coverUntil);
    }

    function frame(control, now = clock()) {
        const { client, record, box } = control;
        if (closed || !control.visible || !client.ready) return;
        const cover = coverShown(control, now);
        if (cover !== control.cover) control.dirty = true;
        if (awaitingRenderer(client)) return;
        if (control.dirty) {
            const key = box.key;
            const heat = climate[key];
            record.reset().clear();
            drawControl(record, { key, x: 0, y: 0, w: box.w },
                slots[key], heat, icons[key], appIcons[key], !!control.gesture, cover);
            control.cover = cover;
            control.dirty = false;
        } else if (now - control.lastFrame < 1600) {
            return;
        }
        // A false socket.write with a frame in flight is backpressure. No in-flight
        // frame means the client rejected submission (for example, no placement).
        if (client.frame(record) === false && !client.waiting) {
            control.frameData = control.presentedData = null;
            control.dirty = true;
            return;
        }
        if (typeof box.key === 'string') {
            if (client.waiting) control.frameData = control.data;
            else control.presentedData = control.data;
        }
        control.lastFrame = now;
        control.blockedAt = awaitingRenderer(client) ? now : null;
    }

    function pressChanged(control) {
        // A seat's glyph and LEDs change only on a confirmed report. Leave the next frame free for it.
        if (isSeat(control.box.key)) return;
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
            if (isSeat(box.key)) onSeatShown(box.key);
        } else {
            control.frameData = control.presentedData = null;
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
            cover: false, coverUntil: holds.has(box.key) ? holds.get(box.key) : -Infinity,
            level: isSeat(box.key) && climate[box.key] ? climate[box.key].level : null,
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
                control.frameData = null;
            }
            control.blockedAt = null;
            if (control.dirty) frame(control);
        });

        function touch(phase, x, y, finger) {
            if (!current() || !control.visible || control.onScreen === false) return;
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
                const next = { held: false, finger, revision: (box.key === 'widget' ? control.data : heatRevision(box.key)) };
                control.gesture = next;
                pressChanged(control);
                if (typeof box.key === 'number') {
                    next.timer = setTimeout(() => { next.held = true; }, PRESS_MS);
                }
            } else if (press) {
                if (phase === 'move' && inside) return;
                cancel(control);
                if (phase === 'up' && inside && press.revision === (box.key === 'widget' ? control.data : heatRevision(box.key))) {
                    // A heat request is on its way. Cover the strip before its result can show underneath.
                    if (onGesture(box.key, press.held) === true && isSeat(box.key)) {
                        control.coverUntil = now + SEAT_COVER_MS;
                        frame(control, now);
                    }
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
        holds.set(key, control.coverUntil);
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
        holds.clear();
        for (const control of controls.values()) {
            control.openedAt = now;
            control.coverUntil = -Infinity;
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
        // True while this strip has told the renderer to show this control's surface.
        shown(key) {
            const control = controls.get(key);
            return !!control && control.visible;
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
                if (isSeat(key) && climate[key].level !== control.level) {
                    control.level = climate[key].level;
                    control.coverUntil = clock() + SEAT_COVER_MS;
                }
                const data = JSON.stringify(typeof key === 'string' ? climate[key] : slots[key]);
                if (data !== control.data) {
                    control.data = data;
                    control.dirty = true;
                    if (typeof key === 'string') {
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
        },
    };
}

module.exports = { APP, WIDTH, TOP, HEIGHT, hitAreas, paint, startStrip };
