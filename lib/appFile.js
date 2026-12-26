/**
 * The app file, format `scryapp/1`: gzip of a 4-byte big-endian header length, a UTF-8 JSON
 * header, then the file bytes joined in header order. The story player downloads it and runs
 * it in a simulator, so the format and its limits are frozen: `pack` writes nothing that
 * `read` (and the player) would refuse. MB means 1024 * 1024 bytes.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { UserInputError } = require('./errors.js');

const FORMAT = 'scryapp/1';
const STORYBOOK_PORT = 7007;
const MB = 1024 * 1024;
const LIMITS = {
    packedBytes: 60 * MB,
    unpackedBytes: 150 * MB,
    files: 5000,
    headerBytes: MB,
};

const TYPES = {
    bin: 'application/octet-stream',
    gif: 'image/gif',
    hbc: 'application/octet-stream',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    js: 'application/javascript',
    json: 'application/json',
    mp3: 'audio/mpeg',
    mp4: 'video/mp4',
    otf: 'font/otf',
    png: 'image/png',
    svg: 'image/svg+xml',
    ttf: 'font/ttf',
    wav: 'audio/wav',
    webp: 'image/webp',
};

function fail(message) {
    throw new UserInputError(message);
}

/** Relative, forward slashes, no `..`, `.`, empty segment, backslash or control character. */
function isSafePath(p) {
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    if (typeof p !== 'string' || p === '' || /[\u0000-\u001f\u007f\\]/.test(p)) return false;
    return p.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnly(object, keys) {
    return isPlainObject(object) && Object.keys(object).every((k) => keys.includes(k));
}

function checkFileEntry(file, seen) {
    if (!hasOnly(file, ['path', 'size', 'type'])) fail('Bad app file: a file entry must be {path, size, type}.');
    if (!isSafePath(file.path)) fail(`Bad app file: unsafe path ${JSON.stringify(file.path)}.`);
    if (seen.has(file.path)) fail(`Bad app file: duplicate path ${file.path}.`);
    const bytes = file.size;
    if (!Number.isSafeInteger(bytes) || bytes < 0) fail(`Bad app file: wrong size for ${file.path}.`);
    if (typeof file.type !== 'string' || file.type === '') fail(`Bad app file: no type for ${file.path}.`);
    seen.add(file.path);
}

/** Every rule of the header. Shared by pack and read, so they cannot drift apart. */
function checkHeader(header) {
    if (!hasOnly(header, ['format', 'entry', 'storybook', 'files']) || header.format !== FORMAT) {
        fail(`Bad app file: the header is not ${FORMAT}.`);
    }
    const port = hasOnly(header.storybook, ['port']) ? header.storybook.port : undefined;
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail('Bad app file: storybook.port is missing or wrong.');
    if (!Array.isArray(header.files) || header.files.length === 0) fail('Bad app file: it lists no files.');
    if (header.files.length > LIMITS.files) fail(`The app has more than ${LIMITS.files} files.`);
    const seen = new Set();
    let total = 0;
    for (const file of header.files) {
        checkFileEntry(file, seen);
        total += file.size;
    }
    if (total > LIMITS.unpackedBytes) fail(`The app is over ${LIMITS.unpackedBytes / MB} MB unpacked.`);
    if (!seen.has(header.entry)) fail(`Bad app file: the entry ${JSON.stringify(header.entry)} is not one of its files.`);
    return total;
}

/** The real file behind `full`; a symlink may only point to a file inside the folder. */
function resolveInside(root, full, rel) {
    const real = fs.realpathSync(full);
    const fromRoot = path.relative(root, real);
    if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
        fail(`Refusing ${rel}: it is a link to something outside the folder.`);
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) fail(`Refusing ${rel}: it is not a file.`);
    return { real, size: stat.size };
}

/** Every file under `root` except source maps, sorted by path. */
function listAppFiles(root, rel = '', found = []) {
    const entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            listAppFiles(root, childRel, found);
        } else if (!/\.map$/i.test(entry.name)) {
            found.push({ rel: childRel, ...resolveInside(root, path.join(root, childRel), childRel) });
            if (found.length > LIMITS.files) fail(`The app has more than ${LIMITS.files} files.`);
        }
    }
    return found;
}

/** Expo names its assets by hash, without an extension; metadata.json says what each one is. */
function assetExtensions(root) {
    const out = new Map();
    try {
        const metadata = JSON.parse(fs.readFileSync(path.join(root, 'metadata.json'), 'utf8'));
        for (const platform of Object.values(metadata.fileMetadata || {})) {
            for (const asset of platform.assets || []) out.set(String(asset.path).replace(/\\/g, '/'), String(asset.ext));
        }
    } catch {
        /* not an Expo export: the file names are all there is */
    }
    return out;
}

function typeOf(rel, extensions) {
    const ext = (extensions.get(rel) || path.posix.extname(rel).slice(1)).toLowerCase();
    return Object.hasOwn(TYPES, ext) ? TYPES[ext] : TYPES.bin;
}

/**
 * @param {string} dir an exported app folder
 * @param {string} entry path of the js bundle, relative to `dir`
 * @returns {Buffer} the .scryapp bytes
 */
function pack(dir, entry) {
    const root = fs.realpathSync(dir);
    const found = listAppFiles(root);
    const extensions = assetExtensions(root);
    const header = {
        format: FORMAT,
        entry,
        storybook: { port: STORYBOOK_PORT },
        files: found.map((f) => ({ path: f.rel, size: f.size, type: typeOf(f.rel, extensions) })),
    };
    const total = checkHeader(header);
    const json = Buffer.from(JSON.stringify(header));
    if (json.length > LIMITS.headerBytes) fail('The app file header is over 1 MB (too many or too long file names).');

    const body = Buffer.alloc(4 + json.length + total);
    body.writeUInt32BE(json.length, 0);
    json.copy(body, 4);
    let offset = 4 + json.length;
    for (const file of found) {
        const data = fs.readFileSync(file.real);
        if (data.length !== file.size) fail(`${file.rel} changed while it was being packed.`);
        offset += data.copy(body, offset);
    }
    const packed = zlib.gzipSync(body, { level: 9 });
    if (packed.length > LIMITS.packedBytes) fail(`The app is over ${LIMITS.packedBytes / MB} MB packed.`);
    return packed;
}

function gunzip(buffer) {
    try {
        return zlib.gunzipSync(buffer, { maxOutputLength: 4 + LIMITS.headerBytes + LIMITS.unpackedBytes });
    } catch (error) {
        if (error.code === 'ERR_BUFFER_TOO_LARGE') return fail(`The app is over ${LIMITS.unpackedBytes / MB} MB unpacked.`);
        return fail(`Not a .scryapp file, or it is cut short (${error.message}).`);
    }
}

/**
 * @param {Buffer} buffer the .scryapp bytes
 * @returns {{header:object, files:{path:string, type:string, data:Buffer}[]}}
 */
function read(buffer) {
    if (buffer.length > LIMITS.packedBytes) fail(`The app is over ${LIMITS.packedBytes / MB} MB packed.`);
    const body = gunzip(buffer);
    const length = body.length >= 4 ? body.readUInt32BE(0) : 0;
    if (length === 0 || length > LIMITS.headerBytes || 4 + length > body.length) fail('Bad app file: the header length is wrong.');
    let header;
    try {
        header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(4, 4 + length)));
    } catch {
        fail('Bad app file: the header is not UTF-8 JSON.');
    }
    const total = checkHeader(header);
    if (4 + length + total !== body.length) fail('Bad app file: the file bytes do not match the sizes in the header.');
    let offset = 4 + length;
    const files = header.files.map((f) => {
        const data = body.subarray(offset, offset + f.size);
        offset += f.size;
        return { path: f.path, type: f.type, data };
    });
    return { header, files };
}

module.exports = { pack, read, LIMITS };
