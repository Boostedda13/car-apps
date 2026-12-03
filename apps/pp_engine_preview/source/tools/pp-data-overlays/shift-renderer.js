'use strict';

const { METRIC_COLORS, COLOR } = require('../../package/renderer/theme');

// These are the public cluster-render guide and HUD canvases. Each effect occupies
// just its row of lights, leaving the rest of the display transparent.
const TARGETS = {
    guide: { x: 18, y: 64, w: 666, h: 68 },
    hud: { x: 7, y: 150, w: 339, h: 40 },
};

function shaderColor(hex) {
    const channels = Array.from(Buffer.from(hex.slice(1), 'hex'), byte => (byte / 255).toFixed(4));
    return 'vec3(' + channels.join(', ') + ')';
}

function fragment(target) {
    return `#version 100
precision mediump float;
uniform highp float u_time;
uniform float u_seg;
uniform float u_flash;
varying vec2 v_uv;
void main() {
    float inside = min(v_uv.x, 1.0 - v_uv.x) * 17.5 - (1.0 - v_uv.y) * 0.60;
    float index = floor(inside);
    if (index < 0.0 || index >= 8.0 || fract(inside) > 0.78) {
        gl_FragColor = vec4(0.0);
    } else if (u_flash > 0.5) {
        float lit = step(0.5, fract(u_time * 4.0));
        gl_FragColor = vec4(${shaderColor(METRIC_COLORS.oil)} * lit, lit);
    } else if (index < u_seg) {
        vec3 color = index < 3.0 ? ${shaderColor(METRIC_COLORS.lp)} :
            index < 6.0 ? ${shaderColor(METRIC_COLORS.heat)} : ${shaderColor(METRIC_COLORS.oil)};
        gl_FragColor = vec4(color, 1.0);
    } else {
        gl_FragColor = ${target === 'hud' ? 'vec4(0.0)' : 'vec4(' + shaderColor(COLOR.disabled) + ' * 0.22, 0.22)'};
    }
}`;
}

function openClient() {
    const { ClusterRender } = require('/var/opt/cluster-render/current/cluster_render_client.js');
    return new ClusterRender('pp-data-overlays');
}

function createLayers(client) {
    const layers = {};
    for (const target of Object.keys(TARGETS)) {
        const ref = client.effect(Object.assign({
            target, klass: 'overlay', fs: fragment(target), time: true, visible: 0,
        }, TARGETS[target]));
        layers[target] = { ref, visible: false, usable: true, count: null, flash: null };
    }
    return {
        guide: layers.guide.ref,
        hud: layers.hud.ref,
        canDraw(hud) { return layers.guide.usable || (hud && layers.hud.usable); },
        setUsable(ref, usable) {
            const layer = ref === layers.guide.ref ? layers.guide : layers.hud;
            if (layer.usable === usable) return;
            const hide = !usable && layer.visible;
            Object.assign(layer, { usable, count: null, flash: null, visible: null });
            if (hide) client.set(layer.ref, { visible: 0 });
        },
        update(count, flash, show, hud) {
            for (const target of Object.keys(layers)) {
                const layer = layers[target];
                if (!layer.usable) continue;
                if (layer.count !== count) client.uniform(layer.ref, 'u_seg', [count]);
                if (layer.flash !== flash) client.uniform(layer.ref, 'u_flash', [flash ? 1 : 0]);
                const visible = show && (target === 'guide' || hud);
                if (visible !== layer.visible) client.set(layer.ref, { visible: visible ? 1 : 0 });
                layer.visible = visible;
                layer.count = count;
                layer.flash = flash;
            }
        },
    };
}

module.exports = { openClient, createLayers };
