/**
 * Export a project's on-device Storybook with its own `expo export` and pack it into the
 * .scryapp bytes (see appFile.js). Everything is written to a temporary folder outside the
 * project. The export runs the project's own code, so it gets no Scry variable (SCRY_* or
 * STORYBOOK_DEPLOYER_*).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const exec = require('./capture/exec.js');
const { storybookEnv, usesExpo } = require('./capture/rn.js');
const { pack } = require('./appFile.js');
const { sanitizeServerText } = require('./apiClient.js');
const { UserInputError } = require('./errors.js');

const EXPORT_TIMEOUT_MS = 20 * 60 * 1000;
// The first bytes of Hermes bytecode: the magic 0x1F1903C103BC1FC6, little-endian.
const HERMES_MAGIC = Buffer.from('c61fbc03c103191f', 'hex');

/**
 * The caller's environment without any Scry key, plus the Storybook capture settings.
 * STORYBOOK_WS_HOST: with `websockets: 'auto'` Storybook would otherwise write this machine's
 * network address into the bundle. The player answers port 7007 itself.
 */
function exportEnv(env = process.env) {
    const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !/SCRY_|^STORYBOOK_DEPLOYER_/i.test(name)));
    return { ...clean, ...storybookEnv(7007), STORYBOOK_WS_HOST: '127.0.0.1' };
}

function isHermes(file) {
    const head = Buffer.alloc(HERMES_MAGIC.length);
    const fd = fs.openSync(file, 'r');
    try {
        fs.readSync(fd, head, 0, head.length, 0);
    } finally {
        fs.closeSync(fd);
    }
    return head.equals(HERMES_MAGIC);
}

/**
 * Storybook rewrites its generated `storybook.requires.*` while Metro loads (here with the
 * websocket host above). Put the project's files back as they were.
 */
function keepStorybookRequires(root) {
    const before = new Map();
    for (const dir of ['.rnstorybook', '.storybook']) {
        for (const name of ['storybook.requires.ts', 'storybook.requires.js']) {
            const file = path.join(root, dir, name);
            before.set(file, fs.existsSync(file) ? fs.readFileSync(file) : null);
        }
    }
    return () => {
        for (const [file, bytes] of before) {
            if (bytes === null) fs.rmSync(file, { force: true });
            else if (!fs.existsSync(file) || !fs.readFileSync(file).equals(bytes)) fs.writeFileSync(file, bytes);
        }
    };
}

/** The js bundle path (relative to the export), checked to be plain JavaScript. */
function findEntry(dir) {
    let entry;
    try {
        entry = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8')).fileMetadata.ios.bundle;
    } catch {
        entry = undefined;
    }
    entry = typeof entry === 'string' ? entry.replace(/\\/g, '/') : '';
    const file = path.join(dir, entry);
    if (!entry || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        throw new UserInputError('The export has no iOS JavaScript bundle. Run `npx expo export --platform ios --no-bytecode` in the project and fix what it reports.');
    }
    if (/\.hbc$/i.test(entry) || isHermes(file)) {
        throw new UserInputError('The export is Hermes bytecode, which the player cannot run. Update Expo so that `expo export --no-bytecode` writes plain JavaScript.');
    }
    // Without Storybook's entry swap the export is the real app: never send that by mistake.
    if (!fs.readFileSync(file).includes('storyRendered')) {
        throw new UserInputError('The export does not contain the on-device Storybook. Wrap the Metro config with `withStorybook` (from @storybook/react-native) so STORYBOOK_ENABLED=true swaps the entry.');
    }
    return entry;
}

/** The end of what expo printed: where its error is. */
function outputTail(result) {
    const lines = `${result.stdout || ''}\n${result.stderr || ''}`.split('\n').filter((l) => l.trim());
    return lines.slice(-12).map((l) => `  ${sanitizeServerText(l, 300)}`).join('\n');
}

/**
 * @param {string} projectDir
 * @param {{logger:object, run?:Function}} ctx `run` is replaced in tests
 * @returns {Buffer} the .scryapp bytes
 */
function exportApp(projectDir, { logger, run = exec.run }) {
    const root = path.resolve(projectDir);
    if (!usesExpo(root)) {
        throw new UserInputError(`${root} is not an Expo project (package.json has no "expo" dependency). Only Expo projects can be exported for now: pass --project-dir <your Expo app>.`);
    }
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-app-export-'));
    const restoreRequires = keepStorybookRequires(root);
    try {
        logger.info(`Exporting the on-device Storybook (expo export --platform ios) from ${root} ...`);
        const result = run('npx', ['--no-install', 'expo', 'export', '--platform', 'ios', '--no-bytecode', '--output-dir', outDir], {
            cwd: root,
            env: exportEnv(),
            inheritEnv: false,
            timeoutMs: EXPORT_TIMEOUT_MS,
            allowFail: true,
        });
        if (result.status !== 0) {
            throw new UserInputError(`expo export failed (exit ${result.status === null ? 'timeout or not started' : result.status}). Install the project's dependencies, then try the export yourself.\n${outputTail(result)}`);
        }
        return pack(outDir, findEntry(outDir));
    } finally {
        restoreRequires();
        fs.rmSync(outDir, { recursive: true, force: true });
    }
}

module.exports = { exportApp, exportEnv };
