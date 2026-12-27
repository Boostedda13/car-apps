'use strict';

const { readDocument, write } = require('./storage');
const DisplaySettings = require('./display-settings');
const { validRpm, validShiftDestination, MAX_RPM } = require('./shift-encouragement');
const fs = require('fs');
const path = require('path');

function localDocument(file) {
    try { return { data: readDocument(file) }; }
    catch (error) { return { missing: error.code === 'ENOENT', invalid: error instanceof SyntaxError }; }
}

function object(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

// Only paths an app action can change may be replayed from the journal.
const FIELD = /^(?:language|units|mhdStrip|diagnosticsEnabled|backgroundDiagnostics|shiftPointEncouragement|shiftDestination|shiftStartRpm|shiftOptimalRpm|fuelScale|scales\.(?:rpm|boost|oil|coolant|intake|heat|power|torque)|thresholds\.(?:rpm|boost|oil|coolant|intake|heat)\.(?:warn|alarm)(?:Off)?|clusterWidgets\.(?:ppdata|ppfuel|ppboost|ppheat|ppknock|pppull))$/;
function validEdit(edit) {
    if (!object(edit) || !Array.isArray(edit.keys) || !edit.keys.every((key) => typeof key === 'string' &&
        key.indexOf('.') < 0) || !FIELD.test(edit.keys.join('.'))) return false;
    if (edit.keys[0] === 'diagnosticsEnabled' || edit.keys[0] === 'backgroundDiagnostics') return typeof edit.value === 'boolean';
    if (edit.keys[0] === 'clusterWidgets') return typeof edit.value === 'boolean';
    if (edit.keys[0] === 'shiftStartRpm') return validRpm(edit.value) && edit.value < MAX_RPM;
    if (edit.keys[0] === 'shiftOptimalRpm') return validRpm(edit.value) && edit.value > 1;
    if (edit.keys[0] === 'shiftDestination') return validShiftDestination(edit.value);
    return edit.value === undefined || ['boolean', 'string', 'number'].includes(typeof edit.value);
}

// Paths come from successful local settings actions. Copy the document intact
// and apply only those leaves, including removal of a disabled alarm's Off flag.
function applyEdits(source, edits) {
    const result = JSON.parse(JSON.stringify(source));
    for (const { keys, value, ifMissing } of edits.values()) {
        let parent = result;
        for (const key of keys.slice(0, -1)) {
            if (!object(parent[key])) parent[key] = {};
            parent = parent[key];
        }
        const key = keys[keys.length - 1];
        if (ifMissing && Number.isFinite(parent[key])) continue;
        if (value === undefined) delete parent[key];
        else parent[key] = value;
    }
    const startEdit = edits.get('shiftStartRpm');
    const optimalEdit = edits.get('shiftOptimalRpm');
    const rpmGaugeEdit = !validRpm(source.shiftOptimalRpm) && Array.from(edits.keys()).some((key) =>
        key === 'scales.rpm' || key.startsWith('thresholds.rpm.'));
    if (startEdit || optimalEdit || rpmGaugeEdit) {
        // Capture the legacy endpoint before a gauge edit changes it. A pending edit
        // to one shift point preserves the other from the recovered document if possible.
        const before = new DisplaySettings(source);
        if (startEdit || optimalEdit || before.shiftOptimalRpm !== new DisplaySettings(result).shiftOptimalRpm) {
            const start = startEdit ? startEdit.value : before.shiftStartRpm;
            const optimal = optimalEdit ? optimalEdit.value : before.shiftOptimalRpm;
            result.shiftStartRpm = optimalEdit ? Math.min(start, optimal - 1) : start;
            result.shiftOptimalRpm = Math.max(optimal, result.shiftStartRpm + 1);
        }
    }
    return result;
}

class SettingsStore {
    constructor(file, options, adopt) {
        this.file = file;
        this.recover = options.recover === true;
        this.adopt = adopt;
        this.edits = new Map();
        this.pendingFile = path.join(path.dirname(file), 'pp-settings-pending.json');
        this.loadPending();
        const local = localDocument(file);
        this.document = local.data || null;
        this.resolved = !!local.data || (local.missing && !this.recover);
        this.needsRecovery = !!(local.missing && this.recover);
    }

    loadPending() {
        const local = localDocument(this.pendingFile);
        if (local.data) {
            const edits = local.data.edits;
            if (!Array.isArray(edits) || edits.length > 64 || !edits.every(validEdit)) return false;
            const newer = this.edits;
            this.edits = new Map(edits.map((edit) => [edit.keys.join('.'), edit]));
            for (const edit of newer.values()) this.edit(edit.keys, edit.value, edit.ifMissing);
            this.journalExists = true;
        } else if (local.invalid) {
            this.journalExists = true; // Nothing in it can be recovered. The next save removes it.
        } else if (!local.missing) return false;
        this.journalRead = true;
        return true;
    }

    initialSettings() {
        return this.edits.size ? applyEdits(this.document || {}, this.edits) : this.document || {};
    }

    get pending() { return this.edits.size > 0 || this.journalExists || !this.journalRead; }

    edit(keys, value, ifMissing = false) {
        const path = keys.join('.');
        // A later On/Off toggle reuses the last numeric edit to this limit.
        if (ifMissing && this.edits.has(path)) return;
        this.edits.set(path, { keys, value, ifMissing });
        this.journalDirty = true;
    }

    savePending() {
        if (!this.journalRead && !this.loadPending()) return false;
        if (!this.journalDirty) return true;
        if (!write(this.pendingFile, { edits: Array.from(this.edits.values()) }, true)) return false;
        this.journalExists = true;
        this.journalDirty = false;
        return true;
    }

    defer() {
        this.savePending();
        return false;
    }

    sync(defaults, recovered) {
        if (!this.journalRead && !this.loadPending()) return false;
        if (recovered !== undefined) this.recovered = recovered;
        const local = localDocument(this.file);
        if (!local.data && !local.missing) {
            this.needsRecovery = false;
            return this.defer();
        }
        if (!local.data && !this.resolved && this.recover) {
            this.needsRecovery = true;
            if (this.recovered === undefined) return this.defer();
        }
        const source = local.data || this.document || this.recovered;
        const restoring = !local.data && !!this.recovered && !this.resolved;
        // A confirmed fresh profile needs a trusted setting for the companion too.
        const changed = this.edits.size > 0 || restoring || (!source && this.recovered === null && local.missing);
        const adopt = !!source && (!this.resolved || (local.data &&
            JSON.stringify(local.data) !== JSON.stringify(this.document)));
        const result = changed ? applyEdits(source || defaults(), this.edits) : source;
        // If cleanup failed on an earlier commit, its journal must never be
        // able to replay an older value over a newer successful primary write.
        if (this.journalExists && !this.savePending()) return false;
        if (changed && !write(this.file, result, true)) return this.defer();
        this.document = result || null;
        this.resolved = true;
        this.needsRecovery = false;
        this.edits.clear();
        this.journalDirty = false;
        this.recovered = undefined;
        if (this.journalExists) {
            try { fs.unlinkSync(this.pendingFile); this.journalExists = false; }
            catch (error) { if (error.code === 'ENOENT') this.journalExists = false; }
        }
        if (adopt) this.adopt(result);
        return true;
    }
}

module.exports = SettingsStore;
