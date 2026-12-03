'use strict';

/**
 * This machine's installation id as the `X-Hadoku-Install` header, sent beside
 * `X-User-Key` on every keyed request to the hadoku.me edge.
 *
 * The edge pages the auth channel when a key is used from a network it has not
 * seen for that identity, unless the request carries an installation id it
 * already knows, and hokon's VPN exit changes. dev-vault creates the id at
 * `~/.config/hadoku/install-id` (`$XDG_CONFIG_HOME` honoured); this only reads
 * it, once per process. No file, or one that is not 32 lowercase hex, sends
 * nothing. Same contract as hadoku_site's packages/logger/src/install-id.ts.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const INSTALL_ID = /^[0-9a-f]{32}$/;

let cached;

function installHeaders() {
    if (cached) return cached;
    cached = {};
    const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    const file = path.join(base, 'hadoku', 'install-id');
    let id;
    try {
        id = fs.readFileSync(file, 'utf8').trim();
    } catch (err) {
        // No file is the normal case off a dev-vault machine; one that exists
        // but cannot be read is worth saying once.
        if (err.code !== 'ENOENT') console.warn(`[install-id] cannot read ${file}: ${err.code}`);
        return cached;
    }
    if (INSTALL_ID.test(id)) cached = { 'X-Hadoku-Install': id };
    return cached;
}

/** Tests only: forget the id read so far. */
function resetInstallHeaders() {
    cached = undefined;
}

module.exports = { installHeaders, resetInstallHeaders };
