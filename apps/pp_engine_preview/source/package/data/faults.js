'use strict';

const path = require('path');
const { FAULTS } = require('./kit/readonly-diag');
const { TasuRefusal, hex, mergeDtcReport, statusInfo } = require('./kit/diag');
const { openCatalog } = require('./fault-catalog');
const faultCountSummary = require('./fault-counts');
const { read: readData, write: writeData } = require('./storage');

const UNITS = require('./fault-unit-names');
const CODES_PER_PAGE = 4;
const RESCAN_DELAY_MS = 1500;
function scanFailure(error, phase) {
    if (error.code === 'FAULT_OPERATION_BLOCKED') return 'Scan stopped · ' + error.message;
    if (error instanceof TasuRefusal) return error.busy ?
        'Diagnostic service busy · try again' : 'Diagnostic request refused · try again';
    if (phase === 'describe') return 'Description lookup failed · try again';
    return 'Diagnostic service unavailable · try again';
}

const IDLE = { text: '', tone: 'ready' };

function faultRemark(address, code, meaning) {
    if (address === 0x12 && (code === '180001' || code === '26F500') &&
        /\b(?:catalyst|catalytic converter)\b/i.test(meaning) &&
        /\befficiency\s*[-:,]?\s+(?:is\s+)?(?:too low|low|below (?:the )?(?:limit|threshold))\b/i.test(meaning) &&
        !/\b(?:not|normal)\b/i.test(meaning)) return 'Fix your shit.';
    if (address === 0x63 && code === 'E1C440' && meaning === 'Head unit - reset') return 'Have you tried turning me off and on?';
    if (address === 0x56 && code === '030220' && meaning === 'Sunroof - system not normalised') return 'The roof forgot where the sky is.';
    return '';
}

const LOOKUP = 'Looking up description...';
const OTHER_FAILURE_FLAGS = 0x01 | 0x02 | 0x20 | 0x80;
const GROUP_ORDER = { fault: 0, otherFailure: 1, incomplete: 2, other: 3 };

function moduleRow(address) {
    return { address, addressLabel: '0x' + hex(address), name: UNITS[address] || 'ECU', index: '',
        codes: [], count: 0, incompleteTests: 0, otherCodes: 0,
        status: 'Detecting...', tone: 'info', read: false, complete: false };
}

function recordCodes(unit, report) {
    unit.complete = report.positive && !report.incomplete;
    unit.read = unit.complete || report.dtcs.size > 0;
    if (report.positive) {
        unit.count = 0;
        unit.incompleteTests = 0;
        unit.otherCodes = 0;
        unit.codes = Array.from(report.dtcs.values(), ({ code, status, availability }) => {
            const supported = status & availability;
            const { label, sev, state } = status === null ?
                { label: 'STATUS UNKNOWN', sev: 'dim', state: 'status unavailable' } : statusInfo(supported);
            const filterLabel = supported & 0x08 ? 'CONFIRMED' : supported & 0x04 ? 'PENDING' : '';
            const group = filterLabel ? 'fault' : (supported & OTHER_FAILURE_FLAGS) ? 'otherFailure' :
                label === 'INCOMPLETE' ? 'incomplete' : 'other';
            if (group === 'fault') unit.count++;
            else if (group === 'incomplete') unit.incompleteTests++;
            else unit.otherCodes++;
            return { code, group, label, filterLabel, severity: sev, state, status,
                flag: status === null ? '--' : '0x' + hex(status), meaning: LOOKUP };
        });
        unit.codes.sort((a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group] ||
            Number(b.label === 'ACTIVE') - Number(a.label === 'ACTIVE') || a.code.localeCompare(b.code));
        unit.status = report.incomplete ? 'Incomplete reply' : unit.codes.length ? 'Codes received' : 'No codes reported';
        unit.tone = report.incomplete ? 'warning' : 'ready';
    } else {
        unit.status = report.nrc === 0x78 ? 'Response pending' :
            report.nrc != null ? 'Read refused (0x' + hex(report.nrc) + ')' : 'Incomplete reply';
        unit.tone = report.nrc === 0x78 ? 'info' : 'warning';
    }
}

function unitIndex(reply) {
    if (!reply || reply.length < 6 || reply[0] !== 0x62 || reply[1] !== 0xF1 || reply[2] !== 0x50) return '';
    return hex((reply[3] << 16) | (reply[4] << 8) | reply[5], 6);
}

function readHistory(file) {
    const { schema, at, count, modules, incompleteTests, otherCodes, codeCount } = readData(file);
    const validCount = (n) => Number.isSafeInteger(n) && n >= 0;
    if (!Number.isSafeInteger(at) || at <= 0 || !Number.isFinite(new Date(at).getTime()) ||
        !validCount(count) || !Number.isSafeInteger(modules) || modules <= 0) return null;
    // Earlier releases counted every DTC row, including tests that had never
    // failed. That summary contains no status bytes to recover a fault count.
    if (schema == null) return { at, modules, count: null, codeCount: count };
    if (schema !== 2 || !validCount(codeCount) || !validCount(incompleteTests) || !validCount(otherCodes) ||
        count + incompleteTests + otherCodes !== codeCount) return null;
    return { schema, at, modules, count, incompleteTests, otherCodes, codeCount };
}

class Faults {
    constructor(diagnostics, dataDirectory, blockReason, onChange = () => {}) {
        this.diagnostics = diagnostics;
        this.dataDirectory = dataDirectory;
        this.historyFile = path.join(dataDirectory, 'pp-last-fault-scan.json');
        this.lastScan = undefined;
        this.blockReason = blockReason;
        this.onChange = onChange;
        this.operation = null;
        this.confirmation = null;
        this.rescan = null;
        this.result = null;
        this.codeOffset = 0;
        this.codeContext = 0;
        this.showAllEntries = false;
        this.selected = null;
        this.status = IDLE;
    }

    requireReady(operation) {
        const reason = this.operation === operation ? this.blockReason(Date.now(), operation.parked) : { text: 'Fault operation stopped' };
        if (reason) {
            const error = new Error(reason.text);
            error.code = 'FAULT_OPERATION_BLOCKED';
            throw error;
        }
    }

    canStart(now, parked) {
        return !this.operation && !this.confirmation && !this.rescan &&
            now >= this.diagnostics.faultScanReadyAt && !this.blockReason(now, parked);
    }

    async start(clearStatus) {
        const parked = !!clearStatus;
        if (!this.canStart(Date.now(), parked)) return;
        const prefix = clearStatus ? clearStatus.text + ' · ' : '';
        const units = this.result ? this.result.units.map((unit) => moduleRow(unit.address)) : [];
        const byAddress = new Map(units.map((unit) => [unit.address, unit]));
        const result = { units, count: 0, codeCount: 0, incompleteTests: 0, otherCodes: 0, read: 0, incomplete: 0, finished: false };
        const scan = { kind: 'scan', parked, phase: 'identify' };
        this.operation = scan;
        this.result = result;
        this.resetCodeScroll();
        this.status = { text: prefix + 'Detecting control units...', tone: 'info' };
        this.onChange();

        const onBusy = () => {
            if (this.operation !== scan) return;
            this.status = { text: prefix + 'Diagnostic service busy · retrying', tone: 'warning' };
            this.onChange();
        };
        const row = (address) => {
            if (!byAddress.has(address)) {
                const unit = moduleRow(address);
                byAddress.set(address, unit);
                units.push(unit);
                if (this.selected === null) this.selected = address;
            }
            return byAddress.get(address);
        };
        const identify = (address, reply) => {
            if (this.operation !== scan || scan.phase !== 'identify' || !reply) return;
            const unit = row(address);
            const index = unitIndex(reply);
            const status = index ? 'Detected' : reply[0] === 0x7F && reply[2] === 0x78 ?
                'Identification pending' : 'Identity unavailable';
            if (unit.index === index && unit.status === status) return;
            unit.index = index;
            unit.status = status;
            this.onChange();
        };
        const reports = new Map();
        const receive = (address, reply) => {
            if (this.operation !== scan || scan.phase !== 'read') return;
            const report = reply && reply.dtcs instanceof Map ? reply : mergeDtcReport(reply, FAULTS, reports.get(address));
            reports.set(address, report);
            recordCodes(row(address), report);
            this.onChange();
        };
        try {
            try {
                const identities = await this.diagnostics.identifyFaultUnits(() => {
                    this.requireReady(scan);
                    this.status = { text: prefix + 'Detecting control units...', tone: 'info' };
                }, identify, onBusy);
                if (this.operation !== scan) return;
                if (identities) for (const [address, reply] of identities) identify(address, reply);
            } catch (error) {
                if (this.operation !== scan) return;
                if (error.code === 'FAULT_OPERATION_BLOCKED') throw error;
                console.warn('PP DATA fault unit identification:', error.message);
            }
            scan.phase = 'read';
            const replies = await this.diagnostics.scanFaults(() => {
                this.requireReady(scan);
                this.status = { text: prefix + 'Reading fault memory...', tone: 'info' };
                for (const unit of units) unit.status = 'Reading...';
                this.onChange();
            }, receive, onBusy);
            if (this.operation !== scan) return;
            if (!replies) throw new Error('No fault scan result');
            for (const [address, reply] of replies) {
                // Adapters can return a final map, stream replies, or do both.
                if (reports.get(address) !== reply) receive(address, reply);
            }
            scan.phase = 'describe';
            for (const unit of units) {
                if (!reports.has(unit.address) || unit.status === 'Response pending') {
                    unit.status = 'No fault response';
                    unit.tone = 'warning';
                }
                result.count += unit.count;
                result.incompleteTests += unit.incompleteTests;
                result.otherCodes += unit.otherCodes;
                result.codeCount += unit.codes.length;
                if (unit.read) result.read++;
                if (!unit.complete) result.incomplete++;
            }
            if (result.codeCount) this.status = { text: prefix + 'Checking descriptions...', tone: 'info' };
            this.onChange();
            await this.describe(result, scan);
            if (this.operation !== scan) return;
            result.finished = true;
            const { count, incompleteTests, otherCodes, codeCount, read, incomplete } = result;
            if (read) {
                this.lastScan = { schema: 2, at: Date.now(), count, incompleteTests, otherCodes, codeCount, modules: read };
                writeData(this.historyFile, this.lastScan);
            }
            const summary = (showAllEntries) => {
                if (!units.length) return prefix + 'No control units answered · check ignition';
                const parts = [faultCountSummary(result, showAllEntries), read + ' modules read'];
                if (incomplete) parts.push(incomplete === 1 ? '1 incomplete reply' : incomplete + ' incomplete replies');
                return prefix + parts.join(' · ');
            };
            this.status = {
                text: summary(false), allEntriesText: summary(true),
                tone: !read || incomplete || (clearStatus && clearStatus.tone === 'warning') ? 'warning' : 'ready',
            };
        } catch (error) {
            if (this.operation === scan) {
                this.stopLiveRows();
                this.status = {
                    text: prefix + scanFailure(error, scan.phase),
                    tone: 'error',
                };
                if (error.code !== 'FAULT_OPERATION_BLOCKED') console.warn('PP DATA fault scan:', error.message);
            }
        } finally {
            if (this.operation === scan) {
                this.operation = null;
                this.onChange();
            }
        }
    }

    stopLiveRows() {
        for (const unit of this.result.units) {
            if (unit.tone === 'info' || unit.status === 'Codes received') {
                unit.status = 'Scan stopped';
                unit.tone = 'warning';
            }
            for (const fault of unit.codes) if (fault.meaning === LOOKUP) fault.meaning = 'Description unavailable';
        }
    }

    requestClear(all) {
        if (!this.result || !this.result.finished || !this.canStart(Date.now(), true)) return;
        const targets = this.result.units.filter((unit) => unit.count && (all || unit.address === this.selected));
        if (!targets.length || (all && targets.length < 2)) return;
        const target = all ? `${targets.length} control unit${targets.length === 1 ? '' : 's'}`
            : `${targets[0].name} (${targets[0].addressLabel})`;
        this.confirmation = { target, targets };
    }

    async confirmClear() {
        const confirmation = this.confirmation;
        if (!confirmation) return;
        this.confirmation = null;
        if (!this.canStart(Date.now(), true)) return;
        const clear = { kind: 'clear', parked: true, count: confirmation.targets.length, accepted: 0, sent: 0 };
        this.operation = clear;
        this.result.finished = false;
        const beforeSend = () => { this.requireReady(clear); clear.sent++; };
        try {
            for (const unit of confirmation.targets) {
                this.requireReady(clear);
                unit.status = 'Clearing...';
                unit.tone = 'info';
                this.status = { text: `Clearing ${unit.name} (${unit.addressLabel})...`, tone: 'info' };
                this.onChange();
                try {
                    const reply = await this.diagnostics.clearFaults(unit.address, beforeSend);
                    if (this.operation !== clear) return;
                    if (reply && reply[0] === 0x54) {
                        clear.accepted++;
                        unit.status = 'Clear accepted';
                        unit.tone = 'ready';
                    } else {
                        unit.status = 'Clear unconfirmed';
                        unit.tone = 'warning';
                    }
                } catch (error) {
                    if (this.operation !== clear) return;
                    if (error.code === 'FAULT_OPERATION_BLOCKED') throw error;
                    unit.status = 'Clear unconfirmed';
                    unit.tone = 'warning';
                    console.warn('PP DATA fault clear', unit.addressLabel + ':', error.message);
                }
                this.onChange();
            }
            const status = { text: this.clearSummary(clear), tone: clear.accepted === clear.count ? 'ready' : 'warning' };
            if (clear.sent) this.rescan = { at: Date.now() + RESCAN_DELAY_MS, status };
            this.status = clear.sent ? { text: status.text + ' · preparing rescan', tone: 'info' } : status;
        } catch (error) {
            if (this.operation === clear) this.status = {
                text: this.clearSummary(clear) + ' · ' + error.message, tone: 'error',
            };
        } finally {
            if (this.operation === clear) {
                this.operation = null;
                this.onChange();
            }
        }
    }

    clearSummary({ accepted, count }) { return `Clear accepted by ${accepted} of ${count} units`; }

    cancel(reason) {
        const { operation, rescan, confirmation } = this;
        this.operation = this.rescan = this.confirmation = null;
        if (operation) {
            if (operation.kind === 'scan') this.stopLiveRows();
            else for (const unit of this.result.units) {
                if (unit.status === 'Clearing...') { unit.status = 'Clear unconfirmed'; unit.tone = 'warning'; }
            }
            const text = operation.kind === 'clear' ? this.clearSummary(operation) + ' · Clear stopped' : 'Scan stopped';
            this.status = { text: reason ? text + ' · ' + reason.text : text, tone: 'error' };
        } else if (rescan) this.status = { text: rescan.status.text + ' · Rescan cancelled', tone: 'warning' };
        if (operation || rescan || confirmation) this.onChange();
        return !!(operation || rescan || confirmation);
    }

    async describe(result, scan) {
        if (!result.units.some((unit) => unit.codes.length || unit.index)) return result;
        const catalog = await openCatalog(this.dataDirectory);
        try {
            for (const unit of result.units) {
                if (this.operation !== scan) return;
                const { address } = unit;
                const index = unit.index || '';
                const descriptions = catalog.forUnit(address, index);
                unit.name = descriptions.name || UNITS[address] || 'ECU';
                if (unit.codes.length) { unit.status = 'Checking descriptions...'; unit.tone = 'info'; }
                this.onChange();
                for (const fault of unit.codes) {
                    if (this.operation !== scan) return;
                    const meaning = await descriptions.describe(fault.code);
                    if (this.operation !== scan) return;
                    fault.meaning = meaning;
                    if (meaning !== 'Description unavailable' && fault.severity !== 'dim') {
                        const remark = faultRemark(address, fault.code, meaning);
                        if (remark) fault.remark = remark;
                    }
                }
                if (unit.codes.length) {
                    unit.status = unit.complete ? 'Checked' : 'Incomplete reply';
                    unit.tone = unit.complete ? 'ready' : 'warning';
                    this.onChange();
                }
            }
        } finally { catalog.close(); }
        return result;
    }

    resetCodeScroll() {
        this.codeOffset = 0;
        this.codeContext++;
    }

    resetView() {
        this.showAllEntries = false;
        this.resetCodeScroll();
    }

    action(id) {
        if (id === 'scan') { this.start(); return; }
        if (id === 'clear-unit' || id === 'clear-all') { this.requestClear(id === 'clear-all'); return; }
        if (id === 'clear-confirm') { this.confirmClear(); return; }
        if (id === 'clear-cancel') { this.confirmation = null; return; }
        if (this.confirmation) return;
        if (id === 'toggle-entries') {
            this.showAllEntries = !this.showAllEntries;
            this.resetCodeScroll();
            this.onChange();
            return;
        }
        const units = this.result ? this.result.units : [];
        if (id.indexOf('fault-unit:') === 0) {
            const address = Number(id.slice(11));
            if (units.some((unit) => unit.address === address)) {
                this.selected = address;
                this.resetCodeScroll();
            }
            return;
        }
        const selected = units.find(({ address }) => address === this.selected);
        if (!selected) return;
        const size = this.showAllEntries ? selected.codes.length : selected.count;
        const lastPage = Math.max(0, (Math.ceil(size / CODES_PER_PAGE) - 1) * CODES_PER_PAGE);
        if (id === 'previous' || id === 'next') {
            const next = id === 'previous' ? Math.max(0, this.codeOffset - CODES_PER_PAGE) :
                this.codeOffset + CODES_PER_PAGE < size ? Math.min(lastPage, this.codeOffset + CODES_PER_PAGE) : this.codeOffset;
            if (next !== this.codeOffset) {
                this.codeOffset = next;
                this.codeContext++;  // An older touch move cannot override a page button or knob.
            }
            return;
        }
        if (id.indexOf('fault-scroll:') === 0) {
            const parts = id.split(':');
            if (parts.length !== 3 || parts[1] !== String(this.codeContext) || !parts[2].trim()) return;
            const requested = Number(parts[2]);
            if (!Number.isFinite(requested)) return;
            // Touch stops with the bottom row visible. Buttons may already
            // have reached a short final page; allow a smooth drag back from it.
            const end = Math.max(0, size - CODES_PER_PAGE, this.codeOffset);
            this.codeOffset = Math.max(0, Math.min(requested, end, lastPage));
        }
    }

    update(now) {
        const scanBlocked = this.blockReason(now, false);
        const clearBlocked = scanBlocked || this.blockReason(now, true);
        const needsParked = this.confirmation || this.rescan || (this.operation && this.operation.parked);
        const blocked = needsParked ? clearBlocked : scanBlocked;
        if (blocked && this.cancel(blocked)) this.diagnostics.reset();
        if (!clearBlocked && this.rescan && now >= this.rescan.at) {
            const { status } = this.rescan;
            this.rescan = null;
            this.start(status);
        }
        return this.view(now, scanBlocked, clearBlocked);
    }

    view(now, scanBlocked, clearBlocked) {
        if (this.lastScan === undefined) this.lastScan = readHistory(this.historyFile);
        const units = this.result ? this.result.units : [];
        const selected = units.find(({ address }) => address === this.selected);
        const codes = selected ? selected.codes : [];
        // Eligible records sort first, so both modes can slice the same list.
        // Keep the model's original records for live description updates.
        const size = !selected || this.showAllEntries ? codes.length : selected.count;
        this.codeOffset = Math.min(this.codeOffset, Math.max(0, (Math.ceil(size / CODES_PER_PAGE) - 1) * CODES_PER_PAGE));
        const codeStart = Math.floor(this.codeOffset);
        const codeEnd = Math.min(size, Math.ceil(this.codeOffset + CODES_PER_PAGE));
        const waiting = now < this.diagnostics.faultScanReadyAt;
        const clearing = this.operation && this.operation.kind === 'clear';
        const busy = !!this.operation || !!this.rescan || waiting;
        const canScan = !scanBlocked && !busy && !this.confirmation;
        const canClear = !clearBlocked && !busy && this.result && this.result.finished;
        const controls = this.confirmation ? [
            { id: 'clear-cancel', label: 'Cancel', tone: 'info' },
            { id: 'clear-confirm', label: 'Confirm Clear', tone: 'error' },
        ] : [
            { id: 'scan', label: this.operation ? (clearing ? 'Clearing...' : 'Scanning...') : 'Scan',
                tone: canScan ? 'ready' : 'warning', disabled: !canScan },
            { id: 'clear-unit', label: 'Clear Unit', tone: 'error', disabled: !canClear || !selected || !selected.count },
            { id: 'clear-all', label: 'Clear All', tone: 'error', disabled: !canClear || units.filter((unit) => unit.count).length < 2 },
        ];
        let status = this.status;
        if (scanBlocked) status = scanBlocked;
        else if (this.confirmation) status = { text: 'Clear awaiting confirmation', tone: 'warning' };
        else if (waiting && !this.operation && !this.rescan) status = { text: 'Previous diagnostic request still settling', tone: 'warning' };
        let message = '';
        if (selected && !size) message = !this.showAllEntries && selected.complete && this.result.finished ?
            'No pending or confirmed faults' : selected.status;
        else if (!selected && this.operation && this.operation.kind === 'scan') message = this.status.text;
        else if (!selected && this.result && this.result.finished) message = 'No control units answered · check ignition';
        return {
            subtitle: (this.showAllEntries && status.allEntriesText) || status.text,
            faults: {
                statusTone: status.tone,
                canScan,
                clearWarning: scanBlocked ? null : clearBlocked,
                lastScan: this.lastScan,
                controls,
                showAllEntries: this.showAllEntries,
                entryToggle: { id: 'toggle-entries', label: this.showAllEntries ? 'Pending / confirmed' : 'All entries' },
                codeCount: size,
                codeOffset: this.codeOffset,
                codeContext: this.codeContext,
                codePaginated: size > CODES_PER_PAGE,
                codePrevious: this.codeOffset > 0,
                codeNext: this.codeOffset + CODES_PER_PAGE < size,
                units: units.map((unit) => ({
                    address: unit.address, addressLabel: unit.addressLabel, name: unit.name,
                    count: unit.count, incompleteTests: unit.incompleteTests, otherCodes: unit.otherCodes,
                    codeCount: unit.codes.length, read: unit.read,
                    selected: unit.address === this.selected, status: unit.status, tone: unit.tone,
                })),
                heading: selected ? `${selected.name} · ${selected.addressLabel}` + (selected.index ? ` · ${selected.index}` : '') : '',
                codes: codes.slice(codeStart, codeEnd).map((row) => this.showAllEntries ? row :
                    Object.assign({}, row, { label: row.filterLabel })),
                message,
                confirmation: this.confirmation ? this.confirmation.target : '',
            },
        };
    }
}

module.exports = Faults;
