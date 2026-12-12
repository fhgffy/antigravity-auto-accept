/* 2026-10-05：在隔离宿主中复现子进程异步事件，验证真实扩展入口的生命周期与执行边界。 */
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const sourcePath = process.env.EXTENSION_SOURCE_PATH || path.join(__dirname, '..', 'src', 'extension.ts');
const compiled = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

/* 2026-10-05：仅替代不可在 Node 中加载的 IDE 与进程依赖，命令、事件和状态变更均由生产源码执行。 */
function createHarness(options = {}) {
    const commands = new Map();
    const timers = new Map();
    const children = [];
    const logs = [];
    const errors = [];
    const info = [];
    let nextTimer = 1;
    let clock = 0; // 2026-10-20：虚拟时间只推进真实扩展注册的回调，不用等待一分钟复现启动卡住。
    let configListener;
    let trustListener;
    const config = { autoStart: true, ...(options.config || {}) };
    const status = { show() {}, dispose() {} };
    const output = { appendLine: line => logs.push(line), show() {}, dispose() {} };
    const workspace = {
        isTrusted: options.trusted ?? true,
        /* 2026-11-19：宿主只为缺失值提供默认值，显式 null 应交给扩展验证。 */
        getConfiguration: () => ({ get: (key, fallback) => config[key] === undefined ? fallback : config[key] }),
        onDidChangeConfiguration: listener => {
            configListener = listener;
            return { dispose() {} };
        },
        onDidGrantWorkspaceTrust: listener => {
            trustListener = listener;
            return { dispose() {} };
        },
    };
    const vscode = {
        workspace,
        env: { appName: options.appName || 'Antigravity' },
        StatusBarAlignment: { Right: 2 },
        ThemeColor: class { constructor(id) { this.id = id; } },
        window: {
            createOutputChannel: () => output,
            createStatusBarItem: () => status,
            showErrorMessage: message => errors.push(message),
            showInformationMessage: message => info.push(message),
        },
        commands: {
            registerCommand: (name, callback) => {
                commands.set(name, callback);
                return { dispose() {} };
            },
        },
    };
    const fakeProcess = {
        platform: options.platform || 'win32',
        /* 2026-10-24：默认缺少 SystemRoot，保留原测试的 PATH 启动语义；仅新例显式给出架构和系统目录。 */
        arch: options.arch ?? 'x64',
        env: options.env ?? {},
        execPath: options.execPath || 'F:\\Antigravity IDE\\Antigravity IDE.exe',
        pid: 4321,
    };
    /* 2026-10-24：扫描脚本存在性与系统程序分开模拟，不能让工作区同名文件充当系统 PowerShell。 */
    const existsChecks = [];
    const scannerPath = path.join(__dirname, '..', 'src', 'autoClicker.ps1');
    const childProcess = {
        spawn: (command, args, spawnOptions) => {
            if (options.spawnThrows) { throw new Error('spawn rejected'); }
            const child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.killCalls = 0;
            child.kill = () => { child.killCalls++; return true; };
            children.push({ child, command, args, options: spawnOptions });
            return child;
        },
    };
    const exports = {};
    const sandbox = {
        exports,
        process: fakeProcess,
        Buffer,
        setTimeout: (callback, delay) => {
            const id = nextTimer++;
            timers.set(id, { callback, delay, due: clock + delay }); // 2026-10-20
            return id;
        },
        clearTimeout: id => timers.delete(id),
        require: name => {
            if (name === 'vscode') { return vscode; }
            if (name === 'child_process') { return childProcess; }
            if (name === 'fs') { return { existsSync: candidate => {
                existsChecks.push(candidate);
                return candidate === scannerPath ? options.scriptExists ?? true : (options.existingPaths ?? []).includes(candidate);
            } }; }
            return require(name);
        },
    };
    vm.runInNewContext(compiled, sandbox, { filename: sourcePath });
    exports.activate({ subscriptions: [], asAbsolutePath: relative => path.join(__dirname, '..', relative) });
    return {
        children, logs, errors, info, status, timers, exports, fakeProcess, existsChecks,
        command: name => commands.get(`antigravity-auto-accept.${name}`)(),
        /* 2026-10-20：按到期顺序推进，回调创建的新计时器也遵守各自截止时间。 */
        advanceTime: milliseconds => {
            const target = clock + milliseconds;
            for (let count = 0; ; count++) {
                const pending = [...timers.entries()].filter(([, timer]) => timer.due <= target)
                    .sort((a, b) => a[1].due - b[1].due);
                if (!pending.length) { break; }
                assert.ok(count < 1000, 'timer loop did not settle');
                const [id, timer] = pending[0];
                clock = timer.due;
                timers.delete(id);
                timer.callback();
            }
            clock = target;
        },
        flushTimers: () => {
            const pending = Array.from(timers.entries());
            for (const [id, timer] of pending) {
                if (!timers.has(id)) { continue; }
                timers.delete(id);
                timer.callback();
            }
        },
        changeConfig: (changes, relevant = true) => {
            Object.assign(config, changes);
            /* 2026-10-07：按实际变更键模拟 VS Code 配置事件，区分扫描参数和展示选项。 */
            const changedKeys = Object.keys(changes);
            configListener({ affectsConfiguration: section => relevant && (
                section === 'antigravityAutoAccept' || changedKeys.some(key => section === `antigravityAutoAccept.${key}`)
            ) });
        },
        grantTrust: () => { workspace.isTrusted = true; trustListener?.(); },
    };
}

/* 2026-10-05：解码真实 PowerShell 启动命令，以验证 UTF-8 脚本加载与参数传递而不依赖命令行形式。 */
function getScannerCommand(spawned) {
    const encodedIndex = spawned.args.indexOf('-EncodedCommand');
    if (encodedIndex !== -1) {
        return Buffer.from(spawned.args[encodedIndex + 1], 'base64').toString('utf16le');
    }
    return spawned.args.join(' ');
}

/* 2026-10-20：进程存活和普通日志不能替代握手，启动挂起应自动恢复且不弹授权或成功通知。 */
test('启动一分钟没有 READY 或 WAITING 时自动重试，不再无限 STARTING', () => {
    const harness = createHarness({ config: { showNotifications: true } }); // 2026-10-20：用户开启通知时自动恢复也不能弹出成功提示。
    const first = harness.children[0].child;
    first.stdout.emit('data', Buffer.from('compiler still running\n'));
    harness.advanceTime(59999);
    first.stdout.emit('data', Buffer.from('compiler is still running\n')); // 2026-10-20：截止前普通日志不能延长启动等待。
    assert.equal(first.killCalls, 0);
    assert.match(harness.status.text, /STARTING/);
    harness.advanceTime(1);
    assert.equal(first.killCalls, 1);
    assert.match(harness.status.text, /RETRYING/);
    assert.equal(harness.errors.length, 0);
    assert.equal(harness.info.length, 0);
    harness.advanceTime(300);
    assert.equal(harness.children.length, 2);
    harness.children[1].child.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    assert.match(harness.status.text, /ON/);
    assert.equal(harness.timers.size, 0);
    assert.ok(harness.logs.some(line => line.includes('startup timed out')));
});

/* 2026-10-20：正常单实例等待可以持续超过启动截止时间，分段握手只在完整换行后生效。 */
test('READY 和两种 WAITING 握手取消启动超时，不误杀正常等待者', () => {
    for (const marker of ['___AUTOCLICK_READY___', '___SCANNER_WAITING___', '___ALREADY_RUNNING___']) {
        const harness = createHarness();
        const child = harness.children[0].child;
        child.stdout.emit('data', Buffer.from(' \t' + marker.slice(0, 8)));
        harness.advanceTime(55000);
        assert.match(harness.status.text, /STARTING/);
        child.stdout.emit('data', Buffer.from(marker.slice(8) + ' \t\r\n'));
        assert.equal(harness.timers.size, 0);
        harness.advanceTime(120000);
        assert.equal(child.killCalls, 0);
        assert.equal(harness.children.length, 1);
        assert.match(harness.status.text, marker.includes('READY___') ? /ON/ : /WAITING/);
    }
});

/* 2026-10-22：真正等锁不计超时，接管初始化重新使用原一分钟上限；分段和重复协议不能续期。 */
test('等待者接管初始化有截止时间，重复初始化标记不能延长', () => {
    const harness = createHarness();
    const child = harness.children[0].child;
    child.stdout.emit('data', Buffer.from('___SCANNER_WAITING___\n'));
    harness.advanceTime(180000);
    assert.equal(child.killCalls, 0);
    child.stdout.emit('data', Buffer.from('___SCANNER_INIT'));
    assert.match(harness.status.text, /WAITING/);
    assert.equal(harness.timers.size, 0);
    child.stdout.emit('data', Buffer.from('IALIZING___\n'));
    assert.match(harness.status.text, /STARTING/);
    assert.equal(harness.timers.size, 1);
    harness.advanceTime(55000);
    child.stdout.emit('data', Buffer.from('___SCANNER_INITIALIZING___\n___SCANNER_WAITING___\n'));
    harness.advanceTime(4999);
    assert.equal(child.killCalls, 0);
    harness.advanceTime(1);
    assert.equal(child.killCalls, 1);
    assert.match(harness.status.text, /RETRYING/);
    harness.advanceTime(300);
    assert.equal(harness.children.length, 2);
});

/* 2026-10-22：就绪撤销本次初始化计时；初次所有者不能靠初始化标记延长原启动截止时间。 */
test('接管 READY 清除初始化计时，冷启动初始化不续期', () => {
    const harness = createHarness();
    const child = harness.children[0].child;
    child.stdout.emit('data', Buffer.from('___SCANNER_WAITING___\n___SCANNER_INITIALIZING___\n'));
    harness.advanceTime(59000);
    child.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    assert.equal(harness.timers.size, 0);
    harness.advanceTime(180000);
    assert.equal(child.killCalls, 0);
    assert.match(harness.status.text, /ON/);
    const cold = createHarness();
    cold.advanceTime(59000);
    cold.children[0].child.stdout.emit('data', Buffer.from('___SCANNER_INITIALIZING___\n'));
    cold.advanceTime(1000);
    assert.equal(cold.children[0].child.killCalls, 1);
});

/* 2026-10-22：停止、卸载和换代均关闭本次初始化，旧实例的初始化或截止回调不能污染下一实例。 */
test('接管初始化停止卸载和旧事件保持隔离', () => {
    for (const action of ['stop', 'deactivate', 'restart']) {
        const harness = createHarness();
        const child = harness.children[0].child;
        child.stdout.emit('data', Buffer.from('___SCANNER_WAITING___\n___SCANNER_INITIALIZING___\n'));
        assert.equal(harness.timers.size, 1);
        const oldDeadline = [...harness.timers.values()][0].callback;
        if (action === 'deactivate') { harness.exports.deactivate(); } else { harness.command(action); }
        if (action === 'restart') {
            harness.advanceTime(300);
            const second = harness.children[1].child;
            second.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
            oldDeadline();
            child.stdout.emit('data', Buffer.from('___SCANNER_INITIALIZING___\n'));
            assert.match(harness.status.text, /ON/);
            assert.equal(second.killCalls, 0);
        }
        assert.equal(harness.timers.size, 0);
        harness.advanceTime(180000);
        assert.equal(harness.children.length, action === 'restart' ? 2 : 1);
    }
});

/* 2026-10-20：日志中引用的握手不是就绪信号，不能提前显示 ON 或撤销启动恢复。 */
test('普通输出引用协议标记时保留启动截止时间', () => {
    for (const marker of ['___AUTOCLICK_READY___', '___SCANNER_WAITING___', '___ALREADY_RUNNING___']) {
        for (const line of [`___ERROR___:expected ${marker}`, `${marker} is not available`, `___CLICK_INVOKE___:Run ${marker}`]) {
            const harness = createHarness();
            const child = harness.children[0].child;
            child.stdout.emit('data', Buffer.from(line.slice(0, 12)));
            child.stdout.emit('data', Buffer.from(line.slice(12) + '\r\n'));
            assert.match(harness.status.text, /STARTING/);
            harness.advanceTime(60000);
            assert.equal(child.killCalls, 1);
            assert.match(harness.status.text, /RETRYING/);
            harness.advanceTime(300);
            assert.equal(harness.children.length, 2);
        }
    }
});

/* 2026-10-20：已就绪实例的普通日志也不能伪造锁等待或批准成功，真实事件仍保留完整载荷。 */
test('协议只在完整行或行首有效，日志引用不会改变状态或冒充批准', () => {
    const harness = createHarness();
    const child = harness.children[0].child;
    child.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    child.stdout.emit('data', Buffer.from('diagnostic: ___SCANNER_WAITING___\n'));
    assert.match(harness.status.text, /ON/);
    child.stdout.emit('data', Buffer.from('diagnostic: ___CLICK_INVOKE___:Allow Once\n'));
    child.stdout.emit('data', Buffer.from('diagnostic: ___CLICK_PHYSICAL___:Run\n'));
    assert.equal(harness.logs.some(line => line.includes('Auto-accepted (')), false);
    child.stdout.emit('data', Buffer.from('___CLICK_INVOKE___:Run ___CLICK_INVOKE___:details\n'));
    assert.ok(harness.logs.some(line => line.includes('Auto-accepted (Invoke): "Run ___CLICK_INVOKE___:details"')));
    child.stdout.emit('data', Buffer.from('___CLICK_PHYSICAL___:Run ___CLICK_PHYSICAL___:details  \n'));
    assert.ok(harness.logs.some(line => line.includes('Auto-accepted (Physical): "Run ___CLICK_PHYSICAL___:details  "')));
    child.stdout.emit('data', Buffer.from('___ERROR___:COM error: ___ERROR___:details\n'));
    assert.ok(harness.logs.some(line => line.includes('Scanner: COM error: ___ERROR___:details')));
});

test('启动挂起期间停止或卸载会取消截止时间，不再创建新进程', () => {
    for (const action of ['stop', 'deactivate']) {
        const harness = createHarness();
        harness.advanceTime(59000);
        if (action === 'stop') { harness.command('stop'); } else { harness.exports.deactivate(); }
        assert.equal(harness.timers.size, 0);
        harness.advanceTime(120000);
        assert.equal(harness.children.length, 1);
        assert.equal(harness.children[0].child.killCalls, 1);
    }
});

test('手动重启后迟到的旧启动超时和旧握手不影响新实例', () => {
    const harness = createHarness();
    const oldTimeout = [...harness.timers.values()][0].callback;
    const first = harness.children[0].child;
    harness.advanceTime(59000);
    harness.command('restart');
    harness.advanceTime(300);
    const second = harness.children[1].child;
    const newTimeoutId = [...harness.timers.keys()][0];
    oldTimeout();
    first.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    assert.equal(harness.timers.has(newTimeoutId), true);
    assert.equal(second.killCalls, 0);
    assert.match(harness.status.text, /STARTING/);
    harness.advanceTime(59999);
    assert.equal(second.killCalls, 0);
    harness.advanceTime(1);
    assert.equal(second.killCalls, 1);
    assert.match(harness.status.text, /RETRYING/);
});

test('超时后的恢复重试仍能被用户停止取消', () => {
    const harness = createHarness();
    harness.advanceTime(60000);
    assert.match(harness.status.text, /RETRYING/);
    harness.command('stop');
    harness.advanceTime(120000);
    assert.equal(harness.timers.size, 0);
    assert.equal(harness.children.length, 1);
    assert.match(harness.status.text, /OFF/);
});

/* 2026-10-05：宿主名称只用于展示，启动必须服从真实可执行文件、平台与工作区信任边界。 */
test('支持两代 Antigravity 可执行文件并传递父进程身份', () => {
    for (const executable of ['Antigravity.exe', 'Antigravity IDE.exe', 'ANTIGRAVITY.EXE']) {
        const harness = createHarness({ execPath: `F:\\IDE\\${executable}` });
        assert.equal(harness.children.length, 1);
        const spawned = harness.children[0];
        const scannerCommand = getScannerCommand(spawned);
        assert.match(scannerCommand, /-ParentProcessId 4321\b/);
        assert.equal(scannerCommand.includes(`-HostExecutablePath 'F:\\IDE\\${executable}'`), true);
        assert.match(scannerCommand, /ReadAllText\(.*\[Text.Encoding\]::UTF8/);
        assert.equal(spawned.options.windowsHide, true);
    }
});

test('包含单引号和美元符号的安装路径保持为字面量参数', () => {
    const harness = createHarness({ execPath: "F:\\O'Brien $IDE\\Antigravity.exe" });
    assert.equal(getScannerCommand(harness.children[0]).includes("-HostExecutablePath 'F:\\O''Brien $IDE\\Antigravity.exe'"), true);
});

test('其他 IDE 与非 Windows 平台不会启动扫描器', () => {
    for (const options of [
        { execPath: 'F:\\VSCode\\Code.exe' },
        { execPath: 'F:\\VSCode\\Code - Insiders.exe', appName: 'Antigravity' },
        { execPath: 'F:\\IDE\\FakeAntigravity.exe' },
        { platform: 'linux' },
        { platform: 'darwin' },
    ]) {
        const harness = createHarness(options);
        harness.command('start');
        harness.command('restart');
        harness.command('toggle');
        harness.flushTimers();
        assert.equal(harness.children.length, 0);
        assert.match(harness.status.text, /OFF/);
    }
});

test('未信任工作区阻止所有启动入口，授予信任后自动启动', () => {
    const harness = createHarness({ trusted: false });
    for (const command of ['start', 'restart', 'toggle']) { harness.command(command); }
    harness.changeConfig({ pollMs: 800 });
    harness.flushTimers();
    assert.equal(harness.children.length, 0);
    assert.match(harness.status.text, /OFF/);
    harness.grantTrust();
    assert.equal(harness.children.length, 1);
});

/* 2026-10-05：模拟旧进程在新进程启动后才结束，验证退出、错误与输出均不能污染新会话。 */
test('停止再启动后，旧 exit 不会丢失新 child', () => {
    const harness = createHarness();
    const first = harness.children[0].child;
    harness.command('stop');
    harness.command('start');
    const second = harness.children[1].child;
    first.emit('exit', 0);
    harness.command('stop');
    assert.equal(first.killCalls, 1);
    assert.equal(second.killCalls, 1);
    assert.equal(harness.timers.size, 0);
});

test('旧 error 不会关闭新扫描器或显示过期错误', () => {
    const harness = createHarness();
    const first = harness.children[0].child;
    harness.command('stop');
    harness.command('start');
    first.emit('error', new Error('stale failure'));
    harness.children[1].child.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    assert.equal(harness.errors.length, 0);
    assert.match(harness.status.text, /ON/);
    harness.command('stop');
    assert.equal(harness.children[1].child.killCalls, 1);
});

test('新进程独享 stdout 缓冲区，旧 stdout 与 stderr 被忽略', () => {
    const harness = createHarness();
    const first = harness.children[0].child;
    first.stdout.emit('data', Buffer.from('___CLICK_INVOKE___:OLD'));
    harness.command('stop');
    harness.command('start');
    first.stdout.emit('data', Buffer.from('___CLICK_PHYSICAL___:STALE\n'));
    first.stderr.emit('data', Buffer.from('stale stderr'));
    const second = harness.children[1].child;
    second.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    assert.equal(harness.logs.some(line => /OLD|STALE|stale stderr/.test(line)), false);
    assert.match(harness.status.text, /ON/);
});

test('中文按钮名跨 UTF-8 字节边界传输仍保持完整', () => {
    const harness = createHarness();
    const bytes = Buffer.from('___CLICK_INVOKE___:允许执行\n');
    const split = Buffer.from('___CLICK_INVOKE___:').length + 1;
    harness.children[0].child.stdout.write(bytes.subarray(0, split));
    harness.children[0].child.stdout.write(bytes.subarray(split));
    assert.equal(harness.logs.some(line => line.includes('允许执行')), true);
    assert.equal(harness.logs.some(line => line.includes('�')), false);
});

/* 2026-10-05：重启计时器必须只有一个所有者，用户停止或扩展卸载后不得残留后台重试。 */
test('异常退出会延迟重启并在 READY 前显示重启状态', () => {
    const harness = createHarness();
    harness.children[0].child.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    harness.children[0].child.emit('exit', 1);
    assert.equal(harness.timers.size, 1);
    assert.match(harness.status.text, /RETRYING/);
    harness.flushTimers();
    assert.equal(harness.children.length, 2);
    assert.match(harness.status.text, /STARTING/);
});

test('停止命令取消异常退出后的重启计时器', () => {
    const harness = createHarness();
    harness.children[0].child.emit('exit', 1);
    harness.command('stop');
    assert.equal(harness.timers.size, 0);
    harness.flushTimers();
    assert.equal(harness.children.length, 1);
    assert.match(harness.status.text, /OFF/);
});

test('连续配置修改合并为一次重启，旧 exit 不追加计时器', () => {
    const harness = createHarness();
    const first = harness.children[0].child;
    harness.changeConfig({ pollMs: 700 });
    harness.changeConfig({ pollMs: 900 });
    first.emit('exit', 0);
    assert.equal(harness.timers.size, 1);
    harness.flushTimers();
    assert.equal(harness.children.length, 2);
    assert.match(getScannerCommand(harness.children[1]), /-PollMs 900\b/);
});

test('卸载取消重启并忽略随后到达的退出和命令', () => {
    const harness = createHarness();
    const first = harness.children[0].child;
    harness.command('restart');
    harness.exports.deactivate();
    first.emit('exit', 0);
    assert.equal(harness.timers.size, 0);
    harness.command('start');
    harness.flushTimers();
    assert.equal(harness.children.length, 1);
});

/* 2026-10-05：状态栏展示扫描器实际就绪状态；旧协议竞争退出仍须重试接管。 */
test('分段 READY、WAITING 与点击协议正确更新状态和日志', () => {
    const harness = createHarness();
    const child = harness.children[0].child;
    assert.match(harness.status.text, /STARTING/);
    child.stdout.emit('data', Buffer.from('___SCANNER_WAITING___\n'));
    assert.match(harness.status.text, /WAITING/);
    child.stdout.emit('data', Buffer.from('___AUTOCLICK_'));
    assert.match(harness.status.text, /WAITING/);
    child.stdout.emit('data', Buffer.from('READY___\r\n___CLICK_INVOKE___:Run\n___CLICK_PHYSICAL___:Accept\n'));
    assert.match(harness.status.text, /ON/);
    assert.equal(harness.logs.some(line => /Auto-accepted \(Invoke\).*Run/.test(line)), true);
    assert.equal(harness.logs.some(line => /Auto-accepted \(Physical\).*Accept/.test(line)), true);
});

test('旧 ALREADY_RUNNING 协议不会永久放弃接管', () => {
    const harness = createHarness();
    const child = harness.children[0].child;
    child.stdout.emit('data', Buffer.from('___ALREADY_RUNNING___\n'));
    assert.match(harness.status.text, /WAITING/);
    child.emit('exit', 0);
    assert.equal(harness.timers.size, 1);
    harness.flushTimers();
    assert.equal(harness.children.length, 2);
});

test('异步 spawn error 关闭状态且不自动无限重试', () => {
    const harness = createHarness();
    const child = harness.children[0].child;
    child.emit('error', new Error('ENOENT'));
    child.emit('exit', -1);
    assert.equal(harness.errors.length, 1);
    assert.match(harness.status.text, /OFF/);
    assert.equal(harness.timers.size, 0);
    harness.command('start');
    assert.equal(harness.children.length, 2);
});

test('同步 spawn 异常能报告失败且不会逃逸激活入口', () => {
    const harness = createHarness({ spawnThrows: true });
    assert.equal(harness.errors.length, 1);
    assert.match(harness.status.text, /OFF/);
    assert.equal(harness.timers.size, 0);
});

test('启动被边界检查拒绝时不会发送成功通知', () => {
    const harness = createHarness({ trusted: false, config: { showNotifications: true } });
    harness.command('start');
    harness.command('toggle');
    harness.command('restart');
    assert.equal(harness.info.length, 0);
    assert.equal(harness.children.length, 0);
});

test('扫描脚本缺失时关闭状态并说明包装错误', () => {
    const harness = createHarness({ scriptExists: false });
    assert.equal(harness.children.length, 0);
    assert.equal(harness.errors.length, 1);
    assert.match(harness.status.text, /OFF/);
});

test('禁用自动启动仍可手动启动，无关配置不会重启', () => {
    const harness = createHarness({ config: { autoStart: false } });
    assert.equal(harness.children.length, 0);
    harness.command('start');
    assert.equal(harness.children.length, 1);
    harness.children[0].child.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n')); // 2026-10-20：在正常就绪状态检验无关配置不重启。
    harness.changeConfig({}, false);
    assert.equal(harness.timers.size, 0);
    assert.equal(harness.children[0].child.killCalls, 0);
});

/* 2026-11-19：设置文件可包含不符合声明的值，自动启动和通知只接受显式布尔开关。 */
test('配置类型异常时不会误开自动启动或弹出通知', () => {
    for (const invalid of ['false', 1, {}, null]) {
        const harness = createHarness({ config: { autoStart: invalid, showNotifications: invalid } });
        assert.equal(harness.children.length, 0);
        assert.match(harness.status.text, /OFF/);
        harness.command('start');
        assert.equal(harness.children.length, 1);
        assert.equal(harness.info.length, 0);
    }
});

/* 2026-11-19：非法参数恢复清单默认值，合法间隔继续取整并限制范围。 */
test('配置类型异常时回退默认扫描参数，数值边界沿用原取整规则', () => {
    for (const [pollMs, cooldownMs, restoreCursor, expected] of [
        ['500', '1500', 'invalid', "-PollMs 500 -CooldownMs 1500 -RestoreCursor 'true'"],
        [Infinity, NaN, 0, "-PollMs 500 -CooldownMs 1500 -RestoreCursor 'true'"],
        [0, 12000, false, "-PollMs 100 -CooldownMs 10000 -RestoreCursor 'false'"],
        [549.8, 699.2, true, "-PollMs 550 -CooldownMs 699 -RestoreCursor 'true'"],
    ]) {
        const harness = createHarness({ config: { pollMs, cooldownMs, restoreCursor } });
        assert.ok(getScannerCommand(harness.children[0]).includes(expected), expected);
    }
});

/* 2026-10-05：执行扩展实际生成的启动命令，仅增加无点击自测开关，验证 Windows PowerShell 的编码与完整参数协议。 */
test('真实 PowerShell 启动协议通过扫描器自测且 stderr 为空', { skip: process.platform !== 'win32' }, () => {
    const harness = createHarness();
    const spawned = harness.children[0];
    const args = spawned.args.slice();
    const encodedIndex = args.indexOf('-EncodedCommand');
    assert.notEqual(encodedIndex, -1);
    args[encodedIndex + 1] = Buffer.from(`${getScannerCommand(spawned)} -SelfTest`, 'utf16le').toString('base64');
    /* 2026-10-23：仅GitHub托管VM的原自测子环境选定SMA原生映像加载设置，父环境及其它CLR设置保留。 */
    const spawnOptions = { windowsHide: true, encoding: 'utf8', timeout: 20000 };
    if (process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted') {
        spawnOptions.env = { ...process.env };
        for (const key of Object.keys(spawnOptions.env)) {
            if (key.toLowerCase() === 'complus_disablenativeimageloadlist') delete spawnOptions.env[key];
        }
        spawnOptions.env.COMPLUS_DisableNativeImageLoadList = 'System.Management.Automation';
    }
    /* 2026-10-23：仅在原同步调用返回后失败时保存其原件，不增加进程、预热或修改原截止时间。 */
    const startedUtc = new Date().toISOString(), started = process.hrtime.bigint();
    const result = require('node:child_process').spawnSync(spawned.command, args, spawnOptions);
    const returnedUtc = new Date().toISOString(), durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    try {
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /___SELFTEST_DONE___:passed=[1-9][0-9]*/);
        assert.equal(result.stderr, '');
    } catch (error) {
        try {
            const directory = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || require('node:os').tmpdir(), 'AntigravityAA-LifecycleTimeout-'));
            const receipt = {
                SpawnSyncReturned: true, PreKillCapture: false, StreamsAreNodeDecodedUtf8: true,
                StartedUtc: startedUtc, ReturnedUtc: returnedUtc, DurationMs: durationMs,
                Command: spawned.command, Args: args,
                Pid: result.pid ?? null, Status: result.status ?? null, Signal: result.signal ?? null,
                Error: result.error ? Object.fromEntries(['name', 'message', 'stack', 'code', 'errno', 'syscall', 'path']
                    .map(name => [name, result.error[name] ?? null])) : null,
                Stdout: result.stdout ?? null, Stderr: result.stderr ?? null,
            };
            fs.writeFileSync(path.join(directory, 'receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
            fs.writeFileSync(path.join(directory, 'stdout.log'), result.stdout ?? '', 'utf8');
            fs.writeFileSync(path.join(directory, 'stderr.log'), result.stderr ?? '', 'utf8');
        } catch (diagnosticError) {
            console.error('Lifecycle failure evidence could not be written:', diagnosticError);
        }
        throw error;
    }
});
/* 2026-10-07：授信、展示配置和管道故障不能覆盖用户停止意图或中断宿主。 */
test('用户停止后授予工作区信任仍保持 OFF', () => {
    const harness = createHarness({ trusted: false });
    harness.command('stop');
    harness.grantTrust();
    harness.flushTimers();
    assert.equal(harness.children.length, 0);
    assert.match(harness.status.text, /OFF/);
});

test('通知和自动启动设置变化不会重启当前扫描器', () => {
    const harness = createHarness();
    const child = harness.children[0].child;
    child.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    harness.changeConfig({ showNotifications: true });
    harness.changeConfig({ autoStart: false });
    assert.equal(child.killCalls, 0);
    assert.equal(harness.timers.size, 0);
    assert.equal(harness.children.length, 1);
    assert.match(harness.status.text, /ON/);
});

/* 2026-11-19：改写后生效值相同的设置应保留当前扫描进程。 */
test('配置取整、钳制或类型回退后值相同时保留当前进程', () => {
    const harness = createHarness({ config: { pollMs: 500, cooldownMs: 10000 } });
    const child = harness.children[0].child;
    child.stdout.write('___AUTOCLICK_READY___\n');
    harness.changeConfig({ pollMs: 500.2 });
    harness.changeConfig({ cooldownMs: 20000 });
    harness.changeConfig({ restoreCursor: 'invalid' });
    assert.equal(child.killCalls, 0);
    assert.equal(harness.timers.size, 0);
    assert.match(harness.status.text, /ON/);
    harness.changeConfig({ pollMs: 501 });
    assert.equal(child.killCalls, 1);
    harness.flushTimers();
    assert.match(getScannerCommand(harness.children[1]), /-PollMs 501\b/);
});

test('每项实际扫描参数变化都会使用最新配置重启', () => {
    for (const [key, value, expected] of [
        ['pollMs', 950, /-PollMs 950\b/],
        ['cooldownMs', 2300, /-CooldownMs 2300\b/],
        ['restoreCursor', false, /-RestoreCursor 'false'/],
    ]) {
        const harness = createHarness();
        harness.changeConfig({ [key]: value });
        assert.equal(harness.children[0].child.killCalls, 1);
        assert.equal(harness.timers.size, 1);
        harness.flushTimers();
        assert.match(getScannerCommand(harness.children[1]), expected);
    }
});

test('stdout 和 stderr 管道错误不会逃逸宿主且能重启', () => {
    for (const stream of ['stdout', 'stderr']) {
        const harness = createHarness();
        const first = harness.children[0].child;
        assert.doesNotThrow(() => first[stream].emit('error', new Error('pipe failed')));
        assert.equal(first.killCalls, 1);
        assert.equal(harness.timers.size, 1);
        assert.match(harness.status.text, /RETRYING/);
        harness.flushTimers();
        const second = harness.children[1].child;
        first.emit('exit', 1);
        assert.doesNotThrow(() => first[stream].emit('error', new Error('stale pipe failed')));
        second.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
        assert.equal(harness.children.length, 2);
        assert.equal(harness.timers.size, 0);
        assert.match(harness.status.text, /ON/);
    }
});

test('管道故障重启仍能被用户停止和卸载取消', () => {
    for (const action of ['stop', 'deactivate']) {
        const harness = createHarness();
        const child = harness.children[0].child;
        assert.doesNotThrow(() => child.stdout.emit('error', new Error('pipe failed')));
        if (action === 'stop') { harness.command('stop'); }
        else { harness.exports.deactivate(); }
        assert.doesNotThrow(() => child.stderr.emit('error', new Error('late pipe failure')));
        harness.flushTimers();
        assert.equal(harness.children.length, 1);
        assert.equal(harness.timers.size, 0);
        if (action === 'stop') { assert.match(harness.status.text, /OFF/); } // 2026-10-07：卸载后的状态栏由宿主释放。
    }
});

/* 2026-10-07：exit 之后管道仍可收尾，尾部诊断不得使已死亡扫描器重新显示 ON。 */
test('exit 到 close 之间保留尾部诊断但不接收过期 READY 和 WAITING 状态', () => {
    const harness = createHarness();
    const child = harness.children[0].child;
    child.stdout.emit('data', Buffer.from('___CLICK_INVOKE___:FIN'));
    child.emit('exit', 1);
    child.stdout.emit('data', Buffer.from('AL\n___AUTOCLICK_READY___\n___SCANNER_WAITING___\n'));
    child.stderr.emit('data', Buffer.from('final pipe diagnostic'));
    assert.equal(harness.logs.some(line => line.includes('Exited scanner: ___CLICK_INVOKE___:FINAL')), true);
    assert.equal(harness.logs.some(line => line.includes('Exited scanner error: final pipe diagnostic')), true);
    assert.match(harness.status.text, /RETRYING/);
    assert.equal(harness.logs.some(line => line.includes('scanner ready')), false);
    child.emit('close', 1);
    assert.equal(harness.timers.size, 1);
});

test('旧进程收尾按退出诊断标识，close 后输出被忽略', () => {
    const harness = createHarness();
    const first = harness.children[0].child;
    first.emit('exit', 1);
    harness.flushTimers();
    const second = harness.children[1].child;
    second.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\n'));
    first.stdout.emit('data', Buffer.from('___AUTOCLICK_READY___\nfinal unterminated diagnostic'));
    first.emit('close', 1);
    assert.match(harness.status.text, /ON/);
    assert.equal(harness.logs.some(line => line.includes('Exited scanner: final unterminated diagnostic')), true);
    const logCount = harness.logs.length;
    first.stdout.emit('data', Buffer.from('STALE AFTER CLOSE\n'));
    first.stderr.emit('data', Buffer.from('STALE STDERR AFTER CLOSE'));
    assert.equal(harness.logs.length, logCount);
    assert.equal(harness.timers.size, 0);
});

test('用户停止或卸载后不会再输出死亡实例的尾部诊断', () => {
    for (const action of ['stop', 'deactivate']) {
        const harness = createHarness();
        const child = harness.children[0].child;
        child.stdout.emit('data', Buffer.from('unflushed diagnostic'));
        child.emit('exit', 1);
        if (action === 'stop') { harness.command('stop'); }
        else { harness.exports.deactivate(); }
        const logCount = harness.logs.length;
        child.stdout.emit('data', Buffer.from('tail\n'));
        child.stderr.emit('data', Buffer.from('tail error'));
        child.emit('close', 1);
        assert.equal(harness.logs.length, logCount);
        assert.equal(harness.timers.size, 0);
    }
});

/* 2026-10-24：只改变真实扩展入口选出的系统程序；含空格系统目录也保持绝对路径，原参数、编码和隐藏管道选项逐项不变。 */
test('Windows x64 等待者选择实际存在的系统 x86 PowerShell，原启动参数保持不变', () => {
    const original = createHarness().children[0];
    for (const systemRoot of ['C:\\Windows', 'D:\\Windows Root', 'C:/Windows']) {
        const executable = path.win32.join(systemRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const harness = createHarness({ arch: 'x64', env: { SystemRoot: systemRoot }, existingPaths: [executable] });
        assert.equal(harness.children.length, 1);
        const spawned = harness.children[0];
        assert.equal(spawned.command, executable);
        assert.deepEqual(Array.from(spawned.args), Array.from(original.args));
        assert.equal(JSON.stringify(spawned.options), JSON.stringify(original.options));
        assert.equal(getScannerCommand(spawned), getScannerCommand(original));
        assert.deepEqual(harness.existsChecks, [path.join(__dirname, '..', 'src', 'autoClicker.ps1'), executable]);
        spawned.child.stdout.emit('data', Buffer.from('___SCANNER_WAITING___\n'));
        harness.advanceTime(120000);
        assert.equal(spawned.child.killCalls, 0);
        assert.match(harness.status.text, /WAITING/);
    }
});

/* 2026-10-24：无系统路径、相对/网络/设备路径和其它位数保持原行为；错误位置存在同名文件也不能选中。 */
test('Windows x64 等待者缺失或非法系统目录、缺失程序及其它架构保持原启动', () => {
    for (const systemRoot of [undefined, '', 'Windows', '.\\Windows', 'C:Windows', '\\Windows', '\\\\server\\Windows', '\\\\?\\C:\\Windows', 'C:\\Windows\\..\\workspace', 'C:\\bad\u0000root', 'C:\\bad|root']) {
        const candidate = path.win32.join(systemRoot || '.', 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const harness = createHarness({ arch: 'x64', env: { SystemRoot: systemRoot }, existingPaths: [candidate] });
        assert.equal(harness.children[0].command, 'powershell.exe', String(systemRoot));
        assert.deepEqual(harness.existsChecks, [path.join(__dirname, '..', 'src', 'autoClicker.ps1')]);
    }
    const systemRoot = 'C:\\Windows';
    const executable = path.win32.join(systemRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const workspaceOnly = createHarness({ arch: 'x64', env: { SystemRoot: systemRoot }, existingPaths: [path.join(__dirname, '..', 'powershell.exe')] });
    assert.equal(workspaceOnly.children[0].command, 'powershell.exe');
    assert.deepEqual(workspaceOnly.existsChecks, [path.join(__dirname, '..', 'src', 'autoClicker.ps1'), executable]);
    for (const arch of ['arm64', 'ia32']) {
        const harness = createHarness({ arch, env: { SystemRoot: systemRoot }, existingPaths: [executable] });
        assert.equal(harness.children[0].command, 'powershell.exe');
        assert.deepEqual(harness.existsChecks, [path.join(__dirname, '..', 'src', 'autoClicker.ps1')]);
    }
});

/* 2026-10-24：选择系统 x86 路径不绕过原同步/异步错误处理，手动重启仍使用同一系统路径。 */
test('Windows x64 等待者路径选择保留原进程错误与重启语义', () => {
    const executable = 'C:\\Windows\\SysWOW64\\WindowsPowerShell\\v1.0\\powershell.exe';
    const options = { arch: 'x64', env: { SystemRoot: 'C:\\Windows' }, existingPaths: [executable] };
    const harness = createHarness(options);
    assert.equal(harness.children[0].command, executable);
    harness.children[0].child.emit('error', new Error('ENOENT'));
    harness.children[0].child.emit('exit', -1);
    assert.equal(harness.errors.length, 1);
    assert.match(harness.status.text, /OFF/);
    assert.equal(harness.timers.size, 0);
    harness.command('start');
    assert.equal(harness.children.length, 2);
    assert.equal(harness.children[1].command, executable);
    const rejected = createHarness({ ...options, spawnThrows: true });
    assert.equal(rejected.errors.length, 1);
    assert.match(rejected.status.text, /OFF/);
    assert.equal(rejected.timers.size, 0);
});
