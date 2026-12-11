// Own only the test tab, temporary tunnel/forward and saved display settings.
// SSH and Android wireless debugging must already be authorized.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import net from 'node:net';

const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
export async function bounded(promise, milliseconds, label) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(label + ' timed out')), milliseconds);
        })]);
    } finally { clearTimeout(timer); }
}

export class AndroidBrowserSession {
    constructor(config, checkpoint = () => {}) {
        assert.ok(config.ssh_config && config.host && config.serial);
        assert.match(config.host, /^[a-zA-Z0-9_.-]+$/);
        this.config = config;
        this.remotePort = config.remote_port || 9222;
        assert.ok(Number.isInteger(this.remotePort) && this.remotePort > 1024 && this.remotePort < 65536);
        this.ssh = config.ssh || 'ssh';
        this.sshArgs = ['-F', config.ssh_config, '-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes'];
        this.report = { settings_restored: false, cleanup_errors: [] };
        this.checkpoint = checkpoint;
    }
    adb(...args) {
        return execFileSync(this.ssh, [...this.sshArgs, this.config.host,
            ['adb', '-s', this.config.serial, ...args].map(quote).join(' ')],
        { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim();
    }
    foreground() {
        const component = this.config.chrome_activity || 'com.android.chrome/com.google.android.apps.chrome.Main';
        this.adb('shell', 'am', 'start', '--windowingMode', '1', '-n', component,
            '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER');
    }
    systemSettings() {
        return Object.fromEntries(this.adb('shell', 'settings', 'list', 'system').split(/\r?\n/)
            .filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    }
    health() {
        const battery = this.adb('shell', 'dumpsys', 'battery');
        const thermal = this.adb('shell', 'dumpsys', 'thermalservice');
        return { at: Date.now(), battery_c: Number(battery.match(/temperature: (\d+)/)?.[1]) / 10,
            thermal_status: Number(thermal.match(/Thermal Status: (\d+)/)?.[1]) };
    }
    async open(chromium) {
        assert.equal(this.adb('get-state'), 'device', 'Authorized ADB device required');
        assert.match(this.adb('shell', 'dumpsys', 'window', 'policy'), /\bshowing=false\b/, 'Unlock the device before testing');
        const system = this.systemSettings();
        const original = { fixed: this.adb('shell', 'wm', 'fixed-to-user-rotation') };
        assert.match(original.fixed, /^(default|enabled|disabled|enabled_if_no_auto_rotation)$/);
        for (const name of ['user_rotation', 'accelerometer_rotation', 'screen_off_timeout']) {
            assert.match(system[name], /^\d+$/);
            original[name] = system[name];
        }
        this.report.original_settings = original;
        this.report.model = this.adb('shell', 'getprop', 'ro.product.model');
        this.report.before = this.health();
        this.checkpoint(); // Persist recovery data before the first mutation.
        this.settingsChanged = true;
        this.adb('shell', 'wm', 'user-rotation', 'lock', '1');
        this.adb('shell', 'wm', 'fixed-to-user-rotation', 'enabled');
        this.adb('shell', 'settings', 'put', 'system', 'screen_off_timeout', '3600000');
        const forward = `tcp:${this.remotePort}`;
        const forwards = this.adb('forward', '--list').split(/\r?\n/).map(line => line.split(/\s+/));
        const existing = forwards.find(parts => parts[1] === forward);
        if (existing) {
            assert.deepEqual(existing, [this.config.serial, forward, 'localabstract:chrome_devtools_remote'], 'CDP port belongs to another forward');
        } else {
            this.adb('forward', '--no-rebind', forward, 'localabstract:chrome_devtools_remote');
            this.ownsForward = true;
        }
        const reservation = net.createServer();
        await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve); });
        const localPort = reservation.address().port;
        await new Promise(resolve => reservation.close(resolve));
        this.endpoint = `http://127.0.0.1:${localPort}`;
        let tunnelError = '';
        this.tunnel = spawn(this.ssh, [...this.sshArgs, '-N', '-o', 'ExitOnForwardFailure=yes',
            '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-L',
            `127.0.0.1:${localPort}:127.0.0.1:${this.remotePort}`, this.config.host],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        this.tunnel.on('error', error => { tunnelError = String(error); });
        this.tunnel.stderr.on('data', data => { tunnelError = (tunnelError + data).slice(-4096); });
        this.foreground();
        let version;
        const deadline = Date.now() + 25000;
        while (!version && Date.now() < deadline) {
            assert.equal(this.tunnel.exitCode, null, 'SSH tunnel stopped: ' + tunnelError);
            try {
                const response = await fetch(this.endpoint + '/json/version', { signal: AbortSignal.timeout(2000) });
                assert.ok(response.ok);
                version = await response.json();
            } catch { await new Promise(resolve => setTimeout(resolve, 250)); }
        }
        assert.ok(version?.webSocketDebuggerUrl, 'Chrome debugging endpoint unavailable: ' + tunnelError);
        this.report.browser = version.Browser;
        const ws = new URL(version.webSocketDebuggerUrl);
        ws.host = `127.0.0.1:${localPort}`;
        this.browser = await chromium.connectOverCDP(ws.href, { noDefaults: true, timeout: 25000 });
        this.page = await bounded(this.browser.contexts()[0].newPage(), 25000, 'Create device tab');
        this.foreground();
        await bounded(this.page.bringToFront(), 15000, 'Foreground device tab');
        this.foreground();
        this.report.viewport_emulated = false;
        return this.page;
    }
    async close() {
        const attempt = async operation => {
            try { await operation(); } catch (error) { this.report.cleanup_errors.push(String(error)); }
        };
        if (this.page) await attempt(() => bounded(this.page.close(), 10000, 'Close owned device tab'));
        // CDP-connected browser.close disconnects the transport; it does not quit Chrome.
        if (this.browser) await attempt(() => bounded(this.browser.close(), 10000, 'Disconnect CDP'));
        if (this.tunnel) this.tunnel.kill();
        if (this.ownsForward) await attempt(() => this.adb('forward', '--remove', `tcp:${this.remotePort}`));
        if (this.settingsChanged) {
            const original = this.report.original_settings;
            await attempt(() => this.adb('shell', 'wm', 'fixed-to-user-rotation', original.fixed));
            for (const name of ['user_rotation', 'accelerometer_rotation', 'screen_off_timeout']) {
                await attempt(() => this.adb('shell', 'settings', 'put', 'system', name, original[name]));
            }
            await attempt(() => {
                assert.equal(this.adb('shell', 'wm', 'fixed-to-user-rotation'), original.fixed);
                const restored = this.systemSettings();
                for (const name of ['user_rotation', 'accelerometer_rotation', 'screen_off_timeout']) assert.equal(restored[name], original[name]);
                this.report.settings_restored = true;
            });
            await attempt(() => { this.report.after = this.health(); });
        }
        this.checkpoint();
    }
}
