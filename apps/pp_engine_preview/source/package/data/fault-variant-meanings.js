'use strict';

// These codes change meaning at the same address. Each key is an ECU address and its F150 SGBD index.
// Identity reference: https://github.com/IterioDev/car-apps/tree/7a460bda7968c686611cdcaaaa0db287e31d888d/apps/iteriodev_dtcscan
// https://static.nhtsa.gov/odi/tsbs/2016/MC-10151193-9999.pdf
const ionizer = {
    '801230': 'The cabin air ionizer reported an internal fault.',
    '801231': 'The cabin air ionizer emitter is disconnected.',
};
// https://static.nhtsa.gov/odi/tsbs/2025/MC-11015556-0001.pdf
const climateLin = Object.assign({}, ionizer, {
    E71458: 'The climate controller did not receive the EKMV20 compressor status over AC-LIN.',
    E71459: 'The climate controller did not receive the EDH electric heater status over AC-LIN.',
});

module.exports = {
    // https://static.nhtsa.gov/odi/tsbs/2015/MC-10151404-9999.pdf
    '19:0F1480': {
        '440101': 'The transfer case reported that its calculated service life was reached.',
        '440105': 'The transfer case reported a calibration fault.',
        '440115': 'The transfer case calibration angle is outside the permitted range.',
        '44011B': 'The requested transfer case torque falls outside its torque curve.',
    },
    // The later LMV_G70 stores a different fault under 440105 (IterioDev Fault Codes 1.2.2).
    '19:0F29E0': { '440105': 'The transfer case controller detected a fault in its internal monitor.' },
    // https://static.nhtsa.gov/odi/tsbs/2025/MC-11024718-0001.pdf
    '5D:0F24F0': { '800A24': 'The KAFAS 4 camera reported a temporary software error.' },
    // https://static.nhtsa.gov/odi/tsbs/2023/MC-10241369-9999.pdf
    '63:0F25B0': { B7F87A: 'Component protection is active in the MGU head unit.' },
    '78:0F21B0': ionizer,
    '78:0F2620': ionizer,
    '78:0F2628': ionizer,
    '78:0F2830': climateLin,
    '78:0F2838': climateLin,
};
