/**
 * Retry a store read the bot cannot go on without, instead of exiting on its
 * first failure (issue #42: the store's blob backend was unreachable, each
 * start waited out one read's timeout and exited 1, and PM2 restarted it into
 * the same read every two minutes).
 *
 * `fn` runs until it resolves. A failure `fatal(err)` names is rethrown at once
 * (a refusal is a verdict, not an outage); every other failure is waited out,
 * doubling from `BACKOFF.baseMs` to `BACKOFF.maxMs`. `onRetry(err, attempt,
 * delayMs)` hears each one; `stopped()` true ends the wait with a rejection.
 */
const BACKOFF = { baseMs: 5000, maxMs: 5 * 60 * 1000 };

class RetryStopped extends Error {
    constructor() {
        super('stopped while retrying');
        this.name = 'RetryStopped';
    }
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });

async function retryUntil(fn, { fatal = () => false, onRetry = () => {}, stopped = () => false } = {}) {
    for (let attempt = 1; ; attempt++) {
        if (stopped()) throw new RetryStopped();
        try {
            return await fn();
        } catch (err) {
            if (fatal(err) || stopped()) throw err;
            const delayMs = Math.min(BACKOFF.baseMs * 2 ** (attempt - 1), BACKOFF.maxMs);
            onRetry(err, attempt, delayMs);
            await sleep(delayMs);
        }
    }
}

module.exports = { retryUntil, RetryStopped, BACKOFF };
