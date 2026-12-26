/**
 * Send the app file to an existing build: `scry upload-app`, and the `--include-app` step of
 * `scry upload`. The file goes through the presigned-url route under
 * `<project>/<version>/native-app-<buildNumber>.scryapp`; it is not a .zip, so no new build.
 */
const fs = require('fs');
const { getApiClient, requestPresignedUrl, putToPresignedUrl, withUploadRetry, uploadTimeoutMs, sanitizeServerText, safeServerError, getRequestId } = require('./apiClient.js');
const { read, LIMITS } = require('./appFile.js');
const { exportApp } = require('./appExport.js');
const { createLogger } = require('./logger.js');
const { UserInputError } = require('./errors.js');

const CONTENT_TYPE = 'application/gzip';
const SENDS_CODE = 'This sends the compiled JavaScript of your project, with its images and fonts, to Scry.';

/** One line for a failure; never the presigned URL. */
function describe(error) {
    const status = error && error.response && error.response.status;
    if (!status) return sanitizeServerText((error && (error.code || error.message)) || 'unknown error', 4000).trim();
    const detail = safeServerError(error.response.data);
    const ref = getRequestId(error);
    return [`HTTP ${status}`, detail && `: ${detail}`, ref && ` (Ref: ${ref})`].filter(Boolean).join('');
}

/** Keeps the lines of an expo error apart. */
function explain(error) {
    if (error instanceof UserInputError) return error.message;
    return describe(error);
}

/** The bytes of a ready .scryapp, checked before anything is sent. */
function readAppFile(file) {
    if (fs.statSync(file).size > LIMITS.packedBytes) throw new UserInputError(`${file} is over 60 MB.`);
    const bytes = fs.readFileSync(file);
    read(bytes);
    return bytes;
}

async function sendAppFile(apiClient, bytes, { project, version, buildNumber }) {
    const fileName = `native-app-${buildNumber}.scryapp`;
    // Encoded like the bundle route's, so a version with a slash lands under the same name.
    const target = { project: encodeURIComponent(project), version: encodeURIComponent(version) };
    await withUploadRetry(async () => {
        const presigned = await requestPresignedUrl(apiClient, target, { fileName, contentType: CONTENT_TYPE });
        await putToPresignedUrl(presigned.url, bytes, CONTENT_TYPE, { timeout: uploadTimeoutMs(bytes.length) });
    }, `Upload of ${fileName}`);
    return fileName;
}

function sizeOf(bytes) {
    return `${(bytes.length / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The `--include-app` step. Never throws and never changes the exit code of the upload.
 * @returns {Promise<boolean>} whether the app was sent
 */
async function includeApp(argv, { version, sourceKey, buildNumber }, { logger, apiClient, deps = {} }) {
    const later = `To send the app later: scry upload-app <project dir> --project ${argv.project} --version ${version} --build ${buildNumber === undefined ? '<build number>' : buildNumber}`;
    const skip = (why, next = later) => {
        logger.warn(`⚠ The app was not sent: ${why}\n  The capture itself was uploaded. ${next}`);
        return false;
    };
    // No build number to offer here: the app file is iOS only and must not be put on an Android or web build.
    if (sourceKey !== 'storybook-rn:ios') return skip(`--include-app is for storybook-rn:ios captures; this one is ${sourceKey}.`, 'The app file needs an iOS storybook-rn build.');
    if (buildNumber === undefined) return skip('the upload service returned no build number.');
    try {
        const bytes = await (deps.exportApp || exportApp)(argv.projectDir || process.cwd(), { logger });
        logger.info(SENDS_CODE);
        await sendAppFile(apiClient, bytes, { project: argv.project, version, buildNumber });
        logger.success(`✅ App sent for build #${buildNumber} (${sizeOf(bytes)}).`);
        return true;
    } catch (error) {
        return skip(explain(error));
    }
}

function checkUploadAppInput(argv) {
    const input = argv.path;
    if (!input || !fs.existsSync(input)) return `No project folder or .scryapp file at ${input || '(none given)'}.`;
    if (!argv.project) return '--project is required.';
    if (!argv.version) return '--version is required (the version of the build the app belongs to).';
    if (!/^[1-9]\d*$/.test(String(argv.build))) return '--build is required and must be a build number, such as 12.';
    return null;
}

/**
 * `scry upload-app <project dir | file.scryapp> --project --version --build <n>`
 * @returns {Promise<{exitCode:number}>}
 */
async function runUploadApp(argv, ctx = {}) {
    const logger = ctx.logger || createLogger(argv);
    const deps = ctx.deps || {};
    const problem = checkUploadAppInput(argv);
    if (problem) {
        logger.error(`❌ ${problem}`);
        return { exitCode: 1 };
    }
    try {
        const bytes = fs.statSync(argv.path).isDirectory()
            ? await (deps.exportApp || exportApp)(argv.path, { logger })
            : readAppFile(argv.path);
        logger.info(SENDS_CODE);
        const apiClient = (deps.getApiClient || getApiClient)(argv.apiUrl, argv.apiKey);
        const fileName = await sendAppFile(apiClient, bytes, { project: argv.project, version: argv.version, buildNumber: Number(argv.build) });
        logger.success(`✅ App sent: ${fileName} (${sizeOf(bytes)}).`);
        return { exitCode: 0 };
    } catch (error) {
        logger.error(`❌ The app was not sent: ${explain(error)}`);
        return { exitCode: 1 };
    }
}

module.exports = { includeApp, runUploadApp };
