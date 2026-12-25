'use strict';

const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const someipBuilders = require('oap-sdk/src/someip/someipBuilders');
const path = require('path');
const { id, rows } = require('./engine-config.js');
const { Telemetry, readings } = require('./telemetry.js');
const connect = (name, instance, options) => someipBuilders.buildAndInitTypedProxy(name, instance, options);
const SOURCE = typeof __dirname === 'string' ? path.join(__dirname, '..') :
    path.join('/var/opt/public/oap', 'oap_' + process.getuid(), 'source');
const FOCUS_GRACE_MS = 300;
const RENDERER_RESUME_MS = FOCUS_GRACE_MS + 100;
const DIAL_EDITOR = 'DIAL_EDITOR';
const DIAL_FOCUS_TIMEOUT_MS = 1800;
const FOREGROUND_STARTS = ['ENTRY_POINT', 'BOOKMARK', 'LUM', 'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];

class EnginePage extends OnlineApp {
    constructor() {
        super();
        this.initialization = null;
        this.entryUuid = null;
        this.requestedEntry = null;
        this.opening = null;
        this.dismissals = 0;
        this.sdkStarted = false;
        this.sdkAcknowledged = false;
        this.engineHost = null;
        this.launchReady = false;
        this.stopping = false;
        this.appVisible = true;
        this.screenVisible = false;
        this.focused = true;
        this.rootVisible = false;
        this.focusTimer = null;
        this.rendererResume = null;
        this.faultRepaint = null;
        this.fields = {};
        this.painting = false;
        this.dashboard = null;
        this.features = null;
        this.settingsRecovery = null;
        this.latest = null;
        this.telemetry = new Telemetry(connect, (raw, now) => this.paint(raw, now));
        this.on('initialized', () => {
            this.sdkStarted = true;
            this.beginSetup();
        });
        this.on('entryPointExecute', (uuid) => {
            if (!uuid || this.stopping) return;
            const descriptor = this.entryDescriptor();
            if (descriptor && descriptor.uuid !== uuid) return;
            if (this.launchReady) {
                this.open(uuid, true).catch((error) => console.error('PP DATA open:', error.message));
            } else {
                // The tile can execute before the SDK has finished registering our state.
                this.requestedEntry = uuid;
                if (this.sdkStarted) this.beginSetup();
            }
        });
        this.on('shutdown', () => this.stop());
        this.on('changeVisibility', (event) => {
            if (!event || event.visible == null) return;
            const visible = flag(event.visible);
            if (!visible) {
                this.dismissals++;
                this.requestedEntry = null;
            }
            if (visible === this.appVisible) return;
            this.appVisible = visible;
            this.updateTelemetry();
        });
        this.on('error', (error) => console.error('PP DATA:', error.message));
    }

    beginSetup() {
        if (this.initialization || this.stopping) return;
        this.initialization = this.setup().catch((error) => {
            console.error('PP DATA setup:', error.message);
        }).then(() => {
            this.initialization = null;
        });
    }

    entryDescriptor() {
        const application = this.appDescription && this.appDescription.application;
        return application && application.entryPoints && application.entryPoints[0];
    }

    async acknowledgeStart() {
        if (!this.sdkAcknowledged) {
            await this.initialized();
            this.sdkAcknowledged = true;
        }
    }

    async setup() {
        const rhmi = this.rhmiApplication;
        if (!rhmi) return this.acknowledgeStart();
        if (!this.engineHost) {
            const screen = rhmi.getByName('ENGINE');
            if (!screen) throw new Error('ENGINE state unavailable');
            await screen.updateResources();
            this.bindScreen(rhmi, screen);
            this.engineHost = screen;
        }

        await this.registerEntry();
        const visibility = this.getVisibilityData && this.getVisibilityData();
        const foreground = FOREGROUND_STARTS.indexOf((visibility && visibility.reason) || this.startReason) >= 0;
        const lastEntry = () => this.getLastExecutedEntryPointUuid && this.getLastExecutedEntryPointUuid();
        if (foreground || this.requestedEntry || lastEntry() || (visibility && flag(visibility.visible))) {
            Promise.resolve().then(() => this.registerActive()).catch((error) => {
                console.warn('PP DATA active status:', error.message);
            });
        }
        await this.acknowledgeStart();
        if (this.stopping) return;
        this.launchReady = true;
        if (this.dialHost && this.dial) {
            // The optional numeric editor can initialize after the Apps tile is ready.
            Promise.resolve().then(() => this.dialHost.updateResources())
                .then(() => { if (!this.stopping) return this.dial.start(); })
                .then(() => {
                    const dashboard = this.dashboard;
                    if (dashboard.rendered && dashboard.onTargets && this.isActive()) {
                        dashboard.onTargets(dashboard.rendered.targets, dashboard.frame);
                    }
                }).catch((error) => console.warn('PP DATA dial edit unavailable:', error.message));
        }

        // Some SDKs publish the cold-start UUID during initialized(). A foreground
        // start with no UUID still belongs to the single registered PP DATA tile.
        const descriptor = this.entryDescriptor();
        const requested = descriptor && this.requestedEntry === descriptor.uuid ? this.requestedEntry : null;
        this.requestedEntry = null;
        const uuid = requested || lastEntry() || (foreground && descriptor && descriptor.uuid);
        if (uuid && (requested || !this.dismissals)) await this.open(uuid, !!requested || foreground);
    }

    bindScreen(rhmi, screen) {
        this.dialHost = rhmi.getByName(DIAL_EDITOR);
        try {
            // The Store links this file into javascript/app.js. The renderer is loaded from the installed package.
            const { EngineDashboard } = require(path.join(SOURCE, 'renderer', 'dashboard.js'));
            const { bindControls } = require(path.join(SOURCE, 'renderer', 'tab-controls.js'));
            const { Dial } = require(path.join(SOURCE, 'renderer', 'dial.js'));
            const { Features } = require(path.join(SOURCE, 'data', 'features.js'));
            const SettingsRecoveryClient = require(path.join(SOURCE, 'data', 'settings-recovery-client.js'));
            const { PAGES } = require(path.join(SOURCE, 'data', 'catalog.js'));
            this.translator = require(path.join(SOURCE, 'data', 'language.js')).translator;
            this.features = new Features(connect, path.join(SOURCE, '..', 'data'),
                (now, parked) => this.faultBlockReason(now, parked),
                (coolingOn) => this.canAdjustMhd(coolingOn), { recover: true }, () => this.scheduleFaultRepaint());
            if (!this.features.settingsStore.resolved) {
                const repaint = () => {
                    if (this.latest && this.isActive() && !this.focusTimer) this.paint(...this.latest);
                };
                this.settingsRecovery = new SettingsRecoveryClient(() => {
                    if (this.features.settingsStore.resolved) return false;
                    if (this.features.dialEdit && !this.features.dialEdit.shift) return null;
                    if (this.features.refreshSettings()) { repaint(); return false; }
                    return this.features.settingsStore.needsRecovery ? true : null;
                }, (settings) => {
                    const restored = this.features.restoreSettings(settings);
                    if (restored) repaint();
                    return restored;
                });
            }
            const act = (action, held) => {
                if (!this.latest || !this.isActive() || this.focusTimer) return false;
                if (this.dialPhase) {
                    const edit = this.features.dialEdit;
                    if (edit && (action === edit.field + ':+' || action === edit.field + ':-')) {
                        return this.adjustWithDial(action.endsWith('+') ? 1 : -1);
                    }
                    this.closeDialEdit(false, true);
                    return false;
                }
                const page = this.features.page;
                const changed = this.features.action(action, held);
                if (held && !changed) return false;
                if ((action === 'settings:diagnostics' || action === 'overlay:widget-diagnostics') && this.widget) {
                    this.widget.update(false, this.widgetPermission());
                }
                if (this.features.page !== page) {
                    // Preserve the cluster selection and the single queue across tab changes.
                    this.telemetry.show(this.features.page);
                }
                else this.paint(...this.latest);
                return true;
            };
            const hasFocus = () => this.isActive() && !this.focusTimer;
            this.dashboard = new EngineDashboard(id, act, () => {
                this.pauseActions();
                this.scheduleRendererResume();
            }, () => this.features.flushSettings(), hasFocus);
            const canNavigate = () => {
                const client = this.dashboard.client;
                return hasFocus() && client && client.ready && client.visible;
            };
            this.dial = new Dial(connect, (steps) => { if (canNavigate()) this.adjustWithDial(steps); });
            const controls = bindControls(rhmi, PAGES, {
                canNavigate: () => canNavigate() && !this.dialPhase,
                focus: (id) => this.dashboard.focusControl(id),
                select: (target) => target.field ? this.openDialEdit(target.field) : act(target.id),
                canConfirm: () => canNavigate() && this.dialPhase === 'active' && this.dial.active,
                confirm: () => this.closeDialEdit(true, true),
            });
            this.dashboard.onTargets = (targets, view) => {
                const overlays = view.content && view.content.overlays;
                const faults = view.content && view.content.faults;
                const context = JSON.stringify([view.page, overlays && overlays.panel,
                    overlays && overlays.slot, overlays && overlays.page, !!(faults && faults.confirmation)]);
                controls.update(targets, context, !!(this.dialHost && this.dial.ready));
            };
        } catch (error) {
            console.warn('PP DATA dashboard unavailable:', error.message);
        }
        for (const key of Object.keys(rows)) {
            const component = rhmi.getByName('METRIC_' + key.toUpperCase());
            if (component) this.fields[key] = { component, shown: null };
        }
        screen.on('visible', (event) => {
            this.rootVisible = !!event && flag(event.visible);
            if (this.rootVisible || !this.dialPhase) this.setScreenVisible(this.rootVisible);
        });
        screen.on('focus', (event) => {
            const focused = !!event && flag(event.focus);
            if (this.dialPhase === 'opening' || (this.dialPhase && !focused)) return;
            if (this.dialPhase === 'active') this.closeDialEdit(false, false);
            if (this.dialPhase === 'closing') this.dialPhase = null;
            this.setScreenFocus(focused);
        });
        if (this.dialHost) {
            this.dialHost.on('visible', (event) => {
                if (!this.dialPhase || (event && flag(event.visible))) return;
                this.closeDialEdit(false, false);
                this.dialPhase = null;
                this.setScreenVisible(this.rootVisible);
            });
            this.dialHost.on('focus', (event) => {
                if (this.dialPhase !== 'opening' && this.dialPhase !== 'active') return;
                const focused = !!event && flag(event.focus);
                if (focused && this.appVisible) {
                    clearTimeout(this.dialOpeningTimer);
                    this.dialOpeningTimer = null;
                    this.dialPhase = 'active';
                }
                this.dial.active = focused && this.dialPhase === 'active';
                this.setScreenFocus(focused);
            });
        }
    }

    async registerEntry() {
        if (this.entryUuid) return;
        const descriptor = this.entryDescriptor();
        if (!descriptor || !descriptor.uuid) return;
        const entry = this.getEntryPoints().find((item) => item.getDescription().uuid === descriptor.uuid);
        if (!entry) return;
        await entry.init();
        await this.rhmiApplication.mapEntryState(descriptor.uuid, this.engineHost);
        // iDrive provisions the public tile name and icon from application.json.
        await entry.setAvailability('ENABLED');
        this.entryUuid = descriptor.uuid;
    }

    async open(uuid, foregroundLaunch) {
        const descriptor = this.entryDescriptor();
        if (this.stopping || !this.engineHost || !descriptor || uuid !== descriptor.uuid) return;
        const generation = this.dismissals;
        if (this.opening && this.opening.generation === generation) return this.opening.done;
        // Entry registration may arrive later than the RHMI screen on a cold start.
        const done = this.registerEntry().then(async () => {
            if (this.stopping || generation !== this.dismissals) return;
            if (this.entryUuid !== uuid) throw new Error('PP DATA tile is not registered by iDrive');
            try {
                await this.rhmiApplication.openEntryState(uuid);
            } catch (error) {
                // iDrive expires the entry UUID when its Loading app window closes.
                if (!foregroundLaunch || !/\bINVALID_UUID\b/.test(String(error && (error.message || error)))) throw error;
                if (!this.stopping && generation === this.dismissals) await this.rhmiApplication.openState(this.engineHost);
            }
        });
        const opening = { generation, done };
        this.opening = opening;
        try {
            await done;
        } finally {
            if (this.opening === opening) this.opening = null;
        }
    }

    setScreenVisible(visible) {
        if (visible === this.screenVisible) return;
        clearTimeout(this.focusTimer);
        this.focusTimer = null;
        this.screenVisible = visible;
        if (visible) {
            // A newly shown RHMI screen can be the first foreground event on re-entry.
            this.appVisible = true;
            this.focused = true;
        }
        this.updateTelemetry();
    }

    isActive() {
        return this.appVisible && this.screenVisible && this.focused && !this.stopping;
    }

    setScreenFocus(focused) {
        clearTimeout(this.focusTimer);
        this.focusTimer = null;
        if (focused) {
            this.focused = true;
            this.updateTelemetry();
        } else if (this.screenVisible) {
            this.pauseActions();
            this.focusTimer = setTimeout(() => {
                this.focusTimer = null;
                this.focused = false;
                this.updateTelemetry();
            }, FOCUS_GRACE_MS);
        }
    }

    openDialEdit(field) {
        if (!this.dialHost || !this.dial.ready || !this.latest || this.dialPhase) return;
        if (!this.features.startDialEdit(field)) return;
        const edit = this.features.dialEdit;
        this.dialPhase = 'opening';
        this.paint(...this.latest);
        this.dialOpeningTimer = setTimeout(() => {
            if (this.features.dialEdit === edit && this.dialPhase === 'opening') this.closeDialEdit(false, true);
        }, DIAL_FOCUS_TIMEOUT_MS);
        Promise.resolve().then(() => {
            if (this.features.dialEdit === edit && this.isActive()) return this.rhmiApplication.openState(DIAL_EDITOR);
        }).catch((error) => {
            if (this.features.dialEdit === edit && this.dialPhase === 'opening') this.closeDialEdit(false, false);
            console.warn('PP DATA dial editor:', error.message);
        });
    }

    adjustWithDial(steps) {
        if (this.dialPhase !== 'active' || !this.latest) return false;
        if (!this.features.dialEdit) { this.closeDialEdit(false, true); return false; }
        const { field } = this.features.dialEdit;
        this.dashboard.focusControl('edit:' + field);
        const changed = this.features.rotateDial(steps);
        if (changed) this.paint(...this.latest);
        return changed;
    }

    closeDialEdit(commit, closeState) {
        if (!this.dialPhase || this.dialPhase === 'closing') return;
        clearTimeout(this.dialOpeningTimer);
        this.dialOpeningTimer = null;
        this.dial.active = false;
        this.features.finishDialEdit(commit);
        this.dialPhase = closeState ? 'closing' : null;
        if (closeState) {
            Promise.resolve().then(() => {
                if (this.dialPhase === 'closing' && this.isActive()) return this.rhmiApplication.closeState(DIAL_EDITOR);
            }).then(() => {
                if (this.dialPhase === 'closing') this.dialPhase = null;
            }, (error) => {
                if (this.dialPhase === 'closing') this.dialPhase = null;
                console.warn('PP DATA dial editor:', error.message);
            });
        }
        if (this.latest && this.isActive()) this.paint(...this.latest);
    }

    faultBlockReason(now, parked) {
        if (!this.isActive() || this.focusTimer || !this.features || this.features.page !== 'faults' ||
            !this.dashboard || !this.dashboard.client || !this.dashboard.client.ready || !this.dashboard.client.visible) {
            return { text: 'Open the Fault Codes tab', tone: 'warning' };
        }
        return parked ? this.telemetry.faultBlockReason(now) : null;
    }

    canAdjustMhd(coolingOn) {
        const client = this.dashboard && this.dashboard.client;
        if (!this.isActive() || this.focusTimer || !client || !client.ready || !client.visible ||
            this.features.page !== 'engine' || !this.features.display.mhdStrip) return false;
        if (!coolingOn) return true;
        const now = Date.now();
        const live = this.telemetry.freshEngineRpm(now);
        const rpm = live === undefined ? this.features.diagnostics.obdValue(0x0c, now, 5000) : live;
        return rpm > 500;
    }

    pauseActions() {
        if (this.settingsRecovery) this.settingsRecovery.pause();
        if (this.dashboard) this.dashboard.pauseInput();
        if (this.features) {
            this.features.overlays.suspend();
            this.features.cancelMhdOperation();
            if (this.features.page === 'engine' && (this.features.display.shiftOnHeadUnit || this.features.simulate)) {
                this.telemetry.shiftPreviewState(false, Date.now());
                this.features.shiftEncouragement.reset();
            }
        }
        if (!this.features || this.features.page !== 'faults') return;
        this.features.cancelFaultOperation();
        this.telemetry.hide();
    }

    updateTelemetry() {
        clearTimeout(this.rendererResume);
        this.rendererResume = null;
        if (this.isActive()) {
            if (this.focusTimer) return;
            if (this.dialPhase === 'active' && !this.features.dialEdit) this.closeDialEdit(false, true);
            // Notify the reader before the first foreground telemetry cycle.
            if (!this.widget && !this.widgetUnavailable) {
                try { this.widget = require(path.join(SOURCE, 'renderer', 'cluster-widget.js')).createWidget(); }
                catch (error) { this.widgetUnavailable = true; console.warn('PP DATA widget:', error.message); }
            }
            if (this.widget && this.features) this.widget.update(false, this.widgetPermission());
            if (this.settingsRecovery) this.settingsRecovery.resume();
            if (this.dashboard) this.dashboard.show();
            if (this.features && this.dashboard && this.dashboard.client && this.dashboard.client.visible) this.features.overlays.resume();
            this.telemetry.show(this.features ? this.features.page : 'engine');
        } else {
            if (this.settingsRecovery) this.settingsRecovery.pause();
            const coveredEditor = this.dialPhase === 'active' && this.appVisible && this.screenVisible && !this.stopping;
            if (!coveredEditor) {
                this.closeDialEdit(false, false);
                this.dialPhase = null;
            }
            if (this.widget) this.widget.update(null);
            if (this.dashboard) this.dashboard.hide();
            if (this.features) this.features.pause(coveredEditor);
            this.latest = null;
            this.telemetry.hide();
        }
    }

    scheduleRendererResume() {
        clearTimeout(this.rendererResume);
        this.rendererResume = setTimeout(() => {
            this.rendererResume = null;
            // A tap outside the overlay need not navigate away from the app (for example, the title).
            if (this.isActive() && !this.focusTimer) this.updateTelemetry();
        }, RENDERER_RESUME_MS);
    }

    scheduleFaultRepaint() {
        if (this.faultRepaint || this.faultBlockReason(Date.now(), false)) return;
        this.faultRepaint = setTimeout(() => {
            this.faultRepaint = null;
            if (this.latest && !this.faultBlockReason(Date.now(), false)) this.paint(this.latest[0], Date.now());
        }, 50);
    }

    widgetPermission() {
        // A temporary recovery pause is not the owner's persistent Off command.
        if (!this.features.display.diagnosticsEnabled || this.features.display.backgroundDiagnostics === false) return false;
        return this.features.diagnostics.enabled ? true : null;
    }

    async paint(raw, now) {
        this.latest = [raw, now];
        if (this.focusTimer && this.features && this.features.overlays.open) return;
        const renderer = this.dashboard && this.dashboard.client;
        if (this.isActive() && this.features && this.features.overlays.open && renderer && renderer.visible) {
            this.features.overlays.resume();
        }
        const preference = this.features ? this.features.display.override : undefined;
        const values = readings(raw, this.features ? this.features.page : 'engine', preference);
        let view = { page: 'engine', pages: [], engine: values };
        if (this.features) {
            try {
                const shiftEnabled = this.features.page === 'engine' &&
                    (this.features.display.shiftOnHeadUnit || this.features.simulate);
                const shiftState = shiftEnabled ? this.telemetry.shiftPreviewState(
                    this.isActive() && !this.focusTimer && renderer && renderer.ready && renderer.visible, Date.now()) : null;
                this.features.clusterTarget = this.widget && this.widget.target && this.features.page !== 'faults' &&
                    !(this.features.page === 'engine' && this.features.simulate) &&
                    this.isActive() && !this.focusTimer ? this.widget.target() : null;
                if (this.telemetry.setWidgetActive) this.telemetry.setWidgetActive(
                    !!this.features.clusterTarget && this.features.diagnostics.enabled);
                view = this.features.update(values, raw, now, shiftState);
            } catch (error) {
                if (!this.featureError) console.warn('PP DATA pages:', error.message);
                this.featureError = true;
            }
        }
        if (this.isActive() && !this.focusTimer && this.features) {
            if (this.widget) this.widget.update(view.widget || false,
                this.widgetPermission());
        }
        if (this.dashboard && this.dashboard.update(view)) return;
        if (this.painting) return;
        const engine = view.engine || this.features.enginePage(readings(raw, 'engine', preference), raw, now);
        const translate = this.translator ? this.translator(view.language) : (text) => text;
        const simulationNote = this.features && this.features.simulate && view.page === 'engine' &&
            this.isActive() && !this.focusTimer ? translate('Simulation needs the graphics renderer') : '';
        this.painting = true;
        try {
            await Promise.all(Object.keys(this.fields).map(async (key) => {
                const field = this.fields[key];
                let text = translate(rows[key]) + '  ' + (engine[key] || '--').replace('°', 'deg ');
                if (key === 'rpm' && simulationNote) text += '  |  ' + simulationNote;
                if (field.shown === text) return;
                try {
                    await field.component.setValue(0, 'Text', text, 'Text');
                    field.shown = text;
                } catch (error) {
                    // The state can disappear while the SDK is updating a cell.
                }
            }));
        } finally {
            this.painting = false;
        }
    }

    async stop() {
        clearTimeout(this.faultRepaint);
        this.faultRepaint = null;
        if (this.stopping) return;
        this.stopping = true;
        if (this.settingsRecovery) this.settingsRecovery.close();
        clearTimeout(this.focusTimer);
        this.updateTelemetry();
        try {
            if (this.initialization) await this.initialization;
            await this.destroyBundles();
        } catch (error) {
            console.error('PP DATA shutdown:', error.message);
        }
        process.exit(0);
    }
}

const flag = (value) => value === true || value === 1 || value === 'true' || value === '1';
const app = new EnginePage();
app.start().catch((error) => console.error('PP DATA start:', error.message));
