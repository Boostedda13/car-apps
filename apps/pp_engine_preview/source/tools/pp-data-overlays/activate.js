'use strict';

// cluster-render reads drop-ins at boot. Its status reports the loaded
// paths, not file hashes. Give changed registrations a new filename.
const loaded = 'drop-in loaded /var/opt/pp-data-overlays/current/cluster-render.d/ppdata.conf';

function activation(readStatus) {
    try {
        if (readStatus().split(/\r?\n/).includes(loaded)) return {};
    } catch (error) {
        // The renderer may not have started yet, including on a fresh install.
    }
    return { reboot: 'Restart the head unit to load the PP DATA cluster widget.' };
}

if (require.main === module) {
    const result = activation(() => require('fs').readFileSync('/run/cluster-render/status.txt', 'utf8'));
    console.log(JSON.stringify(result));
}

module.exports = { activation };
