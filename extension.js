const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');

const ENV_VAR = 'CLAUDE_CONFIG_DIR';
const VIEW_ID = 'claudeAccounts.usage';
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CACHE_MS = 60 * 1000;
const REFRESH_MS = 5 * 60 * 1000;
const ERROR_REFRESH_MS = 30 * 1000;
const RETRY_DELAYS_MS = [1000, 4000];
const KEYCHAIN_NOT_FOUND = 44;
const WINDOWS = [['five_hour', '5-hour'], ['seven_day', '7-day']];
const home = () => os.homedir();
const defaultDir = () => path.join(home(), '.claude');

const settings = () => vscode.workspace.getConfiguration('claudeCode');
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
// path.relative() ignores case on Windows, where C:\Users and c:\users are the same directory.
const sameDir = (a, b) => path.relative(a, b) === '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let log;

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return undefined;
    }
}

function emailOf(dir) {
    // The default account keeps .claude.json in the home directory, not in ~/.claude.
    const file = dir === defaultDir() ? path.join(home(), '.claude.json') : path.join(dir, '.claude.json');
    return readJson(file)?.oauthAccount?.emailAddress;
}

function discoverDirs() {
    const extra = fs.readdirSync(home())
        .filter((name) => name.startsWith('.claude-'))
        .map((name) => path.join(home(), name))
        .filter((dir) => ['.credentials.json', '.claude.json'].some((file) => fs.existsSync(path.join(dir, file))));
    return [defaultDir(), ...extra];
}

function currentDir() {
    const entry = (settings().get('environmentVariables') ?? []).find((env) => env.name === ENV_VAR);
    return entry?.value ? path.resolve(entry.value.replace(/^~/, home())) : defaultDir();
}

async function switchTo(dir) {
    const inspected = settings().inspect('environmentVariables');
    if (inspected.workspaceValue !== undefined || inspected.workspaceFolderValue !== undefined) {
        vscode.window.showWarningMessage('claudeCode.environmentVariables is set in this workspace and overrides the account switch.');
    }
    const env = (inspected.globalValue ?? []).filter((entry) => entry.name !== ENV_VAR);
    if (dir !== defaultDir()) {
        env.push({ name: ENV_VAR, value: dir });
    }
    await settings().update('environmentVariables', env, vscode.ConfigurationTarget.Global);
}

// fetch() only says "fetch failed": the socket error (ETIMEDOUT, ENOTFOUND, ...) is on its cause.
function describeError(error) {
    const cause = error?.cause;
    return cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message ?? error?.name ?? String(error);
}

// Claude Code names the item after its config directory, except for the default account.
function keychainService(dir) {
    const hash = crypto.createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8);
    return `Claude Code-credentials${dir === defaultDir() ? '' : `-${hash}`}`;
}

function keychainAccount() {
    const user = process.env.USER || os.userInfo().username;
    return /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
}

function readKeychain(dir) {
    const args = ['find-generic-password', '-a', keychainAccount(), '-w', '-s', keychainService(dir)];
    return new Promise((resolve, reject) => {
        execFile('/usr/bin/security', args, { timeout: 15000 }, (error, stdout) => {
            if (error && error.code !== KEYCHAIN_NOT_FOUND) {
                // Not the error itself: keep whatever the command printed out of the log.
                reject(new Error(`security exited with ${error.code ?? error.signal}`));
                return;
            }
            try {
                resolve(error ? undefined : JSON.parse(stdout));
            } catch {
                reject(new Error('unreadable Keychain item'));
            }
        });
    });
}

// macOS keeps logins in the Keychain and only falls back to the file, which may be a stale leftover.
async function readOauth(dir) {
    const stored = process.platform === 'darwin' ? await readKeychain(dir) : undefined;
    return (stored ?? readJson(path.join(dir, '.credentials.json')))?.claudeAiOauth;
}

// Never refreshes the token: that may rotate it and log the CLI out of this account.
// Network errors and 5xx are retried, and marked transient so the view keeps the last good usage.
async function fetchUsage(dir) {
    let oauth;
    try {
        oauth = await readOauth(dir);
    } catch (error) {
        log.warn(`${dir}: ${error.message}`);
        return { error: 'Could not read the login from the Keychain. Unlock it and refresh.', transient: true };
    }
    if (!oauth?.accessToken) {
        return { error: 'Not signed in.' };
    }
    if (oauth.expiresAt <= Date.now()) {
        return { error: 'Login token expired. Switch to this account and send a message to renew it.' };
    }
    let failure;
    for (const delay of [0, ...RETRY_DELAYS_MS]) {
        await sleep(delay);
        try {
            const response = await fetch(USAGE_URL, {
                headers: { Authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
                signal: AbortSignal.timeout(15000),
            });
            if (response.status === 401) {
                return { error: 'Login token rejected. Switch to this account and send a message to renew it.' };
            }
            if (response.status === 429) {
                return { error: 'Rate limited. Try again shortly.', transient: true };
            }
            if (response.status >= 500) {
                failure = `Usage service error (HTTP ${response.status}).`;
                log.warn(`${dir}: HTTP ${response.status}`);
                continue;
            }
            if (!response.ok) {
                return { error: `Usage request failed (HTTP ${response.status}).` };
            }
            return { usage: await response.json(), fetchedAt: Date.now() };
        } catch (error) {
            if (error instanceof SyntaxError) {
                return { error: 'The usage service sent an invalid response.' };
            }
            failure = `Could not reach the usage service (${describeError(error)}).`;
            log.warn(`${dir}: ${error?.stack ?? error}`, error?.cause ?? '');
        }
    }
    return { error: failure, transient: true };
}

function formatReset(resetsAt) {
    const reset = Date.parse(resetsAt);
    if (!Number.isFinite(reset)) {
        return '';
    }
    const minutes = Math.max(0, Math.round((reset - Date.now()) / 60000));
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes / 60) % 24;
    return `resets in ${days ? `${days}d ` : ''}${days || hours ? `${hours}h ` : ''}${minutes % 60}m`;
}

function renderWindow(label, usageWindow) {
    if (typeof usageWindow?.utilization !== 'number') {
        return '';
    }
    const percent = Math.min(100, Math.max(0, usageWindow.utilization));
    const level = percent >= 90 ? 'high' : percent >= 70 ? 'mid' : 'low';
    return `<div class="row"><span>${label}</span><span>${Math.round(percent)}%</span></div>
        <div class="track"><div class="fill ${level}" style="width:${percent}%"></div></div>
        <div class="reset">${escapeHtml(formatReset(usageWindow.resets_at))}</div>`;
}

function renderAccount(dir, active, result) {
    const stale = result?.stale
        ? `<div class="error">${escapeHtml(result.stale)} Showing usage from ${escapeHtml(new Date(result.fetchedAt).toLocaleTimeString())}.</div>`
        : '';
    const body = result?.usage
        ? (WINDOWS.map(([key, label]) => renderWindow(label, result.usage[key])).join('') || '<div class="reset">No usage data.</div>') + stale
        : result?.error
            ? `<div class="error">${escapeHtml(result.error)}</div>`
            : '<div class="reset">Loading…</div>';
    const action = active ? '<span class="badge">Active</span>' : '';
    return `<section class="${active ? 'active' : ''}" data-dir="${escapeHtml(dir)}" tabindex="0" role="button">
        <div class="row head"><strong title="${escapeHtml(dir)}">${escapeHtml(emailOf(dir) ?? path.basename(dir))}</strong>${action}</div>
        ${body}
    </section>`;
}

function renderPage(accounts, updatedAt) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const updated = updatedAt ? `<div class="reset">Updated ${escapeHtml(new Date(updatedAt).toLocaleTimeString())}</div>` : '';
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
    body { padding: 8px 12px; color: var(--vscode-foreground); font-size: var(--vscode-font-size); }
    section { padding: 10px 12px; margin: 0 -12px; border-bottom: 1px solid var(--vscode-panel-border); cursor: pointer; }
    section:hover { background: var(--vscode-list-hoverBackground); }
    section.active { cursor: default; background: var(--vscode-list-activeSelectionBackground); border-left: 3px solid var(--vscode-focusBorder); padding-left: 9px; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 8px; }
    .head { margin-top: 0; }
    strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .track { height: 6px; margin-top: 4px; border-radius: 3px; background: var(--vscode-editorWidget-border); overflow: hidden; }
    .fill { height: 100%; }
    .low { background: var(--vscode-progressBar-background); }
    .mid { background: var(--vscode-editorWarning-foreground); }
    .high { background: var(--vscode-errorForeground); }
    .reset { margin-top: 4px; font-size: 0.9em; color: var(--vscode-descriptionForeground); }
    .error { margin-top: 8px; color: var(--vscode-errorForeground); }
    .badge { font-size: 0.85em; font-weight: 600; color: var(--vscode-focusBorder); }
</style>
</head>
<body>
${accounts}
${updated}
<script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.addEventListener('click', (event) => {
        const section = event.target.closest('section[data-dir]');
        if (section && !section.classList.contains('active')) {
            vscode.postMessage({ type: 'switch', dir: section.dataset.dir });
        }
    });
    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') {
            return;
        }
        const section = event.target.closest('section[data-dir]');
        if (section && !section.classList.contains('active')) {
            event.preventDefault();
            vscode.postMessage({ type: 'switch', dir: section.dataset.dir });
        }
    });
</script>
</body>
</html>`;
}

class UsageView {
    results = new Map();
    updatedAt = 0;
    requestId = 0;

    resolveWebviewView(view) {
        this.view = view;
        view.webview.options = { enableScripts: true };
        view.webview.onDidReceiveMessage(async (message) => {
            if (message.type === 'switch' && discoverDirs().includes(message.dir)) {
                await switchTo(message.dir);
            }
        });
        view.onDidChangeVisibility(() => {
            if (view.visible) {
                this.refresh();
            }
        });
        view.onDidDispose(() => {
            clearTimeout(this.timer);
            this.view = undefined;
        });
        this.render();
        this.refresh();
    }

    render() {
        if (this.view) {
            const current = currentDir();
            const accounts = discoverDirs().map((dir) => renderAccount(dir, sameDir(dir, current), this.results.get(dir))).join('');
            this.view.webview.html = renderPage(accounts, this.updatedAt);
        }
    }

    hasErrors() {
        return [...this.results.values()].some((result) => result.error || result.stale);
    }

    async refresh(force = false) {
        if (!force && Date.now() - this.updatedAt < CACHE_MS && !this.hasErrors()) {
            return;
        }
        const id = ++this.requestId;
        const dirs = discoverDirs();
        const results = await Promise.all(dirs.map(fetchUsage));
        if (id !== this.requestId) {
            return;
        }
        this.results = new Map(dirs.map((dir, index) => {
            const result = results[index];
            const previous = this.results.get(dir);
            // A blip of the network should not wipe usage that was fine a minute ago.
            if (result.transient && previous?.usage) {
                return [dir, { usage: previous.usage, fetchedAt: previous.fetchedAt, stale: result.error }];
            }
            return [dir, result];
        }));
        this.updatedAt = Date.now();
        this.render();
        this.schedule();
    }

    // Refreshes on a timer while the view is shown, sooner after a failure; a hidden view refreshes when shown again.
    schedule() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            if (this.view?.visible) {
                this.refresh(true);
            }
        }, this.hasErrors() ? ERROR_REFRESH_MS : REFRESH_MS);
    }
}

function activate(context) {
    log = vscode.window.createOutputChannel('Claude Accounts', { log: true });
    const usageView = new UsageView();
    context.subscriptions.push(
        log,
        { dispose: () => clearTimeout(usageView.timer) },
        vscode.window.registerWebviewViewProvider(VIEW_ID, usageView),
        vscode.commands.registerCommand('claudeAccounts.refresh', () => usageView.refresh(true)),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('claudeCode.environmentVariables')) {
                usageView.render();
            }
        }),
    );
}

module.exports = { activate };
