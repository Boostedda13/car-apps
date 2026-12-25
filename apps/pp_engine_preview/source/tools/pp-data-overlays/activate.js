'use strict';

// cluster-render reads drop-ins at boot. Its status reports the loaded
// paths, not file hashes. Give changed registrations a new filename.
const loaded = ['ppdata.conf', 'ppfuel.conf'].map(file =>
    'drop-in loaded /var/opt/pp-data-overlays/current/cluster-render.d/' + file);

function activation(readStatus) {
    try {
        const lines = readStatus().split(/\r?\n/);
        if (loaded.every(entry => lines.includes(entry))) return {};
    } catch (error) {
        // The renderer may not have started yet, including on a fresh install.
    }
    return { reboot: 'Restart the head unit to load the PP DATA and PP FUEL cluster widgets.' };
}

if (require.main === module) {
    const result = activation(() => require('fs').readFileSync('/run/cluster-render/status.txt', 'utf8'));
    console.log(JSON.stringify(result));
}

module.exports = { activation };
