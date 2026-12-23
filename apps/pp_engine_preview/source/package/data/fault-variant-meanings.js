'use strict';

// These codes change meaning at the same address. Each key is an ECU address and its F150 SGBD index.
// Identity reference: https://github.com/IterioDev/car-apps/tree/7a460bda7968c686611cdcaaaa0db287e31d888d/apps/iteriodev_dtcscan
// https://static.nhtsa.gov/odi/tsbs/2016/MC-10151193-9999.pdf
const ionizer = {
    '801230': 'Cabin ionizer - internal fault',
    '801231': 'Cabin ionizer emitter - disconnected',
};
// https://static.nhtsa.gov/odi/tsbs/2025/MC-11015556-0001.pdf
const climateLin = Object.assign({}, ionizer, {
    E71458: 'EKMV20 compressor - AC-LIN status missing',
    E71459: 'EDH electric heater - AC-LIN status missing',
});

// D83BX7C0 is a diesel ECU. Its diagnostic data marks 000100 as an entry without an assigned fault.
// The eight address/index routes and the entry are in json/variants/d83bx7c0.json of v1.2.0.
// https://github.com/gediz/bmw-unified-db/releases/tag/v1.2.0
const dieselDiagnosticEntry = { '000100': 'Diagnostic entry - no fault assigned' };

module.exports = {
    '12:0F1FE8': dieselDiagnosticEntry,
    '12:0F1FF0': dieselDiagnosticEntry,
    '12:0F1FF4': dieselDiagnosticEntry,
    '12:0F1FF8': dieselDiagnosticEntry,
    '12:0F2670': dieselDiagnosticEntry,
    '12:0F2674': dieselDiagnosticEntry,
    '12:0F2678': dieselDiagnosticEntry,
    '12:0F267C': dieselDiagnosticEntry,
    // https://static.nhtsa.gov/odi/tsbs/2015/MC-10151404-9999.pdf
    '19:0F1480': {
        '440101': 'Transfer case - calculated service life reached',
        '440105': 'Transfer case - calibration fault',
        '440115': 'Transfer case - calibration angle out of range',
        '44011B': 'Transfer case - torque request out of range',
    },
    // The later LMV_G70 stores a different fault under 440105 (IterioDev Fault Codes 1.2.2).
    '19:0F29E0': { '440105': 'Transfer case - internal monitor fault' },
    // https://static.nhtsa.gov/odi/tsbs/2025/MC-11024718-0001.pdf
    '5D:0F24F0': { '800A24': 'KAFAS 4 camera - temporary software fault' },
    // https://static.nhtsa.gov/odi/tsbs/2023/MC-10241369-9999.pdf
    '63:0F25B0': { B7F87A: 'MGU head unit - component protection active' },
    '78:0F21B0': ionizer,
    '78:0F2620': ionizer,
    '78:0F2628': ionizer,
    '78:0F2830': climateLin,
    '78:0F2838': climateLin,
};
