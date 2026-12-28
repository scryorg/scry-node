/**
 * Run a command in its own process group without blocking the event loop, so that signals
 * are handled while it runs and the whole tree (npx, expo, Metro workers) can be stopped.
 */
const { spawn, spawnSync } = require('child_process');

const KILL_AFTER_MS = 5000;
const OUTPUT_LIMIT = 1024 * 1024;

function killTree(child, signal) {
    try {
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- Windows' own taskkill
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        else process.kill(-child.pid, signal);
    } catch {
        /* already gone */
    }
}

/** @returns {Promise<{status:number|null, stdout:string, stderr:string}>} status null: not started, killed or timed out */
function runGroup(cmd, args, { cwd, env, timeoutMs, abort }) {
    return new Promise((resolve) => {
        const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
        const out = { stdout: '', stderr: '' };
        for (const name of ['stdout', 'stderr']) {
            child[name].setEncoding('utf8');
            child[name].on('data', (chunk) => {
                out[name] = (out[name] + chunk).slice(-OUTPUT_LIMIT);
            });
        }
        const timers = [];
        let stopped = false;
        const stop = () => {
            if (stopped || !child.pid) return;
            stopped = true;
            killTree(child, 'SIGTERM');
            timers.push(setTimeout(() => killTree(child, 'SIGKILL'), KILL_AFTER_MS));
        };
        timers.push(setTimeout(stop, timeoutMs));
        if (abort) abort.addEventListener('abort', stop, { once: true });
        const done = (status) => {
            timers.forEach(clearTimeout);
            if (abort) abort.removeEventListener('abort', stop);
            // Nothing of the group may write into the project after this.
            if (stopped) killTree(child, 'SIGKILL');
            resolve({ status: stopped ? null : status, ...out });
        };
        child.on('error', (error) => {
            out.stderr += error.message;
            done(null);
        });
        // A grandchild that keeps the pipes open would hold back 'close' forever.
        child.on('exit', () => timers.push(setTimeout(() => killTree(child, 'SIGKILL'), KILL_AFTER_MS)));
        child.on('close', (code) => done(code));
    });
}

module.exports = { runGroup };
