import * as vscode from 'vscode';
import * as path from 'path';
import * as child_process from 'child_process';
import * as fs from 'fs';

// 2026-03-29 v5.1.0 UIAutomation架构 — 从CDP回归UIAutomation直接按钮检测 //***
// UIAutomation能看到Antigravity的"Run"/"Accept"等按钮并支持InvokePattern，无需CDP端口

let isEnabled = false;
let statusBarItem: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel;
let psProcess: child_process.ChildProcess | undefined;
let extensionContext: vscode.ExtensionContext;
/* 2026-10-05：扫描会话拥有独立状态与可取消重启，避免旧进程事件污染新实例。 */
let isActive = false;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
/* 2026-10-20：启动必须收到就绪或等待接管的握手，活着但挂起的子进程不能永久显示 STARTING。 */
let startupTimer: ReturnType<typeof setTimeout> | undefined;
let scannerState: 'starting' | 'waiting' | 'ready' | 'retrying' | undefined;
let startAfterTrust = false; // 2026-10-07：用户停止时取消尚未授信的自动启动。

// 2026-07-28 运行参数集中读取，避免启动/重启/状态栏各自散落默认值 //***
interface AutoAcceptConfig {
    autoStart: boolean;
    pollMs: number;
    cooldownMs: number;
    restoreCursor: boolean;
    showNotifications: boolean;
}

function log(emoji: string, message: string) {
    const ts = new Date().toTimeString().slice(0, 8);
    outputChannel.appendLine(`[${ts}] ${emoji} ${message}`);
}

export function activate(context: vscode.ExtensionContext) {
    isActive = true; // 2026-10-05
    extensionContext = context;
    outputChannel = vscode.window.createOutputChannel('Antigravity Auto Accept');
    context.subscriptions.push(outputChannel); // 2026-10-05
    log('🚀', `Antigravity Auto Accept ${context.extension?.packageJSON.version ?? ''} (UIAutomation) activating...`); // 2026-10-05

    // 状态栏按钮
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = 'antigravity-auto-accept.toggle';
    statusBarItem.tooltip = 'Antigravity Auto Accept — Click to toggle ON/OFF';
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);

    // 注册命令
    const toggleCmd = vscode.commands.registerCommand('antigravity-auto-accept.toggle', () => {
        isEnabled = !isEnabled;
        updateStatusBar();
        if (isEnabled) {
            startAutoClicker();
            if (isEnabled) { notify('Antigravity Auto Accept: ON'); } // 2026-10-05
        } else {
            stopAutoClicker();
            notify('Antigravity Auto Accept: OFF');
        }
    });

    const startCmd = vscode.commands.registerCommand('antigravity-auto-accept.start', () => {
        if (!isEnabled) {
            isEnabled = true;
            updateStatusBar();
            startAutoClicker();
        }
        if (isEnabled) { notify('Antigravity Auto Accept started.'); } // 2026-10-05
    });

    const stopCmd = vscode.commands.registerCommand('antigravity-auto-accept.stop', () => {
        isEnabled = false;
        updateStatusBar();
        stopAutoClicker();
        notify('Antigravity Auto Accept stopped.');
    });

    const restartCmd = vscode.commands.registerCommand('antigravity-auto-accept.restart', () => {
        if (!isEnabled) {
            isEnabled = true;
            updateStatusBar();
            startAutoClicker();
            if (isEnabled) { notify('Antigravity Auto Accept started.'); } // 2026-10-05
            return;
        }
        restartAutoClicker('manual restart');
        notify('Antigravity Auto Accept restarted.');
    });

    const showOutputCmd = vscode.commands.registerCommand('antigravity-auto-accept.showOutput', () => {
        outputChannel.show(true);
    });

    let config = getConfig(); // 2026-11-19：保存上次生效配置，用于识别无需重启的修改。
    const configWatcher = vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('antigravityAutoAccept')) { return; }
        /* 2026-11-19：按实际运行值比较，取整、限幅或回退后相同的设置无需中断扫描。 */
        const previous = config;
        config = getConfig();
        updateStatusBar(config);
        /* 2026-10-07：展示和下次激活选项不影响当前扫描，只有运行参数变化才重启。 */
        if (isEnabled && (previous.pollMs !== config.pollMs || previous.cooldownMs !== config.cooldownMs
            || previous.restoreCursor !== config.restoreCursor)) {
            restartAutoClicker('settings changed');
        }
    });

    /* 2026-10-05：首次授予工作区信任后重新检查自动启动条件，受限模式中不运行扫描器。 */
    const trustWatcher = vscode.workspace.onDidGrantWorkspaceTrust(() => {
        if (isActive && startAfterTrust && !isEnabled && getConfig().autoStart) { // 2026-10-07
            isEnabled = true;
            startAutoClicker();
        }
    });

    context.subscriptions.push(toggleCmd, startCmd, stopCmd, restartCmd, showOutputCmd, configWatcher, trustWatcher);

    // 自动启动
    /* 2026-11-19：激活和状态栏使用同一份配置。 */
    isEnabled = config.autoStart;
    updateStatusBar(config);
    if (isEnabled) {
        startAutoClicker();
    } else {
        log('ℹ️', 'Auto start disabled by setting.');
    }
}

function startAutoClicker() {
    /* 2026-10-05：仅在 Windows Antigravity 的可信工作区启动，卸载后的遗留命令不再创建进程。 */
    if (!isActive) { isEnabled = false; return; }
    if (!isEnabled) { return; }
    if (psProcess) { return; }
    const unavailableReason = process.platform !== 'win32'
        ? 'UIAutomation requires Windows.'
        : !/^antigravity(?: ide)?\.exe$/i.test(path.win32.basename(process.execPath))
            ? 'This extension only runs inside Antigravity IDE.'
            : !vscode.workspace.isTrusted ? 'Workspace trust is required before auto-accept can start.' : undefined;
    if (unavailableReason) {
        startAfterTrust = !vscode.workspace.isTrusted; // 2026-10-07：记录被信任边界暂缓的启动意图。
        log('ℹ️', unavailableReason);
        isEnabled = false;
        scannerState = undefined;
        updateStatusBar();
        return;
    }
    startAfterTrust = false; // 2026-10-07：已通过宿主边界，无须等待后续信任事件。
    if (restartTimer !== undefined) { clearTimeout(restartTimer); restartTimer = undefined; }

    const config = getConfig();
    const scriptPath = extensionContext.asAbsolutePath(path.join('src', 'autoClicker.ps1'));
    if (!fs.existsSync(scriptPath)) {
        log('❌', `PowerShell scanner not found: ${scriptPath}`);
        vscode.window.showErrorMessage('Antigravity Auto Accept: autoClicker.ps1 is missing from the extension package.');
        isEnabled = false;
        updateStatusBar();
        return;
    }

    log('🔄', `Starting UIAutomation scanner: ${scriptPath}`);
    log('⚙️', `Settings: poll=${config.pollMs}ms, cooldown=${config.cooldownMs}ms, restoreCursor=${config.restoreCursor}`);

    /* 2026-10-05：Windows PowerShell 5 显式按 UTF-8 加载中文规则，并把安装路径作为字面量传递。 */
    const scannerCommand = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); `
        + `& ([scriptblock]::Create([IO.File]::ReadAllText('${scriptPath.replace(/'/g, "''")}', [Text.Encoding]::UTF8))) `
        + `-PollMs ${config.pollMs} -CooldownMs ${config.cooldownMs} -RestoreCursor '${config.restoreCursor}' `
        + `-ParentProcessId ${process.pid} -HostExecutablePath '${process.execPath.replace(/'/g, "''")}'`;
    let scannerProcess: child_process.ChildProcess;
    try {
        /* 2026-10-24：x64 宿主优先使用系统 x86 PowerShell 降低等待者内存；仅接受本地绝对系统目录，缺失时保持原启动方式。 */
        let powershellExecutable = 'powershell.exe';
        const systemRoot = process.env.SystemRoot;
        if (process.arch === 'x64' && systemRoot && /^[a-z]:[\\/]/i.test(systemRoot)
            && !/[<>:"|?*\x00-\x1f]/.test(systemRoot.slice(2)) && !systemRoot.split(/[\\/]/).includes('..')) {
            const systemPowerShell = path.win32.join(systemRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            if (fs.existsSync(systemPowerShell)) { powershellExecutable = systemPowerShell; }
        }
        scannerProcess = child_process.spawn(powershellExecutable, [
            '-NoProfile',
            '-NonInteractive',
            '-OutputFormat', 'Text',
            '-ExecutionPolicy', 'Bypass',
            '-EncodedCommand', Buffer.from(scannerCommand, 'utf16le').toString('base64'),
        ], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log('❌', `Failed to start PowerShell scanner: ${message}`);
        isEnabled = false;
        scannerState = undefined;
        updateStatusBar();
        vscode.window.showErrorMessage(`Antigravity Auto Accept failed to start: ${message}`);
        return;
    }
    psProcess = scannerProcess;
    scannerState = 'starting';
    updateStatusBar();
    /* 2026-10-22：初次启动和等待后接管共用原一分钟上限，真正等锁不计超时；旧回调仍绑定本次进程。 */
    const armStartupTimer = () => {
        if (startupTimer !== undefined) { clearTimeout(startupTimer); }
        startupTimer = setTimeout(() => {
            if (psProcess !== scannerProcess || !isActive || !isEnabled) { return; }
            startupTimer = undefined;
            log('⚠️', 'Scanner startup timed out after 60s; restarting.');
            restartAutoClicker('startup timeout');
        }, 60_000);
    };
    armStartupTimer();
    let initializationStarted = false; // 2026-10-22：重复初始化协议或迟到等待标记不能延长初始化截止时间。
    let stdoutBuffer = '';
    let hasExited = false; // 2026-10-07：进程退出后只接收管道尾部诊断，直到 close。
    scannerProcess.stdout?.setEncoding('utf8');
    scannerProcess.stderr?.setEncoding('utf8');

    /* 2026-10-05：只接收当前扫描器的协议，分段输出由当前进程自己的缓冲区拼接。 */
    scannerProcess.stdout?.on('data', (data: Buffer | string) => {
        if ((psProcess !== scannerProcess && !hasExited) || !isActive || !isEnabled) { return; } // 2026-10-07
        stdoutBuffer += data.toString();
        const parts = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = parts.pop() ?? '';
        const lines = parts.filter(l => l.trim());
        for (const line of lines) {
            /* 2026-10-07：死亡实例输出明确标识为收尾诊断，READY/WAITING 等旧协议不能更新当前状态。 */
            if (hasExited) {
                log('📡', `Exited scanner: ${line.trim()}`);
                continue;
            }
            /* 2026-10-20：等待单实例锁是正常存活状态，收到任一完整握手即取消启动截止时间。 */
            /* 2026-10-20：握手必须占完整一行；错误或按钮名称中的标记不能伪造就绪并撤销启动恢复。 */
            const protocolLine = line.trimStart();
            const handshake = protocolLine.trimEnd();
            /* 2026-10-22：拿锁后先恢复初始化恢复能力；初次启动沿用已有截止时间，重复标记不续期。 */
            if (handshake === '___SCANNER_INITIALIZING___') {
                if (!initializationStarted && (scannerState === 'waiting' || scannerState === 'starting')) {
                    initializationStarted = true;
                    if (scannerState === 'waiting') { armStartupTimer(); }
                    scannerState = 'starting';
                    updateStatusBar();
                    log('ℹ️', 'Scanner owns the desktop session; initializing.');
                }
                continue;
            }
            if (initializationStarted && ['___SCANNER_WAITING___', '___ALREADY_RUNNING___'].includes(handshake)) {
                log('📡', line.trim());
                continue;
            }
            if (['___AUTOCLICK_READY___', '___SCANNER_WAITING___', '___ALREADY_RUNNING___'].includes(handshake)) {
                if (startupTimer !== undefined) { clearTimeout(startupTimer); startupTimer = undefined; }
            }
            /* 2026-10-20：带载荷的事件只认行首，并保留后续同名标记，避免普通日志冒充批准或截断诊断。 */
            if (protocolLine.startsWith('___CLICK_INVOKE___:')) {
                const btnName = protocolLine.slice('___CLICK_INVOKE___:'.length);
                log('✅', `Auto-accepted (Invoke): "${btnName}"`);
            } else if (protocolLine.startsWith('___CLICK_PHYSICAL___:')) {
                const info = protocolLine.slice('___CLICK_PHYSICAL___:'.length);
                log('✅', `Auto-accepted (Physical): "${info}"`);
            } else if (handshake === '___AUTOCLICK_READY___') {
                initializationStarted = false; // 2026-10-22：就绪后仍沿用既有正常运行与锁等待协议。
                log('✅', 'UIAutomation scanner ready');
                scannerState = 'ready';
                updateStatusBar();
            } else if (handshake === '___SCANNER_WAITING___' || handshake === '___ALREADY_RUNNING___') {
                scannerState = 'waiting';
                updateStatusBar();
                log('ℹ️', 'Another scanner owns the desktop session; waiting to take over when it stops.');
            } else if (protocolLine.startsWith('___ERROR___:')) {
                const err = protocolLine.slice('___ERROR___:'.length);
                // UIAutomation错误通常是暂时性的，只在debug时显示
                if (err && !err.includes('Operation is not valid')) {
                    log('⚠️', `Scanner: ${err}`);
                }
            } else if (line.trim()) {
                log('📡', line.trim());
            }
        }
    });

    scannerProcess.stderr?.on('data', (data: Buffer | string) => {
        if ((psProcess !== scannerProcess && !hasExited) || !isActive || !isEnabled) { return; } // 2026-10-07
        const msg = data.toString().trim();
        if (msg) {
            log('❌', `${hasExited ? 'Exited scanner error' : 'PowerShell error'}: ${msg}`); // 2026-10-07
        }
    });

    /* 2026-10-07：close 后停止收尾，保留退出前后没有换行的最后一条诊断。 */
    scannerProcess.on('close', () => {
        if (hasExited && isActive && isEnabled && stdoutBuffer.trim()) {
            log('📡', `Exited scanner: ${stdoutBuffer.trim()}`);
        }
        hasExited = false;
        stdoutBuffer = '';
    });

    /* 2026-10-07：管道错误由当前扫描器接管，避免未处理事件中断宿主，旧实例错误不影响新会话。 */
    const handleStreamError = (error: Error) => {
        if (psProcess !== scannerProcess || !isActive) { return; }
        log('❌', `Scanner output failed: ${error.message}`);
        restartAutoClicker('scanner output failed');
    };
    scannerProcess.stdout?.on('error', handleStreamError);
    scannerProcess.stderr?.on('error', handleStreamError);

    /* 2026-10-05：退出只释放所属实例，异常重启可由停止、配置重启或卸载取消。 */
    scannerProcess.on('exit', (code) => {
        if (psProcess !== scannerProcess || !isActive) { return; }
        if (startupTimer !== undefined) { clearTimeout(startupTimer); startupTimer = undefined; } // 2026-10-20
        hasExited = true; // 2026-10-07：exit 不代表 stdout/stderr 已全部关闭。
        log('⏹️', `Scanner process exited (code: ${code})`);
        psProcess = undefined;
        // 如果仍启用则自动重启
        if (isEnabled) {
            scannerState = 'retrying';
            updateStatusBar();
            log('🔄', 'Restarting scanner in 3s...');
            restartTimer = setTimeout(() => {
                restartTimer = undefined;
                if (isActive && isEnabled && !psProcess) { startAutoClicker(); }
            }, 3000);
        }
    });

    scannerProcess.on('error', (error) => {
        if (psProcess !== scannerProcess || !isActive) { return; } // 2026-10-05
        if (startupTimer !== undefined) { clearTimeout(startupTimer); startupTimer = undefined; } // 2026-10-20
        log('❌', `Failed to start PowerShell scanner: ${error.message}`);
        psProcess = undefined;
        scannerState = undefined; // 2026-10-05
        isEnabled = false;
        updateStatusBar();
        vscode.window.showErrorMessage(`Antigravity Auto Accept failed to start: ${error.message}`);
    });
}

function stopAutoClicker() {
    startAfterTrust = false; // 2026-10-07：停止同时撤销尚未授信的启动意图。
    /* 2026-10-05：先撤销计时器和实例所有权，再结束进程，异步 exit 不再修改后续实例。 */
    if (restartTimer !== undefined) { clearTimeout(restartTimer); restartTimer = undefined; }
    if (startupTimer !== undefined) { clearTimeout(startupTimer); startupTimer = undefined; } // 2026-10-20
    scannerState = undefined;
    if (psProcess) {
        log('⏹️', 'Stopping scanner...');
        const stoppedProcess = psProcess;
        psProcess = undefined;
        stoppedProcess.kill();
    }
}

function restartAutoClicker(reason: string) {
    log('🔄', `Restarting scanner (${reason})...`);
    stopAutoClicker();
    if (isEnabled) {
        /* 2026-10-05：配置变化与手动重启共用可取消计时器，连续变化只启动最后一次配置。 */
        scannerState = 'retrying';
        updateStatusBar();
        restartTimer = setTimeout(() => {
            restartTimer = undefined;
            if (isActive && isEnabled && !psProcess) { startAutoClicker(); }
        }, 300);
    }
}

// 2026-07-28 状态栏直接展示当前扫描节奏，减少必须打开日志排查的成本 //***
function updateStatusBar(config = getConfig()) { // 2026-11-19：配置事件传入已读取的值。
    if (isEnabled) {
        /* 2026-10-05：只有收到 READY 才显示 ON，等待接管与重启期间显示实际状态。 */
        const state = scannerState === 'ready' ? 'ON' : (scannerState ?? 'starting').toUpperCase();
        statusBarItem.text = `${scannerState === 'waiting' ? '⏳' : '⚡'} AutoAccept: ${state}`;
        statusBarItem.tooltip = `Antigravity Auto Accept: ${state}\nPoll: ${config.pollMs}ms · Cooldown: ${config.cooldownMs}ms\nClick to toggle OFF`;
        statusBarItem.backgroundColor = undefined;
    } else {
        statusBarItem.text = '✕ AutoAccept: OFF';
        statusBarItem.tooltip = 'Antigravity Auto Accept: OFF\nClick to toggle ON';
        statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
}

// 2026-07-28 配置入口统一做范围钳制，防止错误设置把后台扫描拖死 //***
function getConfig(): AutoAcceptConfig {
    const config = vscode.workspace.getConfiguration('antigravityAutoAccept');
    return {
        /* 2026-11-19：手写设置可能与清单类型不符，只有布尔值才能开启自动启动、开启通知或关闭光标恢复。 */
        autoStart: config.get<unknown>('autoStart', true) === true,
        pollMs: clamp(config.get('pollMs'), 100, 5000, 500),
        cooldownMs: clamp(config.get('cooldownMs'), 300, 10000, 1500),
        restoreCursor: config.get<unknown>('restoreCursor') !== false,
        showNotifications: config.get<unknown>('showNotifications') === true,
    };
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
    /* 2026-11-19：无效间隔回到清单默认值，避免错误配置触发最快轮询。 */
    if (typeof value !== 'number' || !Number.isFinite(value)) { return fallback; }
    return Math.min(Math.max(Math.round(value), min), max);
}

function notify(message: string) {
    if (getConfig().showNotifications) {
        vscode.window.showInformationMessage(message);
    }
}

export function deactivate() {
    isActive = false; // 2026-10-05
    isEnabled = false;
    stopAutoClicker();
}
