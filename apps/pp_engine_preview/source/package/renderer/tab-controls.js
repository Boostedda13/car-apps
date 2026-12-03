'use strict';

const MAX_CONTROLS = 64;
const PRESS_DEDUPE_MS = 150;

function isFocused(value) {
    return value === true || value === 1 || value === 'true' || value === '1';
}

function bindControls(rhmi, pages, options) {
    const { canNavigate, focus, select, canConfirm, confirm } = options;
    const buttons = new Map();
    const proxies = [];
    let context;
    let mapped = '';
    let lastPress;

    function pressed(entry, raw) {
        const target = entry.target;
        if (!target || !(entry.confirm ? canConfirm() : canNavigate())) return;
        const now = Date.now();
        if (lastPress && entry === lastPress.entry && raw !== lastPress.raw && now - lastPress.at < PRESS_DEDUPE_MS) {
            lastPress = null;
            return;
        }
        lastPress = { entry, raw, at: now };
        if (entry.confirm) {
            confirm();
        } else {
            // If the controls changed under this slot, the first press identifies its new target.
            const armed = !entry.proxy || entry.focused;
            entry.focused = true;
            focus(target.id);
            if (armed) select(target);
        }
    }

    function focused(entry, value) {
        if (entry.confirm) return;
        entry.focused = isFocused(value) && !!entry.target && canNavigate();
        if (entry.focused) focus(entry.target.id);
    }

    function bind(name, target, proxy, confirmButton) {
        const component = rhmi.getByName(name);
        if (!component) return null;
        const entry = { component, target, proxy, confirm: confirmButton, visible: false, focused: false, writing: false };
        buttons.set(Number(component.getId()), entry);
        component.on('focus', (event) => focused(entry, event && event.value));
        component.on('action', () => pressed(entry, false));
        return entry;
    }

    for (const [key] of pages) bind('TAB_' + key.toUpperCase(), { id: 'page:' + key });
    for (let index = 0; index < MAX_CONTROLS; index++) {
        const proxy = bind('CONTROL_' + index, null, true);
        if (proxy) proxies.push(proxy);
    }
    bind('DIAL_SAVE', { id: 'dial:save' }, false, true);

    rhmi.on('userEvent', (event) => {
        const entry = event && buttons.get(Number(event.sourceId));
        if (!entry) return;
        if (event.eventType === 'ACTION') pressed(entry, true);
        if (event.eventType === 'FOCUS') focused(entry, event.parameterMap && event.parameterMap[0]);
    });

    function updateVisibility(entry) {
        const visible = !!entry.target;
        if (entry.writing || entry.visible === visible) return;
        entry.writing = true;
        Promise.resolve().then(() => entry.component.setProperty('Visible', visible ? 1 : 0, 'UInt')).then(() => {
            entry.visible = visible;
            entry.writing = false;
            // A newer frame may have reassigned the slot while the SDK call settled.
            updateVisibility(entry);
        }, (error) => {
            entry.writing = false;
            console.warn('PP DATA iDrive focus:', error.message);
        });
    }

    return {
        update(targets, nextContext, editAvailable) {
            const items = targets.filter(({ id, adjustment, knobOnly }) => !id.startsWith('page:') &&
                (editAvailable ? !adjustment : !knobOnly));
            items.sort((a, b) => (a.knobGroup || 0) - (b.knobGroup || 0) || a.y - b.y || a.x - b.x);
            const changed = context !== nextContext;
            const next = items.map(({ id }) => id).join('\n');
            if (!changed && next === mapped) {
                for (const entry of proxies) updateVisibility(entry);
                return;
            }
            context = nextContext;
            mapped = next;
            proxies.forEach((entry, index) => {
                const target = items[index];
                if (changed || !entry.target || !target || entry.target.id !== target.id) entry.focused = false;
                entry.target = target;
                updateVisibility(entry);
            });
        },
    };
}

module.exports = { bindControls, MAX_CONTROLS };
