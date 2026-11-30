// ターミナル行からファイルパスらしいトークンを拾う（パスリンクと右クリックメニューの共通実装）。
//
// DOM にも xterm にも依存しない純関数だけを置く。テスト（TerminalHub.Terminal.Tests の
// PathTokenTests）が node でこのファイルをそのまま読み込んで検証する。
// terminal.js より先に読み込むこと（App.razor）。

// ファイルパス検出の正規表現。
// - 区切り（パスに含めない文字）: 空白・引用符・括弧類・全角句読点と、Windows のファイル名に
//   使えない半角記号（" < > | * ? と :）。全角文字はファイル名に普通に使えるので、
//   全角の句読点（！？。、（）「」）以外は区切りにしない。
// - 半角の : は次の 2 か所だけ許す（それ以外は区切り。「結果:C:/x/a.md」が C:/x/a.md になる）
//     先頭のドライブ指定: 1 文字のドライブ文字 + : + \ か /（C:\ や C:/。直前が英数字なら不可）
//     末尾の行番号: :183 や :12:5（開くときはサーバー側 TerminalPathResolver が落とす）
// - DOS デバイスパスの接頭辞 \\?\ \\.\（と続く UNC\）は先頭に限り丸ごと許す（\\?\D:\x\a.md・\\.\D:\x\a.md）
// - 第1候補: スラッシュ/バックスラッシュを含むトークン全体、第2候補: 拡張子付きファイル名。
const FILE_PATH_TOKEN_REGEX = /(?:\\\\[?.]\\(?:UNC\\)?)?(?:(?<![A-Za-z0-9])[A-Za-z]:(?=[\\/]))?[^\s"'`*?:()\[\]{}<>|;,！？。、（）「」]*[\\/][^\s"'`*?:()\[\]{}<>|;,！？。、（）「」]*(?::\d+){0,2}|[^\s"'`*?:()\[\]{}<>|;,！？。、（）「」]+\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+){0,2}/g;

/**
 * 1 行のテキストから、リンクにするパスのトークンを返す。
 * @param {string} lineText 行のテキスト（getBufferLineText の text）
 * @returns {{index: number, text: string}[]} index は lineText 上の開始位置（コード単位）
 */
function findPathTokens(lineText) {
    const re = new RegExp(FILE_PATH_TOKEN_REGEX.source, 'g');
    const tokens = [];
    let match;
    while ((match = re.exec(lineText)) !== null) {
        const text = match[0];

        // スラッシュだけの並び（罫線的な表記やワイルドカードの残り等）はリンク化しない
        if (/^[\\/]+$/.test(text)) continue;

        // コミットハッシュの範囲表記（68bf789..9931160 等、fetch/push 出力）は
        // 拡張子パターンに誤マッチするためスキップし、ハッシュリンク側に任せる
        if (/^[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}$/i.test(text)) continue;

        // URL は URL 検出（WebLinksAddon）側に任せる:
        // マッチを含む空白区切りトークンに "://" があればスキップ
        const before = lineText.slice(0, match.index);
        const tokenStart = before.search(/\S+$/) === -1 ? match.index : before.search(/\S+$/);
        const token = lineText.slice(tokenStart).split(/\s/)[0];
        if (token.includes('://')) continue;

        tokens.push({ index: match.index, text });
    }
    return tokens;
}
