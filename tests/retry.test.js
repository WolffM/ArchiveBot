const { retryUntil, RetryStopped, BACKOFF } = require('../lib/retry');

const saved = { ...BACKOFF };
beforeAll(() => {
    BACKOFF.baseMs = 10;
    BACKOFF.maxMs = 40;
});
afterAll(() => Object.assign(BACKOFF, saved));

test('a failure is waited out with doubling delays, capped, until the call succeeds', async () => {
    let calls = 0;
    const delays = [];
    const result = await retryUntil(async () => {
        calls++;
        if (calls < 5) throw new Error(`down ${calls}`);
        return 'up';
    }, { onRetry: (err, attempt, delayMs) => delays.push([err.message, attempt, delayMs]) });
    expect(result).toBe('up');
    expect(delays).toEqual([['down 1', 1, 10], ['down 2', 2, 20], ['down 3', 3, 40], ['down 4', 4, 40]]);
});

test('a fatal failure is rethrown at once', async () => {
    const onRetry = jest.fn();
    const refusal = new Error('refused');
    await expect(retryUntil(async () => { throw refusal; }, { fatal: (e) => e === refusal, onRetry })).rejects.toBe(refusal);
    expect(onRetry).not.toHaveBeenCalled();
});

test('a stop ends the wait: between attempts it rejects RetryStopped, during one it rethrows that failure', async () => {
    await expect(retryUntil(async () => 'never', { stopped: () => true })).rejects.toBeInstanceOf(RetryStopped);
    let stop = false;
    const down = new Error('down');
    await expect(retryUntil(async () => { throw down; }, { stopped: () => stop, onRetry: () => { stop = true; } }))
        .rejects.toBeInstanceOf(RetryStopped);
    stop = false;
    await expect(retryUntil(async () => { stop = true; throw down; }, { stopped: () => stop })).rejects.toBe(down);
});
