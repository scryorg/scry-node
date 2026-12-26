const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { pack, read, LIMITS } = require('../lib/appFile.js');

const ENTRY = '_expo/static/js/ios/index-abc.js';
const tmps = [];

function tmp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-appfile-'));
    tmps.push(dir);
    return dir;
}

function write(dir, rel, data) {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
}

const asset = (p, ext = 'bin') => ({ path: p, ext });
/** Rewrites the asset list of an export folder. */
function list(dir, assets) {
    write(dir, 'metadata.json', JSON.stringify({ fileMetadata: { ios: { bundle: ENTRY, assets } } }));
}

/** An export folder shaped like `expo export`: assets have no extension, metadata.json names it. */
function exportDir() {
    const dir = tmp();
    write(dir, ENTRY, 'console.log(1)');
    write(dir, `${ENTRY}.map`, '{"secret":"source"}');
    write(dir, 'assets/aaa', 'font-bytes');
    write(dir, 'assets/bbb', 'png-bytes');
    write(dir, 'metadata.json', JSON.stringify({ fileMetadata: { ios: { bundle: ENTRY, assets: [{ path: 'assets/aaa', ext: 'ttf' }, { path: 'assets/bbb', ext: 'png' }] } } }));
    return dir;
}

/** A hand-built file, so each rule of the reader can be broken on its own. */
function forge(header, body = Buffer.alloc(0), { headerLength } = {}) {
    const json = Buffer.from(typeof header === 'string' ? header : JSON.stringify(header));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(headerLength === undefined ? json.length : headerLength);
    return zlib.gzipSync(Buffer.concat([length, json, body]));
}

const header = (files, extra = {}) => ({ format: 'scryapp/1', entry: files[0] && files[0].path, storybook: { port: 7007 }, files, ...extra });
const one = (p, size = 1) => ({ path: p, size, type: 'application/javascript' });

afterAll(() => tmps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('pack + read', () => {
    test('round trip: bytes, order, types from metadata.json, no source maps', () => {
        const out = read(pack(exportDir(), ENTRY));
        expect(out.header).toMatchObject({ format: 'scryapp/1', entry: ENTRY, storybook: { port: 7007 } });
        const byPath = Object.fromEntries(out.files.map((f) => [f.path, f]));
        expect(Object.keys(byPath).sort()).toEqual([ENTRY, 'assets/aaa', 'assets/bbb']);
        expect(byPath[ENTRY].data.toString()).toBe('console.log(1)');
        expect(byPath['assets/aaa'].type).toBe('font/ttf');
        expect(byPath['assets/bbb'].type).toBe('image/png');
        expect(byPath[ENTRY].type).toBe('application/javascript');
    });

    test('only what metadata.json names is packed: nothing from public/', () => {
        const dir = exportDir();
        for (const rel of ['.env', 'secret.json', '.well-known/apple-app-site-association', 'index.html', 'assets/extra']) {
            write(dir, rel, 'do-not-send');
        }
        const out = read(pack(dir, ENTRY));
        expect(out.files.map((f) => f.path)).toEqual([ENTRY, 'assets/aaa', 'assets/bbb']);
        expect(Buffer.concat(out.files.map((f) => f.data)).includes('do-not-send')).toBe(false);
    });

    test('an asset listed twice is packed once', () => {
        const dir = exportDir();
        list(dir, [asset('assets/aaa'), asset('assets\\aaa')]);
        expect(read(pack(dir, ENTRY)).files.map((f) => f.path)).toEqual([ENTRY, 'assets/aaa']);
    });

    test.each([
        ['missing', null],
        ['not JSON', 'nope'],
        ['no ios', '{"fileMetadata":{"web":{}}}'],
        ['assets not a list', JSON.stringify({ fileMetadata: { ios: { bundle: ENTRY, assets: {} } } })],
        ['asset without ext', JSON.stringify({ fileMetadata: { ios: { bundle: ENTRY, assets: [{ path: 'assets/aaa' }] } } })],
    ])('metadata.json %s: a clear error', (_name, text) => {
        const dir = exportDir();
        if (text === null) fs.rmSync(path.join(dir, 'metadata.json'));
        else write(dir, 'metadata.json', text);
        expect(() => pack(dir, ENTRY)).toThrow(/metadata\.json/);
    });

    test.each(['.env', '.well-known/x', 'assets/.hidden', '../outside', '/etc/passwd', `${ENTRY}.map`])('a listed path that is never packed: %s', (bad) => {
        const dir = exportDir();
        write(dir, '.env', 'x');
        list(dir, [asset(bad)]);
        expect(() => pack(dir, ENTRY)).toThrow(/never packed/);
    });

    test('a listed file that is not there', () => {
        const dir = exportDir();
        list(dir, [asset('assets/gone')]);
        expect(() => pack(dir, ENTRY)).toThrow(/not in the export/);
    });

    test('a symlink that leaves the folder is refused', () => {
        const dir = exportDir();
        const outside = tmp();
        write(outside, 'secret.txt', 'key');
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'assets', 'leak'));
        list(dir, [asset('assets/leak')]);
        expect(() => pack(dir, ENTRY)).toThrow(/outside the folder/);
    });

    test('a symlinked folder that leaves the folder is refused', () => {
        const dir = exportDir();
        const outside = tmp();
        write(outside, 'secret.txt', 'key');
        fs.symlinkSync(outside, path.join(dir, 'linked'));
        list(dir, [asset('linked/secret.txt')]);
        expect(() => pack(dir, ENTRY)).toThrow(/outside the folder/);
    });

    test('the entry must be the bundle of metadata.json', () => {
        expect(() => pack(exportDir(), 'assets/aaa')).toThrow(/entry/);
    });

    test('too many files and too many bytes are refused before reading', () => {
        const dir = exportDir();
        fs.closeSync(fs.openSync(path.join(dir, 'assets', 'big'), 'w'));
        fs.truncateSync(path.join(dir, 'assets', 'big'), LIMITS.unpackedBytes + 1);
        list(dir, [asset('assets/big')]);
        expect(() => pack(dir, ENTRY)).toThrow(/150 MB/);
        list(dir, Array.from({ length: LIMITS.files }, (_, i) => asset(`assets/f${i}`)));
        expect(() => pack(dir, ENTRY)).toThrow(/5000 files/);
    });

    test('a packed file over 60 MB is refused', () => {
        const dir = exportDir();
        write(dir, ENTRY, require('crypto').randomBytes(LIMITS.packedBytes + 1024));
        expect(() => pack(dir, ENTRY)).toThrow(/60 MB/);
    }, 60000);
});

describe('read refuses', () => {
    test.each([
        ['..', '../x'],
        ['.. inside', 'a/../x'],
        ['leading slash', '/etc/x'],
        ['backslash', 'a\\x'],
        ['empty segment', 'a//x'],
        ['dot segment', './x'],
        ['dot file', '.env'],
        ['dot folder', '.well-known/x'],
        ['trailing slash', 'a/'],
        ['empty', ''],
        ['control character', 'a\u0000b'],
    ])('a bad path: %s', (_name, bad) => {
        expect(() => read(forge(header([one(bad)]), Buffer.from('x')))).toThrow(/path/);
    });

    test('duplicate paths', () => {
        expect(() => read(forge(header([one('a'), one('a')]), Buffer.from('xx')))).toThrow(/duplicate/);
    });

    test.each([
        ['truncated body', [one('a', 5)], 'xx'],
        ['extra bytes', [one('a', 1)], 'xx'],
        ['negative size', [one('a', -1)], ''],
        ['fractional size', [one('a', 1.5)], 'x'],
        ['text size', [{ path: 'a', size: '1', type: 'x/y' }], 'x'],
    ])('wrong sizes: %s', (_name, files, body) => {
        expect(() => read(forge(header(files), Buffer.from(body)))).toThrow(/size|bytes/);
    });

    test('anything after the first gzip member', () => {
        const good = pack(exportDir(), ENTRY);
        const empty = zlib.gzipSync(Buffer.alloc(0));
        for (const bad of [Buffer.concat([good, empty]), Buffer.concat([empty, good]), Buffer.concat([good, Buffer.from('junk')]), Buffer.concat([good, Buffer.alloc(8)])]) {
            expect(() => read(bad)).toThrow(/scryapp|header/);
        }
    });

    test('truncated gzip, not gzip, short header', () => {
        const good = pack(exportDir(), ENTRY);
        expect(() => read(good.subarray(0, good.length - 10))).toThrow(/scryapp/);
        expect(() => read(Buffer.from('hello'))).toThrow(/scryapp/);
        expect(() => read(zlib.gzipSync(Buffer.alloc(2)))).toThrow(/header/);
        expect(() => read(forge(header([one('a')]), Buffer.from('x'), { headerLength: 100000 }))).toThrow(/header/);
    });

    test.each([
        ['not JSON', 'nope'],
        ['wrong format', header([one('a')], { format: 'scryapp/2' })],
        ['entry not listed', header([one('a')], { entry: 'b' })],
        ['bad port', header([one('a')], { storybook: { port: 70000 } })],
        ['unknown key', header([one('a')], { extra: 1 })],
        ['no files', { format: 'scryapp/1', entry: 'a', storybook: { port: 7007 }, files: [] }],
        ['no type', header([{ path: 'a', size: 1 }])],
    ])('a bad header: %s', (_name, bad) => {
        expect(() => read(forge(bad, Buffer.from('x')))).toThrow();
    });

    test('a header over 1 MB, more than 5000 files, too big packed or unpacked', () => {
        expect(() => read(forge(header([one('a'.repeat(LIMITS.headerBytes))]), Buffer.from('x')))).toThrow(/header/);
        const files = Array.from({ length: LIMITS.files + 1 }, (_, i) => one(`f${i}`, 0));
        expect(() => read(forge(header(files)))).toThrow(/5000 files/);
        expect(() => read(Buffer.alloc(LIMITS.packedBytes + 1))).toThrow(/60 MB/);
        expect(() => read(zlib.gzipSync(Buffer.alloc(LIMITS.unpackedBytes + LIMITS.headerBytes + 5)))).toThrow(/150 MB/);
    }, 60000);
});
