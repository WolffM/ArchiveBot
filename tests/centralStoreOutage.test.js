/**
 * Issue #42: the store's blob backend is unreachable while its metadata still
 * answers (dataplatform#204: leases, listings and the change feed are served
 * from records.db, every blob GET hangs). A proxy in front of dataplatform's
 * REAL listener reproduces that: it accepts a blob GET and never answers it.
 *
 * Before #42 the first such read at startup was fatal: the process exited 1
 * and PM2 restarted it into the same read, every two minutes. Now:
 * - a state read the takeover needs is retried under the lease (503
 *   `reconciling` with the reason), never an exit;
 * - the archive catch-up is not needed to serve: the bot logs in without it and
 *   catches up in the background once the blobs answer.
 */
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { DataStore } = require('../lib/dataStore');
const { startDataListener, KEY } = require('./support/dataListener');

class MockClient extends EventEmitter {
    constructor() {
        super();
        MockClient.last = this;
        this.login = jest.fn(async () => 'token');
        this.destroy = jest.fn();
        this.ready = false;
        this.guilds = { cache: new Map() };
        this.application = { commands: { set: jest.fn(async () => {}) } };
        this.rest = {};
    }
    isReady() {
        return this.ready;
    }
}
jest.mock('discord.js', () => ({ ...jest.requireActual('discord.js'), Client: MockClient }));

const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
    });
});
const health = (port) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    }).on('error', reject);
});
const until = async (cond, ms) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
        if (Date.now() > end) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 50));
    }
};

/**
 * Forwards to `target`, except a blob GET (`GET /data/<ns>/<key>`, no query)
 * whose key `hang` matches: accepted, never answered.
 */
function outageProxy(target) {
    const upstream = new URL(target);
    const held = new Set();
    const proxy = {
        hang: () => false,
        blobReads: 0,
    };
    const server = http.createServer((req, res) => {
        const blob = /^\/data\/[^/?]+\/([^?]+)$/.exec(req.url);
        if (req.method === 'GET' && blob) {
            proxy.blobReads++;
            if (proxy.hang(decodeURIComponent(blob[1]))) {
                held.add(res);
                res.on('close', () => held.delete(res));
                return;
            }
        }
        const out = http.request({
            host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: req.headers,
        }, (up) => {
            res.writeHead(up.statusCode, up.headers);
            up.pipe(res);
        });
        out.on('error', () => res.destroy());
        req.pipe(out);
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            proxy.url = `http://127.0.0.1:${server.address().port}`;
            proxy.close = () => {
                for (const res of held) res.destroy();
                server.close();
            };
            resolve(proxy);
        });
    });
}

const G = '1200000000000000142';
const CH = '1100000000000000142';
const AUTHOR = '1500000000000000042';
const MS = 1700000000000;

let listener;
let proxy;
let other;
const saved = {};
beforeAll(async () => {
    listener = await startDataListener();
    proxy = await outageProxy(listener.url);
    other = new DataStore({ url: listener.url, key: KEY, ns: 'archivebot' });
}, 20000);
afterAll(() => {
    other.close();
    proxy.close();
    listener.stop();
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGUSR2']) process.removeAllListeners(sig);
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

test('a store whose blobs do not answer keeps the bot waiting under its lease, then serving without the archive catch-up', async () => {
    const root = process.env.ARCHIVEBOT_OUTPUT_DIR;
    // The store's state differs from this node's: the takeover must read it.
    await other.put('state/7/scheduled.json', '{"items":["store"]}', { createOnly: true });
    fs.mkdirSync(path.join(root, '7'), { recursive: true });
    fs.writeFileSync(path.join(root, '7', 'scheduled.json'), '{"items":["local"]}');
    // An archive batch this node has not seen.
    await other.put(`${G}/${CH}/names/general_${CH}`, `general_${CH}`, { createOnly: true });
    await other.put(`${G}/${CH}/batches/${MS}.json`, JSON.stringify([{ id: '1300000000000000042', createdTimestamp: MS, content: 'm' }]), { createOnly: true });
    await other.put(`${G}/${CH}/authors/${MS}.json`, JSON.stringify({ [AUTHOR]: { id: AUTHOR, username: 'u', msgIds: ['1300000000000000042'] } }), { createOnly: true });

    // The outage: every blob read hangs.
    proxy.hang = () => true;

    const port = await freePort();
    const env = {
        ARCHIVEBOT_STATE_STORE: 'central',
        HADOKU_DATA_URL: proxy.url,
        HADOKU_SERVICE_KEY: KEY,
        WEBHOOK_PORT: String(port),
        DISCORD_TOKEN: 'fake',
    };
    for (const [k, v] of Object.entries(env)) {
        saved[k] = process.env[k];
        process.env[k] = v;
    }
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {});

    jest.isolateModules(() => {
        // The production timeout is 120 s; the hang is the same at 1 s.
        const ds = require('../lib/dataStore');
        const fromEnv = ds.DataStore.fromEnv;
        ds.DataStore.fromEnv = (ns) => {
            const store = fromEnv.call(ds.DataStore, ns);
            store.timeoutMs = 1000;
            store.retryWindowMs = 0;
            return store;
        };
        const retry = require('../lib/retry');
        retry.BACKOFF.baseMs = 200;
        retry.BACKOFF.maxMs = 1000;
        require('../index');
    });
    const client = MockClient.last;

    // Waiting on the state read: it holds the lease, says why, and neither exits nor logs in.
    await until(async () => (await health(port).catch(() => null))?.body?.detail?.central?.reason, 8000);
    await new Promise((r) => setTimeout(r, 3000));
    expect(exit).not.toHaveBeenCalled();
    expect(client.login).not.toHaveBeenCalled();
    const waiting = await health(port);
    expect(waiting.status).toBe(503);
    expect(waiting.body.detail.central.state).toBe('reconciling');
    expect(waiting.body.detail.central.holder).toBe(waiting.body.detail.central.self);
    expect(waiting.body.detail.central.reason).toMatch(/timed out/);
    expect((await other.leaseInfo('state/')).held).toBe(true);

    // State blobs answer again, archive blobs still hang: the bot logs in and serves.
    proxy.hang = (key) => !key.startsWith('state/');
    await until(() => client.login.mock.calls.length > 0, 8000);
    expect(fs.readFileSync(path.join(root, '7', 'scheduled.json'), 'utf8')).toBe('{"items":["store"]}');
    client.ready = true;
    client.emit('clientReady');
    await until(async () => (await health(port)).status === 200, 3000);
    const serving = await health(port);
    expect(serving.body.central).toMatchObject({ state: 'active', archive_catchup: { state: 'pending' } });
    await until(async () => /timed out/.test((await health(port)).body.central.archive_catchup?.error || ''), 5000);
    expect(fs.existsSync(path.join(root, G, `general_${CH}`, `archive_${MS}.json`))).toBe(false);

    // The outage ends: the catch-up fetches and ingests the batch, and says so.
    proxy.hang = () => false;
    await until(async () => (await health(port)).body.central.archive_catchup === undefined, 8000);
    expect(fs.existsSync(path.join(root, G, `general_${CH}`, `archive_${MS}.json`))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, '.central', 'cursor.json'), 'utf8')).cursor).toBeGreaterThan(0);
    expect(exit).not.toHaveBeenCalled();

    // Stop it the way PM2 does.
    process.emit('SIGTERM');
    await until(() => exit.mock.calls.length > 0, 5000);
    expect(exit).toHaveBeenCalledWith(0);
}, 60000);
