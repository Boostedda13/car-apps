'use strict';

// Independently worded, control-unit-specific summaries. The factory GUI and its text database are separate.
// BMW bulletin SIB 63 06 25 defines 8044FC: https://static.nhtsa.gov/odi/tsbs/2025/MC-11022360-0001.pdf
// 21:D16DEC and 21:D16E01 follow App Kit's authored notes (MIT, see kit/LICENSE), scoped to the front radar ECU.
// https://github.com/cauliflowermossgrape/idrive7-apps/commit/e21cca4709f6002dee15db2d1cde0e7d55ce7ece
// The assist sensor and telematics summaries follow App Kit's authored family notes (same license).
// https://github.com/cauliflowermossgrape/idrive7-apps/blob/7db4ceca1f1711fab1d2a764820fde08370ade0d/apps/dtc_scanner/main.js
// The twelve demo scan summaries are scoped to the reporting address in the reference scanner.
// https://github.com/cauliflowermossgrape/idrive7-apps/blob/3ae40fb10404aff273bc52d1ecc1cc597ff6256a/apps/dtc_scanner/demo.js
const engine = {
    '11A002': 'High-pressure fuel - pressure too low',
    '118001': 'Air/fuel mixture - too lean',
    '118002': 'Air/fuel mixture - too rich',
    '118401': 'Air/fuel mixture - much too lean',
    '120208': 'Turbo boost - pressure too high',
    '120308': 'Turbo boost - pressure too low',
    '120408': 'Turbo boost - pressure control disabled',
    '123518': 'Wastegate 2 - movement restricted',
    '140001': 'Multiple cylinders - injection cut after misfires',
    '140010': 'Multiple cylinders - misfires',
    '140101': 'Cylinder 1 - injection cut after misfire',
    '140110': 'Cylinder 1 - misfire',
    '140201': 'Cylinder 2 - injection cut after misfire',
    '140210': 'Cylinder 2 - misfire',
    '140301': 'Cylinder 3 - injection cut after misfire',
    '140310': 'Cylinder 3 - misfire',
    '140401': 'Cylinder 4 - injection cut after misfire',
    '140410': 'Cylinder 4 - misfire',
    '140510': 'Cylinder 5 - misfire',
    '140610': 'Cylinder 6 - misfire',
    '190302': 'Fuel vapor system - small leak',
    '191C02': 'Tank venting - discharge point 2 fault',
    '195014': 'Tank vent valve - pressure reading stuck',
    '1A2806': 'Cooling fan - limited operation',
    '1A4007': 'Cooling fan - invalid operating mode',
    '1E0101': 'Cold-start idle - speed too high',
    '1F053C': 'Drive safety - acceleration limit exceeded',
    '1F140A': 'Drive safety - unexpected acceleration from stop',
    CDB804: 'Climate request - message missing',
    'CDBA3B': 'Fuel level and range - message missing',
};

module.exports = {
    0x01: {
        // https://static.nhtsa.gov/odi/tsbs/2020/MC-10171496-9999.pdf
        '930C1E': 'Airbag controller - internal sensor fault',
        '930949': 'Driver knee airbag - short to ground',
        '93094F': 'Passenger knee airbag - short to ground',
        '93094C': 'Driver knee airbag - high resistance',
        '930952': 'Passenger knee airbag - high resistance',
    },
    0x06: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11016446-0001.pdf
        '8031CA': 'Front parking sensors - external interference',
        '8031CC': 'Front ultrasonic sensors - supply short',
        '8031CD': 'Rear ultrasonic sensors - supply short',
    },
    0x07: {
        '23F86A': 'High-voltage battery - condition below limit',
    },
    0x12: Object.assign({}, engine, {
        '102A5A': 'Intake air temperature - reading too high',
        '102A63': 'Intake air temperature sensor - short to battery',
    }),
    0x13: engine,
    0x14: {
        '805506': 'Charging readiness signal - open circuit',
    },
    0x18: {
        '420041': 'Transmission pressure valve C - open or grounded',
        '231802': 'Transmission PT-CAN2 - communication fault',
        // https://static.nhtsa.gov/odi/tsbs/2017/MC-10146756-9999.pdf
        '4209A1': 'Transmission temperature - first warning stage',
        '4209A2': 'Transmission temperature - torque reduced',
    },
    0x21: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11020947-0001.pdf
        '7E01AA': 'Front radar - limited visibility',
        D16DEC: 'Front radar - driver assistance message missing',
        D16E01: 'Front radar - chassis acceleration message missing',
    },
    0x23: {
        D1C604: 'Driver assistance sensors - unexpected Ethernet link',
    },
    0x29: {
        '48069A': 'ABS supply - voltage too low',
        '480705': 'ASG brake electronics - internal hardware fault',
        '480706': 'ASG brake electronics - internal hardware fault',
        // https://static.nhtsa.gov/odi/tsbs/2023/MC-10239605-9999.pdf
        '480712': 'Left front wheel speed sensor - circuit fault',
        '480715': 'Right front wheel speed sensor - circuit fault',
        '480718': 'Left rear wheel speed sensor - circuit fault',
        '48071B': 'Right rear wheel speed sensor - circuit fault',
    },
    0x30: {
        '4823E8': 'Electric steering - standby current too high',
    },
    0x3A: {
        '222F8D': 'DC/DC converter temperature - implausible reading',
    },
    0x40: {
        '801CE5': 'LED headlight - overheated',
        '80402F': 'Vehicle battery - fully discharged',
        '80411B': 'Left luggage antenna circuit - fault',
        // https://static.nhtsa.gov/odi/tsbs/2023/MC-10239611-9999.pdf (includes G80/G82/G83)
        '80419A': 'Left high-beam circuit - short',
        '8041A5': 'Lighting outputs - short-circuit count exceeded',
        '80422D': 'Secondary leveling controller - not detected',
        '8044FC': 'LIN bus 2 interior lights - unexpected count',
        // https://static.nhtsa.gov/odi/tsbs/2020/MC-10176370-9999.pdf
        D90C03: 'LIN bus B - short circuit',
        D90C04: 'LIN bus B - communication lost',
        D90D0A: 'Left exterior mirror - LIN response missing',
        D90D0D: 'Right exterior mirror - LIN response missing',
    },
    0x53: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11020931-0001.pdf
        '025308': 'Left front seat pneumatics - coding missing',
        '02530B': 'Left front seat pneumatics - coding mismatch',
        '8067A7': 'Left front seat pneumatics - installed position unlearned',
    },
    0x56: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11019567-0001.pdf
        '03029C': 'Roof sunshade - motor conditions block setup',
        '0302A0': 'Roof sunshade - travel limits unlearned',
    },
    0x59: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11020931-0001.pdf
        '025908': 'Right front seat pneumatics - coding missing',
        '02590B': 'Right front seat pneumatics - coding mismatch',
        '806927': 'Right front seat pneumatics - installed position unlearned',
    },
    0x5D: {
        '800A05': 'Driver assistance camera - calibration missing',
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11024718-0001.pdf
        '800AC4': 'Driver assistance camera - calibration incomplete',
        '800AC8': 'Driver assistance camera - persistent calibration fault',
        '800ABE': 'Driver assistance camera - impaired view',
    },
    0x61: {
        '03178A': 'Telematics - limited mobile service',
        // https://static.nhtsa.gov/odi/tsbs/2020/MC-10171504-9999.pdf
        B7F33C: 'Telematics - internal fault',
    },
    0x63: {
        B7F81A: 'Bluetooth/Wi-Fi antenna 1 - open circuit',
        B7F856: 'DVD drive - hardware fault',
        B7F8E5: 'Head unit - debug mode active',
        B7F8F9: 'Head unit - watchdog reset',
        // https://static.nhtsa.gov/odi/tsbs/2024/MC-11008123-0001.pdf
        B7F912: 'Satellite radio receiver - communication lost',
        B7F924: 'SiriusXM 360L - service unavailable',
    },
    0x6E: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11020931-0001.pdf
        '802C1E': 'Passenger seat - adjustment blocked at engine start',
    },
    0x78: {
        '8012C0': 'Electric A/C compressor - internal fault',
    },
};
