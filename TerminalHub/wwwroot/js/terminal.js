// モバイル用タッチスクロール: touchmove を xterm の scrollLines に変換する。
// xterm.js 6 でビューポートが刷新され、タッチイベントが canvas に食われて
// ネイティブスクロールが「ページ全体のスクロール」になってしまう退行への対処。
// 指を離した後は簡易な慣性スクロール（減衰付き）を行う。
function attachTouchScroll(term, element) {
    // 再アタッチ対応: コンテナ div はセッション切替やターミナル再作成のたびに使い回されるが、
    // createMultiSessionTerminal は毎回呼ばれる。前回のリスナーを外さずに追加すると
    // リスナーが積み重なり（スクロール量が訪問回数分だけ多重化）、古いクロージャが
    // 破棄済みの term を参照し続けて例外を吐く。必ず前回分を外してから付け直す。
    if (typeof element._touchScrollDetach === 'function') {
        element._touchScrollDetach();
    }

    let lastY = null;       // 直前のタッチ Y 座標（null = 追跡していない）
    let residual = 0;       // 1セル未満の移動量の積み残し（px）
    let velocity = 0;       // 慣性用の速度（px/フレーム換算）
    let lastMoveTime = 0;
    let momentumId = null;  // 慣性スクロールの requestAnimationFrame ID

    // 描画セルの実高さ（px）。内部APIが取れない場合は要素高さ÷行数で近似
    const cellHeight = () => {
        const cell = term._core?._renderService?.dimensions?.css?.cell;
        return (cell && cell.height > 0) ? cell.height : Math.max(1, element.clientHeight / term.rows);
    };

    const stopMomentum = () => {
        if (momentumId !== null) {
            cancelAnimationFrame(momentumId);
            momentumId = null;
        }
    };

    // 積み残し付きで px をスクロール行数に変換して適用
    const scrollByPixels = (dy) => {
        const ch = cellHeight();
        residual += dy;
        const lines = Math.trunc(residual / ch);
        if (lines !== 0) {
            residual -= lines * ch;
            // 指を下へ動かす(dy>0) = 過去（スクロールバック側）を見る = scrollLines は負方向
            term.scrollLines(-lines);
        }
    };

    const onTouchStart = (e) => {
        if (e.touches.length !== 1) { lastY = null; return; }
        stopMomentum();
        lastY = e.touches[0].clientY;
        residual = 0;
        velocity = 0;
        lastMoveTime = e.timeStamp;
    };

    // preventDefault でページ全体へのスクロール伝播を止めるため passive: false
    const onTouchMove = (e) => {
        if (lastY === null || e.touches.length !== 1) return;
        const y = e.touches[0].clientY;
        const dy = y - lastY;
        lastY = y;

        try {
            scrollByPixels(dy);
        } catch {
            lastY = null; // ターミナル破棄後は追跡を止める
            return;
        }

        const dt = Math.max(1, e.timeStamp - lastMoveTime);
        velocity = dy / dt * 16; // 16ms(1フレーム)あたりの px に正規化
        lastMoveTime = e.timeStamp;

        e.preventDefault();
    };

    const onTouchEnd = () => {
        if (lastY === null) return;
        lastY = null;

        // 慣性スクロール（フリック後の減速）
        let v = velocity;
        residual = 0;
        const step = () => {
            v *= 0.95; // 減衰率
            if (Math.abs(v) < 0.5) { momentumId = null; return; }
            try {
                scrollByPixels(v);
            } catch {
                momentumId = null; // ターミナル破棄後は停止
                return;
            }
            momentumId = requestAnimationFrame(step);
        };
        momentumId = requestAnimationFrame(step);
    };

    const onTouchCancel = () => {
        lastY = null;
    };

    element.addEventListener('touchstart', onTouchStart, { passive: true });
    element.addEventListener('touchmove', onTouchMove, { passive: false });
    element.addEventListener('touchend', onTouchEnd, { passive: true });
    element.addEventListener('touchcancel', onTouchCancel, { passive: true });

    // デタッチ関数を要素に保持（次回の attach と cleanupTerminal から呼ばれる）
    element._touchScrollDetach = () => {
        stopMomentum();
        element.removeEventListener('touchstart', onTouchStart);
        element.removeEventListener('touchmove', onTouchMove);
        element.removeEventListener('touchend', onTouchEnd);
        element.removeEventListener('touchcancel', onTouchCancel);
        element._touchScrollDetach = null;
    };
}

// デバウンス関数
function debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
        const later = () => {
            clearTimeout(timeout);
            func(...args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}

// ResizeObserver管理クラス
class ResizeObserverManager {
    constructor() {
        this.observers = new Map();
        this.resizeCallbacks = new Map();
    }

    add(sessionId, element, callback) {
        // 既存のObserverがあれば削除
        this.remove(sessionId);
        
        // デバウンス処理を追加（200ms待機）
        const debouncedCallback = debounce(callback, 200);
        this.resizeCallbacks.set(sessionId, debouncedCallback);
        
        const observer = new ResizeObserver(debouncedCallback);
        observer.observe(element);
        this.observers.set(sessionId, observer);
        // console.log(`[ResizeObserverManager] Observer追加: sessionId=${sessionId}`);
    }

    remove(sessionId) {
        if (this.observers.has(sessionId)) {
            const observer = this.observers.get(sessionId);
            observer.disconnect();
            this.observers.delete(sessionId);
            this.resizeCallbacks.delete(sessionId);
            // console.log(`[ResizeObserverManager] Observer削除: sessionId=${sessionId}`);
        }
    }

    removeAll() {
        this.observers.forEach((observer, sessionId) => {
            observer.disconnect();
            // console.log(`[ResizeObserverManager] Observer削除: sessionId=${sessionId}`);
        });
        this.observers.clear();
        this.resizeCallbacks.clear();
    }

    has(sessionId) {
        return this.observers.has(sessionId);
    }
}

// グローバルインスタンス
window.resizeObserverManager = new ResizeObserverManager();

// フロー制御管理クラス
class FlowControlManager {
    constructor() {
        // 閾値設定（バイト単位）
        this.HIGH_WATERMARK = 500000;  // 500KB - 一時停止閾値
        this.LOW_WATERMARK = 100000;   // 100KB - 再開閾値

        // セッションごとの状態管理
        this.sessionStates = new Map();
    }

    getState(sessionId) {
        if (!this.sessionStates.has(sessionId)) {
            this.sessionStates.set(sessionId, {
                pendingBytes: 0,
                isPaused: false,
                dotNetRef: null
            });
        }
        return this.sessionStates.get(sessionId);
    }

    setDotNetRef(sessionId, dotNetRef) {
        const state = this.getState(sessionId);
        state.dotNetRef = dotNetRef;
    }

    // 書き込み前に呼び出す - バイト数を加算
    beforeWrite(sessionId, dataLength) {
        const state = this.getState(sessionId);
        state.pendingBytes += dataLength;

        // HIGH_WATERMARKを超えたら一時停止を通知
        if (!state.isPaused && state.pendingBytes > this.HIGH_WATERMARK) {
            state.isPaused = true;
            console.log(`[FlowControl] Session ${sessionId}: Pausing output (pending: ${state.pendingBytes} bytes)`);
            this.notifyPause(sessionId);
        }
    }

    // 書き込み完了後に呼び出す - バイト数を減算
    afterWrite(sessionId, dataLength) {
        const state = this.getState(sessionId);
        state.pendingBytes -= dataLength;

        // LOW_WATERMARKを下回ったら再開を通知
        if (state.isPaused && state.pendingBytes < this.LOW_WATERMARK) {
            state.isPaused = false;
            console.log(`[FlowControl] Session ${sessionId}: Resuming output (pending: ${state.pendingBytes} bytes)`);
            this.notifyResume(sessionId);
        }
    }

    notifyPause(sessionId) {
        const state = this.getState(sessionId);
        if (state.dotNetRef) {
            state.dotNetRef.invokeMethodAsync('OnFlowControlPause', sessionId)
                .catch(err => console.error('[FlowControl] Failed to notify pause:', err));
        }
    }

    notifyResume(sessionId) {
        const state = this.getState(sessionId);
        if (state.dotNetRef) {
            state.dotNetRef.invokeMethodAsync('OnFlowControlResume', sessionId)
                .catch(err => console.error('[FlowControl] Failed to notify resume:', err));
        }
    }

    // セッション削除時のクリーンアップ
    remove(sessionId) {
        this.sessionStates.delete(sessionId);
    }

    // デバッグ用: 現在の状態を取得
    getStatus(sessionId) {
        const state = this.getState(sessionId);
        return {
            pendingBytes: state.pendingBytes,
            isPaused: state.isPaused,
            highWatermark: this.HIGH_WATERMARK,
            lowWatermark: this.LOW_WATERMARK
        };
    }
}

// グローバルフロー制御マネージャー
window.flowControlManager = new FlowControlManager();

// 診断用: 表示まわりの直近イベント（スクロール位置の変化・ホイール・書き込み・リサイズ）を
// セッション別に 1000 件だけ覚えておく小さなリング。「この画面を保存」で xterm の実バッファと
// 一緒に書き出し、「スクロールが飛んだのか・飛んでいないのに位置が動いたのか・その時 write が
// 何文字来ていたか」を事後に読めるようにする。ターミナルを作り直しても履歴は消さない
// （セッション切替のたびに xterm が作り直されるため、消すと切替直後の証拠が残らない）。
//
// 件数を食う scroll / wheel / 小さな write は短時間の連続分を 1 件に畳み込む（初回ダンプでは
// 出力 1 行ごとの scroll が 200 件を 4 分半で埋め、肝心の瞬間が消えていた）。代わりに
// 「最下部追従が外れた瞬間（detach）」「戻った瞬間（reattach）」は畳み込まず必ず 1 件残し、
// 直前のホイール・書き込みからの経過 ms を添える。異常に気づくのは 1 テンポ遅れるのが普通
// なので、数分前の遷移が残っていることを最優先にしている。
// 診断履歴に値をそのまま残してよいキー（スクロールや確定・取消に関わる操作キー）。これ以外は分類だけ残す
const DIAG_OPERATION_KEYS = new Set([
    'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Shift', 'Control', 'Alt', 'Meta'
]);

class TerminalDiagTrail {
    constructor() {
        // 設定「開発ツール > ターミナル診断」。false の間は push が何もしない（Root が起動時と保存時に setEnabled する）。
        this.enabled = false;
        this.max = 1000;
        this.trails = {};
        // セッション別の追従状態: atBottom(直近の scroll で最下部にいたか) / lastWheelAt / lastWriteAt と、
        // 畳み込み先の集約イベント（open*）。scroll と wheel と小さな write は実際には交互に来るので
        // 「直前のイベントが同種なら畳む」では畳めない。種類ごとに畳み込み先を覚えておき、
        // それ以外の種類（init / detach / reattach / 大きな write / resize / dispose）が入ったら
        // すべて閉じて、前後関係が読めるようにする。
        this.states = {};
    }
    state(sessionId) {
        let s = this.states[sessionId];
        if (!s) {
            s = this.states[sessionId] = { atBottom: null, lastWheelAt: 0, lastWriteAt: 0, lastInput: null, openScrolls: null, openWheel: null, openWrites: null };
        }
        return s;
    }
    setEnabled(enabled) {
        this.enabled = !!enabled;
        if (!this.enabled) {
            this.trails = {};
            this.states = {};
        }
    }
    push(sessionId, type, detail) {
        if (!this.enabled) return null;
        let list = this.trails[sessionId];
        if (!list) { list = this.trails[sessionId] = []; }
        if (type !== 'scrolls' && type !== 'wheel' && type !== 'writes') {
            const s = this.state(sessionId);
            s.openScrolls = null; s.openWheel = null; s.openWrites = null;
        }
        const entry = Object.assign({ t: new Date().toISOString(), type }, detail || {});
        list.push(entry);
        if (list.length > this.max) { list.splice(0, list.length - this.max); }
        return entry;
    }
    // ターミナル作成直後。新しい xterm は最下部にいるので追従状態を「追従中」に戻す
    // （復元中に外れればその瞬間が detach として残る）。
    pushInit(sessionId, cols, rows) {
        if (!this.enabled) return;
        this.state(sessionId).atBottom = true;
        this.push(sessionId, 'init', { cols, rows });
    }
    // 直近の入力操作（mousedown / keydown / touchstart 等）。履歴には積まず状態として覚え、
    // 追従遷移（detach / reattach）に「直前に何を触っていたか」として添える。
    pushInput(sessionId, detail) {
        if (!this.enabled) return;
        this.state(sessionId).lastInput = Object.assign({ at: Date.now() }, detail || {});
    }
    // xterm の onScroll。最下部追従の遷移は単独で残し、それ以外は 2 秒以内の連続分を 1 件にまとめる
    // （from/to で位置の変化、n で件数、baseYDelta で出力による押し上げ量が読める）。
    // getCause は「この onScroll を同期的に引き起こした DOM イベントと呼び出し元」を採る関数。ホイールも出力も
    // 無いのに表示位置が飛んだ例（2026-11-25 の診断ダンプ: 3441→1874 行、直前のホイールから 26 分）で、
    // 何が動かしたかが履歴から読めなかったため、遷移の瞬間だけ原因を残す。採取（スタック生成）は重いので、
    // 遷移と判定できたときだけ同期的に呼ぶ（同期なので window.event と呼び出し元のスタックはそのまま残る）。
    pushScroll(sessionId, ydisp, baseY, length, getCause) {
        if (!this.enabled) return;
        const s = this.state(sessionId);
        const now = Date.now();
        const atBottom = ydisp >= baseY;
        if (s.atBottom !== null && atBottom !== s.atBottom) {
            s.atBottom = atBottom;
            const li = s.lastInput;
            let cause = null;
            if (typeof getCause === 'function') {
                try { cause = getCause(); } catch (e) { /* 診断のための採取なので失敗は無視 */ }
            }
            this.push(sessionId, atBottom ? 'reattach' : 'detach', {
                ydisp, baseY, length,
                sinceWheelMs: s.lastWheelAt ? now - s.lastWheelAt : null,
                sinceWriteMs: s.lastWriteAt ? now - s.lastWriteAt : null,
                sinceInputMs: li ? now - li.at : null,
                lastInput: li || null,
                cause: cause || null
            });
            return;
        }
        s.atBottom = atBottom;
        const open = s.openScrolls;
        if (open && now - open.lastAt < 2000) {
            open.n += 1;
            open.lastAt = now;
            open.t = new Date(now).toISOString();
            open.to = { ydisp, baseY, length };
            return;
        }
        s.openScrolls = this.push(sessionId, 'scrolls', { n: 1, lastAt: now, from: { ydisp, baseY, length }, to: { ydisp, baseY, length } });
    }
    // ホイール。同じ向きで 1 秒以内の連続分は 1 件にまとめる（dy は合計）。
    pushWheel(sessionId, dy, mode, ydisp, baseY) {
        if (!this.enabled) return;
        const s = this.state(sessionId);
        const now = Date.now();
        s.lastWheelAt = now;
        const open = s.openWheel;
        if (open && now - open.lastAt < 1000 && Math.sign(open.dy) === Math.sign(dy)) {
            open.n += 1;
            open.dy += dy;
            open.lastAt = now;
            open.t = new Date(now).toISOString();
            open.to = { ydisp, baseY };
            return;
        }
        s.openWheel = this.push(sessionId, 'wheel', { n: 1, lastAt: now, dy, mode, from: { ydisp, baseY }, to: { ydisp, baseY } });
    }
    // 小さな write は毎秒何件も来てリングを埋めるので、2 秒以内の連続分は 1 件にまとめる。
    // 復元やまとめ書きのような大きな write はそのまま 1 件として残す。
    pushWrite(sessionId, len, state) {
        if (!this.enabled) return;
        const now = Date.now();
        const s = this.state(sessionId);
        s.lastWriteAt = now;
        if (len >= 4096) {
            this.push(sessionId, 'write', Object.assign({ len }, state));
            return;
        }
        const open = s.openWrites;
        if (open && now - open.t0 < 2000) {
            open.n += 1;
            open.len += len;
            open.t = new Date(now).toISOString();
            open.ydisp = state.ydisp;
            open.baseY = state.baseY;
            return;
        }
        s.openWrites = this.push(sessionId, 'writes', Object.assign({ n: 1, len, t0: now }, state));
    }
    get(sessionId) {
        return (this.trails[sessionId] || []).slice();
    }
}
window.terminalDiagTrail = new TerminalDiagTrail();
window.setTerminalDiagEnabled = function (enabled) {
    window.terminalDiagTrail.setEnabled(enabled);
};

// WebGL コンテキスト生存数トラッカー（診断用・加算のみ）。
// xterm の WebglAddon はターミナルごとに WebGL コンテキストを1個持つ。開いたターミナルが
// 増えてブラウザの同時 WebGL コンテキスト上限（ソフト上限。実測で ~20 本あたりから）を超えると、
// 古いものから webglcontextlost で失われ、そのターミナルの描画が固まる。ここで生存数と各イベント
// (load / contextlost / contextrestored / dispose) を Serilog へ橋渡しし、実機で普段使い中に捕捉する。
// 描画挙動は一切変えない純粋な計測。
class WebglContextTracker {
    constructor() {
        this.liveCount = 0;   // 現在生きている WebGL コンテキスト数
        this.dotNetRef = null; // Root(Blazor) への橋渡し用（回線ごとに最新へ更新）
    }
    setDotNetRef(ref) { if (ref) this.dotNetRef = ref; }
    _total() {
        return window.multiSessionTerminals ? Object.keys(window.multiSessionTerminals).length : 0;
    }
    // deltaLive: 生存数の増減（load=+1, 喪失/破棄=-1, 生イベントの観測のみ=0）
    event(sessionId, eventType, deltaLive) {
        if (deltaLive) this.liveCount = Math.max(0, this.liveCount + deltaLive);
        const sid = (sessionId || '').substring(0, 8);
        const total = this._total();
        const msg = `[WebGL] ${eventType} session=${sid} live=${this.liveCount} total=${total}`;
        if (eventType.indexOf('contextlost') === 0 || eventType.indexOf('contextrestored') === 0) {
            console.warn(msg);
        } else {
            console.log(msg);
        }
        try {
            if (this.dotNetRef) {
                this.dotNetRef.invokeMethodAsync('ReportWebglEvent', sessionId || '', eventType, this.liveCount, total)
                    .catch(() => { /* 回線切断時などは無視 */ });
            }
        } catch (e) { /* 橋渡し失敗は無視 */ }
    }
    status() { return { liveCount: this.liveCount, total: this._total() }; }
}
window.webglContextTracker = new WebglContextTracker();

// リンク・右クリックメニューは js/terminal-links.js（固定ビューアと共通）。
// 本体ではパス操作を Blazor の JS 相互運用で行う（成否のトーストは C# 側が出す）。
window.setTerminalPathHost({
    openPath: (sessionId, path) => {
        if (!window.terminalHubDotNetRef) return;
        window.terminalHubDotNetRef.invokeMethodAsync('OnTerminalPathClick', sessionId, path)
            .catch(err => console.error('[Path Detection] open failed:', err));
    },
    openFolder: (sessionId, path) => {
        if (!window.terminalHubDotNetRef) return;
        window.terminalHubDotNetRef.invokeMethodAsync('OnTerminalPathOpenFolder', sessionId, path)
            .catch(err => console.error('[Path Detection] open folder failed:', err));
    },
    resolvePath: (sessionId, path) => window.terminalHubDotNetRef
        ? window.terminalHubDotNetRef.invokeMethodAsync('ResolveTerminalPath', sessionId, path)
        : Promise.resolve(null),
});

// コミットハッシュ検出の設定
// ターミナル出力中の Git コミットハッシュ（7〜40桁の16進）をクリック可能にする。
// クリックで C# 側がコミットを実在チェックし、コミット情報ダイアログを開く。
// アプリ内ダイアログでページ遷移しないため、コピー動作モードでも同じ挙動とする。
// 誤検出対策: 数字のみ/英字のみは除外（バージョン番号や英単語 "defaced" 等を拾わない）、
// 前後が - . / \ _ に隣接するものは除外（GUID の断片やファイル名の一部を拾わない）。
function setupCommitHashDetection(term, sessionId) {
    if (typeof term.registerLinkProvider !== 'function') {
        return;
    }

    const hashRegex = /\b[0-9a-f]{7,40}\b/g;

    const linkProvider = {
        provideLinks: (bufferLineNumber, callback) => {
            // bufferLineNumber は 1 始まり、getLine() は 0 始まり
            const line = term.buffer.active.getLine(bufferLineNumber - 1);
            if (!line) {
                callback(undefined);
                return;
            }

            const { text: lineText, columns } = getBufferLineText(line);

            const links = [];
            let match;
            hashRegex.lastIndex = 0;
            while ((match = hashRegex.exec(lineText)) !== null) {
                const text = match[0];

                // 数字のみ（タイムスタンプ等）・英字のみ（英単語）は除外
                if (!/[a-f]/.test(text) || !/[0-9]/.test(text)) continue;

                // GUID の断片（f49cfab0-13ff-...）やファイル名・パスの一部を拾わない。
                // ただし ".." は範囲表記（68bf789..9931160、push 出力等）なので両側とも許可する
                const prev = lineText[match.index - 1];
                const next = lineText[match.index + text.length];
                const prevIsRange = prev === '.' && lineText[match.index - 2] === '.';
                const nextIsRange = next === '.' && lineText[match.index + text.length + 1] === '.';
                if (prev && /[-.\\/_]/.test(prev) && !prevIsRange) continue;
                if (next && /[-.\\/_]/.test(next) && !nextIsRange) continue;

                links.push({
                    range: {
                        start: { x: columns[match.index] + 1, y: bufferLineNumber },
                        end: { x: columns[match.index + text.length] + 1, y: bufferLineNumber }
                    },
                    text: text,
                    activate: (e, uri) => {
                        if (!isPrimaryClick(e)) return;
                        if (window.terminalHubDotNetRef) {
                            window.terminalHubDotNetRef.invokeMethodAsync('OnTerminalCommitHashClick', sessionId, uri)
                                .catch(err => console.error('[Hash Detection] open failed:', err));
                        }
                    }
                });
            }

            callback(links.length > 0 ? links : undefined);
        }
    };

    try {
        term.registerLinkProvider(linkProvider);
    } catch (error) {
        console.error('[Hash Detection] Failed to register link provider:', error);
    }
}

window.terminalFunctions = {
    // マルチセッション用のターミナル作成関数
    createMultiSessionTerminal: function(terminalId, sessionId, dotNetRef, fontSize) {
        console.log(`[JS] createMultiSessionTerminal開始: terminalId=${terminalId}, sessionId=${sessionId}, fontSize=${fontSize}`);

        // 初期化
        if (!window.multiSessionTerminals) {
            window.multiSessionTerminals = {};
            console.log(`[JS] createMultiSessionTerminal: multiSessionTerminals初期化`);
        }

        // 既存のターミナルがあれば破棄してから再作成
        if (window.multiSessionTerminals[sessionId]) {
            console.warn(`[JS] セッション ${sessionId} の既存ターミナルを破棄して再作成`);
            this.cleanupTerminal(sessionId);
        }

        const Terminal = window.Terminal;
        const FitAddon = window.FitAddon.FitAddon;

        // モバイル判定でフォントサイズを調整（768px以下で2/3サイズ）
        const isMobile = window.innerWidth <= 768;
        const baseFontSize = (typeof fontSize === 'number' && fontSize > 0) ? fontSize : 14;
        const terminalFontSize = isMobile ? Math.round(baseFontSize * 2 / 3) : baseFontSize;

        const term = new Terminal({
            cursorBlink: true,
            fontSize: terminalFontSize,
            // 合成フォント 'TermMix'（app.css の @font-face 参照）。ASCII・罫線は Consolas のまま、
            // 囲み数字（①②③ 等）の範囲だけ等幅日本語フォントへ差し替えて読みやすくする。
            // 末尾はフォント未解決時の保険（Consolas → monospace）。
            fontFamily: "TermMix, 'Cascadia Mono', Consolas, monospace",
            // サーバー側エミュレータの TerminalGrid.MaxScrollback と必ず揃えること。
            // PR #91 以降、画面の真実はエミュレータ側にあり、xterm はセッション切替のたびに
            // そこからのリプレイで作り直される。ここだけ大きくしても、切り替えた瞬間に
            // エミュレータの上限まで減るため「履歴が急に半分になった」ように見えるだけ。
            scrollback: 5000,
            scrollOnInput: true,
            // scrollOnOutput は false にする。true だと出力のたびに最下部へ強制スクロールされ、
            // Claude Code のように毎秒複数回再描画する CLI では、履歴を遡って読むことができなくなる
            // （特にモバイル）。false でも最下部に居るときは新規出力に自動追従する（xterm 標準挙動）。
            scrollOnOutput: false,
            // ED2（CSI 2J 全画面消去）で画面内容をスクロールバックへ退避する（Windows Terminal と同じ挙動）。
            // クリアしても履歴を遡れるようになる。サーバー側のVTエミュレータ（TerminalGrid.EraseInDisplay）
            // も同じ意味論で実装しており、ライブ表示とセッション切替時のリプレイが一致する。
            scrollOnEraseInDisplay: true,
            theme: {
                background: '#1e1e1e',
                foreground: '#d4d4d4',
                cursor: '#d4d4d4',
                black: '#000000',
                red: '#cd3131',
                green: '#0dbc79',
                yellow: '#e5e510',
                blue: '#2472c8',
                magenta: '#bc3fbc',
                cyan: '#11a8cd',
                white: '#e5e5e5',
                brightBlack: '#666666',
                brightRed: '#f14c4c',
                brightGreen: '#23d18b',
                brightYellow: '#f5f543',
                brightBlue: '#3b8eea',
                brightMagenta: '#d670d6',
                brightCyan: '#29b8db',
                brightWhite: '#e5e5e5'
            },
            cols: 120,  // 固定列数
            rows: 30,   // 固定行数
            // convertEol は **false** にすること（初期コミットから true だったが表示崩れの原因だった）。
            // true は裸の LF を CRLF として扱う＝桁を0へ戻す。ところが Claude Code 等の TUI は
            // 「\e[<行>;3H \e[K \n」の形で「桁3を保ったまま次の行へ」を意図して裸 LF を使う。
            // true だと行頭のインデントが失われ、「先頭の空白が詰まる」形で崩れる（2026-07-29 特定）。
            // サーバー側エミュレータ（TerminalGrid.LineFeed）は素の VT どおり桁に触らないので、
            // true のままだとライブ表示とセッション切替時のリプレイで結果が食い違う
            // （＝崩れてもリロード/切替で直る、というあの症状の正体）。両者は必ず揃えること。
            convertEol: false,
            // xterm.js 6.0 で windowsMode は廃止。ConPTY 前提の Windows ヒューリスティクスは windowsPty で指定する。
            // buildNumber 未指定（= reflow無効・非空白終端行を折返し扱い）で旧 windowsMode: true 相当の挙動を維持。
            windowsPty: { backend: 'conpty' },
            allowProposedApi: true  // 提案中のAPIを許可（windowsPty・スクロールバック保持等で必要）
        });
        
        // FitAddonを使う
        const fitAddon = new FitAddon();
        term.loadAddon(fitAddon);
        
        const element = document.getElementById(terminalId);
        if (element) {
            // 既存の内容をクリア（重要！）- より安全なDOM操作を使用
            while (element.firstChild) {
                element.removeChild(element.firstChild);
            }
            
            term.open(element);

            // ===== モバイル用タッチスクロール =====
            // xterm.js 6 でビューポート実装が刷新され（オーバーレイスクロールバー化）、
            // タッチが canvas に食われてネイティブのタッチスクロールが効かなくなった
            // （v5 までは動作していた退行）。指の移動量を scrollLines に変換して自前で処理する。
            // 併せて app.css の .xterm { touch-action: none } でページ全体へのスクロール伝播を抑止。
            attachTouchScroll(term, element);

            // 選択テキストの右クリックメニュー（パスっぽい選択のときだけ出す）
            attachSelectionContextMenu(term, element, sessionId);

            // 診断用イベント履歴（window.terminalDiagTrail 参照）。ホイールは xterm が処理する前の
            // 生イベントを passive で覗くだけで、挙動には影響しない。
            const diagTrail = window.terminalDiagTrail;
            diagTrail.pushInit(sessionId, term.cols, term.rows);
            // DOM イベントの要約（種類・当たった要素・ターミナル右端からの距離・キー）。スクロールバーの
            // 部品（xterm.js 6 は .scrollbar / .slider のオーバーレイ）に当たったかも残す。
            const describeDiagEvent = (ev) => {
                if (!ev) return null;
                const d = { type: ev.type };
                const tg = ev.target;
                if (tg && tg.nodeType === 1) {
                    const cls = typeof tg.className === 'string' ? tg.className.trim().split(/\s+/).slice(0, 3).join('.') : '';
                    d.target = tg.tagName.toLowerCase() + (cls ? '.' + cls : '');
                    d.inScrollbar = !!(tg.closest && tg.closest('.scrollbar, .slider'));
                    d.inTerminal = element.contains(tg);
                }
                if (typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
                    const r = element.getBoundingClientRect();
                    d.x = Math.round(ev.clientX - r.left);
                    d.y = Math.round(ev.clientY - r.top);
                    d.fromRight = Math.round(r.right - ev.clientX);
                }
                if (ev.key !== undefined) {
                    // 操作キー（スクロールや確定に関わるもの）だけ値を残す。文字キーは入力内容（パスワード等の
                    // エコーされない入力を含む）がダンプへ漏れるので「文字キーだった」という分類だけにする
                    d.key = DIAG_OPERATION_KEYS.has(ev.key) ? ev.key : (ev.key.length === 1 ? '(char)' : '(other)');
                    d.mods = (ev.ctrlKey ? 'C' : '') + (ev.shiftKey ? 'S' : '') + (ev.altKey ? 'A' : '') + (ev.metaKey ? 'M' : '');
                }
                if (typeof ev.button === 'number' && ev.type !== 'keydown') d.button = ev.button;
                return d;
            };
            term.onScroll((ydisp) => {
                // 診断 OFF（設定「開発ツール > ターミナル診断」）では何も採らない。スタック採取は onScroll ごとに
                // 走ると出力中のコストになるので、ここで止める
                if (!diagTrail.enabled) return;
                const buf = term.buffer.active;
                // 同期的に引き起こした DOM イベント（window.event）と呼び出し元の数フレーム。
                // 追従遷移のときだけ pushScroll が呼ぶ（通常のスクロールでは採らない）。
                // window.event はイベント配送中でなければ空で、xterm が描画フレームへ遅らせたスクロール（smooth scroll 等）
                // では元のイベントも呼び出し元も残らない。原因の断定ではなく相関の手がかりとして読むこと。
                const getCause = () => {
                    const ev = window.event;
                    // xterm 内部のイベント配送フレーム（_deliver / fire の連鎖）は何段も挟まって肝心の
                    // 呼び出し元を押し出すので除き、xterm 外（terminal.js 等）のフレームだけ数段残す。
                    // 既定の stackTraceLimit(10) では xterm 内の段だけで埋まるので、採取の間だけ広げる
                    const prevLimit = Error.stackTraceLimit;
                    Error.stackTraceLimit = 40;
                    let raw = '';
                    try { raw = new Error().stack || ''; } finally { Error.stackTraceLimit = prevLimit; }
                    // 先頭 4 行は "Error" 行・getCause 自身・pushScroll・この onScroll ハンドラなので読み飛ばす
                    const frames = raw.split('\n').slice(4)
                        .map(l => l.trim().replace(/^at\s+/, ''));
                    const outside = frames.filter(f => f.indexOf('@xterm/xterm') < 0 && f.indexOf('/xterm.js') < 0);
                    const stack = (outside.slice(0, 4).join(' | ') + ' (xterm内 ' + (frames.length - outside.length) + ' 段)').slice(0, 700);
                    return {
                        event: describeDiagEvent(ev),
                        stack,
                        hasFocus: document.hasFocus(),
                        visibility: document.visibilityState,
                        active: describeDiagEvent({ type: 'active', target: document.activeElement })
                    };
                };
                diagTrail.pushScroll(sessionId, ydisp, buf.baseY, buf.length, getCause);
            });
            // 入力操作も capture で覗く（xterm は内部で stopPropagation するものがある）。履歴には積まず
            // 「直前の操作」として覚え、追従遷移に添える。
            const onDiagInput = (ev) => {
                if (!diagTrail.enabled) return;
                try { diagTrail.pushInput(sessionId, describeDiagEvent(ev)); } catch (e) { /* 同上 */ }
            };
            const diagInputTypes = ['pointerdown', 'mousedown', 'mouseup', 'keydown', 'touchstart', 'focusin'];
            diagInputTypes.forEach(tp => element.addEventListener(tp, onDiagInput, { passive: true, capture: true }));
            const onDiagWheel = (ev) => {
                const buf = term.buffer.active;
                diagTrail.pushWheel(sessionId, Math.round(ev.deltaY), ev.deltaMode, buf.viewportY, buf.baseY);
            };
            // xterm.js 6 はホイールでスクロールすると内部要素で stopPropagation() するため、
            // バブリングでは外側の要素に届かない。capture で先に覗く（Codex レビュー P2）。
            element.addEventListener('wheel', onDiagWheel, { passive: true, capture: true });
            element._diagWheelDetach = () => {
                element.removeEventListener('wheel', onDiagWheel, { capture: true });
                diagInputTypes.forEach(tp => element.removeEventListener(tp, onDiagInput, { capture: true }));
            };

            // リサイズ診断用: 最後に通知したサイズと通知元を記録
            let lastNotifiedSize = { cols: 0, rows: 0, source: '', time: 0 };

            // C#側にリサイズを通知する共通関数（診断情報付き）
            function notifyResize(cols, rows, source, detail) {
                if (!dotNetRef) return;
                const now = Date.now();
                const prev = lastNotifiedSize;
                let dupSource = '';
                if (prev.cols === cols && prev.rows === rows && now - prev.time < 500) {
                    dupSource = prev.source;
                }
                lastNotifiedSize = { cols, rows, source, time: now };
                dotNetRef.invokeMethodAsync('OnTerminalSizeChanged', sessionId, cols, rows, source, detail, dupSource);
            }

            // ターミナルを同期的にフィット（バッファ書き込み前に確実に初期化完了させるため）
            try {
                fitAddon.fit();
                console.log(`[JS] createMultiSessionTerminal: 初期fit完了 cols=${term.cols}, rows=${term.rows}`);
                notifyResize(term.cols, term.rows, 'init', '');
            } catch (e) {
                console.log(`[JS] createMultiSessionTerminal: 初期fitエラー (無視): ${e.message}`);
            }
            
            // 直接入力モードのハンドラー
            term.onData((data) => {
                if (dotNetRef) {
                    dotNetRef.invokeMethodAsync('SendInput', sessionId, data);
                }
            });
            
            // レンダリング後のイベント（再描画完了を検出）
            // 自動スクロールは削除 - ユーザーのスクロール操作を妨げないため
            
            // カスタムキーハンドラー
            term.attachCustomKeyEventHandler((arg) => {
                // Ctrl+C: テキスト選択がある場合はコピー動作を許可
                if (arg.ctrlKey && arg.code === "KeyC" && arg.type === "keydown") {
                    const selection = term.getSelection();
                    if (selection) {
                        // テキスト選択がある場合はブラウザのデフォルトコピー動作を許可
                        // false を返すことで xterm.js の処理をスキップし、
                        // ブラウザのデフォルトのコピー動作を有効にする
                        return false;
                    }
                    // 選択がない場合は通常のCtrl+C（中断）として動作
                }

                return true; // その他のキーは通常通り処理
            });
            
            // xterm.jsのリサイズイベントリスナーを追加
            term.onResize((size) => {
                window.terminalDiagTrail.push(sessionId, 'resize', { cols: size.cols, rows: size.rows });
                notifyResize(size.cols, size.rows, 'onResize', '');
            });

            // ResizeObserverを設定
            window.resizeObserverManager.add(sessionId, element, () => {
                // 非表示のターミナルではfit()をスキップ（11x5のような極小サイズになるのを防ぐ）
                if (element.style.display === 'none' || element.offsetParent === null) {
                    return;
                }

                // 要素のサイズが極小の場合もスキップ
                if (element.clientWidth < 100 || element.clientHeight < 100) {
                    return;
                }

                const beforeCols = term.cols, beforeRows = term.rows;
                if (fitAddon) {
                    fitAddon.fit();
                    const afterCols = term.cols, afterRows = term.rows;
                    const changed = (beforeCols !== afterCols || beforeRows !== afterRows);

                    // 極小サイズの場合はC#への通知をスキップ
                    if (afterCols < 20 || afterRows < 10) {
                        return;
                    }

                    // fit()でサイズが変わった場合、onResizeが自動発火してC#に通知される
                    // サイズ変化なしの場合のみここから通知（onResizeは発火しないため）
                    if (!changed) {
                        notifyResize(afterCols, afterRows, 'ResizeObserver',
                            `dom=${element.clientWidth}x${element.clientHeight},noChange`);
                    }
                    // changed時はonResizeが発火するので通知不要
                }
            });
            
            // URL検出機能を追加
            setupUrlDetection(term);

            // ファイルパス検出機能を追加（フォルダ=Explorer/ファイル=既定アプリで開く）
            setupFilePathDetection(term, sessionId);
            setupCommitHashDetection(term, sessionId);

            // Unicode11 + VS16 拡幅プロバイダをロード（実装は js/unicode-vs16.js に共通化。
            // 診断ツール rawring-replay.html と同じ関数を使い、本体との規則ズレを防ぐ）
            if (typeof window.registerUnicode11Vs16 === 'function') {
                const activeVersion = window.registerUnicode11Vs16(term);
                console.log(`[Unicode11] provider loaded: activeVersion=${activeVersion}`);
            }

            // WebglAddonをロード（GPU描画。xterm.js 6.0 で廃止された CanvasAddon の後継）
            // WebGLコンテキストは GPU リセットやスリープ復帰、コンテキスト数上限超過で失われることがある。
            // onContextLoss でアドオンを破棄すると xterm.js が自動的に DOM レンダラーへフォールバックする。
            let loadedWebglAddon = null; // 下の multiSessionTerminals へ載せて cleanup 時に計測減算する
            if (typeof WebglAddon !== 'undefined' && WebglAddon.WebglAddon) {
                try {
                    const webglAddon = new WebglAddon.WebglAddon();
                    webglAddon.onContextLoss(() => {
                        console.warn('[WebglAddon] WebGLコンテキスト喪失を検出。アドオンを破棄しDOMレンダラーへフォールバック');
                        // 計測: このセッションのコンテキストが失われた（生存数 -1）。二重減算を避けるため
                        // multiSessionTerminals 側の参照が残っている時だけ数える。
                        const info = window.multiSessionTerminals && window.multiSessionTerminals[sessionId];
                        if (info && info.webglAddon) {
                            window.webglContextTracker.event(sessionId, 'contextlost', -1);
                            info.webglAddon = null;
                        }
                        try { webglAddon.dispose(); } catch (e) { /* 破棄失敗は無視 */ }
                    });
                    term.loadAddon(webglAddon);
                    loadedWebglAddon = webglAddon;
                    window.webglContextTracker.event(sessionId, 'load', +1);
                    console.log('[WebglAddon] WebglAddon loaded successfully');

                    // 生の canvas イベントも監視（ブラウザが復帰したときの webglcontextrestored は
                    // アドオン破棄後には onContextLoss 経由で拾えないため、ここで観測する。計測は増減しない）。
                    try {
                        element.querySelectorAll('canvas').forEach(cv => {
                            cv.addEventListener('webglcontextlost', () => {
                                window.webglContextTracker.event(sessionId, 'contextlost-raw', 0);
                            }, false);
                            cv.addEventListener('webglcontextrestored', () => {
                                window.webglContextTracker.event(sessionId, 'contextrestored-raw', 0);
                            }, false);
                        });
                    } catch (e) { /* リスナー登録失敗は無視 */ }
                } catch (error) {
                    console.error('[WebglAddon] Failed to load WebglAddon:', error);
                }
            }

            window.multiSessionTerminals[sessionId] = {
                terminal: term,
                fitAddon: fitAddon,
                // コンテナ要素。cleanupTerminal がタッチリスナー解除と DOM クリアに使う。
                // id から組み立てると命名規則（terminal-{guid}）に依存し、シェルパネルで外れる。
                container: element,
                // 生きている WebglAddon の参照（診断計測用）。喪失/破棄で null にして二重減算を防ぐ。
                webglAddon: loadedWebglAddon
            };

            // フロー制御マネージャーにdotNetRefを設定
            if (dotNetRef) {
                window.flowControlManager.setDotNetRef(sessionId, dotNetRef);
                // WebGL 計測イベントの Serilog 橋渡し先（Root は回線ごとに1つ。最新へ更新）
                window.webglContextTracker.setDotNetRef(dotNetRef);
            }
            
            // console.log(`[JS] ターミナル作成成功: sessionId=${sessionId}`);
            // console.log(`[JS] 現在のターミナル数: ${Object.keys(window.multiSessionTerminals).length}`);

        } else {
            // DOM要素が見つからない場合はエラーログを出力
            console.error(`[JS] createMultiSessionTerminal: DOM要素が見つかりません terminalId=${terminalId}`);
            return null;
        }

        return {
            write: (data) => {
                const dataLength = data.length;

                // フロー制御: 書き込み前にバイト数を加算
                window.flowControlManager.beforeWrite(sessionId, dataLength);

                // 診断用イベント履歴: 書き込み直前の表示位置を添えて残す
                const bufBeforeWrite = term.buffer.active;
                window.terminalDiagTrail.pushWrite(sessionId, dataLength, { ydisp: bufBeforeWrite.viewportY, baseY: bufBeforeWrite.baseY });

                // サーバー側の状態バッファが復元順序を保証するため、ANSIシーケンスを
                // 加工せず、そのままxtermへ渡す。
                term.write(data, () => {
                    // 書き込み完了後にフロー制御を更新
                    window.flowControlManager.afterWrite(sessionId, dataLength);
                });
            },
            clear: () => term.clear(),
            focus: () => term.focus(),
            resize: async () => {
                // DOMの表示切替とBlazorの描画が完了した後のレイアウトでfitする。
                // 通常はブラウザーの描画フレームに同期する。バックグラウンドタブでは
                // requestAnimationFrameが停止するため即時に進み、途中で非表示になった
                // 場合にも安全弁で復元処理を止めない。
                await new Promise(resolve => {
                    let completed = false;
                    const finish = () => {
                        if (completed) return;
                        completed = true;
                        clearTimeout(fallbackTimer);
                        resolve();
                    };
                    const fallbackTimer = setTimeout(finish, 250);

                    if (document.visibilityState !== 'visible') {
                        finish();
                        return;
                    }

                    requestAnimationFrame(() => requestAnimationFrame(finish));
                });

                if (fitAddon) {
                    try {
                        fitAddon.fit();
                    } catch (e) {
                        console.log(`[Resize] resize() エラー ${sessionId.substring(0,8)}: ${e.message}`);
                    }
                }
            },
            getSize: () => {
                return { cols: term.cols, rows: term.rows };
            }
            // 破棄は terminalFunctions.cleanupTerminal に一本化する。ここに dispose を生やすと
            // フロー制御・タッチリスナー・DOM クリアを取りこぼした不完全な破棄経路が増える。
        };
    },

    // ターミナル表示制御関数
    hideAllTerminals: function() {
        console.log('[JS] hideAllTerminals: 開始');
        const allTerminals = document.querySelectorAll('[id^="terminal-"]');
        console.log(`[JS] hideAllTerminals: ${allTerminals.length}個のターミナルを非表示に`);
        allTerminals.forEach(terminal => {
            console.log(`[JS] hideAllTerminals: ${terminal.id}を非表示に設定`);
            terminal.style.display = 'none';
        });
        console.log('[JS] hideAllTerminals: 完了');
    },

    // コンテナの表示を戻すだけ。hideAllTerminals が display:none にしたのを対で戻す。
    // xterm 内部DOMの修復（子要素の総当たり再表示・親への再アタッチ）は、Blazor が DOM を
    // 差し替えていた時代の対症療法で、xterm が意図的に隠す内部要素まで触るリスクがあった。
    // 呼び出し元(SelectSession)は直後に xterm を作り直してリプレイするため、
    // ここでの focus/refresh も不要。
    showTerminal: function(sessionId) {
        const terminal = document.getElementById(`terminal-${sessionId}`);
        if (!terminal) {
            console.error(`[JS] showTerminal: ターミナル要素が見つからない terminal-${sessionId}`);
            return;
        }
        terminal.style.display = 'block';
    },
    
    // ターミナルクリーンアップ関数
    // ターミナル表示の固定ビューア（wwwroot/terminal-snapshot.html）を別ウィンドウで開く。
    // Blazor の @onclick 経由（サーバー往復の後）だとユーザー操作の文脈が切れてポップアップブロックに掛かるため、
    // ボタンの素の onclick からここを同期で呼ぶ。サイズはいま表示中のターミナル領域に合わせる。
    // いまのスクロール位置とマウス選択範囲もビューアに引き継ぐ（スクロールバックを遡って眺めていた箇所や、
    // 選んでいた行をそのまま固定したい用途）。行は「バッファ最下行から何行上か」で渡す。本体とビューアは
    // scrollback が同じ 5000 行で内容も同じ直列化なので末尾からの行数はそろうが、ビューア側の行数（rows）は
    // ウィンドウ高さに合わせて変わるため、先頭からの絶対行では一致しない。
    openSnapshotWindow: function(sessionId) {
        const entry = window.multiSessionTerminals && window.multiSessionTerminals[sessionId];
        const term = entry && entry.terminal ? entry.terminal : null;
        const fontSize = term ? term.options.fontSize : 14;
        const container = document.getElementById('terminal-' + sessionId);
        const rect = container ? container.getBoundingClientRect() : null;
        const width = Math.max(480, Math.round(rect ? rect.width + 24 : 1000));
        const height = Math.max(320, Math.round(rect ? rect.height + 40 : 700));
        let url = '/terminal-snapshot.html?session=' + encodeURIComponent(sessionId) + '&fontSize=' + encodeURIComponent(fontSize);
        // リンクの動作設定（デバイス別設定。ビューアは Blazor を持たないので開くときに渡す。terminal-links.js の変数）
        if (terminalLinkCopyMode) url += '&linkCopy=1';
        if (!markdownViewerEnabled) url += '&mdViewer=0';
        if (term) {
            const buf = term.buffer.active;
            // 行の照合用に、その行の表示テキストも添える（ビューア側が行数の勘定のずれを補正する手掛かり。先頭 120 文字）。
            // 正規化はビューア側（terminal-snapshot.html の normalizeAnchor）と同じにする。切り出しはコードポイント単位
            //（String.slice だとサロゲートペアの絵文字を割って encodeURIComponent が URIError になる）
            const lineText = (y) => {
                const line = buf.getLine(y);
                return line ? Array.from(line.translateToString(true).trim()).slice(0, 120).join('') : '';
            };
            // 最下行まで見ている状態（追従中）なら 0。遡っていれば遡った行数
            const scrollUp = Math.max(0, buf.baseY - buf.viewportY);
            if (scrollUp > 0) {
                url += '&scrollUp=' + scrollUp + '&top=' + encodeURIComponent(lineText(buf.viewportY));
            }
            if (term.hasSelection()) {
                const pos = term.getSelectionPosition();
                if (pos) {
                    // 選択の始点・終点（終点は排他）。y は末尾からの行数に直して渡す
                    url += '&sel=' + [pos.start.x, buf.length - pos.start.y, pos.end.x, buf.length - pos.end.y].join(',')
                        + '&selText=' + encodeURIComponent(lineText(pos.start.y));
                }
            }
        }
        const features = 'popup,noopener,noreferrer,width=' + width + ',height=' + height;
        window.open(url, '_blank', features);
    },

    cleanupTerminal: function(sessionId) {

        // フロー制御のクリーンアップ
        window.flowControlManager.remove(sessionId);
        window.terminalDiagTrail.push(sessionId, 'dispose', {});
        if (window.terminalDiagPendingText) {
            delete window.terminalDiagPendingText[sessionId];
        }

        // ResizeObserverのクリーンアップ
        window.resizeObserverManager.remove(sessionId);
        
        // コンテナは作成時に保持した参照を使う。id を `terminal-${sessionId}` と組み立てると
        // 通常セッション（コンテナ terminal-{guid}）でしか当たらず、シェルパネル
        // （コンテナ shell-panel-*、キー shell-term-*）ではタッチリスナー解除と
        // DOM クリアが空振りする。旧データ用に getElementById もフォールバックとして残す。
        const terminalInfo = window.multiSessionTerminals && window.multiSessionTerminals[sessionId];
        const terminalDiv = terminalInfo?.container || document.getElementById(`terminal-${sessionId}`);

        // ターミナルインスタンスのクリーンアップ
        if (terminalInfo) {
            // 計測: まだ生きている WebGL コンテキストを手放す（喪失で既に null 済みなら数えない）。
            // term.dispose() がアドオンも破棄するので、ここでは生存数の減算のみ行う。
            if (terminalInfo.webglAddon) {
                window.webglContextTracker.event(sessionId, 'dispose', -1);
                terminalInfo.webglAddon = null;
            }
            if (terminalInfo.terminal) {
                try {
                    terminalInfo.terminal.dispose();
                } catch (e) {
                    // WebglAddonの内部レンダラーが不整合な状態（スリープ復帰後・コンテキスト喪失後等）でも安全に破棄
                    console.log(`[JS] cleanupTerminal: dispose()エラー（無視）: ${e.message}`);
                }
                console.log(`[JS] cleanupTerminal: ターミナル ${sessionId} を破棄`);
            }
            delete window.multiSessionTerminals[sessionId];
            console.log(`[JS] cleanupTerminal: multiSessionTerminalsから削除`);
        }
        else {
            console.log(`[JS] cleanupTerminal: ★★★ 警告: 削除対象のターミナルが存在しない sessionId=${sessionId}`);
        }

        // ターミナルdiv内をクリア - より安全なDOM操作を使用
        if (terminalDiv) {
            // 登録したリスナーを外す（破棄済み term への参照を残さない）
            if (typeof terminalDiv._touchScrollDetach === 'function') {
                terminalDiv._touchScrollDetach();
            }
            if (typeof terminalDiv._selectionMenuDetach === 'function') {
                terminalDiv._selectionMenuDetach();
            }
            if (typeof terminalDiv._diagWheelDetach === 'function') {
                terminalDiv._diagWheelDetach();
            }
            while (terminalDiv.firstChild) {
                terminalDiv.removeChild(terminalDiv.firstChild);
            }
            // console.log(`[JS] ターミナルdiv terminal-${sessionId} をクリア`);
        }
    },

    // ターミナル破棄関数
    destroyTerminal: function(sessionId) {
        this.cleanupTerminal(sessionId);
    },

    // 診断用: xterm 側の「実際に見えている状態」を取り出す（「この画面を保存」から呼ぶ）。
    // サーバーのエミュレータが持つ画面と突き合わせ、崩れ・飛びがどちら側の問題かを切り分ける材料。
    // text は全行（スクロールバック込み）の平文。装飾は落とす。
    // 全行の平文は最大で 1MB を超えうる（5000 行 x 190 桁 x 全角）。Blazor Server の JS→C# 戻り値も
    // SignalR の受信上限（Program.cs で 1MiB）の対象で、超えると回線ごと切断されて証拠を失うため、
    // 本文はここで保留しておき readDiagnosticsTextChunk でチャンクに分けて取り出す（Codex レビュー P1）。
    // 戻り値には本文の長さとチャンク数だけを載せる。
    captureDiagnostics: function(sessionId) {
        const info = window.multiSessionTerminals && window.multiSessionTerminals[sessionId];
        const events = window.terminalDiagTrail.get(sessionId);
        if (!info || !info.terminal) {
            return { available: false, events };
        }
        const term = info.terminal;
        const buf = term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
            const line = buf.getLine(i);
            lines.push(line ? line.translateToString(true) : '');
        }
        const text = lines.join('\n');
        const chunkSize = 100000;
        // 保留にはトークンと時刻を付ける。同じセッションで取得中に再度押されても先行分と混ざらないよう、
        // チャンク読み出しはトークン一致を要求する。回線切断などで回収されなかった保留は、次の保留作成時に
        // 60 秒超のものを捨てる（cleanupTerminal でも捨てる）。（Codex レビュー 2 周目 P2 x2）
        window.terminalDiagPendingText = window.terminalDiagPendingText || {};
        const now = Date.now();
        for (const key of Object.keys(window.terminalDiagPendingText)) {
            if (now - window.terminalDiagPendingText[key].createdAt > 60000) {
                delete window.terminalDiagPendingText[key];
            }
        }
        const textToken = now.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
        window.terminalDiagPendingText[sessionId] = { text, token: textToken, createdAt: now };
        return {
            available: true,
            cols: term.cols,
            rows: term.rows,
            viewportY: buf.viewportY,
            baseY: buf.baseY,
            length: buf.length,
            cursorX: buf.cursorX,
            cursorY: buf.cursorY,
            bufferType: buf.type,
            scrollbackOption: term.options.scrollback,
            hasWebgl: !!info.webglAddon,
            visible: info.container ? info.container.style.display !== 'none' : null,
            textLength: text.length,
            textToken,
            textChunkSize: chunkSize,
            textChunkCount: Math.ceil(text.length / chunkSize),
            events
        };
    },

    // captureDiagnostics で保留した本文を start 文字目から chunkSize 文字だけ返す。最後まで渡したら保留を捨てる。
    // チャンク境界はサロゲートペアを割らない（高位サロゲートで終わるなら 1 文字手前で切る）ので、
    // 呼び出し側は次の開始位置に戻り値の nextStart を使う。
    // token が保留のものと違えば null（取得中に別の保存が始まって保留が差し替わった＝先行分は失敗扱い）。
    readDiagnosticsTextChunk: function(sessionId, token, start, chunkSize) {
        const entry = window.terminalDiagPendingText && window.terminalDiagPendingText[sessionId];
        if (!entry || entry.token !== token || typeof entry.text !== 'string') {
            return null;
        }
        const pending = entry.text;
        let end = Math.min(start + chunkSize, pending.length);
        if (end < pending.length) {
            const code = pending.charCodeAt(end - 1);
            if (code >= 0xD800 && code <= 0xDBFF) { end -= 1; }
        }
        const chunk = pending.substring(start, end);
        if (end >= pending.length) {
            delete window.terminalDiagPendingText[sessionId];
        }
        return { chunk, nextStart: end, done: end >= pending.length };
    },

    // 途中で失敗したときに保留を捨てる
    discardDiagnosticsText: function(sessionId) {
        if (window.terminalDiagPendingText) {
            delete window.terminalDiagPendingText[sessionId];
        }
    },

    // ターミナルをリフレッシュ（バッファ復元後の表示更新用）
    refreshTerminal: function(sessionId) {
        if (window.multiSessionTerminals && window.multiSessionTerminals[sessionId]) {
            const terminalInfo = window.multiSessionTerminals[sessionId];
            const term = terminalInfo.terminal;

            if (term) {
                try {
                    // サイズ変更は行わず、全行の再描画だけを実行する。
                    term.refresh(0, term.rows - 1);

                    console.log(`[JS] refreshTerminal: リフレッシュ完了 sessionId=${sessionId}, cols=${term.cols}, rows=${term.rows}`);
                } catch (e) {
                    console.log(`[JS] refreshTerminal: エラー ${e.message}`);
                }
            }
        }
    },

    // 全ターミナルのフォントサイズを一括更新
    updateAllTerminalFontSizes: function(fontSize) {
        if (!window.multiSessionTerminals) return;

        const isMobile = window.innerWidth <= 768;
        const actualSize = isMobile ? Math.round(fontSize * 2 / 3) : fontSize;

        for (const sessionId of Object.keys(window.multiSessionTerminals)) {
            const terminalInfo = window.multiSessionTerminals[sessionId];
            if (terminalInfo && terminalInfo.terminal) {
                terminalInfo.terminal.options.fontSize = actualSize;

                // 表示中のターミナルのみfit()を実行（非表示はResizeObserverに委譲）
                const element = terminalInfo.terminal.element;
                if (element && element.offsetParent !== null && terminalInfo.fitAddon) {
                    try {
                        terminalInfo.fitAddon.fit();
                    } catch (e) {
                        console.log(`[JS] updateAllTerminalFontSizes: fit()エラー sessionId=${sessionId}: ${e.message}`);
                    }
                }
            }
        }
        console.log(`[JS] updateAllTerminalFontSizes: fontSize=${fontSize}, actualSize=${actualSize}`);
    }
};
