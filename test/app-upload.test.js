const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

jest.mock('../lib/apiClient.js', () => ({
    ...jest.requireActual('../lib/apiClient.js'),
    requestPresignedUrl: jest.fn(async () => ({ url: 'https://x.r2.cloudflarestorage.com/signed' })),
    putToPresignedUrl: jest.fn(async () => ({ status: 200 })),
}));

const api = require('../lib/apiClient.js');
const { exportApp, exportEnv, hideSecrets, ownAddressesIn } = require('../lib/appExport.js');
const { includeApp, runUploadApp } = require('../lib/appUpload.js');
const dotenv = require('dotenv');
const { pack, read } = require('../lib/appFile.js');

const ENTRY = '_expo/static/js/ios/index-abc.js';
const tmps = [];
function tmp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-appup-'));
    tmps.push(dir);
    return dir;
}
function project(deps = { expo: '~57.0.0' }) {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }));
    return dir;
}
/** Stands in for `expo export`: writes an export folder into --output-dir. */
function fakeExpo({ bundle = 'emit("storyRendered")', entry = ENTRY, status = 0 } = {}) {
    return jest.fn((cmd, args) => {
        const out = args[args.indexOf('--output-dir') + 1];
        fs.mkdirSync(path.join(out, path.dirname(entry)), { recursive: true });
        fs.writeFileSync(path.join(out, entry), bundle);
        fs.writeFileSync(path.join(out, 'metadata.json'), JSON.stringify({ fileMetadata: { ios: { bundle: entry, assets: [] } } }));
        return { status, stdout: 'Unable to resolve module foo', stderr: '' };
    });
}
function logger() {
    const lines = [];
    const add = (m) => lines.push(String(m));
    return { lines, text: () => lines.join('\n'), info: add, warn: add, error: add, success: add, debug: () => {} };
}
function scryapp() {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.js'), 'x');
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify({ fileMetadata: { ios: { bundle: 'a.js', assets: [] } } }));
    const file = path.join(tmp(), 'app.scryapp');
    fs.writeFileSync(file, pack(dir, 'a.js'));
    return file;
}

beforeEach(() => jest.clearAllMocks());
afterAll(() => tmps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('export', () => {
    test('runs the project expo outside the project, with no SCRY key in its environment', async () => {
        process.env.SCRY_API_KEY = 'secret';
        process.env.EXPO_PUBLIC_SCRY_API_KEY = 'secret2';
        process.env.STORYBOOK_DEPLOYER_API_KEY = 'secret3';
        const run = fakeExpo();
        const dir = project();
        try {
            const bytes = await exportApp(dir, { logger: logger(), run });
            expect(read(bytes).header.entry).toBe(ENTRY);
        } finally {
            delete process.env.SCRY_API_KEY;
            delete process.env.EXPO_PUBLIC_SCRY_API_KEY;
            delete process.env.STORYBOOK_DEPLOYER_API_KEY;
        }
        const [cmd, args, options] = run.mock.calls[0];
        expect([cmd, ...args.slice(0, 7)]).toEqual(['npx', '--no-install', 'expo', 'export', '--platform', 'ios', '--no-bytecode', '--output-dir']);
        expect(args[7].startsWith(dir)).toBe(false);
        expect(fs.existsSync(args[7])).toBe(false);
        expect(options.env.NODE_OPTIONS).toMatch(/--require ".*appExportHook\.js"/);
        expect(options.cwd).toBe(dir);
        expect(Object.keys(options.env).filter((k) => /SCRY_|STORYBOOK_DEPLOYER_/.test(k))).toEqual(['EXPO_PUBLIC_SCRY_CAPTURE']);
        expect(options.env).toMatchObject({ STORYBOOK_ENABLED: 'true', EXPO_PUBLIC_SCRY_CAPTURE: '1', CI: '1', STORYBOOK_WS_HOST: '127.0.0.1', PATH: process.env.PATH });
    });

    test.each([
        ['not Expo', () => project({ 'react-native': '1' }), {}, /not an Expo project/],
        ['expo fails', project, { status: 1 }, /Unable to resolve module foo/],
        ['Hermes magic', project, { bundle: Buffer.from('c61fbc03c103191f00', 'hex') }, /Hermes/],
        ['.hbc', project, { entry: 'b.hbc' }, /Hermes/],
    ])('%s: says what to do', async (_name, dir, expo, message) => {
        await expect(exportApp(dir(), { logger: logger(), run: fakeExpo(expo) })).rejects.toThrow(message);
    });

    test('a bundle without Storybook is packed with a warning', async () => {
        const log = logger();
        await exportApp(project(), { logger: log, run: fakeExpo({ bundle: 'render(App)' }) });
        expect(log.text()).toContain('no on-device Storybook');
    });

    test('variables set before the command reach the export, SCRY_* ones do not', () => {
        const env = exportEnv({ EXPO_PUBLIC_STORYBOOK_ENABLED: 'true', MY_FLAG: '1', SCRY_API_KEY: 'x' });
        expect(env).toMatchObject({ EXPO_PUBLIC_STORYBOOK_ENABLED: 'true', MY_FLAG: '1' });
        expect(env).not.toHaveProperty('SCRY_API_KEY');
    });

    test("expo's own error is shown, not its stack frames, and secrets are hidden", async () => {
        const stack = Array.from({ length: 30 }, (_, i) => `    at frame${i} (/x.js:1:1)`).join('\n');
        const run = () => ({ status: 1, stdout: '', stderr: `SyntaxError: Unexpected token in App.tsx\nDB_PASSWORD=hunter2hunter2\n${stack}` });
        const error = await exportApp(project(), { logger: logger(), run }).catch((e) => e);
        expect(error.message).toContain('SyntaxError: Unexpected token');
        expect(error.message).not.toMatch(/hunter2|frame29/);
    });

    test('secret-looking values are hidden', () => {
        const env = { MY_API_KEY: 'envvalue123' };
        for (const line of ['got envvalue123 back', 'apiKey: "abcdef"', 'Authorization: Bearer abc.def', 'https://me:pw123456@host/x', 'token=abcdef']) {
            expect(hideSecrets(line, env)).not.toMatch(/envvalue123|abcdef|abc\.def|pw123456/);
        }
    });

    // Made-up values, put together here so that no line of this file looks like a key.
    const fake = (head) => `${head}${'Ab1'.repeat(12)}`;
    test.each([
        ['a Basic credential', `Authorization: Basic ${fake('')}`],
        ['Basic on its own', `sent Basic ${fake('')} to the registry`],
        ['user:password in a URL', `GET https://me:${fake('')}@host/x`],
        ...['ghp_', 'gho_', 'ghs_', 'github_pat_', 'npm_', 'sk-', 'xoxb-', 'AKIA', `eyJ${'a'.repeat(10)}.eyJ${'b'.repeat(10)}.`].map((head) => [`a ${head.slice(0, 11)} token`, `refused ${fake(head)} here`]),
    ])('%s is hidden', (_name, line) => {
        expect(hideSecrets(line, {})).not.toContain('Ab1Ab1');
    });

    test.each(['.env', '.env.local', '.env.production', '.env.production.local'])('a value that is only in %s is hidden, before the line is cut', async (name) => {
        const dir = project();
        fs.writeFileSync(path.join(dir, name), `# note\nexport PLAIN_ONE=only-in-file-value # why\nQUOTED="quoted file value"\nEXPO_PUBLIC_URL=https://public.example\nSHORT=abc\n`);
        const stderr = `bad only-in-file-value and quoted file value at https://public.example abc\n${'x'.repeat(290)} only-in-file-value`;
        const error = await exportApp(dir, { logger: logger(), run: () => ({ status: 1, stderr }) }).catch((e) => e);
        expect(error.message).not.toMatch(/only-in|quoted file/);
        expect(error.message).toContain('https://public.example abc');
    });

    test('values over several lines, short secrets and values that use another one are hidden', async () => {
        const dir = project();
        fs.writeFileSync(path.join(dir, '.env'), [
            'SIGNING="first-real-line\nsecond-real-line"',
            String.raw`ESCAPED="first-escaped\nsecond-escaped"`,
            'DB_PASSWORD=a1b2',
            'MODE=dev',
            'BASE=base-part-value',
            'JOINED=${BASE}-tail-part',
            'OTHER_TOKEN=${MISSING_ONE:-fallback-part}~end-of-value',
            'OPEN="never-closed-value',
        ].join('\n'));
        const secrets = ['first-real-line', 'second-real-line', 'first-escaped', 'second-escaped', 'base-part-value-tail-part', 'fallback-part~end-of-value', 'other~end-of-value', 'never-closed-value'];
        const stderr = [...secrets.map((v) => `bad ${v}`), 'password was a1b2, in dev mode; xa1b2x stays'].join('\n');
        const error = await exportApp(dir, { logger: logger(), run: () => ({ status: 1, stderr }) }).catch((e) => e);
        expect(error.message).not.toMatch(/real-line|escaped|part|end-of-value|never-closed|was a1b2/);
        expect(error.message).toContain('in dev mode; xa1b2x stays');
    });

    /** The text shown when expo printed `stderr` in a project with this .env file. */
    async function shown(envFile, stderr) {
        const dir = project();
        fs.writeFileSync(path.join(dir, '.env'), envFile);
        const error = await exportApp(dir, { logger: logger(), run: () => ({ status: 1, stderr }) }).catch((e) => e);
        return error.message;
    }

    const PLAIN = 'App.tsx:1:5 - expected true, got false { const a = { b: 0 }; } in /node_modules from https://docs.example';
    test.each([
        ['a JSON value', 'FIREBASE_KEY=\'{\n "a": 1\n}\''],
        ['a value made of other values', 'SECRET_URL=${A}:${B}-${C}.${D}'],
        ['a folder and an address', 'MODS=${ROOT}/node_modules\nDOCS=https://${DOCS_HOST}/x'],
        ['flags and small numbers', 'AUTH_ENABLED=true\nTOKEN_CHECK=false\nKEY_COUNT=1\nKEY_MAX=0'],
    ])('%s does not garble an ordinary message', async (_name, envFile) => {
        expect(await shown(envFile, PLAIN)).toContain(PLAIN);
    });

    test.each([
        ['an escaped dollar', String.raw`PLAIN_VALUE=abc\$\$word-leak`, 'abc$$word-leak'],
        ['a colon', 'export API_SECRET: colon-leak', 'colon-leak'],
        ['a value on the next line', 'API_KEY=\n"next-line-leak"', 'next-line-leak'],
        ['a quote in quotes', String.raw`A='first-leak\'rest-leak'`, String.raw`first-leak\'rest-leak`],
        ['JSON in quotes', 'CREDS="{"id":"json-leak"}"', '{"id":"json-leak"}'],
        ['an open quote before it', 'A="open-leak\nB="second-leak"', 'open-leak and second-leak'],
        ['a byte-order mark', '\uFEFFA=marked-leak', 'marked-leak'],
        ['a tab', 'A="tab\tbed-leak"', 'tab\tbed-leak'],
        ['a chain', 'A=one-leak\nB=${A}-two-leak\nC=${B}-three-leak\nD=${C}-four-leak\nE=${D}-five-leak', 'one-leak-two-leak-three-leak-four-leak-five-leak'],
    ])('a value with %s is hidden', async (_name, envFile, printed) => {
        expect(await shown(envFile, `bad ${printed} here`)).not.toMatch(/leak/);
    });

    test('a .env that cannot be read hides the whole message, and long lines are quick', async () => {
        const read = jest.spyOn(dotenv, 'parse').mockImplementationOnce(() => { throw new RangeError('stack'); });
        expect(await shown('A=1', 'some-message')).not.toContain('some-message');
        read.mockRestore();
        const start = Date.now();
        await shown('A=1', ['KEY'.repeat(20000), 'a'.repeat(50000), 'getAuthTokenKey_'.repeat(3000)].join('\n'));
        expect(Date.now() - start).toBeLessThan(1500);
    });

    test('the working folder in PWD is not a secret', () => {
        expect(hideSecrets('error in /work/app/App.tsx', { PWD: '/work/app' })).toContain('/work/app/App.tsx');
    });

    /* eslint-disable sonarjs/no-hardcoded-ip -- made-up addresses */
    test("this computer's addresses are found in a bundle, whole addresses only", () => {
        const nets = { lo: [{ address: '127.0.0.1', internal: true }], eth0: [{ address: '10.0.0.1', internal: false }, { address: 'fe80::1%eth0', internal: false }] };
        expect(ownAddressesIn("host:'10.0.0.1',x:'fe80::1'", nets)).toEqual(['10.0.0.1', 'fe80::1']);
        expect(ownAddressesIn('10.0.0.15 110.0.0.1 127.0.0.1 fe80::1a', nets)).toEqual([]);
    });

    /* eslint-enable sonarjs/no-hardcoded-ip */

    test.each([8, 9, 10])('Storybook %i: the address line is printed for 8 and 9', async (major) => {
        const dir = project();
        const pkg = path.join(dir, 'node_modules', '@storybook', 'react-native');
        fs.mkdirSync(pkg, { recursive: true });
        fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: `${major}.1.0` }));
        const log = logger();
        await exportApp(dir, { logger: log, run: fakeExpo() });
        expect(log.text().includes('ignores STORYBOOK_WS_HOST')).toBe(major < 10);
    });

    test('no bundle in the export', async () => {
        await expect(exportApp(project(), { logger: logger(), run: () => ({ status: 0 }) })).rejects.toThrow(/no iOS JavaScript bundle/);
    });
});

describe('upload-app', () => {
    const argv = () => ({ path: scryapp(), project: 'p', version: 'main', build: 7, apiUrl: 'https://u', apiKey: 'k' });

    test('sends native-app-<n>.scryapp and says that code is sent', async () => {
        const log = logger();
        expect(await runUploadApp(argv(), { logger: log })).toEqual({ exitCode: 0 });
        expect(api.requestPresignedUrl.mock.calls[0][1]).toEqual({ project: 'p', version: 'main' });
        expect(api.requestPresignedUrl.mock.calls[0][2].fileName).toBe('native-app-7.scryapp');
        expect(log.lines.join('\n')).toMatch(/compiled JavaScript/);
    });

    test.each([['build', { build: 'x' }], ['build zero', { build: 0 }], ['version', { version: '' }], ['project', { project: undefined }], ['path', { path: '/nope' }]])(
        'refuses a wrong %s', async (_name, change) => {
            expect(await runUploadApp({ ...argv(), ...change }, { logger: logger() })).toEqual({ exitCode: 1 });
            expect(api.requestPresignedUrl).not.toHaveBeenCalled();
        });

    test('a version with a slash is encoded as the bundle route does', async () => {
        await runUploadApp({ ...argv(), version: 'feat/x' }, { logger: logger() });
        expect(api.requestPresignedUrl.mock.calls[0][1]).toEqual({ project: 'p', version: 'feat%2Fx' });
    });

    test('a broken .scryapp is refused before any network call', async () => {
        const input = argv();
        fs.writeFileSync(input.path, 'not an app');
        expect(await runUploadApp(input, { logger: logger() })).toEqual({ exitCode: 1 });
        expect(api.requestPresignedUrl).not.toHaveBeenCalled();
    });
});

describe('--include-app step', () => {
    const argv = { project: 'p', projectDir: '/x' };
    const build = { version: 'v1', sourceKey: 'storybook-rn:ios', buildNumber: 3 };

    test('exports and sends', async () => {
        const deps = { exportApp: jest.fn(() => Buffer.from('x')) };
        expect(await includeApp(argv, build, { logger: logger(), apiClient: {}, deps })).toBe(true);
        expect(api.requestPresignedUrl.mock.calls[0][2].fileName).toBe('native-app-3.scryapp');
    });

    test('a failure is a warning with the retry command, never an error', async () => {
        api.requestPresignedUrl.mockRejectedValueOnce(Object.assign(new Error('no'), { response: { status: 403, data: {} } }));
        const log = logger();
        const deps = { exportApp: () => Buffer.from('x') };
        expect(await includeApp(argv, build, { logger: log, apiClient: {}, deps })).toBe(false);
        expect(log.lines.join('\n')).toMatch(/HTTP 403[\s\S]*upload-app .*--version v1 --build 3/);
    });

    test.each([['another platform', { sourceKey: 'storybook-rn:android' }], ['no build number', { buildNumber: undefined }]])('%s: skipped', async (_name, change) => {
        const deps = { exportApp: jest.fn() };
        expect(await includeApp(argv, { ...build, ...change }, { logger: logger(), apiClient: {}, deps })).toBe(false);
        expect(deps.exportApp).not.toHaveBeenCalled();
    });
});

describe('the real CLI', () => {
    test('upload-app takes --version', () => {
        const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'upload-app', scryapp(), '--project', 'p', '--version', 'main', '--build', 'x'], {
            encoding: 'utf8',
            cwd: tmp(),
            env: { PATH: process.env.PATH, HOME: tmp(), SCRY_TELEMETRY: '0', DO_NOT_TRACK: '1', CI: '1' },
        });
        expect(result.status).toBe(1);
        expect(`${result.stdout}${result.stderr}`).toMatch(/--build is required/);
    });
});

describe('scry upload --include-app', () => {
    const { encodePng } = require('../lib/capture/png.js');
    const { runUploadBundle } = require('../lib/uploadCommand.js');

    function bundle() {
        const dir = tmp();
        fs.mkdirSync(path.join(dir, 'images'));
        fs.writeFileSync(path.join(dir, 'images/0001.png'), encodePng({ width: 4, height: 4, data: Buffer.alloc(64, 120) }));
        fs.writeFileSync(path.join(dir, 'scf.json'), JSON.stringify({
            scf: '1.0',
            source: { kind: 'storybook-rn', platform: 'ios', tool: { name: 't' } },
            counts: { declared: 1, captured: 1, skipped: [] },
            captures: [{ id: 'a--b', image: 'images/0001.png', kind: 'component' }],
        }));
        return dir;
    }
    const run = async (argv) => {
        const uploadBundle = jest.fn(async () => ({ success: true, queued: true, buildNumber: 5 }));
        const step = jest.fn(async () => false);
        const outcome = await runUploadBundle(
            { path: bundle(), project: 'p', ...argv },
            { logger: logger(), deps: { uploadBundle, includeApp: step, getApiClient: () => ({}), resolveBuildGitContext: () => ({}) } },
        );
        return { outcome, uploadBundle, step };
    };

    test('uses the version and build number of the bundle upload; a failed step keeps exit 0', async () => {
        const { outcome, uploadBundle, step } = await run({ includeApp: true });
        expect(outcome.exitCode).toBe(0);
        expect(step.mock.calls[0][1]).toEqual({ version: uploadBundle.mock.calls[0][1].version, sourceKey: 'storybook-rn:ios', buildNumber: 5 });
    });

    test('off by default, and nothing on --dry-run', async () => {
        expect((await run({})).step).not.toHaveBeenCalled();
        expect((await run({ includeApp: true, dryRun: true })).step).not.toHaveBeenCalled();
    });
});
