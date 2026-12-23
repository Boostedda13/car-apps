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
    '11A002': 'High-pressure fuel supply fell below the expected pressure.',
    '118001': 'The fuel and air mixture is too lean.',
    '118002': 'The fuel and air mixture is too rich.',
    '118401': 'The mixture is substantially leaner than commanded.',
    '120208': 'Measured boost is higher than the control system expects.',
    '120308': 'Measured boost is below the requested pressure.',
    '120408': 'Boost control was disabled, preventing pressure from building.',
    '123518': 'The second electronic turbo wastegate was difficult to move.',
    '140001': 'Fuel injection stopped after multiple cylinders misfired.',
    '140010': 'Misfires registered on more than one cylinder.',
    '140101': 'Fuel injection stopped in cylinder 1 after a misfire.',
    '140110': 'Cylinder 1 misfire detected.',
    '140201': 'Fuel injection stopped in cylinder 2 after a misfire.',
    '140210': 'Cylinder 2 misfire detected.',
    '140301': 'Fuel injection stopped in cylinder 3 after a misfire.',
    '140310': 'Cylinder 3 misfire detected.',
    '140401': 'Fuel injection stopped in cylinder 4 after a misfire.',
    '140410': 'Cylinder 4 misfire detected.',
    '140510': 'Cylinder 5 misfire detected.',
    '140610': 'Cylinder 6 misfire detected.',
    '190302': 'The fuel vapor system detected a small leak above its 0.5 mm threshold.',
    '191C02': 'Fault at the second discharge point of the fuel-tank ventilation system.',
    '195014': 'The fuel tank vent valve differential pressure reading stayed fixed.',
    '1A2806': 'The engine cooling fan reported limited operation.',
    '1A4007': 'The reported cooling fan operating mode was implausible.',
    '1E0101': 'Idle speed was too high on a cold start.',
    '1F053C': 'Acceleration exceeded the limit monitored by the drive safety function.',
    '1F140A': 'The drive safety monitor detected unrequested acceleration from a stop.',
    CDB804: 'The engine controller did not receive the climate system request.',
    'CDBA3B': 'Fuel level and remaining range message missing on the vehicle network.',
};

module.exports = {
    0x01: {
        // https://static.nhtsa.gov/odi/tsbs/2020/MC-10171496-9999.pdf
        '930C1E': 'The airbag control unit registered an internal sensor fault.',
        '930949': 'The driver knee airbag circuit is shorted to ground.',
        '93094F': 'The passenger knee airbag circuit is shorted to ground.',
        '93094C': 'The driver knee airbag circuit resistance is too high.',
        '930952': 'The passenger knee airbag circuit resistance is too high.',
    },
    0x06: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11016446-0001.pdf
        '8031CA': 'The front ultrasonic parking sensors detected outside noise.',
        '8031CC': 'A short circuit was detected in the supply to the front ultrasonic sensors.',
        '8031CD': 'A short circuit was detected in the supply to the rear ultrasonic sensors.',
    },
    0x07: {
        '23F86A': 'The reported condition of the high-voltage battery is below the required level.',
    },
    0x12: Object.assign({}, engine, {
        '102A5A': 'The air mass meter reported an intake temperature that was too high.',
        '102A63': 'The intake air temperature sensor circuit is shorted to battery positive.',
    }),
    0x13: engine,
    0x14: {
        '805506': 'The charging readiness signal circuit is open.',
    },
    0x18: {
        '420041': 'The transmission pressure control valve C circuit is open or shorted to ground.',
        '231802': 'The transmission controller reported a communication fault on PT-CAN2.',
        // https://static.nhtsa.gov/odi/tsbs/2017/MC-10146756-9999.pdf
        '4209A1': 'The transmission entered its first high-temperature operating stage.',
        '4209A2': 'High transmission temperature triggered a reduction in torque.',
    },
    0x21: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11020947-0001.pdf
        '7E01AA': 'The front radar reported insufficient visibility.',
        D16DEC: 'The front radar did not receive a driver-assistance message from the stability or steering-angle system.',
        D16E01: 'The front radar did not receive a chassis acceleration message from the stability or dynamics system.',
    },
    0x23: {
        D1C604: 'The driver assistance sensors recorded an unexpected Ethernet connection.',
    },
    0x29: {
        '48069A': 'The ABS supply voltage was too low.',
        '480705': 'Internal ASG hardware fault reported in the brake control electronics.',
        '480706': 'Internal ASG hardware fault reported by the brake controller.',
        // https://static.nhtsa.gov/odi/tsbs/2023/MC-10239605-9999.pdf
        '480712': 'Electrical fault in the left front wheel speed sensor circuit.',
        '480715': 'Electrical fault in the right front wheel speed sensor circuit.',
        '480718': 'Electrical fault in the left rear wheel speed sensor circuit.',
        '48071B': 'Electrical fault in the right rear wheel speed sensor circuit.',
    },
    0x30: {
        '4823E8': 'The electric steering controller detected excessive standby current.',
    },
    0x3A: {
        '222F8D': 'The DC/DC converter temperature sensor gave an implausible reading.',
    },
    0x40: {
        '801CE5': 'The body controller reported that a second-generation LED headlight overheated.',
        '80402F': 'The body controller recorded a fully discharged battery.',
        '80411B': 'The body controller detected a fault in the left luggage-compartment antenna circuit.',
        // https://static.nhtsa.gov/odi/tsbs/2023/MC-10239611-9999.pdf (includes G80/G82/G83)
        '80419A': 'The left high-beam lighting circuit registered a short.',
        '8041A5': 'The lighting controller exceeded its allowed count of output short circuits.',
        '80422D': 'The body controller did not detect the secondary self-leveling suspension unit.',
        '8044FC': 'The body controller detected an unexpected number of interior lights on LIN bus 2.',
        // https://static.nhtsa.gov/odi/tsbs/2020/MC-10176370-9999.pdf
        D90C03: 'The body controller detected a short on LIN bus B.',
        D90C04: 'The body controller could not communicate on LIN bus B.',
        D90D0A: 'The left exterior mirror did not respond on the LIN bus.',
        D90D0D: 'The right exterior mirror did not respond on the LIN bus.',
    },
    0x53: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11020931-0001.pdf
        '025308': 'The left front seat pneumatic controller has no coding.',
        '02530B': 'The left front seat pneumatic controller coding does not match the vehicle.',
        '8067A7': 'The left front seat pneumatic controller has not learned its installed position.',
    },
    0x56: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11019567-0001.pdf
        '03029C': 'The roof sunshade could not initialize under the current motor operating conditions.',
        '0302A0': 'The roof sunshade has no learned travel limits.',
    },
    0x59: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11020931-0001.pdf
        '025908': 'The right front seat pneumatic controller has no coding.',
        '02590B': 'The right front seat pneumatic controller coding does not match the vehicle.',
        '806927': 'The right front seat pneumatic controller has not learned its installed position.',
    },
    0x5D: {
        '800A05': 'The driver assistance camera calibration is missing.',
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11024718-0001.pdf
        '800AC4': 'The driver assistance camera failed to complete calibration.',
        '800AC8': 'The driver assistance camera reported a persistent calibration fault.',
        '800ABE': 'The driver assistance camera reported an impaired field of view.',
    },
    0x61: {
        '03178A': 'The telematics unit reported limited mobile network service.',
        // https://static.nhtsa.gov/odi/tsbs/2020/MC-10171504-9999.pdf
        B7F33C: 'The telematics unit detected an internal fault.',
    },
    0x63: {
        B7F81A: 'The Bluetooth and Wi-Fi antenna 1 circuit at the head unit is open.',
        B7F856: 'The head unit recorded a DVD drive hardware fault.',
        B7F8E5: 'Head unit debug mode is active.',
        B7F8F9: 'The head unit recorded a watchdog reset.',
        // https://static.nhtsa.gov/odi/tsbs/2024/MC-11008123-0001.pdf
        B7F912: 'The head unit lost communication with the satellite radio receiver.',
        B7F924: 'The head unit reported that the SiriusXM 360L service is unavailable.',
    },
    0x6E: {
        // https://static.nhtsa.gov/odi/tsbs/2025/MC-11020931-0001.pdf
        '802C1E': 'The passenger seat controller inhibited adjustment during engine start.',
    },
    0x78: {
        '8012C0': 'The electric air conditioning compressor detected an internal fault.',
    },
};
