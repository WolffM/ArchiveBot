/**
 * lib/installId.js — `X-Hadoku-Install` beside every keyed edge request.
 *
 * XDG_CONFIG_HOME points at a temp dir so this machine's real id never takes
 * part, and the per-process cache is reset between cases. The last case sends
 * a real ledger POST (real axios, real socket) to a local server.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ID = '0123456789abcdef0123456789abcdef';

let config;
let installId;
const saved = {};

function writeId(text) {
    fs.mkdirSync(path.join(config, 'hadoku'), { recursive: true });
    fs.writeFileSync(path.join(config, 'hadoku', 'install-id'), text);
}

beforeAll(() => {
    for (const k of ['XDG_CONFIG_HOME', 'MONITORING_SERVICE_KEY', 'MONITORING_TELEMETRY_URL']) saved[k] = process.env[k];
});

afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

beforeEach(() => {
    config = fs.mkdtempSync(path.join(os.tmpdir(), 'archivebot-xdg-'));
    process.env.XDG_CONFIG_HOME = config;
    jest.resetModules();
    installId = require('../lib/installId');
    installId.resetInstallHeaders();
});

afterEach(() => {
    fs.rmSync(config, { recursive: true, force: true });
});

describe('installHeaders', () => {
    it('sends the id dev-vault wrote, trimmed', () => {
        writeId(`${ID}\n`);
        expect(installId.installHeaders()).toEqual({ 'X-Hadoku-Install': ID });
    });

    it('sends nothing when there is no file', () => {
        expect(installId.installHeaders()).toEqual({});
    });

    it('sends nothing for a malformed id', () => {
        writeId(ID.toUpperCase());
        expect(installId.installHeaders()).toEqual({});
    });

    it('reads the file once per process', () => {
        writeId(ID);
        expect(installId.installHeaders()).toEqual({ 'X-Hadoku-Install': ID });
        writeId('f'.repeat(32));
        expect(installId.installHeaders()).toEqual({ 'X-Hadoku-Install': ID });
    });
});

describe('ledger POST', () => {
    it('carries the install id beside the service key', async () => {
        writeId(ID);
        let server;
        const received = new Promise((resolve) => {
            server = http.createServer((req, res) => {
                req.resume();
                req.on('end', () => {
                    res.end('{}');
                    resolve(req.headers);
                });
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            process.env.MONITORING_SERVICE_KEY = 'test-service-key';
            process.env.MONITORING_TELEMETRY_URL = `http://127.0.0.1:${server.address().port}/telemetry`;
            const { mirrorToLedger } = require('../lib/ledger');
            mirrorToLedger('archivebot.message', 'message posted');
            const headers = await received;
            expect(headers['x-user-key']).toBe('test-service-key');
            expect(headers['x-hadoku-install']).toBe(ID);
        } finally {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
    });
});
