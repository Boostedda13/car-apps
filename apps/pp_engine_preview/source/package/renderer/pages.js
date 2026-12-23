'use strict';

const { Recorder } = require('./kit/record');
const { drawOverlays } = require('./overlays');
const { drawSwitch, drawStepButtons, drawPreferenceRows } = require('./settings-controls');
const { METRIC_COLORS, PAGE_COLORS, THRESHOLD_COLORS, COLOR, FONT, SIZE, FAULT_TONES } = require('./theme');
const { translator } = require('../data/language');
const faultLabel = require('./fault-label');

const SCREEN = { w: 2880, h: 960 };
const APP = { y: 76, h: 764 };
const { text: WHITE, border: BORDER, rowBorder: SETTINGS_ROW_BORDER } = COLOR;
const FAULT_RED = THRESHOLD_COLORS.alarm;
const VALUE_FONT = { font: FONT.value };
const GRID = { x: 40, y: 177, w: 2800, h: 639, gap: 20 };

function button(canvas, box, label, selected, disabled, style = {}) {
    const { x, y, w, h } = box;
    const { color = WHITE, stroke = 2, idleBorder = BORDER } = style;
    canvas.strokeRoundRect(x, y, w, h, 9, stroke, selected ? color : idleBorder);
    canvas.text(label, x + w / 2, y + h / 2 + 10, disabled ? SIZE.compact : SIZE.label, color, { align: 'center' });
}

function drawTabs(canvas, pages, active, t = translator()) {
    if (!pages.length) return [];
    const gap = 18;
    const width = (GRID.w - (pages.length - 1) * gap) / pages.length;
    return pages.map(([key, label], index) => {
        const box = { x: GRID.x + (width + gap) * index, y: APP.y + 12, w: width, h: 46 };
        button(canvas, box, t(label), key === active);
        return Object.assign({ id: 'page:' + key }, box);
    });
}

function fit(canvas, value, width, size, opts) {
    const str = String(value);
    if (canvas.textWidth(str, size, opts) <= width) return str;
    let end = str.length - 1;
    while (end > 1 && canvas.textWidth(str.slice(0, end) + '…', size, opts) > width) end--;
    return str.slice(0, end) + '…';
}

function plot(canvas, a, b, x, y, w, h, color) {
    const sample = a.concat(b).filter(Number.isFinite);
    if (!sample.length) return;
    const min = Math.min(...sample);
    const max = Math.max(...sample);
    const margin = (max - min) * 0.06 || 0.5;
    const lo = min - margin;
    const span = max - min + 2 * margin;
    for (const ratio of [0, 0.5, 1]) canvas.fillRect(x, y + ratio * h, w, 1, BORDER);
    const len = Math.max(a.length, b.length, 2);
    for (const [points, shade] of [[a, color], [b, METRIC_COLORS.rpm]]) {
        let previous;
        points.forEach((value, index) => {
            if (!Number.isFinite(value)) { previous = null; return; }
            const point = [x + w * (index + len - points.length) / (len - 1), y + h - (value - lo) / span * h];
            if (previous) canvas.line(previous[0], previous[1], point[0], point[1], 3, shade);
            else canvas.roundRect(point[0] - 2, point[1] - 2, 4, 4, 2, shade);
            previous = point;
        });
    }
}

function cell(index, count, area) {
    const cols = Math.min(count, 3);
    const rows = Math.ceil(count / cols);
    const w = (area.w - (cols - 1) * area.gap) / cols;
    const h = (area.h - (rows - 1) * area.gap) / rows;
    return { x: area.x + index % cols * (w + area.gap), y: area.y + Math.floor(index / cols) * (h + area.gap), w, h };
}

function measurementParts(value) {
    const measurement = /^(-?\d+(?:\.\d+)?)( [^\d]+| L\/100 km)$/.exec(value);
    return measurement ? [measurement[1], measurement[2]] : [value, ''];
}

function measurementWidth(canvas, [value, unit], size) {
    return canvas.textWidth(value, size, VALUE_FONT) + canvas.textWidth(unit, size);
}

function drawMeasurement(canvas, parts, x, y, size, color, rightAligned) {
    const left = rightAligned ? x - measurementWidth(canvas, parts, size) : x;
    const advance = canvas.text(parts[0], left, y, size, WHITE, VALUE_FONT);
    if (parts[1]) canvas.text(parts[1], left + advance, y, size, color);
}

function drawSettings(canvas, settings, color, targets, language, editing) {
    const { cards } = settings;
    const spanish = language === 'es';
    const t = translator(language);
    const width = 1448;
    const rowHeight = 65;
    const height = 68 + cards.length * rowHeight;
    const x = GRID.x;
    const y = GRID.y + GRID.h - height;
    const left = x + 28;
    const right = x + width - 28;
    const columns = {
        max: { x: x + 262, right: x + 568, label: 'Max', color },
        warn: { x: x + 584, right: x + 994, label: 'Warn', color: THRESHOLD_COLORS.warn },
        alarm: { x: x + 1010, right, label: 'Alarm', color: THRESHOLD_COLORS.alarm },
    };
    canvas.strokeRoundRect(x, y, width, height, 17, 2, BORDER);
    drawPreferenceRows(canvas, targets, x + width + 28, y, settings, language, t, editing);
    canvas.text(t('Gauge'), left, y + 35, SIZE.small, WHITE);
    for (const column of Object.values(columns)) {
        canvas.text(t(column.label), column.x, y + 35, SIZE.compact, column.color);
    }

    const drawField = (top, setting, column, id, shade, toggle) => {
        if (toggle) {
            const box = { x: column.x, y: top, w: 90, h: 46 };
            drawSwitch(canvas, box.x + 3, top + box.h / 2, box.w - 6, setting.enabled, shade, t(setting.enabled ? 'On' : 'Off'));
            targets.push(Object.assign({ id: id + ':on', focusAtEdge: true }, box));
            if (!setting.enabled) return;
        }
        const valueX = column.x + (toggle ? 102 : 0);
        const field = { x: valueX - 5, y: top, w: column.right - 140 - valueX, h: 46 };
        drawMeasurement(canvas, measurementParts(setting.value), valueX, top + 33, SIZE.label, shade, false);
        if (setting.canMinus || setting.canPlus) targets.push(Object.assign({ id: 'edit:' + id, field: id, knobOnly: true }, field));
        drawStepButtons(canvas, targets, column.right, top, id, setting, shade);
    };
    const firstGaugeTarget = targets.length;
    cards.forEach(({ key, label, max, limits }, index) => {
        const rowY = y + 48 + index * rowHeight;
        const accent = METRIC_COLORS[key] || color;
        canvas.strokeRoundRect(x + 14, rowY, width - 28, rowHeight - 4, 8, 3, SETTINGS_ROW_BORDER);
        const size = spanish ? SIZE.small : SIZE.row;
        const gauge = t(spanish && key === 'rpm' ? 'Engine speed (short)' : label);
        canvas.text(fit(canvas, gauge, columns.max.x - left - 12, size), left, rowY + 42, size, accent);
        if (max) drawField(rowY + 9, max, columns.max, key, accent, false);
        for (const limit of limits) {
            const column = columns[limit.key];
            drawField(rowY + 9, limit, column, key + ':' + limit.key, column.color, true);
        }
    });
    // Complete the preference rows before moving the knob through the gauge table.
    for (let i = firstGaugeTarget; i < targets.length; i++) targets[i].knobGroup = 1;
}

function drawControllerFocus(canvas, targets, focus, editing) {
    for (const box of targets) {
        const { x, y, w, h } = box;
        if (box.id === editing) canvas.strokeRoundRect(x, y, w, h, 8, 4, COLOR.selected);
        if (box.id !== focus) continue;
        if (box.focusAtEdge) {
            // The dark gap keeps gold focus visible around the yellow warning switch.
            canvas.strokeRoundRect(x, y, w, h, 9, 7, COLOR.background);
            canvas.strokeRoundRect(x, y, w, h, 9, 3, COLOR.tabFocus);
        } else canvas.strokeRoundRect(x + 4, y + 4, w - 8, h - 8, 7, 3, COLOR.tabFocus);
    }
}

const MHD_STATUS_SIZE = 21;
const MHD_STATUS_WIDTH = 400;
const ENGINE_TITLE_PICTURE_HEIGHT = 64;
// The full 224 × 104 G80 artwork has 15 transparent rows below the tires.
const ENGINE_TITLE_CAR_BOTTOM = 89 / 104;
const MHD_STATUS = {
    unknown: ['Unknown', WHITE],
    checking: ['Checking DME', THRESHOLD_COLORS.warn],
    pending: ['Waiting for DME', THRESHOLD_COLORS.warn],
    read: ['DME read', FAULT_TONES.ready.text],
    readUnavailable: ['Read unavailable', WHITE],
    accepted: ['DME accepted', FAULT_TONES.ready.text],
    rejected: ['DME rejected', THRESHOLD_COLORS.alarm],
    transportRefused: ['TASU refused', THRESHOLD_COLORS.alarm],
    noReply: ['No DME reply', THRESHOLD_COLORS.warn],
    notSent: ['Not sent', THRESHOLD_COLORS.warn],
    uncertain: ['Unconfirmed', THRESHOLD_COLORS.warn],
};

function drawEngineStrip(canvas, mhd, targets, language, titlePicture) {
    if (!mhd && language !== 'es') return;
    const t = translator(language);
    const y = APP.y + 60;
    const labelSize = SIZE.section;
    const labelGap = 16;
    const buttonGap = 7;
    const statusRight = GRID.x + GRID.w;
    const statusLeft = statusRight - MHD_STATUS_WIDTH;
    const columns = [
        { width: 68, color: COLOR.map, selectedColor: COLOR.mapSelected },
        { width: 111, color: METRIC_COLORS.intake },
        { width: 91, color: METRIC_COLORS.coolant },
    ];
    let nameCenter = SCREEN.w / 2;
    let mapRight;
    (mhd ? mhd.groups : []).forEach(({ name, controls }, index) => {
        const { width: minWidth, color, selectedColor } = columns[index];
        const groupLabel = t(name);
        const width = Math.max(minWidth, ...controls.map(({ label }) => Math.ceil(canvas.textWidth(t(label), SIZE.label)) + 14));
        const labelWidth = Math.ceil(canvas.textWidth(groupLabel, labelSize));
        const groupWidth = labelWidth + labelGap + controls.length * (width + buttonGap) - buttonGap;
        const labelX = [GRID.x, (SCREEN.w - groupWidth) / 2, statusLeft - 28 - groupWidth][index];
        const controlX = labelX + labelWidth + labelGap;
        if (index === 0) mapRight = labelX + groupWidth;
        if (index === 1) nameCenter = (mapRight + labelX) / 2;
        canvas.text(groupLabel, labelX, y + 39, labelSize, color);
        controls.forEach(({ id, label, active, pending, enabled }, column) => {
            const box = { x: controlX + (width + buttonGap) * column, y: y + 4, w: width, h: 46 };
            const activeColor = active && selectedColor;
            const tint = pending ? THRESHOLD_COLORS.warn : activeColor || (enabled || active ? color : color + '80');
            button(canvas, box, t(label), active || pending, !enabled, {
                color: tint,
                stroke: active || pending ? 4 : (enabled ? 3 : 2),
                idleBorder: enabled ? COLOR.rowBorder : COLOR.rowBorder + 'aa',
            });
            if (enabled) targets.push(Object.assign({ id }, box));
        });
    });
    if (language === 'es') {
        const title = "Jomar's";
        const titleWidth = canvas.textWidth(title, labelSize);
        const pictureHeight = ENGINE_TITLE_PICTURE_HEIGHT;
        const pictureWidth = titlePicture ? titlePicture.w * (pictureHeight / titlePicture.h) : 0;
        const gap = titlePicture ? 18 : 0;
        const left = nameCenter - (titleWidth + gap + pictureWidth) / 2;
        const pictureTop = y + 31 - pictureHeight / 2;
        const baseline = titlePicture ? pictureTop + pictureHeight * ENGINE_TITLE_CAR_BOTTOM : y + 39;
        canvas.text(title, left, baseline, labelSize, COLOR.engineTitle);
        if (titlePicture) canvas.image(titlePicture, left + titleWidth + gap, pictureTop, pictureWidth, pictureHeight);
    }
    if (mhd) mhd.groups.forEach(({ status }, index) => {
        const [message, tint] = MHD_STATUS[status.state];
        const choice = t(status.name) + (status.label === undefined ? '' : ' ' + t(status.label));
        const code = status.nrc === undefined ? '' : ' 0x' + status.nrc.toString(16).toUpperCase().padStart(2, '0');
        const baseline = y + 20 + index * 20;
        const size = MHD_STATUS_SIZE;
        const left = statusLeft + canvas.textWidth(choice + '  ', size);
        canvas.text(choice, statusLeft, baseline, size, columns[index].color);
        canvas.text(fit(canvas, t(message) + code, statusRight - left, size), left, baseline, size, tint);
    });
}

function drawCard(canvas, box, card, pageColor, t) {
    const { x, y, w, h } = box;
    const left = x + 30;
    const right = x + w - 30;
    const color = METRIC_COLORS[card.metric] || pageColor;
    canvas.strokeRoundRect(x, y, w, h, 17, 2, BORDER);
    canvas.text(fit(canvas, t(card.title), w - 60, SIZE.section), left, y + 53, SIZE.section, color);
    if (card.rows) {
        const step = Math.min(54, (h - 87) / Math.max(1, card.rows.length));
        const size = Math.min(SIZE.row, Math.floor(step * 0.7));
        card.rows.forEach(([label, value], index) => {
            const baseline = y + 80 + step * (index + 0.55);
            const reading = measurementParts(fit(canvas, t(value), (w - 60) * 0.47, size, VALUE_FONT));
            const limit = w - 96 - measurementWidth(canvas, reading, size);
            canvas.text(fit(canvas, t(label), limit, size), left, baseline, size, color);
            drawMeasurement(canvas, reading, right, baseline, size, color, true);
            canvas.fillRect(left, baseline + step * 0.24, w - 60, 1, BORDER);
        });
    } else if (card.value !== undefined) {
        const pieces = card.value.split(' ');
        const number = pieces.shift();
        const advance = canvas.text(number, left, y + 134, SIZE.cardValue, WHITE, { font: FONT.number });
        canvas.text(pieces.join(' '), left + advance + 16, y + 134, SIZE.unit, color);
        if (card.target) {
            const targetColor = METRIC_COLORS.rpm;
            const target = measurementParts(card.target);
            canvas.text(t('Target') + '  ', right - measurementWidth(canvas, target, SIZE.target), y + 134, SIZE.target, targetColor, { align: 'right' });
            drawMeasurement(canvas, target, right, y + 134, SIZE.target, targetColor, true);
        }
        if (card.trace) plot(canvas, card.trace, card.trace2 || [], left, y + 174, w - 60, Math.max(30, h - 209), color);
    }
}

function faultTopic(canvas, topic, width) {
    if (canvas.textWidth(topic, SIZE.description, VALUE_FONT) <= width) return topic;
    const words = topic.split(' ');
    let label = '';
    for (let count = 1; count < words.length; count++) {
        const start = words.slice(0, Math.ceil(count / 2)).join(' ');
        const end = words.slice(words.length - Math.floor(count / 2)).join(' ');
        const candidate = (start + ' … ' + end).trim();
        if (canvas.textWidth(candidate, SIZE.description, VALUE_FONT) > width) break;
        label = candidate;
    }
    return label || fit(canvas, topic, width, SIZE.description, VALUE_FONT);
}

function faultMeaning(canvas, description, x, y, width) {
    const words = description.split(' ');
    const first = [];
    while (words.length && canvas.textWidth(first.concat(words[0]).join(' '), SIZE.description, VALUE_FONT) <= width) {
        first.push(words.shift());
    }
    const remainder = words.join(' ');
    const divider = description.lastIndexOf(' - ');
    if (divider > 0 && (!first.length || canvas.textWidth(remainder, SIZE.description, VALUE_FONT) > width)) {
        // If the topic is verbose, reserve the second line for the complete condition.
        // Keep the topic's beginning and end so trailing side/channel qualifiers survive.
        const condition = description.slice(divider).trim();
        if (canvas.textWidth(condition, SIZE.description, VALUE_FONT) <= width) {
            canvas.text(faultTopic(canvas, description.slice(0, divider), width), x, y, SIZE.description, WHITE, VALUE_FONT);
            canvas.text(condition, x, y + 37, SIZE.description, WHITE, VALUE_FONT);
            return;
        }
    }
    if (!first.length) {
        canvas.text(fit(canvas, description, width, SIZE.description, VALUE_FONT), x, y, SIZE.description, WHITE, VALUE_FONT);
        return;
    }
    canvas.text(first.join(' '), x, y, SIZE.description, WHITE, VALUE_FONT);
    if (words.length) canvas.text(fit(canvas, remainder, width, SIZE.description, VALUE_FONT), x, y + 37, SIZE.description, WHITE, VALUE_FONT);
}

function drawFaultActions(canvas, controls, x, y, width, targets, t) {
    const gap = 12;
    const w = (width - (controls.length - 1) * gap) / controls.length;
    controls.forEach(({ id, label, tone, disabled }, index) => {
        const box = { x: x + index * (w + gap), y, w, h: 90 };
        const palette = FAULT_TONES[tone];
        const color = disabled ? palette.disabled : palette.text;
        if (!disabled) canvas.roundRect(box.x, box.y, w, box.h, 12, palette.fill);
        canvas.strokeRoundRect(box.x, box.y, w, box.h, 12, disabled ? 2 : 4, color);
        const caption = t(label);
        const size = Math.min(SIZE.section, Math.floor(SIZE.section * (w - 16) / canvas.textWidth(caption, SIZE.section)));
        canvas.text(caption, box.x + w / 2, y + 58, size, color, { align: 'center' });
        if (!disabled) targets.push(Object.assign({ id }, box));
    });
}

function drawFaults(canvas, faults, color, targets, t) {
    const { x, y, w, h } = GRID;
    const leftW = 746;
    const rightX = x + leftW + GRID.gap;
    const rightW = w - leftW - GRID.gap;
    const statuses = { crit: FAULT_RED, warn: METRIC_COLORS.torque, dim: METRIC_COLORS.speed };
    const showCodePager = faults.codePaginated && !faults.confirmation;
    canvas.strokeRoundRect(x, y, leftW, h, 17, 2, BORDER);
    canvas.strokeRoundRect(rightX, y, rightW, h, 17, 2, BORDER);
    canvas.text(t('Control units'), x + 30, y + 49, SIZE.section, color);
    const headingWidth = rightW - (showCodePager ? 490 : 60);
    canvas.text(fit(canvas, t(faults.heading || 'Fault codes'), headingWidth, SIZE.section), rightX + 30, y + 49, SIZE.section, color);
    faults.units.forEach(({ address, addressLabel, name, count, selected }, index) => {
        const row = { x: x + 24, y: y + 72 + index * 66, w: leftW - 48, h: 56 };
        canvas.strokeRoundRect(row.x, row.y, row.w, row.h, 12, 2, selected ? color : BORDER);
        canvas.text(fit(canvas, t(name), 415, SIZE.row), row.x + 20, row.y + 39, SIZE.row, selected ? color : WHITE);
        canvas.text(addressLabel, row.x + 510, row.y + 39, SIZE.row, WHITE, { font: FONT.value, align: 'right' });
        canvas.text(String(count), row.x + row.w - 24, row.y + 39, SIZE.unit, WHITE, { font: FONT.value, align: 'right' });
        if (!faults.confirmation) targets.push(Object.assign({ id: 'fault-unit:' + address }, row));
    });
    if (!faults.confirmation && (faults.unitPrevious || faults.unitNext)) {
        [{ id: 'unit-previous', label: 'Previous', enabled: faults.unitPrevious },
            { id: 'unit-next', label: 'Next', enabled: faults.unitNext }].forEach(({ id, label, enabled }, index) => {
            const box = { x: x + 24 + index * 216, y: y + h - 164, w: 200, h: 42 };
            button(canvas, box, t(label), false, !enabled);
            if (enabled) targets.push(Object.assign({ id }, box));
        });
    }
    drawFaultActions(canvas, faults.controls, x + 24, y + h - 110, leftW - 48, targets, t);
    if (faults.confirmation) {
        const center = rightX + rightW / 2;
        const question = fit(canvas, t('Clear fault memory on ' + faults.confirmation + '?'), rightW - 60, SIZE.dialog);
        canvas.text(question, center, y + 255, SIZE.dialog, FAULT_RED, { align: 'center' });
        canvas.text(t('Confirm the vehicle is parked with the ignition on and engine off.'),
            center, y + 336, SIZE.unit, WHITE, { align: 'center' });
        return;
    }
    if (faults.clearWarning) {
        const { text, tone } = faults.clearWarning;
        canvas.text(t(text), rightX + 30, y + h - 17, SIZE.compact, FAULT_TONES[tone].text);
    }
    if (showCodePager) {
        [{ id: 'previous', label: 'Previous', enabled: faults.codePrevious },
            { id: 'next', label: 'Next', enabled: faults.codeNext }].forEach(({ id, label, enabled }, index) => {
            const box = { x: rightX + rightW - 440 + index * 216, y: y + 14, w: 200, h: 42 };
            button(canvas, box, t(label), false, !enabled);
            if (enabled) targets.push(Object.assign({ id }, box));
        });
    }
    if (!faults.codes.length && faults.message) {
        canvas.text(t(faults.message), rightX + rightW / 2, y + 270, SIZE.section, WHITE, { align: 'center' });
    }
    faults.codes.forEach(({ code, label, severity, flag, meaning, context, remark }, index) => {
        const left = rightX + 24;
        const top = y + 72 + index * 132;
        const width = rightW - 48;
        canvas.strokeRoundRect(left, top, width, 120, 12, 2, BORDER);
        canvas.fillRect(left + 20, top + 20, 4, 80, statuses[severity]);
        canvas.text(code, left + 40, top + 52, SIZE.faultCode, WHITE, VALUE_FONT);
        canvas.text(t('Status flag'), left + 40, top + 93, SIZE.caption, color);
        canvas.text(flag, left + 196, top + 93, SIZE.compact, WHITE, VALUE_FONT);
        canvas.text(t(label), left + 286, top + 50, SIZE.label, statuses[severity]);
        const description = t(context || faultLabel(code, meaning));
        const textWidth = width - 660;
        faultMeaning(canvas, description, left + 626, top + 49, textWidth);
        if (remark && canvas.textWidth(description, SIZE.description, VALUE_FONT) <= textWidth &&
            canvas.textWidth(t(remark), SIZE.caption, VALUE_FONT) <= textWidth) {
            canvas.text(t(remark), left + 626, top + 90, SIZE.caption, color, VALUE_FONT);
        }
    });
}

class ContentGrid {
    constructor(scale) {
        this.recording = new Recorder(SCREEN.w, SCREEN.h, { textScale: scale });
        this.targets = [];
        this.last = '';
    }

    update(view) {
        const key = JSON.stringify(view);
        if (key === this.last) return false;
        const canvas = this.recording.reset().clear();
        canvas.fillRect(0, APP.y, SCREEN.w, APP.h, COLOR.background);
        const t = translator(view.language);
        this.targets = drawTabs(canvas, view.pages, view.page, t);
        const content = view.content || {};
        const pageColor = PAGE_COLORS[view.page] || WHITE;
        if (content.faults) {
            const { canScan, statusTone, lastScan } = content.faults;
            const ready = t('Ready to scan');
            const size = SIZE.label;
            if (canScan) canvas.text(ready, GRID.x, 166, size, FAULT_TONES.ready.text);
            const statusX = canScan ? GRID.x + canvas.textWidth(ready, size) + 40 : GRID.x;
            let history = '—';
            if (lastScan) {
                const { at, count, modules } = lastScan;
                const date = new Date(at).toISOString().slice(0, 16).replace('T', ' ');
                history = t(`${count} codes · ${modules} modules read · ${date} UTC`);
            }
            const right = GRID.x + GRID.w;
            const historyX = right - canvas.textWidth(history, size, VALUE_FONT);
            const labelX = historyX - 22;
            canvas.text(history, historyX, 166, size, WHITE, VALUE_FONT);
            const lastScanLabel = t('Last scan');
            canvas.text(lastScanLabel, labelX, 166, size, pageColor, { align: 'right' });
            if (content.subtitle) {
                const width = labelX - canvas.textWidth(lastScanLabel, size) - statusX - 32;
                canvas.text(fit(canvas, t(content.subtitle), width, size), statusX, 166, size, FAULT_TONES[statusTone].text);
            }
        } else if (content.subtitle) canvas.text(t(content.subtitle), GRID.x, 162, SIZE.caption, WHITE);
        if (content.readout) {
            const { label, metric, value } = content.readout;
            const color = METRIC_COLORS[metric];
            const parts = measurementParts(value);
            const right = GRID.x + GRID.w;
            canvas.text(t(label), right - measurementWidth(canvas, parts, SIZE.label) - 18, 162, SIZE.label, color, { align: 'right' });
            drawMeasurement(canvas, parts, right, 162, SIZE.label, color, true);
        }
        (content.controls || []).forEach((control, index, all) => {
            const x = SCREEN.w - GRID.x - (all.length - index) * 216 + 16;
            const box = { x, y: 140, w: 200, h: 39 };
            button(canvas, box, t(control.label), control.selected, control.disabled);
            if (!control.disabled) this.targets.push(Object.assign({ id: control.id }, box));
        });
        if (content.faults) {
            drawFaults(canvas, content.faults, pageColor, this.targets, t);
        } else if (content.overlays) {
            drawOverlays(canvas, content.overlays, this.targets, t);
        } else if (content.settings) {
            drawSettings(canvas, content.settings, pageColor, this.targets, view.language, view.editing);
        } else if (content.cards) {
            content.cards.forEach((card, index) => drawCard(canvas, cell(index, content.cards.length, GRID), card, pageColor, t));
        }
        drawControllerFocus(canvas, this.targets, view.controlFocus, view.editing);
        this.last = key;
        return true;
    }
}

module.exports = { ContentGrid, drawTabs, drawEngineStrip, drawControllerFocus, SCREEN, APP };
