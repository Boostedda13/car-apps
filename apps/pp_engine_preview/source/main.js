'use strict';

const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');

class EnginePreview extends OnlineApp {
    constructor() {
        super();
        this.initialization = null;
        this.entryUuid = null;
        this.stopping = false;
        this.on('initialized', () => {
            if (this.initialization) return;
            this.initialization = this.setup().catch((error) => console.error('Engine Preview setup:', error.message));
        });
        this.on('entryPointExecute', (uuid) => {
            if (!this.initialization) return;
            this.initialization.then(() => this.open(uuid))
                .catch((error) => console.error('Engine Preview open:', error.message));
        });
        this.on('shutdown', () => this.stop());
        this.on('error', (error) => console.error('Engine Preview:', error.message));
    }

    async setup() {
        const rhmi = this.rhmiApplication;
        if (!rhmi) return this.initialized();

        const screen = rhmi.getByName('ENGINE');
        if (!screen) throw new Error('ENGINE state unavailable');
        await screen.updateResources();

        const descriptor = this.appDescription.application.entryPoints[0];
        const entry = this.getEntryPoints().find((item) => item.getDescription().uuid === descriptor.uuid);
        if (entry) {
            await entry.init();
            await rhmi.mapEntryState(descriptor.uuid, screen);
            try {
                await entry.entryPoint.setText(descriptor.textId);
                await entry.entryPoint.setIcon(descriptor.icon);
            } catch (error) {
                console.warn('Engine Preview tile resources:', error.message);
            }
            await entry.setAvailability('ENABLED');
            this.entryUuid = descriptor.uuid;
        }

        const lastEntry = this.getLastExecutedEntryPointUuid && this.getLastExecutedEntryPointUuid();
        const visibility = this.getVisibilityData && this.getVisibilityData();
        if (lastEntry || (visibility && visibility.visible)) {
            try {
                await this.registerActive();
            } catch (error) {
                console.warn('Engine Preview active status:', error.message);
            }
        }
        await this.initialized();
        if (lastEntry) await this.open(lastEntry);
    }

    async open(uuid) {
        if (this.stopping || !this.entryUuid || uuid !== this.entryUuid) return;
        await this.rhmiApplication.openEntryState(uuid);
    }

    async stop() {
        if (this.stopping) return;
        this.stopping = true;
        try {
            if (this.initialization) await this.initialization;
            await this.destroyBundles();
        } catch (error) {
            console.error('Engine Preview shutdown:', error.message);
        }
        process.exit(0);
    }
}

const app = new EnginePreview();
app.start().catch((error) => console.error('Engine Preview start:', error.message));
