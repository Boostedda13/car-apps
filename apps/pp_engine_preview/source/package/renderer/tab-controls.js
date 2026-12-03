'use strict';

const PRESS_DEDUPE_MS = 400;

function bindTabControls(rhmi, pages, canNavigate, focus, select) {
    const tabs = new Map();
    let lastPress;
    function pressed(key) {
        if (!canNavigate()) return;
        const now = Date.now();
        // A single hardware press can arrive as both a component action and a raw RHMI event.
        if (lastPress && key === lastPress.key && now - lastPress.at < PRESS_DEDUPE_MS) return;
        lastPress = { key, at: now };
        select(key);
    }
    function focused(key, value) {
        if (!canNavigate()) return;
        focus(key, value === true || value === 1 || value === 'true' || value === '1');
    }
    for (const [key] of pages) {
        const button = rhmi.getByName('TAB_' + key.toUpperCase());
        if (!button) continue;
        tabs.set(Number(button.getId()), key);
        button.on('focus', (event) => focused(key, event && event.value));
        button.on('action', () => pressed(key));
    }
    rhmi.on('userEvent', (event) => {
        const key = event && tabs.get(Number(event.sourceId));
        if (!key) return;
        if (event.eventType === 'ACTION') pressed(key);
        if (event.eventType === 'FOCUS') focused(key, event.parameterMap && event.parameterMap[0]);
    });
}

module.exports = { bindTabControls };
