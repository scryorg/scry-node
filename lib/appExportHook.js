/**
 * Loaded into the `expo export` process with NODE_OPTIONS=--require (see appExport.js).
 * Storybook rewrites `storybook.requires.*` in its config folder, which can be anywhere
 * (`configPath`). Before the first write, the original bytes are noted in the journal
 * folder so the parent can put them back.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const journal = process.env.APP_EXPORT_JOURNAL;
const GENERATED = /^storybook\.requires\.(ts|js)$/;
const { writeFileSync, writeFile, readFileSync } = fs;
const promisedWriteFile = fs.promises.writeFile;

function note(target) {
    if (!journal || !(typeof target === 'string' || target instanceof URL || Buffer.isBuffer(target))) return;
    const file = path.resolve(target instanceof URL ? fileURLToPath(target) : String(target));
    if (!GENERATED.test(path.basename(file))) return;
    let data = null;
    try {
        data = readFileSync(file).toString('base64');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const name = crypto.createHash('sha256').update(file).digest('hex');
    try {
        // 'wx': only the first note counts, also when a second process writes later.
        writeFileSync(path.join(journal, name), JSON.stringify({ path: file, data }), { flag: 'wx' });
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
}

fs.writeFileSync = function (file, ...rest) {
    note(file);
    return writeFileSync.call(this, file, ...rest);
};
fs.writeFile = function (file, ...rest) {
    note(file);
    return writeFile.call(this, file, ...rest);
};
fs.promises.writeFile = async function (file, ...rest) {
    note(file);
    return promisedWriteFile.call(this, file, ...rest);
};
