// ターミナルのリンク（URL / ファイルパス）と右クリックメニュー、コピー通知。
// 本体（terminal.js）と固定ビューア（terminal-snapshot.html）の共通実装。
//
// DOM と xterm には依存するが、Blazor には依存しない。パスを開く等のサーバー側の操作は
// setTerminalPathHost で渡される実装を通す（本体=JS 相互運用、ビューア=HTTP API）。
// 設定（コピー動作モード・Markdown ビューア）は setTerminalLinkCopyMode / setMarkdownViewerEnabled で受ける。
// 依存: js/path-tokens.js（findPathTokens）を先に読み込むこと。メニューの見た目は css/terminal-links.css。
// コミットハッシュのリンクは本体のダイアログを開くので terminal.js 側に残している。

// ターミナル内リンクの動作モード（true = 開かずにURLをコピーする）。
// モバイル全画面（ホーム画面ショートカット等）では遷移すると戻れなくなるため、
// デバイス別設定として Blazor 側から setTerminalLinkCopyMode で反映される。
let terminalLinkCopyMode = false;
window.setTerminalLinkCopyMode = function (enabled) {
    terminalLinkCopyMode = !!enabled;
};

// .md のパスをクリックしたとき、既定アプリではなく TerminalHub の Markdown ビューア
// （wwwroot/markdown-viewer.html、別ウィンドウ・自動更新）で開くか。デバイス別設定（既定 ON）として
// Blazor 側から setMarkdownViewerEnabled で反映される。OFF でも右クリックメニューからは開ける。
// コピー動作モードより優先する（ビューアはブラウザ内で完結するので、モバイルでも役に立つ）。
let markdownViewerEnabled = true;
window.setMarkdownViewerEnabled = function (enabled) {
    markdownViewerEnabled = !!enabled;
};

// 末尾の行番号表記（README.md:12）は C# 側の解決で落とされるので、ここでも許容する
function isMarkdownPath(text) {
    return /\.(md|markdown)(?::\d+)*$/i.test((text || '').trim());
}

function openMarkdownViewer(sessionId, path) {
    // パスの解決（セッションの作業フォルダ基準・実在チェック）はビューア側が API 経由で行う。
    // ここで C# に問い合わせてから開くと、クリックから window.open までが非同期になりポップアップブロックに掛かる
    const width = Math.min(960, Math.max(480, Math.round((window.screen.availWidth || 1200) * 0.6)));
    const height = Math.max(480, Math.round((window.screen.availHeight || 900) * 0.9));
    const url = '/markdown-viewer.html?session=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent((path || '').trim());
    window.open(url, '_blank', 'popup,noopener,noreferrer,width=' + width + ',height=' + height);
}

// リンク活性化を左クリックだけに限定するガード。
// xterm はリンクの activate を呼ぶ前にマウスボタンを見ないため、素通しにすると
// 右クリック（コンテキストメニューを出したいだけ）や中クリックでもリンクが開いてしまう。
// button: 0=左 / 1=中 / 2=右。event が無い経路（将来の API 変更等）では従来どおり通す。
function isPrimaryClick(e) {
    return !e || e.button === undefined || e.button === 0;
}

// リンクのアクティベート処理（WebLinksAddon / フォールバック共通）
function activateTerminalLink(uri) {
    if (terminalLinkCopyMode) {
        copyLinkToClipboard(uri);
    } else {
        window.open(uri, '_blank', 'noopener,noreferrer');
    }
}

// URLをクリップボードにコピーして通知を出す
function copyLinkToClipboard(uri) {
    // タップでターミナル(の隠しtextarea)にフォーカスが移り、モバイルでは
    // ソフトウェアキーボードが開いてしまう。コピーモードでは入力する意図が
    // 無いので、フォーカスを外してキーボードの出現を抑止する。
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }

    const notify = (ok) => showLinkCopyNotice(uri, ok);
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(uri).then(() => notify(true)).catch(() => notify(false));
    } else {
        notify(false);
    }
}

// コピー結果の軽量トースト（Blazor を介さず JS だけで完結させる）
// キーボードや下部パネルに隠れないよう画面上部に表示する
function showLinkCopyNotice(uri, success) {
    showTerminalNotice(success ? `📋 コピーしました: ${uri}` : `コピーできませんでした: ${uri}`, success);
}

// 成否の軽量トースト（緑=成功 / 赤=失敗）。固定ビューアのパス操作の結果通知にも使う
function showTerminalNotice(message, success) {
    const existing = document.getElementById('terminal-link-copy-notice');
    if (existing) existing.remove();

    const div = document.createElement('div');
    div.id = 'terminal-link-copy-notice';
    div.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);' +
        'max-width:90vw;padding:8px 16px;border-radius:8px;z-index:3000;' +
        'font-size:0.85rem;color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.4);' +
        'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
        (success ? 'background:#198754;' : 'background:#dc3545;');
    div.textContent = message;
    document.body.appendChild(div);
    setTimeout(() => div.remove(), 3000);
}

// バッファ行のテキストを取得（各リンクプロバイダー共通）
// ワイド文字（全角等）の2セル目は getChars() が空を返すためスペースで埋め、
// 文字列インデックスとターミナル列番号を揃える
// 行のテキストと、各文字が始まるセル列(0始まり)の対応表を返す。
//
// 全角文字は2セルを占め、xterm は2セル目を「幅0・getChars()=''」のセルとして返す。
// これを ' ' として拾うと（旧実装）パスの途中に空白が入り、空白を含まない前提の
// パス検出（path-tokens.js）がそこで切れる（例: C:\Users\info\テスト用メモ.md が
// "C:\Users\info\テ" までしかリンク化されない）。幅0のセルは飛ばす。
//
// また x はセル列なので、全角があると文字数（match.index）とズレる。columns で引き直す。
function getBufferLineText(line) {
    let text = '';
    const columns = [];
    for (let i = 0; i < line.length; i++) {
        const cell = line.getCell(i);
        if (!cell || cell.getWidth() === 0) {
            continue; // 全角の後続セル（幅0）は本体側に含まれている
        }
        const chars = cell.getChars() || ' ';
        // サロゲートペアや結合文字で chars が複数コード単位になる場合も同じ列を指す
        for (let k = 0; k < chars.length; k++) {
            columns.push(i);
        }
        text += chars;
    }
    columns.push(line.length); // 末尾（マッチ終端の変換用）
    return { text, columns };
}

// ファイルパスの検出（正規表現と除外条件）は js/path-tokens.js の findPathTokens に一本化。
// リンクプロバイダ（setupFilePathDetection）と右クリックメニュー（pathTokenAtCell）の両方が
// これを使う（＝表示上クリック可能なパスと、右クリックで拾うパスが必ず一致する）。

// URL検出の正規表現。ここを唯一の定義とし、WebLinksAddon にも urlRegex オプションで渡す
// （＝左クリックでリンクになる範囲と、右クリック・フォールバックで拾う範囲が必ず一致する）。
//
// 中身は WebLinksAddon 0.12.0 の既定パターンから **本体部分の除外文字から `!` を外した** もの。
// 既定では `!` が本体に入れないため、`https://www.chatwork.com/#!rid443369592` のような
// hashbang 形式が `.../#` で切れてリンクにならなかった。
// 末尾の1文字だけは別の（`!` を含む）除外クラスなので、`http://example.com!` の `!` や
// 文末の `.` `,` は従来どおり URL に巻き込まれない。
const URL_TOKEN_REGEX = /(https?|HTTPS?):[/]{2}[^\s"'*(){}|\\\^<>`]*[^\s"':,.!?{}|\\\^~\[\]`()<>]/g;

// ファイルパス検出の設定
// Claude Code 等が出力するファイル/フォルダ表記をクリック可能にする。
// 検出は割り切り: 「/ または \ を含むトークン（末尾まで丸ごと）」と
// 「拡張子付きファイル（拡張子は英字始まり、バージョン番号 1.0.65 等を除外）」。
// ドットファイル単体（.gitignore 等）は検出対象外（許容）。
// フォルダかファイルかは C# 側で実在チェックして判定する。誤検出してもクリック時に「見つかりません」に落ちるだけ。
// クリック時: コピー動作モード(terminalLinkCopyMode)ならコピー、通常は C# 側で
// フォルダ=エクスプローラー / ファイル=既定アプリ で開く。
function setupFilePathDetection(term, sessionId) {
    if (typeof term.registerLinkProvider !== 'function') {
        console.warn('[Path Detection] registerLinkProvider not available');
        return;
    }

    // 検出（正規表現と除外条件）は path-tokens.js の findPathTokens に一本化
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
            for (const { index, text } of findPathTokens(lineText)) {
                links.push({
                    range: {
                        start: { x: columns[index] + 1, y: bufferLineNumber },
                        end: { x: columns[index + text.length] + 1, y: bufferLineNumber }
                    },
                    text: text,
                    activate: (e, uri) => { if (isPrimaryClick(e)) activateTerminalPath(sessionId, uri); }
                });
            }

            callback(links.length > 0 ? links : undefined);
        }
    };

    try {
        term.registerLinkProvider(linkProvider);
        console.log('[Path Detection] link provider registered');
    } catch (error) {
        console.error('[Path Detection] Failed to register link provider:', error);
    }
}

// 本体（terminal.js が Blazor の JS 相互運用で実装）と固定ビューア（terminal-snapshot.html が HTTP API で実装）で
// 処理系が違うパス操作を、ここから呼ぶための差し込み口。成否の通知も実装側が出す。
//   openPath(sessionId, path)    : 開く（フォルダ=エクスプローラー / ファイル=既定アプリ）
//   openFolder(sessionId, path)  : 親フォルダを開いて対象を選択状態にする
//   resolvePath(sessionId, path) : Promise<string|null>（実在するフルパス。無ければ null）
let terminalPathHost = null;
window.setTerminalPathHost = function (host) {
    terminalPathHost = host;
};

function activateTerminalPath(sessionId, path) {
    if (markdownViewerEnabled && isMarkdownPath(path)) {
        openMarkdownViewer(sessionId, path);
        return;
    }
    if (terminalLinkCopyMode) {
        // コピー動作モード: URL と同様に開かずコピーする（モバイル全画面向け）
        copyLinkToClipboard(path);
        return;
    }
    openTerminalPathWithApp(sessionId, path);
}

// セッションのフォルダ基準に解決し、フォルダ=Explorer / ファイル=既定アプリ で開く（実装は差し込み口）
function openTerminalPathWithApp(sessionId, path) {
    if (terminalPathHost) terminalPathHost.openPath(sessionId, path);
}


// URL検出の設定
function setupUrlDetection(term) {
    // WebLinksAddonが利用可能か確認
    if (typeof WebLinksAddon !== 'undefined' && WebLinksAddon.WebLinksAddon) {
        try {
            // WebLinksAddonを作成（URLをクリック可能にする）
            // 既定ハンドラは直接 window.open するため、コピー動作モードを差し込めるようカスタムハンドラを渡す。
            // urlRegex には共通の URL_TOKEN_REGEX を渡し、既定パターン（`!` を拾えず hashbang URL が
            // 途中で切れる）を上書きする。右クリック側と同じ範囲になるのもこれが理由。
            const webLinksAddon = new WebLinksAddon.WebLinksAddon((event, uri) => {
                if (isPrimaryClick(event)) activateTerminalLink(uri);
            }, { urlRegex: new RegExp(URL_TOKEN_REGEX.source) });
            term.loadAddon(webLinksAddon);
            console.log('[URL Detection] WebLinksAddon loaded successfully');
        } catch (error) {
            console.error('[URL Detection] Failed to load WebLinksAddon:', error);
            // フォールバック: 手動実装を使用
            setupUrlDetectionFallback(term);
        }
    } else {
        console.warn('[URL Detection] WebLinksAddon not available, using fallback');
        // フォールバック: 手動実装を使用
        setupUrlDetectionFallback(term);
    }
}

// WebLinksAddonが使用できない場合のフォールバック実装
function setupUrlDetectionFallback(term) {
    // HTTP/HTTPSのURLパターン（右クリック検出と共有の URL_TOKEN_REGEX から都度作る）
    const urlRegex = new RegExp(URL_TOKEN_REGEX.source, 'g');
    
    // registerLinkProvider による手動リンクプロバイダー登録（xterm.js 6.0 でも利用可能）
    if (typeof term.registerLinkProvider === 'function') {
        const linkProvider = {
            provideLinks: (bufferLineNumber, callback) => {
                // bufferLineNumber は 1 始まり、getLine() は 0 始まり
                const line = term.buffer.active.getLine(bufferLineNumber - 1);
                if (!line) {
                    callback(undefined);
                    return;
                }
                
                // 行のテキストを取得
                const { text: lineText, columns } = getBufferLineText(line);

                // URLを検出
                const links = [];
                let match;
                urlRegex.lastIndex = 0; // 正規表現をリセット
                
                while ((match = urlRegex.exec(lineText)) !== null) {
                    const link = {
                        range: {
                            start: { x: columns[match.index] + 1, y: bufferLineNumber },
                            end: { x: columns[match.index + match[0].length] + 1, y: bufferLineNumber }
                        },
                        text: match[0],
                        activate: (e, uri) => {
                            if (!isPrimaryClick(e)) return;
                            console.log('[URL Detection] Link activated:', uri);
                            activateTerminalLink(uri);
                        }
                    };
                    links.push(link);
                }
                
                callback(links.length > 0 ? links : undefined);
            }
        };
        
        try {
            term.registerLinkProvider(linkProvider);
            console.log('[URL Detection] Fallback: Successfully registered link provider');
        } catch (error) {
            console.error('[URL Detection] Fallback: Failed to register link provider:', error);
        }
    } else {
        console.warn('[URL Detection] Fallback: No suitable API found for URL detection');
    }
}

// ---- 選択テキストの右クリックメニュー ----
//
// リンクプロバイダはトークンの「境界」を推測する必要があり、日本語やスペースを含む
// ファイル名では破綻するため対応を見送っている。選択は境界をユーザーが与えてくれるので、
// 選択テキストならその制約がない（「パスっぽいか」の判定自体は容易）。
//
// パスっぽい選択があるときだけ自前メニューを出し、それ以外はネイティブメニューに素通しする。
// こうすると通常の文章を選んでの DeepL・スペルチェック・絵文字は従来どおり使える。

// 選択がパスらしいか。リンクプロバイダの findPathTokens と違い境界の切り出しは不要で、
// 「区切り文字を含むか / ドライブレターで始まるか / 拡張子で終わるか」だけ見る。
function looksLikePath(text) {
    if (!text || text.length > 4096 || /[\r\n]/.test(text)) return false;
    return /[\\/]/.test(text) || /^[A-Za-z]:/.test(text) || /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(text);
}

// 選択が URL らしいか。URL は / を含むため looksLikePath にも該当してしまう。
// 先にこちらで判定して URL 用メニューへ振り分ける（パス用の「開く」はファイル解決に行き空振りするため）。
function looksLikeUrl(text) {
    if (!text || text.length > 4096 || /[\r\n\s]/.test(text)) return false;
    return /^https?:\/\//i.test(text);
}

function closeTerminalContextMenu() {
    const existing = document.getElementById('terminal-context-menu');
    if (existing) existing.remove();
}

function showTerminalContextMenu(x, y, items) {
    closeTerminalContextMenu();

    const menu = document.createElement('div');
    menu.id = 'terminal-context-menu';
    menu.className = 'terminal-context-menu';
    menu.setAttribute('role', 'menu');

    for (const item of items) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'terminal-context-menu-item';
        button.setAttribute('role', 'menuitem');
        button.textContent = item.label;
        button.addEventListener('click', () => {
            closeTerminalContextMenu();
            item.action();
        });
        menu.appendChild(button);
    }

    // 画面外にはみ出さないよう、いったん不可視で置いて実寸から補正する
    menu.style.visibility = 'hidden';
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 4)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 4)}px`;
    menu.style.visibility = '';

    // 次のクリック・ESC・スクロールで閉じる（capture で確実に拾う）
    const dismiss = (e) => {
        if (e.type === 'keydown' && e.key !== 'Escape') return;
        if (e.type === 'mousedown' && menu.contains(e.target)) return;
        closeTerminalContextMenu();
        document.removeEventListener('mousedown', dismiss, true);
        document.removeEventListener('keydown', dismiss, true);
        window.removeEventListener('blur', dismiss);
    };
    document.addEventListener('mousedown', dismiss, true);
    document.addEventListener('keydown', dismiss, true);
    window.addEventListener('blur', dismiss);
}

// 右クリック位置（clientX/Y）をバッファのセル座標 {col:0始まり, row:0始まりの絶対行} に変換する。
// xterm にセル座標を返す公開APIが無いため、.xterm-screen の実寸から算出する。スクリーン領域の
// 幾何は cols×rows セルで一定なので、DOM/Canvas いずれのレンダラでも成立する。範囲外なら null。
function cellFromMouse(term, e) {
    const screen = term.element && term.element.querySelector('.xterm-screen');
    if (!screen) return null;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const cellW = rect.width / term.cols;
    const cellH = rect.height / term.rows;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < 0 || y < 0) return null;
    const col = Math.floor(x / cellW);
    const rowInViewport = Math.floor(y / cellH);
    if (col >= term.cols || rowInViewport >= term.rows) return null;
    return { col, row: term.buffer.active.viewportY + rowInViewport };
}

// バッファ上の (col,row) に URL があればその文字列を返す。無ければ null。
// 「開きたいのではなく URL をコピーしたいだけ」の右クリックを拾う（左クリック＝開くと分離）。
function urlTokenAtCell(term, col, row) {
    const line = term.buffer.active.getLine(row);
    if (!line) return null;
    const { text: lineText, columns } = getBufferLineText(line);
    const re = new RegExp(URL_TOKEN_REGEX.source, 'g');
    let match;
    while ((match = re.exec(lineText)) !== null) {
        const startCol = columns[match.index];
        const endCol = columns[match.index + match[0].length]; // 次文字の開始列＝排他的終端
        if (col >= startCol && col < endCol) return match[0];
    }
    return null;
}

// バッファ上の (col,row) にパスリンクのトークンがあればその文字列を返す。無ければ null。
// リンクプロバイダ（setupFilePathDetection）と同じ findPathTokens を用いるため、
// 「クリック可能なパスとして表示されているトークン」とちょうど一致する。
function pathTokenAtCell(term, col, row) {
    const line = term.buffer.active.getLine(row);
    if (!line) return null;
    const { text: lineText, columns } = getBufferLineText(line);
    for (const { index, text } of findPathTokens(lineText)) {
        const startCol = columns[index];
        const endCol = columns[index + text.length];                           // 次文字の開始列＝排他的終端
        if (col >= startCol && col < endCol) return text;
    }
    return null;
}

// パス対象の共通コンテキストメニュー項目（コピー / 開く / フルパスをコピー / フォルダを開く）。
// 選択テキストにもパスリンクにも同じメニューを出すため共通化する。
function buildPathMenuItems(sessionId, text) {
    const items = [
        { label: 'コピー', action: () => copyLinkToClipboard(text) },
    ];
    if (isMarkdownPath(text)) {
        // .md は「開く」が設定どおり（ビューア or 既定アプリ）で、もう一方をメニューに出す
        if (markdownViewerEnabled) {
            items.push({ label: '開く', action: () => openMarkdownViewer(sessionId, text) });
            items.push({ label: 'アプリで開く', action: () => openTerminalPathWithApp(sessionId, text) });
        } else {
            items.push({ label: '開く', action: () => activateTerminalPath(sessionId, text) });
            items.push({ label: 'ビューアで開く', action: () => openMarkdownViewer(sessionId, text) });
        }
    } else {
        // 「開く」はリンク左クリックと同じ経路（C# 側でセッションのフォルダ基準に解決し、
        // フォルダ=Explorer / ファイル=既定アプリ。実在しなければ警告トースト）
        items.push({ label: '開く', action: () => activateTerminalPath(sessionId, text) });
    }
    items.push(
        {
            label: 'フルパスをコピー',
            // 解決できなければ元の表記をコピーせず失敗を知らせる（相対パスを「フルパス」として渡さない）
            action: () => {
                if (!terminalPathHost) return;
                terminalPathHost.resolvePath(sessionId, text)
                    .then(full => {
                        if (full) copyLinkToClipboard(full);
                        else showTerminalNotice(`パスが見つかりません: ${text}`, false);
                    })
                    .catch(() => showTerminalNotice(`フルパスを取得できませんでした: ${text}`, false));
            }
        },
        {
            // 親フォルダを Explorer で開いて対象を選択状態にする（ファイルをメール等へ
            // ドラッグしたいケース向け。ファイルを「開く」のではなく置き場所へ行きたい）
            label: 'フォルダを開く',
            action: () => {
                if (terminalPathHost) terminalPathHost.openFolder(sessionId, text);
            }
        },
    );
    return items;
}

// URL 対象のコンテキストメニュー項目。メニューから選ぶ操作は意図が明示されているため、
// コピー動作モード(terminalLinkCopyMode)に関わらず「コピー」はコピー、「開く」は開く。
function buildUrlMenuItems(uri) {
    return [
        { label: 'URLをコピー', action: () => copyLinkToClipboard(uri) },
        { label: '開く', action: () => window.open(uri, '_blank', 'noopener,noreferrer') },
    ];
}

// element へ contextmenu を登録する。attachTouchScroll と同じく、コンテナ div は
// セッションごとに永続する一方 createMultiSessionTerminal は毎回呼ばれるため、
// 前回のリスナーを必ず外してから付け直す（外し忘れるとセッションを開くたび多重登録される）。
function attachSelectionContextMenu(term, element, sessionId) {
    if (typeof element._selectionMenuDetach === 'function') {
        element._selectionMenuDetach();
    }

    const onContextMenu = (e) => {
        // (1) 範囲選択があれば常にそちらを優先（対象は選択テキスト）。
        //     パスっぽい選択のときだけ自前メニューを出し、通常文はネイティブメニューへ委譲。
        let selection = '';
        try {
            selection = (term.getSelection() || '').trim();
        } catch {
            return; // 破棄済み等。ネイティブメニューに任せる
        }

        if (selection) {
            // URL は / を含み looksLikePath にも該当するため、先に URL として振り分ける
            // （パス用メニューだと「開く」がファイル解決に行き空振りする）
            if (looksLikeUrl(selection)) {
                e.preventDefault();
                showTerminalContextMenu(e.clientX, e.clientY, buildUrlMenuItems(selection));
                return;
            }
            // パスでなければネイティブメニューの方が有用（DeepL・スペルチェック等）なので出さない
            if (!looksLikePath(selection)) return;
            e.preventDefault();
            showTerminalContextMenu(e.clientX, e.clientY, buildPathMenuItems(sessionId, selection));
            return;
        }

        // (2) 選択が無い場合は、右クリック位置に URL / パスリンクがあればそれを対象にする。
        //     「開きたいのではなくコピー/フルパスが欲しい」ケースを、リンク左クリック（＝開く）と分けて拾う。
        const cell = cellFromMouse(term, e);
        if (!cell) return;
        const url = urlTokenAtCell(term, cell.col, cell.row);
        if (url) {
            e.preventDefault();
            showTerminalContextMenu(e.clientX, e.clientY, buildUrlMenuItems(url));
            return;
        }
        const token = pathTokenAtCell(term, cell.col, cell.row);
        if (!token || !looksLikePath(token)) return; // URL/パスリンク上でなければネイティブメニュー
        e.preventDefault();
        showTerminalContextMenu(e.clientX, e.clientY, buildPathMenuItems(sessionId, token));
    };

    element.addEventListener('contextmenu', onContextMenu);

    element._selectionMenuDetach = () => {
        closeTerminalContextMenu();
        element.removeEventListener('contextmenu', onContextMenu);
        element._selectionMenuDetach = null;
    };
}
