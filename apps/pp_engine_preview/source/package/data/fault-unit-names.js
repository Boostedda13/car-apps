'use strict';

// Address-only labels for reporting modules. An identified catalog variant takes priority.
// Additional families are from App Kit's G20 SVT/F-series address notes (MIT, kit/LICENSE).
// https://github.com/cauliflowermossgrape/idrive7-apps/blob/3ae40fb10404aff273bc52d1ecc1cc597ff6256a/kit/runtime/ecus.js
// 0x20, 0x23, 0x2A, 0x38 and 0x39 have conflicting roles across vehicles.
// Shared addresses such as 0x43/0x44 do not identify the side of a fault.
module.exports = {
    0x01: 'Airbag', 0x06: 'Camera', 0x07: 'High-voltage battery', 0x08: 'Radar',
    0x0D: 'Tailgate', 0x10: 'Gateway', 0x12: 'Engine', 0x13: 'Engine 2',
    0x14: 'Power electronics', 0x18: 'Transmission', 0x19: 'Transfer case', 0x1D: 'Fuel tank',
    0x21: 'Front radar', 0x28: 'Radar', 0x29: 'Stability control', 0x2C: 'Parking assistance',
    0x30: 'Steering', 0x37: 'Audio', 0x3A: 'Power electronics', 0x40: 'Body controller',
    0x43: 'Headlight control', 0x44: 'Headlight control', 0x45: 'Driver monitoring camera',
    0x53: 'Left front seat pneumatics', 0x56: 'Roof', 0x59: 'Right front seat pneumatics',
    0x5D: 'Driver assistance', 0x5E: 'Gear selector', 0x60: 'Instrument cluster',
    0x61: 'Telematics', 0x63: 'Head unit', 0x64: 'Parking assistance', 0x67: 'iDrive controller',
    0x6D: 'Seat control', 0x6E: 'Passenger seat', 0x76: 'Dampers', 0x78: 'Climate',
};
