/**
 * Central mode's archive catch-up: the change-feed half of the takeover
 * reconcile (lib/reconcile.js `reconcileArchive`), run once the bot serves
 * rather than before it logs in.
 *
 * It used to run before login, so one archive record the store could not serve
 * kept the bot off Discord: on 2026-12-08 the store's blob backend was
 * unreachable (dataplatform#204), the first record read timed out after 120 s,
 * the process exited 1, and PM2 restarted it into the same read every two
 * minutes (issue #42). Nothing the bot serves needs those records first:
 * reminders, webhooks and commands read state, and archive records are
 * immutable and a union with what this node holds, so the records fetched
 * late are only late in archive.db.
 *
 * Each attempt runs through the archive queue (lib/archiveSweep.js `enqueue`),
 * so it never writes archive.db beside an archive run, and a failed one is
 * retried with backoff (lib/retry.js) until it succeeds. The cursor only moves
 * on success, so nothing is skipped. `onStatus` hears `{state: "pending",
 * error?, attempts?}` while it runs and null once it is done (`/health`'s
 * `central.archive_catchup`).
 */
const { reconcileArchive } = require('./reconcile');
const { retryUntil, RetryStopped } = require('./retry');
const { createLogger } = require('../utils/logger');

const log = createLogger('archiveCatchUp');

let stopped = false;

/**
 * Start the catch-up. Resolves when it is done or stopped; never rejects.
 * @param {object} opts
 * @param {DataStore} opts.ds          read only; closed when this ends
 * @param {(guildId, files) => Promise} opts.ingest
 * @param {(fn) => Promise} opts.enqueue
 * @param {(status: object|null) => void} [opts.onStatus]
 * @param {string} [opts.root]         the output root (reconcileArchive's default)
 */
function startArchiveCatchUp({ ds, ingest, enqueue, onStatus = () => {}, root }) {
    stopped = false;
    onStatus({ state: 'pending' });
    let lastWhy = null;
    return retryUntil(() => enqueue(() => reconcileArchive(ds, { ...(root ? { root } : {}), ingest })), {
        stopped: () => stopped,
        onRetry: (err, attempt, delayMs) => {
            onStatus({ state: 'pending', error: err.message, attempts: attempt });
            const details = { attempt, retryInS: Math.round(delayMs / 1000) };
            if (err.message !== lastWhy) log.error('archive_catch_up', err, details);
            else log.warn('archiveCatchUpRetry', { ...details, error: err.message });
            lastWhy = err.message;
        },
    }).then((result) => {
        onStatus(null);
        log.success('archiveCatchUp', { ...result, ...(lastWhy ? { after: lastWhy } : {}) });
    }, (err) => {
        if (!(err instanceof RetryStopped) && !stopped) log.error('archive_catch_up', err);
    }).finally(() => ds.close());
}

/** Stop retrying. An attempt already running finishes; no other starts. */
function stopArchiveCatchUp() {
    stopped = true;
}

module.exports = { startArchiveCatchUp, stopArchiveCatchUp };
