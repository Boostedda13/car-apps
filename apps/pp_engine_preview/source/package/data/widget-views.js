'use strict';

// Every selectable cluster widget and the readings it shows. The names are the targets
// registered in tools/pp-data-overlays/cluster-render.d, so do not rename them.
// `core` holds the readings that prove the DME is answering.
const VIEWS = {
    ppdata: { fields: ['preBoost', 'retard', 'intake', 'heat', 'ethanol', 'map'], core: ['preBoost', 'retard'] },
    ppfuel: { fields: ['rail', 'railTarget', 'lambda', 'lambdaTarget', 'lowPsi', 'ethanol'], core: ['rail', 'lambda', 'lowPsi'] },
    ppboost: { fields: ['preBoost', 'boostTarget', 'wastegate', 'retard', 'intake', 'heat'], core: ['preBoost', 'boostTarget', 'wastegate'] },
    ppheat: { fields: ['oil', 'coolant', 'gearbox', 'oilPressure', 'intake', 'heat'], core: ['oil', 'coolant', 'gearbox', 'oilPressure'] },
    ppknock: { fields: ['cylinders', 'preBoost', 'retard'], core: ['cylinders', 'preBoost', 'retard'] },
    pppull: { fields: ['preBoost', 'retard', 'rail', 'railTarget', 'lambda', 'intake'], core: ['preBoost', 'retard', 'rail', 'lambda'] },
};
const WIDGET_VIEWS = Object.keys(VIEWS);

/** A number, or one number per cylinder. */
function measured(value) {
    return Number.isFinite(value) || (Array.isArray(value) && value.length === 6 && value.every(Number.isFinite));
}

module.exports = { VIEWS, WIDGET_VIEWS, measured };
