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

/** Relative, forward slashes, no empty or dot-file segment (so no `..`), backslash or control character. */
function isSafePath(p) {
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    if (typeof p !== 'string' || p === '' || /[\u0000-\u001f\u007f\\]/.test(p)) return false;
    return p.split('/').every((segment) => segment !== '' && !segment.startsWith('.'));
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

function isListed(file) {
    return isPlainObject(file) && typeof file.path === 'string' && typeof file.ext === 'string';
}

/** A path from metadata.json, with forward slashes; dot files and source maps are refused. */
function listedPath(value) {
    const rel = value.replace(/\\/g, '/');
    if (!isSafePath(rel) || /\.map$/i.test(rel)) fail(`The export's metadata.json names a file that is never packed: ${JSON.stringify(value)}.`);
    return rel;
}

/**
 * What an `expo export` says it is made of. Only these files are ever packed: the output
 * folder also holds everything in the project's `public/`, which is for the web.
 *
 * @returns {{bundle:string, assets:Map<string,string>}} assets: path to extension
 */
function readExportList(dir) {
    let ios;
    try {
        ios = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8')).fileMetadata.ios;
    } catch {
        ios = undefined;
    }
    if (!isPlainObject(ios) || typeof ios.bundle !== 'string' || !Array.isArray(ios.assets) || !ios.assets.every(isListed)) {
        fail('The export has no iOS JavaScript bundle and asset list in its metadata.json. Run `npx expo export --platform ios --no-bytecode` in the project and fix what it reports.');
    }
    // Expo lists an asset once for every place that uses it.
    const assets = new Map(ios.assets.map((asset) => [listedPath(asset.path), asset.ext]));
    return { bundle: listedPath(ios.bundle), assets };
}

function typeOf(rel, ext) {
    const key = (ext || path.posix.extname(rel).slice(1)).toLowerCase();
    return Object.hasOwn(TYPES, key) ? TYPES[key] : TYPES.bin;
}

/** The listed files that go into the app file, sorted by path. */
function listAppFiles(root, entry) {
    const { bundle, assets } = readExportList(root);
    if (entry !== bundle) fail(`The entry ${JSON.stringify(entry)} is not the iOS bundle named in metadata.json.`);
    const wanted = new Map([[bundle, undefined], ...assets]);
    if (wanted.size > LIMITS.files) fail(`The app has more than ${LIMITS.files} files.`);
    return [...wanted.keys()].sort().map((rel) => {
        const full = path.join(root, rel);
        if (!fs.existsSync(full)) fail(`The export's metadata.json names ${rel}, which is not in the export.`);
        return { rel, type: typeOf(rel, wanted.get(rel)), ...resolveInside(root, full, rel) };
    });
}

/**
 * @param {string} dir an exported app folder
 * @param {string} entry path of the js bundle, relative to `dir`, as metadata.json names it
 * @returns {Buffer} the .scryapp bytes
 */
function pack(dir, entry) {
    const root = fs.realpathSync(dir);
    const found = listAppFiles(root, entry);
    const header = {
        format: FORMAT,
        entry,
        storybook: { port: STORYBOOK_PORT },
        files: found.map((f) => ({ path: f.rel, size: f.size, type: f.type })),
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

/** Where the deflate data of the first gzip member starts. */
function gzipDataStart(buffer) {
    if (buffer.length < 18 || buffer[0] !== 0x1f || buffer[1] !== 0x8b || buffer[2] !== 8) throw new Error('no gzip header');
    const flags = buffer[3];
    let at = 10;
    if (flags & 4) at += 2 + buffer.readUInt16LE(at);
    for (const flag of [8, 16]) {
        // file name, comment: zero-terminated
        if (flags & flag) at = buffer.indexOf(0, at) + 1 || buffer.length;
    }
    return flags & 2 ? at + 2 : at;
}

/** Exactly one gzip member: zlib would silently join further ones. */
function gunzip(buffer) {
    const options = { maxOutputLength: 4 + LIMITS.headerBytes + LIMITS.unpackedBytes };
    try {
        const start = gzipDataStart(buffer);
        const { engine } = zlib.inflateRawSync(buffer.subarray(start), { ...options, info: true });
        // 8: the CRC and length after the data, checked by gunzipSync.
        if (start + engine.bytesWritten + 8 !== buffer.length) throw new Error('bytes after the end of the data');
        return zlib.gunzipSync(buffer, options);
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

module.exports = { pack, read, readExportList, LIMITS };
