'use strict';

const FRONT_CCU = 'de.bmw.infotainment.controlelements.FrontCCU';
const MAX_DETENTS = 24;

class Dial {
    constructor(connect, change) {
        this.connect = connect;
        this.change = change;
        this.ready = false;
        this.position = null;
        this.active = false;
    }

    async start() {
        const proxy = await this.connect(FRONT_CCU, '1', { timeoutMs: 5000 });
        const input = proxy.statusRotaryEncoderState;
        await input.subscribe((sample) => this.receive(sample));
        if (typeof input.getValue === 'function') {
            try {
                const sample = await input.getValue();
                if (this.position === null) this.receive(sample);
            } catch (error) {
                // The first event can supply the counter if the service has no initial value.
            }
        }
        this.ready = true;
    }

    receive(sample) {
        const position = sample && sample.frontRotaryEncoderOperation;
        if (!Number.isInteger(position) || position < 0 || position >= 0xffff) return;
        const last = this.position;
        this.position = position;
        if (!this.active || last === null) return;
        const detents = ((position - last + 0x8000) & 0xffff) - 0x8000;
        if (detents && Math.abs(detents) <= MAX_DETENTS) this.change(detents);
    }
}

module.exports = { Dial };
