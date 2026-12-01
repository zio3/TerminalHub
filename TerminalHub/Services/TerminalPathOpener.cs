namespace TerminalHub.Services;

/// <summary>ターミナル内パスを開いた結果。</summary>
public enum TerminalPathOpenResult
{
    /// <summary>セッションの作業フォルダ基準で解決しても実在しなかった。</summary>
    NotFound,
    /// <summary>フォルダをエクスプローラーで開いた。</summary>
    OpenedFolder,
    /// <summary>ファイルを既定のアプリで開いた。</summary>
    OpenedFile,
    /// <summary>実在したが起動に失敗した。</summary>
    Failed,
}

/// <summary>
/// ターミナル内のパス表記を開く処理。本体のパスリンク（Root.razor の JS 相互運用）と
/// 固定ビューア（terminal-snapshot.html）用の HTTP API（Program.cs）が同じ規則で動くようにここへ一本化している。
/// 解決は <see cref="TerminalPathResolver"/>（作業フォルダ基準・~ 展開・末尾の行番号のフォールバック）。
/// </summary>
public static class TerminalPathOpener
{
    /// <summary>
    /// パスを開く（フォルダ=エクスプローラー / ファイル=既定のアプリ）。
    /// FullPath は解決後のフルパス（NotFound のときは null）。
    /// </summary>
    public static (TerminalPathOpenResult Result, string? FullPath) Open(
        IExplorerLauncherService explorer, string? basePath, string? path)
    {
        var fullPath = TerminalPathResolver.Resolve(basePath, path);
        if (fullPath == null)
            return (TerminalPathOpenResult.NotFound, null);

        if (Directory.Exists(fullPath))
        {
            // OpenFolder は例外を内部で握りつぶすので戻り値で成否を見る
            return explorer.OpenFolder(fullPath)
                ? (TerminalPathOpenResult.OpenedFolder, fullPath)
                : (TerminalPathOpenResult.Failed, fullPath);
        }

        try
        {
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
            {
                FileName = fullPath,
                UseShellExecute = true,
            });
            return (TerminalPathOpenResult.OpenedFile, fullPath);
        }
        catch
        {
            // 関連付けが無い等
            return (TerminalPathOpenResult.Failed, fullPath);
        }
    }

    /// <summary>
    /// パスの親フォルダをエクスプローラーで開き、対象を選択状態にする（右クリックメニューの「フォルダを開く」）。
    /// FullPath は解決後の対象のフルパス（NotFound のときは null）。成功時の Result は OpenedFolder。
    /// </summary>
    public static (TerminalPathOpenResult Result, string? FullPath) OpenContainingFolder(
        IExplorerLauncherService explorer, string? basePath, string? path)
    {
        var fullPath = TerminalPathResolver.Resolve(basePath, path);
        if (fullPath == null)
            return (TerminalPathOpenResult.NotFound, null);

        return explorer.OpenFolderAndSelect(fullPath)
            ? (TerminalPathOpenResult.OpenedFolder, fullPath)
            : (TerminalPathOpenResult.Failed, fullPath);
    }
}
