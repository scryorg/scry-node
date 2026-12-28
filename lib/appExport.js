/**
 * Export a project's on-device Storybook with its own `expo export` and pack it into the
 * .scryapp bytes (see appFile.js). Everything is written to a temporary folder outside the
 * project, and only the files its metadata.json names are packed. The export runs the project's own code, so it gets no Scry variable (SCRY_* or
 * STORYBOOK_DEPLOYER_*).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const dotenv = require('dotenv');
const { runGroup } = require('./appProcess.js');
const { storybookEnv, usesExpo } = require('./capture/rn.js');
const { pack, readExportList } = require('./appFile.js');
const { sanitizeServerText } = require('./apiClient.js');
const { UserInputError } = require('./errors.js');

const EXPORT_TIMEOUT_MS = 20 * 60 * 1000;
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const HOOK = path.join(__dirname, 'appExportHook.js');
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

/** Put back every file that appExportHook.js noted before the export wrote it. */
function restoreNoted(journal, logger) {
    for (const name of fs.readdirSync(journal)) {
        let file = name;
        try {
            const noted = JSON.parse(fs.readFileSync(path.join(journal, name), 'utf8'));
            file = noted.path;
            if (noted.data === null) fs.rmSync(file, { force: true });
            else fs.writeFileSync(file, Buffer.from(noted.data, 'base64'));
        } catch (error) {
            logger.warn(`⚠ Could not put ${file} back as it was: ${error.message}`);
        }
    }
}

/** NODE_OPTIONS with the hook added; quoted because the path can hold spaces. */
function withHook(env, journal) {
    const quoted = `"${HOOK.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    return { ...env, APP_EXPORT_JOURNAL: journal, NODE_OPTIONS: [env.NODE_OPTIONS, `--require ${quoted}`].filter(Boolean).join(' ') };
}

/** The js bundle path (relative to the export), checked to be plain JavaScript. */
function findEntry(dir) {
    const entry = readExportList(dir).bundle;
    const file = path.join(dir, entry);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        throw new UserInputError('The export has no iOS JavaScript bundle. Run `npx expo export --platform ios --no-bytecode` in the project and fix what it reports.');
    }
    if (/\.hbc$/i.test(entry) || isHermes(file)) {
        throw new UserInputError('The export is Hermes bytecode, which the player cannot run. Update Expo so that `expo export --no-bytecode` writes plain JavaScript.');
    }
    return entry;
}

const SECRET_NAME = '(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|_PWD|CREDENTIAL|AUTH|DSN)';
const SECRET_TEXT = [
    // first: "Authorization: Bearer x" must lose x, not just the word Bearer
    [/((?:Bearer|Basic)\s+)[a-z0-9._~+/=-]+/gi, '$1<hidden>'],
    // Common token shapes, with or without a name in front.
    [/(?<![A-Za-z0-9])(?:gh[pos]_|github_pat_)\w{8,}/g, '<hidden>'],
    [/(?<![A-Za-z0-9])(?:npm_[A-Za-z0-9]{20,}|sk-[\w-]{16,}|xox[a-z]-[A-Za-z0-9-]{8,}|AKIA[A-Za-z0-9]{12,})/g, '<hidden>'],
    [/eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g, '<hidden>'],
    [new RegExp(`([A-Za-z0-9_-]*${SECRET_NAME}[A-Za-z0-9_-]*["']?\\s*[=:]\\s*)("[^"]*"|'[^']*'|[^\\s,;]+)`, 'gi'), '$1<hidden>'],
    [/(:\/\/)[^\s/@]+@/g, '$1<hidden>@'],
    [/(https?:\/\/[^\s?]+)\?\S+/g, '$1?<hidden>'],
    [/scry_proj_[A-Za-z0-9_-]+/g, '<hidden>'],
];

const ENV_FILES = ['.env', '.env.local', '.env.production', '.env.production.local'];
// ${NAME}, ${NAME:-default} or $NAME, but not \$NAME.
const ENV_REFERENCE = /(?<!\\)(?:\$\{([\w.]+)(?::?-([^}]*))?\}|\$(\w+))/g;
const LONGEST_LINE = 1000;
// Values that say nothing by themselves and are in many messages.
const PLAIN_VALUE = /^(?:true|false|yes|no|on|off|null|none|\d{1,3})$/i;

const lettersIn = (text) => (text.match(/[\p{L}\p{N}]/gu) || []).length;
const isSecretName = (name) => new RegExp(SECRET_NAME, 'i').test(name);

/** Every [name, value] in the project's .env files, read the way expo reads them. */
function envFileEntries(root) {
    return ENV_FILES.map((name) => path.join(root, name))
        .filter((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile())
        .flatMap((file) => Object.entries(dotenv.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))));
}

/** Whether every ${OTHER} in a value is known here. If not, what is left over may be a common word. */
const isFilled = (value, known) => [...value.matchAll(ENV_REFERENCE)].every(([, braced, fallback, bare]) => fallback || Object.hasOwn(known, braced || bare));

/** A value that uses ${OTHER}, filled in, also when that one uses another. */
function fillIn(value, known) {
    let out = value;
    for (let depth = 0; depth < 10; depth++) {
        const next = out.replace(ENV_REFERENCE, (_all, braced, fallback, bare) => {
            const name = braced || bare;
            return (Object.hasOwn(known, name) && known[name]) || fallback || '';
        });
        if (next === out) break;
        out = next.slice(0, 100000);
    }
    return out;
}

/**
 * The { text, secret } pieces to hide from the values that expo loads from the project's .env
 * files and may print. EXPO_PUBLIC_* ones are left out: they ship in the app anyway. A value
 * over several lines, also when they are written as \n, is returned by line. The parts around
 * a ${OTHER} in a secret count too, in case it was filled in differently.
 */
function envFileValues(root, env = process.env) {
    const entries = envFileEntries(root);
    const known = { ...Object.fromEntries(entries), ...env };
    const pieces = [];
    for (const [name, value] of entries) {
        if (name.startsWith('EXPO_PUBLIC_')) continue;
        const secret = isSecretName(name);
        const parts = secret ? value.replace(ENV_REFERENCE, '\n').split('\n') : [];
        const forms = [value, ...(secret || isFilled(value, known) ? [fillIn(value, known)] : []), value.replace(/^["'`]/, '')].map((form) => form.replace(/\\\$/g, '$'));
        for (const form of forms) {
            const lines = form.split(/\r\n|\r|\n|\\r\\n|\\n/).map((line) => line.trim());
            if (lines.length === 1) pieces.push({ text: lines[0], secret });
            else parts.push(...lines);
        }
        pieces.push(...parts.map((text) => ({ text: text.trim(), secret, part: true })));
    }
    return pieces;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** Punctuation and tiny pieces are left alone: they are in every message. */
function isHideable({ text, secret, part }) {
    if (PLAIN_VALUE.test(text)) return false;
    if (secret && !part) return lettersIn(text) > 0;
    return text.length >= 6 && lettersIn(text) >= 4;
}

function hideSecrets(line, env = process.env, fileValues = []) {
    const named = Object.entries(env).filter(([name, value]) => value && isSecretName(name)).map(([, text]) => ({ text, secret: true }));
    // The line was cleaned of control characters, so the values are too.
    const pieces = [...named, ...fileValues].map((piece) => ({ ...piece, text: sanitizeServerText(piece.text, Infinity) }));
    let out = line;
    // Longest first, so that a value inside another one does not leave the rest behind.
    for (const { text } of pieces.filter(isHideable).sort((a, b) => b.text.length - a.text.length)) {
        if (text.length >= 6) out = out.split(text).join('<hidden>');
        else out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(text)}(?![A-Za-z0-9_])`, 'g'), '<hidden>');
    }
    // Only the start of a line is shown, and some patterns are slow on very long ones.
    return SECRET_TEXT.reduce((shown, [pattern, replacement]) => shown.replace(pattern, replacement), out.slice(0, LONGEST_LINE));
}

/** What expo said went wrong: its last lines without the stack frames. */
function outputTail(result, root) {
    let fileValues;
    try {
        fileValues = envFileValues(root);
    } catch {
        // Without the values nothing can be hidden, so nothing is shown.
        return "  (Expo's own message is not shown, because the project's .env files could not be read.)";
    }
    const lines = `${result.stdout || ''}\n${result.stderr || ''}`.split('\n').filter((l) => l.trim() && !/^\s*at\s/.test(l));
    // Colour codes go first and the cut comes last: neither may leave part of a secret.
    return lines.slice(-20).map((l) => `  ${hideSecrets(sanitizeServerText(l, Infinity), process.env, fileValues).slice(0, 300)}`).join('\n');
}

/** The major version of the project's on-device Storybook, or undefined. */
function storybookMajor(root) {
    for (let dir = root; ; dir = path.dirname(dir)) {
        try {
            const file = path.join(dir, 'node_modules', '@storybook', 'react-native', 'package.json');
            return parseInt(JSON.parse(fs.readFileSync(file, 'utf8')).version, 10);
        } catch {
            if (path.dirname(dir) === dir) return undefined;
        }
    }
}

/** This computer's network addresses that appear in the bundle. */
function ownAddressesIn(text, interfaces = os.networkInterfaces()) {
    const found = new Set();
    for (const { address, internal } of Object.values(interfaces).flat()) {
        if (internal) continue;
        const bare = address.split('%')[0];
        const edge = bare.includes(':') ? '[0-9a-f:]' : '\\.?\\d';
        const before = bare.includes(':') ? '[0-9a-f:]' : '\\d\\.?';
        if (new RegExp(`(?<!${before})${bare.replace(/\./g, '\\.')}(?!${edge})`, 'i').test(text)) found.add(bare);
    }
    return [...found];
}

function warnAboutAddresses(root, bundleFile, logger) {
    const major = storybookMajor(root);
    if (major === 8 || major === 9) {
        logger.warn(`⚠ Storybook ${major} ignores STORYBOOK_WS_HOST: the app file can hold this computer's network address.`);
    }
    const addresses = ownAddressesIn(fs.readFileSync(bundleFile, 'utf8'));
    if (addresses.length) {
        logger.warn(`⚠ The app file contains this computer's network address (${addresses.join(', ')}). Whoever can open the file can read it.`);
    }
}

/**
 * Ctrl-C and SIGTERM stop the export, the project is put back and the temporary folder is
 * removed, and then the CLI exits with the signal's code.
 *
 * @param {string} projectDir
 * @param {{logger:object, run?:Function}} ctx `run` is replaced in tests
 * @returns {Promise<Buffer>} the .scryapp bytes
 */
async function exportApp(projectDir, { logger, run = runGroup }) {
    const root = path.resolve(projectDir);
    if (!usesExpo(root)) {
        throw new UserInputError(`${root} is not an Expo project (package.json has no "expo" dependency). Only Expo projects can be exported for now: pass --project-dir <your Expo app>.`);
    }
    const controller = new AbortController();
    let interrupted;
    const onSignal = (signal) => {
        interrupted = signal;
        controller.abort();
    };
    STOP_SIGNALS.forEach((signal) => process.on(signal, onSignal));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-app-export-'));
    const outDir = path.join(work, 'out');
    const journal = path.join(work, 'journal');
    try {
        fs.mkdirSync(journal);
        logger.info(`Exporting the on-device Storybook (expo export --platform ios) from ${root} ...`);
        const result = await run('npx', ['--no-install', 'expo', 'export', '--platform', 'ios', '--no-bytecode', '--output-dir', outDir], {
            cwd: root,
            env: withHook(exportEnv(), journal),
            timeoutMs: EXPORT_TIMEOUT_MS,
            abort: controller.signal,
        });
        if (result.status !== 0) {
            throw new UserInputError(`expo export failed (exit ${result.status === null ? 'timeout or not started' : result.status}). Install the project's dependencies, then try the export yourself.\n${outputTail(result, root)}`);
        }
        const entry = findEntry(outDir);
        if (!fs.readFileSync(path.join(outDir, entry)).includes('storyRendered')) {
            logger.warn('⚠ The bundle has no on-device Storybook in it, so no story can be shown: set the variable your project uses to turn Storybook on.');
        }
        warnAboutAddresses(root, path.join(outDir, entry), logger);
        return pack(outDir, entry);
    } finally {
        restoreNoted(journal, logger);
        fs.rmSync(work, { recursive: true, force: true });
        // Packing is synchronous: give a signal that arrived during it the chance to be seen.
        await new Promise((resolve) => setTimeout(resolve, 20));
        STOP_SIGNALS.forEach((signal) => process.removeListener(signal, onSignal));
        if (interrupted) process.exit(128 + os.constants.signals[interrupted]);
    }
}

module.exports = { exportApp, exportEnv, hideSecrets, ownAddressesIn };
