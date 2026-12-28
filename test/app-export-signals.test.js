/**
 * Real processes and real signals: a fake `npx` on PATH rewrites Storybook's generated file
 * in a custom config folder, starts a grandchild and then waits.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const posix = process.platform === 'win32' ? describe.skip : describe;
const tmps = [];
afterAll(() => tmps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const FAKE_NPX = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const requires = path.join(process.cwd(), 'custom', 'storybook.requires.ts');
fs.writeFileSync(requires, 'rewritten');
fs.writeFileSync(requires, 'rewritten again');
fs.writeFileSync(path.join(process.cwd(), 'custom', 'storybook.requires.js'), 'new file');
if (process.env.FAKE_MODE === 'fail') process.exit(1);
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
fs.writeFileSync(path.join(process.cwd(), 'pid'), String(child.pid));
setInterval(() => {}, 1000);
`;

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scry signals-'));
    tmps.push(dir);
    for (const sub of ['bin', 'custom', 'tmp']) fs.mkdirSync(path.join(dir, sub));
    fs.writeFileSync(path.join(dir, 'bin', 'npx'), FAKE_NPX, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"dependencies":{"expo":"1"}}');
    fs.writeFileSync(path.join(dir, 'custom', 'storybook.requires.ts'), 'mine');
    return dir;
}

function start(dir, mode = 'hang') {
    const script = `require(${JSON.stringify(require.resolve('../lib/appExport.js'))})
        .exportApp(${JSON.stringify(dir)}, { logger: { info() {}, warn() {} } })
        .catch(() => process.exit(7));`;
    const env = { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`, TMPDIR: path.join(dir, 'tmp'), FAKE_MODE: mode };
    const child = spawn(process.execPath, ['-e', script], { env, stdio: 'inherit' });
    return { child, exit: new Promise((resolve) => child.on('exit', (code) => resolve(code))) };
}

async function until(check) {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(check()).toBe(true);
}

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function expectUntouched(dir) {
    expect(fs.readFileSync(path.join(dir, 'custom', 'storybook.requires.ts'), 'utf8')).toBe('mine');
    expect(fs.existsSync(path.join(dir, 'custom', 'storybook.requires.js'))).toBe(false);
    expect(fs.readdirSync(path.join(dir, 'tmp'))).toEqual([]);
}

posix('the project is left as it was', () => {
    test.each([['SIGINT', 130], ['SIGTERM', 143]])('%s during the export', async (signal, code) => {
        const dir = setup();
        const { child, exit } = start(dir);
        const pidFile = path.join(dir, 'pid');
        await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '');
        child.kill(signal);
        expect(await exit).toBe(code);
        expectUntouched(dir);
        const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
        await until(() => !alive(grandchild));
    }, 30000);

    test('when the export fails', async () => {
        const dir = setup();
        expect(await start(dir, 'fail').exit).toBe(7);
        expectUntouched(dir);
    }, 30000);
});
