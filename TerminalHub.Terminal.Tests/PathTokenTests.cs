using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Xunit;

namespace TerminalHub.Terminal.Tests;

/// <summary>
/// ターミナルのパスリンク検出（wwwroot/js/path-tokens.js の findPathTokens）の検証。
/// 本物の JS エンジンで確かめるため node でファイルをそのまま読み込んで実行する
/// （.NET の Regex では \d・\s の範囲が JS と違うため代用しない）。node が無ければスキップ。
/// 期待値は「リンクになる文字列」を " | " でつないだもの（リンク無しは空文字）。
/// </summary>
public class PathTokenTests
{
    public static TheoryData<string, string> Cases => new()
    {
        // --- 半角 : はドライブ指定と行番号だけ。途中の : は区切り（前の語を切り離す） ---
        { "- 自分の分:.claude/日報-20261130.md", ".claude/日報-20261130.md" },
        { "結果:C:/x/a.md", "C:/x/a.md" },
        { "出力:src/a.cs", "src/a.cs" },
        { "結果:/x/a.md", "/x/a.md" },
        { "abc:/x/a.md", "/x/a.md" },                       // 1 文字でないのでドライブ扱いしない
        { "Error at C:\\a\\b.cs:line 12", "C:\\a\\b.cs" },   // .NET の例外表示
        { "see foo.cs:12", "foo.cs:12" },                   // 行番号はリンクに含める（開くときにサーバーが落とす）
        { "src/styles/shell.css:183", "src/styles/shell.css:183" },
        { "src/a.cs:12:5", "src/a.cs:12:5" },
        { "a.md: 説明", "a.md" },

        // --- * ? はファイル名に使えないので区切り ---
        { "C:/x/a.md?", "C:/x/a.md" },
        { "本当にC:/x/a.md?で", "C:/x/a.md" },
        { "docs/*.md", "docs/" },

        // --- 今までどおり（パス全体がリンク） ---
        { "C:\\Users\\テスト\\source\\a.md", "C:\\Users\\テスト\\source\\a.md" },
        { "C:/Users/Public/cc/prodcheck.py", "C:/Users/Public/cc/prodcheck.py" },
        { "D:\\x", "D:\\x" },
        { "\\\\server\\share\\a.txt", "\\\\server\\share\\a.txt" },
        { "\\\\?\\D:\\x\\a.md", "\\\\?\\D:\\x\\a.md" },                         // 拡張長パス（? は先頭の接頭辞だけ許す）
        { "\\\\?\\UNC\\server\\share\\a.md", "\\\\?\\UNC\\server\\share\\a.md" },
        { "結果:\\\\?\\D:\\x\\a.md", "\\\\?\\D:\\x\\a.md" },
        { "\\\\.\\D:\\x\\a.md", "\\\\.\\D:\\x\\a.md" },                         // DOS デバイスパス
        { "結果:\\\\.\\D:\\x\\a.md", "\\\\.\\D:\\x\\a.md" },
        { "/mnt/c/Users/a.md", "/mnt/c/Users/a.md" },
        { "./a/b", "./a/b" },
        { "~/x/y.md", "~/x/y.md" },
        { "README.md と package.json", "README.md | package.json" },
        { "自分の分： .claude/日報.md", ".claude/日報.md" },
        { "保存先 \"C:/x/a.md\" です", "C:/x/a.md" },
        { "（C:/x/a.md）", "C:/x/a.md" },

        // --- 全角文字はファイル名に使えるので区切りにしない（意図した仕様） ---
        { "自分の分：.claude/日報.md", "自分の分：.claude/日報.md" },
        { "C:/x/日報・まとめ.md", "C:/x/日報・まとめ.md" },
        { "C:/docs/【重要】見積書.xlsx", "C:/docs/【重要】見積書.xlsx" },

        // --- リンクにしないもの ---
        { "https://example.com/a/b", "" },                  // URL は WebLinksAddon 側
        { "68bf789..9931160", "" },                         // コミット範囲表記
        { "a // b", "" },                                   // スラッシュだけの並び
    };

    [SkippableTheory]
    [MemberData(nameof(Cases))]
    public void Finds_expected_path_tokens(string line, string expected)
    {
        var results = Results.Value;
        Skip.If(results == null, "node が見つからないためスキップ");
        Assert.Equal(expected, results![line]);
    }

    // node の起動は 1 回だけにして、全ケースをまとめて流す
    private static readonly Lazy<Dictionary<string, string>?> Results = new(RunNode);

    private static Dictionary<string, string>? RunNode()
    {
        var script = Path.Combine(FindRepoRoot(), "TerminalHub", "wwwroot", "js", "path-tokens.js");
        var lines = Cases.Select(row => (string)row[0]).ToArray();

        // path-tokens.js をそのまま読み、findPathTokens を各行に適用した結果を JSON で返す
        const string harness =
            "const fs=require('fs'),vm=require('vm');" +
            "const src=fs.readFileSync(process.argv[1],'utf8');" +
            "const find=vm.runInNewContext(src+'\\n;findPathTokens');" +
            "const lines=JSON.parse(fs.readFileSync(0,'utf8'));" +
            "process.stdout.write(JSON.stringify(lines.map(l=>find(l).map(t=>t.text).join(' | '))));";

        var psi = new ProcessStartInfo("node")
        {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = Encoding.UTF8,
        };
        psi.ArgumentList.Add("-e");
        psi.ArgumentList.Add(harness);
        psi.ArgumentList.Add(script);

        Process? p;
        try { p = Process.Start(psi); }
        catch (System.ComponentModel.Win32Exception) { return null; }
        if (p == null) return null;

        using (p)
        {
            p.StandardInput.Write(JsonSerializer.Serialize(lines));
            p.StandardInput.Close();
            var stdout = p.StandardOutput.ReadToEnd();
            var stderr = p.StandardError.ReadToEnd();
            p.WaitForExit();
            if (p.ExitCode != 0) throw new InvalidOperationException($"node が失敗しました: {stderr}");

            var outputs = JsonSerializer.Deserialize<string[]>(stdout)!;
            return lines.Zip(outputs).ToDictionary(x => x.First, x => x.Second);
        }
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir != null && !File.Exists(Path.Combine(dir.FullName, "TerminalHub.sln")))
            dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("TerminalHub.sln が見つかりません");
    }
}
