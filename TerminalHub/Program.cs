using TerminalHub.Services;
using TerminalHub.Analyzers;
using TerminalHub.Components;
using TerminalHub.Models;
using TerminalHub.Helpers;
using System.Text.Json;
using System.Reflection;
using Serilog;
using Serilog.Events;

// CLI モードのチェック
if (args.Contains("--notify"))
{
    return await RunNotifyModeAsync(args);
}

var builder = WebApplication.CreateBuilder(args);

// Serilog 設定
// ユーザーデータ配下 (%LOCALAPPDATA%\TerminalHub\) にログを置く。Program Files にインストールした
// 場合の書き込み権限エラーを回避するため。dev/prod は AppDataPaths 側で切り分け。
var logsFolder = AppDataPaths.GetLogsFolder(
    builder.Environment.IsDevelopment(),
    builder.Configuration.GetValue<string>("Logging:FolderName"));
var logPath = Path.Combine(logsFolder, "terminalhub-.log");
// 生チャンクリングの自動ダンプ保存先（logs[-dev]\raw-ring\。xterm 崩れ調査用）
RawRingDump.LogsFolder = logsFolder;
TerminalDiagnosticsDump.LogsFolder = logsFolder;
builder.Host.UseSerilog((context, configuration) =>
{
    // シンクは Async でラップする（フリーズ調査の実験を兼ねた対策）。
    // 同期シンクだと、コンソールの QuickEdit（画面上のテキスト選択）やディスク停滞で
    // ログを書く全スレッドが巻き添えブロックし、プロセス全体フリーズの形になる。
    // 既定では両シンクに同じイベントが流れる。ただし LogSinkRouting の目印が付いたものだけは
    // 片方に寄せる（起動コマンドラインを「コンソールは要約・ファイルは全文」に分けるため）。
    configuration
        .ReadFrom.Configuration(context.Configuration)
        .Enrich.FromLogContext()
        // コンソールは Information 以上だけ。診断用の細かいログ（Hook 受信の逐一、WebGL の増減、
        // WriteStall、FreezeProbe の定期ゲージ等）は Debug に落としてあり、ここで弾かれる。
        // 全部ファイルには残るので、調べたいときはログファイルを見る。
        .WriteTo.Conditional(
            e => !e.Properties.ContainsKey(LogSinkRouting.FileOnlyProperty),
            w => w.Async(a => a.Console(restrictedToMinimumLevel: LogEventLevel.Information)))
        .WriteTo.Conditional(
            e => !e.Properties.ContainsKey(LogSinkRouting.ConsoleOnlyProperty),
            w => w.Async(a => a.File(
                logPath,
                rollingInterval: RollingInterval.Day,
                retainedFileCountLimit: 7,
                fileSizeLimitBytes: 10 * 1024 * 1024, // 10MB
                rollOnFileSizeLimit: true,
                outputTemplate: "{Timestamp:yyyy-MM-dd HH:mm:ss.fff} [{Level:u3}] {SourceContext}: {Message:lj}{NewLine}{Exception}")));
});

// Add services to the container.
builder.Services.AddRazorComponents()
    .AddInteractiveServerComponents();

// ローカライゼーション設定
// - リソース配置: TerminalHub/Resources/SharedResource.{en,ja}.resx
// - 言語判定: Cookie (.AspNetCore.Culture) → Accept-Language → デフォルト "en"
// - 対応外言語は "en" にフォールバック (英語を canonical として統一)
//
// 注意: ResourcesPath は敢えて指定しない。
// .NET SDK のビルドが resx を埋め込む際、観測された実名は
//   TerminalHub.SharedResource.{culture}.resources
// となっていて "Resources." フォルダ prefix が付与されていない。
// ResourcesPath を指定すると localizer は "TerminalHub.Resources.SharedResource..." を
// 探しに行って見つけられずキー文字列がそのまま返ってしまう。
// 空のまま = typeInfo.FullName (TerminalHub.SharedResource) をそのまま prefix として使うので一致する。
builder.Services.AddLocalization();
builder.Services.Configure<Microsoft.AspNetCore.Builder.RequestLocalizationOptions>(options =>
{
    var supported = new[] { "en", "ja" };
    options.SetDefaultCulture("en");
    options.AddSupportedCultures(supported);
    options.AddSupportedUICultures(supported);
});

// SignalRのメッセージサイズ制限を増加（デフォルト32KBでは不足）
builder.Services.AddSignalR(options =>
{
    options.MaximumReceiveMessageSize = 1024 * 1024; // 1MB
});

// ConPtyService（Windows専用）
builder.Services.AddSingleton<IConPtyService, ConPtyService>();

// SessionManagerサービスを登録
builder.Services.AddSingleton<ISessionManager, SessionManager>();

// LocalStorageServiceを登録
builder.Services.AddScoped<ILocalStorageService, LocalStorageService>();

// SQLiteセッションストレージを登録
// DB パスは logs / app-settings と同様に IsDevelopment で既定を切り替える
// (dev=sessions-dev.db / prod=sessions.db)。Database:FileName 設定があればそれを優先。
// これにより appsettings.Development.json が無い環境 (別 worktree 等) の Development 実行でも
// 本番 DB (sessions.db) を誤って触らない。
var dbPath = AppDataPaths.GetDatabaseFilePath(
    builder.Environment.IsDevelopment(),
    builder.Configuration.GetValue<string>("Database:FileName"));
builder.Logging.AddFilter("TerminalHub.Services.SessionDbContext", LogLevel.Debug);
builder.Services.AddSingleton<SessionDbContext>(sp =>
{
    var logger = sp.GetRequiredService<ILogger<SessionDbContext>>();
    return new SessionDbContext(dbPath, logger);
});
builder.Services.AddSingleton<ISessionRepository, SessionRepository>();
builder.Services.AddSingleton<ISessionMemoSnapshotRepository, SessionMemoSnapshotRepository>();
builder.Services.AddSingleton<ISessionMemoRepository, SessionMemoRepository>();
builder.Services.AddSingleton<IContextRepository, ContextRepository>();
builder.Services.AddSingleton<IDeliveryRepository, DeliveryRepository>();
builder.Services.AddScoped<IStorageServiceFactory, StorageServiceFactory>();

// メモ編集履歴の自動スナップショットサービス (10分毎)
builder.Services.AddSingleton<MemoSnapshotService>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<MemoSnapshotService>());

// プロセス全体フリーズの診断プローブ（実験コード。原因特定後に撤去予定）
builder.Services.AddHostedService<FreezeProbeService>();

// NotificationServiceを登録
builder.Services.AddScoped<INotificationService, NotificationService>();

// GitServiceを登録
builder.Services.AddSingleton<IGitService, GitService>();
builder.Services.AddSingleton<IClaudeTranscriptLocator, ClaudeTranscriptLocator>();
builder.Services.AddSingleton<ISessionModelService, SessionModelService>();
builder.Services.AddSingleton<ISessionContextService, SessionContextService>();

// OutputAnalyzerFactoryを登録
builder.Services.AddSingleton<IOutputAnalyzerFactory, OutputAnalyzerFactory>();

// SessionTimerServiceを登録（Singleton: セッションタイマーを一元管理）
builder.Services.AddSingleton<ISessionTimerService, SessionTimerService>();

// TerminalServiceを登録
builder.Services.AddScoped<ITerminalService, TerminalService>();

// OutputAnalyzerServiceを登録
builder.Services.AddScoped<IOutputAnalyzerService, OutputAnalyzerService>();

// InputHistoryServiceを登録
builder.Services.AddScoped<IInputHistoryService, InputHistoryService>();

// ConPtyConnectionServiceを登録（Circuit毎のインスタンス）
builder.Services.AddScoped<ConPtyConnectionService>();

// HttpClientFactoryを登録（WebHook用）
builder.Services.AddHttpClient();

// AppSettingsServiceを登録（Singleton - ファイルベース）
builder.Services.AddSingleton<IAppSettingsService, AppSettingsService>();

// FolderPickerServiceを登録
builder.Services.AddSingleton<IFolderPickerService, FolderPickerService>();

// エクスプローラー起動（前面化付き）を登録
builder.Services.AddSingleton<IExplorerLauncherService, ExplorerLauncherService>();

// リモート起動サービスを登録
builder.Services.AddSingleton<IRemoteLaunchService, RemoteLaunchService>();
builder.Services.AddSingleton<MqttService>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<MqttService>());

// HookNotificationServiceを登録
builder.Services.AddSingleton<IHookNotificationService, HookNotificationService>();

// 配送サービスを登録（MCP の送信・コールバック通知はすべてここを通る）。
// hook イベントの購読と掃除タイマーを起動時から回すため HostedService も兼ねる。
builder.Services.AddSingleton<SessionDeliveryService>();
builder.Services.AddSingleton<ISessionDeliveryService>(sp => sp.GetRequiredService<SessionDeliveryService>());
builder.Services.AddHostedService(sp => sp.GetRequiredService<SessionDeliveryService>());

// ClaudeHookServiceを登録
builder.Services.AddSingleton<IClaudeHookService, ClaudeHookService>();

// CodexHookServiceを登録（起動引数用 lifecycle hook の生成）
builder.Services.AddSingleton<ICodexHookService, CodexHookService>();

// McpConfigServiceを登録（試験機能: 各CLIへ terminalhub MCP を繋ぐための起動オプションを用意する）
builder.Services.AddSingleton<IMcpConfigService, McpConfigService>();

// VersionCheckServiceを登録
builder.Services.AddSingleton<IVersionCheckService, VersionCheckService>();

// 生ストリームキャプチャ（VTエミュレータ検証フィクスチャ採取用のデバッグサービス）
builder.Services.AddSingleton<IRawStreamCaptureService, RawStreamCaptureService>();
builder.Services.AddSingleton<ITerminalDiagnosticsService, TerminalDiagnosticsService>();

// スラッシュコマンド補完の候補ソース（headless init から動的取得＋静的辞書フォールバック）
builder.Services.AddSingleton<SlashCommandProvider>();

// MCP サーバー（セッション間メッセージング）。
// TerminalHub 本体プロセスに HTTP MCP を同居させ、list_sessions / send_to_session / set_memo を公開する。
// SessionManager(Singleton) に直結するため HTTP トランスポート一択（stdio だと別プロセスで共有状態に届かない）。
//
// instructions（取扱説明・運用ルール）は ConfigureSessionOptions で「接続セッションごと」に設定から
// 読み込む。これにより設定を編集しても TerminalHub を再起動せず、各セッションが次に MCP へ接続し直した
// タイミング（例: CLI 側の /clear）で新しい instructions が反映される。
// （IOptions<McpServerOptions>.Value はシングルトンで1回キャッシュされ再起動が要るが、
//  ConfigureSessionOptions を設定すると SDK が接続ごとに options を生成し直すため動的反映になる）。
// MCP ツール内から呼び出し元の HTTP リクエスト（接続キーのヘッダ）を読むために登録する。
// 本人確定をトランスポート層（どの扉から入ったか）で行い、モデルに proof を運ばせない。
builder.Services.AddHttpContextAccessor();

builder.Services
    .AddMcpServer()
    .WithHttpTransport(options =>
    {
        options.ConfigureSessionOptions = (httpContext, serverOptions, cancellationToken) =>
        {
            var appSettings = httpContext.RequestServices.GetRequiredService<IAppSettingsService>();
            var text = appSettings.GetSettings().Experimental.McpInstructions;
            var instructions = string.IsNullOrWhiteSpace(text)
                ? TerminalHub.Mcp.McpInstructionDefaults.Template
                : text;

            // 接続キー（ヘッダ）で本人が確定している接続には、自己識別を instructions で直接伝える。
            // モデルが環境変数を読みに行く必要を無くす（旧 proof 方式では TERMINALHUB_SESSION_PROOF の
            // シェル出力が安全分類器に弾かれ、無言で無記名送信に劣化する実害があった）。
            // DisplayName はここで固定される（変更は次の再接続で反映）が、instructions 自体が
            // 同じ性質なので許容する。
            var sessionManager = httpContext.RequestServices.GetRequiredService<ISessionManager>();
            var key = httpContext.Request.Headers[TerminalHub.Constants.TerminalConstants.McpSessionKeyHeader].FirstOrDefault();
            var caller = sessionManager.ResolveByMcpConnectionKey(key);
            if (caller != null)
            {
                // **末尾ではなく冒頭に付ける**。自己識別は全ツール利用の前提なので最初に読まれるべき情報で、
                // クライアント側で長い instructions が切り詰め表示された場合（実機で [truncated] 表示の
                // 観測あり。本文が実際に欠けるのかは未確定）にも末尾より生き残りやすい。
                instructions =
                    "## この接続について（サーバー付記）\n" +
                    $"この接続は TerminalHub が配った接続キーで認証済み。あなたは「{caller.GetDisplayName()}」" +
                    $"(SessionId: {caller.SessionId})。書き込み系ツールも送信元の記名も、" +
                    "追加の証明なしで本人として扱われる（環境変数を読む必要はない）。\n\n" +
                    instructions;
            }
            serverOptions.ServerInstructions = instructions;
            return Task.CompletedTask;
        };
    })
    .WithTools<TerminalHub.Mcp.SessionMessagingTools>()
    // ツール呼び出しの引数を本体へ渡す前に入力スキーマと照合する。
    // SDK は必須引数の欠落を引数束縛の ArgumentException にして、クライアントには
    // "An error occurred invoking 'send_to_session'." という汎用文しか返さない。
    // 呼び出し側の LLM はそれでは直せず同じ誤りで再試行を繰り返す（引数名 targetSessionId を
    // sessionId と書いて 6 連続失敗した実害あり・2026-10-09）ので、ここで引数名を列挙した
    // エラーにして返し、1 回で立ち直れるようにする。
    .WithRequestFilters(filters => filters.AddCallToolFilter(next => async (context, cancellationToken) =>
    {
        var tool = context.MatchedPrimitive as ModelContextProtocol.Server.McpServerTool;
        var toolName = context.Params?.Name;
        if (tool != null && toolName != null)
        {
            var problem = TerminalHub.Mcp.McpToolArgumentCheck.Describe(
                toolName, tool.ProtocolTool.InputSchema, context.Params?.Arguments?.Keys);
            if (problem != null)
            {
                var logger = context.Services?.GetService<ILoggerFactory>()?.CreateLogger("TerminalHub.Mcp.ArgumentCheck");
                logger?.LogWarning("MCP ツール呼び出しの引数誤り: {Problem}", problem);
                return new ModelContextProtocol.Protocol.CallToolResult
                {
                    IsError = true,
                    Content = [new ModelContextProtocol.Protocol.TextContentBlock { Text = problem }],
                };
            }
        }
        return await next(context, cancellationToken);
    }));


var app = builder.Build();

// 利用者からログをもらったときに版を特定できるよう、起動時にアプリのバージョンを1行残す
// （InformationalVersion は "1.0.80+<commit>" 形式。プレビュー版の識別にコミットも有用なのでそのまま出す）
var appVersion = System.Reflection.Assembly.GetExecutingAssembly()
    .GetCustomAttribute<System.Reflection.AssemblyInformationalVersionAttribute>()
    ?.InformationalVersion ?? "不明";
app.Logger.LogInformation("[起動] TerminalHub v{Version}, .NET {Runtime}, OS {OS}",
    appVersion, Environment.Version, Environment.OSVersion.VersionString);

// dev/prod で保存先が切り替わるため、どのDBを開いたかを起動時に残す
app.Logger.LogInformation("[DB] 使用するDB: Environment={Environment}, FullPath={DbPath}",
    app.Environment.EnvironmentName, dbPath);

// ターミナル状態バッファ（VTエミュレータ）の初期グリッドサイズを設定
// （SessionInfo 作成時に TerminalStateBufferFactory.Create() が参照する）
{
    var appSettings = app.Services.GetRequiredService<IAppSettingsService>().GetSettings();
    TerminalHub.Terminal.TerminalStateBufferFactory.DefaultCols =
        app.Configuration.GetValue<int>("SessionSettings:DefaultCols", TerminalHub.Constants.TerminalConstants.DefaultCols);
    TerminalHub.Terminal.TerminalStateBufferFactory.DefaultRows =
        app.Configuration.GetValue<int>("SessionSettings:DefaultRows", TerminalHub.Constants.TerminalConstants.DefaultRows);

    // 生ストリームキャプチャの永続設定も起動時に反映（設定画面を開くまで効かない、を避ける）
    app.Services.GetRequiredService<IRawStreamCaptureService>().SetEnabled(appSettings.DevTools.CaptureRawStream);
    // ターミナル診断（生出力リングの記録）も同様に起動時に反映。開発ツール OFF なら単独 ON でも効かない
    app.Services.GetRequiredService<ITerminalDiagnosticsService>().SetEnabled(appSettings.DevTools.Enabled && appSettings.DevTools.TerminalDiagnostics);
}

// Configure the HTTP request pipeline.
if (!app.Environment.IsDevelopment())
{
    app.UseExceptionHandler("/Error", createScopeForErrors: true);
    app.UseHsts();
}

// HTTPSリダイレクトは無効化（ローカル環境での使用を想定）
// app.UseHttpsRedirection();

// Host ヘッダの検査（DNS リバインディング対策）。判定に使う設定を読むだけなので軽いが、
// 拒否すべきリクエストを他のミドルウェアに触らせないよう、できるだけ手前に置く。
app.UseHostFilter();

// SignalR が long polling に落ちていないかの見張り（詳細は SignalRTransportProbe のコメント参照）
app.UseSignalRTransportProbe();

app.UseAntiforgery();

// リクエストローカライゼーション
// Program.cs 先頭で登録した RequestLocalizationOptions を適用する。
// Cookie (.AspNetCore.Culture) → Accept-Language の順で culture を判定、対応外は "en" へフォールバック。
app.UseRequestLocalization();

// Cookie スライディング更新: culture cookie の有効期限を毎リクエスト 1 年先へ延長する。
// これでユーザーが最後にアクセスしてから 1 年放置しない限り言語選択は永続化される。
//
// 実装注意: await next() の後に Response.Cookies.Append を呼ぶと、静的ファイル配信や
// SignalR ストリーミング応答では既にヘッダーが送信済みで "Headers are read-only" 例外になる。
// OnStarting コールバックはヘッダー送信「直前」に一度だけ呼ばれるのでここで cookie を追記する。
app.Use((context, next) =>
{
    context.Response.OnStarting(() =>
    {
        // 実リクエストで解決された culture を IRequestCultureFeature から取得する。
        // CurrentUICulture は AsyncLocal で OnStarting 発火時に壊れているケースがあるので、
        // より信頼できる Feature 経由で取り直す。
        var feature = context.Features.Get<Microsoft.AspNetCore.Localization.IRequestCultureFeature>();
        var culture = feature?.RequestCulture ??
                      new Microsoft.AspNetCore.Localization.RequestCulture(System.Globalization.CultureInfo.CurrentUICulture);
        var cookieValue = Microsoft.AspNetCore.Localization.CookieRequestCultureProvider.MakeCookieValue(culture);
        context.Response.Cookies.Append(
            Microsoft.AspNetCore.Localization.CookieRequestCultureProvider.DefaultCookieName,
            cookieValue,
            new Microsoft.AspNetCore.Http.CookieOptions
            {
                Expires = DateTimeOffset.UtcNow.AddYears(1),
                IsEssential = true,
                SameSite = Microsoft.AspNetCore.Http.SameSiteMode.Lax,
                HttpOnly = false, // 言語切替のため JS からも読み書き可能にする
                Path = "/"
            });
        return Task.CompletedTask;
    });
    return next();
});

// ユーザープラグイン（リンク化の .js）を配信する。実体は %LOCALAPPDATA%TerminalHubplugins。
// ブラウザ側は import() で読み込むため、素の .js として配れれば足りる
// （eval ではなく import にすることで DevTools でブレークポイントが張れる）。
app.UseStaticFiles(new StaticFileOptions
{
    FileProvider = new Microsoft.Extensions.FileProviders.PhysicalFileProvider(AppDataPaths.GetPluginsFolder()),
    RequestPath = "/user-plugins"
});

app.MapStaticAssets();
app.MapRazorComponents<App>()
    .AddInteractiveServerRenderMode();

// リンクプラグインの一覧。組み込み（wwwroot/plugins）とユーザー（%LOCALAPPDATA%）の両方を返す。
// ブラウザからはディレクトリを列挙できないため、URL の一覧だけサーバーが供給し、
// 中身（id や pattern）は import() 後にモジュール自身から読む。
app.MapGet("/api/plugins", (IWebHostEnvironment env) =>
{
    static IEnumerable<object> List(string folder, string source, string baseUrl)
    {
        if (!Directory.Exists(folder)) return Array.Empty<object>();
        return Directory.EnumerateFiles(folder, "*.js")
            .OrderBy(f => f, StringComparer.OrdinalIgnoreCase)
            .Select(f => (object)new
            {
                source,
                file = Path.GetFileName(f),
                url = $"{baseUrl}/{Uri.EscapeDataString(Path.GetFileName(f))}",
                // 更新のたびに URL を変えて import() のキャッシュを外す（編集→再読み込みを速くするため）
                stamp = new DateTimeOffset(File.GetLastWriteTimeUtc(f)).ToUnixTimeMilliseconds()
            });
    }

    var builtin = List(Path.Combine(env.WebRootPath, "plugins"), "builtin", "/plugins");
    var user = List(AppDataPaths.GetPluginsFolder(), "user", "/user-plugins");
    // ユーザー側を先に返す。xterm のリンクプロバイダは登録順が優先度になるため、
    // 自作プラグインが組み込みの解釈に勝てるようにする。
    return Results.Ok(user.Concat(builtin));
});

// リンクプラグインの書き方（docs/link-plugin-authoring.md）。設定画面の「書き方を開く」から読む。
// ブラウザで開いて読めればいいので text/plain で返す（ダウンロードにしない）。
app.MapGet("/api/plugins/doc", () =>
{
    var path = LinkPluginDocPath.Get();
    if (path == null) return Results.NotFound();
    return Results.File(path, "text/plain; charset=utf-8");
});

// Hook 通知 API エンドポイント（汎用形式: TerminalHub 自作の HookNotification JSON を直接受ける）。
// 現在の利用者は --notify --event 経路のみ。将来の hook レス CLI（Antigravity 等）が
// 共通 HookNotification 形式で送る場合の受け皿として維持する（RunNotifyModeAsync のコメント参照）。
app.MapPost("/api/hook", async (HookNotification notification, IHookNotificationService hookService) =>
{
    await hookService.HandleHookNotificationAsync(notification);
    return Results.Ok(new { success = true });
});

// Hook 通知 API エンドポイント（Claude Code 専用: type:"http" hook が直接送信するネイティブ JSON を受信）
// TerminalHub のセッションIDは URL パスから取得する（Claude Code の session_id は Claude 側のIDで別物のため）
app.MapPost("/api/hook/claude/{sessionId:guid}",
    async (Guid sessionId, ClaudeHookPayload payload, IHookNotificationService hookService) =>
{
    // 既存 HookNotification 形式へ変換し、既存サービスに委譲
    var notification = new HookNotification
    {
        SessionId = sessionId,
        Event = payload.HookEventName ?? "",
        AgentId = payload.AgentId,
        AgentType = payload.AgentType,
        Message = payload.Message,
        ToolName = payload.ToolName,
        TranscriptPath = payload.TranscriptPath,
        Timestamp = DateTime.UtcNow
    };
    await hookService.HandleHookNotificationAsync(notification);
    // Claude Code 仕様: 2xx 空ボディ = 成功扱い。JSON を返すと構造化判定として解析されるため空で返す。
    return Results.NoContent();
});

// Hook 通知 API エンドポイント（Codex CLI 専用: ブリッジ(TerminalHub.exe --notify --source codex)が
// Codex のネイティブ JSON を stdin で受け取り、ここへ転送してくる）
// TerminalHub のセッションIDは URL パスから取得する（Codex の session_id は別物のため）。
// Codex の hook イベント名は Claude とほぼ共通なので、HookNotification に正規化して同じ処理へ流す。
app.MapPost("/api/hook/codex/{sessionId:guid}",
    async (Guid sessionId, ClaudeHookPayload payload, IHookNotificationService hookService) =>
{
    var notification = new HookNotification
    {
        SessionId = sessionId,
        Event = payload.HookEventName ?? "",
        AgentId = payload.AgentId,
        AgentType = payload.AgentType,
        Message = payload.Message,
        ToolName = payload.ToolName,
        Timestamp = DateTime.UtcNow
    };
    await hookService.HandleHookNotificationAsync(notification);
    return Results.NoContent();
});

// 入力欄へのファイルドロップの受け口。ブラウザはドロップされたファイルのフルパスを渡さないため、
// 中身をそのまま（application/octet-stream・1 リクエスト 1 ファイル）受け取ってアプリ設定フォルダ配下
// drops\yyyyMMdd\ に保存し、そのパスを返す。ブラウザ側（helpers.js の fileDrop）がパスを入力欄へ挿入する。
// 上限 20MB（超えたら 413）。同一 PC のローカル利用前提で認証は hook API と同じく置かないが、
// 他サイトのページから localhost へ投げ込まれる CSRF（drops へのファイル置き・ディスク消費）は塞ぐ:
// Content-Type を application/octet-stream に限定する（CORS の安全な型ではないので他オリジンからは
// プリフライトが必要になり、CORS を許可していないこのサーバーでは通らない）。加えて Origin ヘッダが
// あれば自分のホスト（Host ヘッダ）と一致することを求める。
app.MapPost("/api/drop", async (HttpRequest request, string? name, ILogger<Program> logger, CancellationToken ct) =>
{
    if (!string.Equals(request.ContentType, "application/octet-stream", StringComparison.OrdinalIgnoreCase))
    {
        return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);
    }
    var origin = request.Headers.Origin.ToString();
    if (!string.IsNullOrEmpty(origin) &&
        !(Uri.TryCreate(origin, UriKind.Absolute, out var originUri) &&
          string.Equals(originUri.Authority, request.Host.Value, StringComparison.OrdinalIgnoreCase)))
    {
        logger.LogWarning("[Drop] 他オリジンからの要求を拒否: Origin={Origin} Host={Host}", origin, request.Host.Value);
        return Results.StatusCode(StatusCodes.Status403Forbidden);
    }

    var dropsRoot = AppDataPaths.GetDropsFolder();
    try
    {
        var now = DateTime.Now;
        var path = await DroppedFileStore.SaveAsync(dropsRoot, name, request.Body, request.ContentLength, now, ct);
        DroppedFileStore.CleanupOldFolders(dropsRoot, now);
        logger.LogInformation("[Drop] ファイルを保存: {Path} ({Length} bytes)", path, request.ContentLength);
        return Results.Ok(new { path });
    }
    catch (DroppedFileTooLargeException)
    {
        return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);
    }
});

// ターミナル表示の固定ビューア（wwwroot/terminal-snapshot.html）用: その瞬間のエミュレータ内容を返す。
// セッション切替時の復元と同じ直列化（スクロールバック込みの ANSI）なので、本体の xterm と同じ絵になる。
// 1 回取って終わり（以後の更新は無い）。本体側のバッファには触らない。
app.MapGet("/api/terminal/{sessionId:guid}/snapshot", (Guid sessionId, ISessionManager sessionManager) =>
{
    var session = sessionManager.GetSessionInfo(sessionId);
    if (session == null)
    {
        return Results.NotFound($"セッションが見つかりません: {sessionId}");
    }
    var (cols, rows) = session.TerminalBufferSize2D;
    return Results.Json(new
    {
        name = session.GetDisplayName(),
        cols,
        rows,
        capturedAt = DateTimeOffset.Now,
        content = session.GetTerminalBuffer()
    });
});

// Markdown ビューア（wwwroot/markdown-viewer.html）用: ターミナル出力中の .md 表記をセッションの作業フォルダ基準で
// 解決して中身を返す。解決規則はターミナル内パスのクリックと同じ（TerminalPathResolver）。
// 読み取り専用（利用者のファイルには何も書かない）。対象は拡張子 .md / .markdown のファイルだけに絞る。
// since に前回応答の modified（更新時刻の ticks。JS の数値では桁落ちするので文字列）を渡すと、未更新なら 204 を返す
// （ビューアが数秒おきにポーリングするため、変わっていなければ本文を送らない）。
app.MapGet("/api/terminal/{sessionId:guid}/markdown", (Guid sessionId, string? path, string? since, ISessionManager sessionManager) =>
{
    const long maxBytes = 5L * 1024 * 1024;
    var session = sessionManager.GetSessionInfo(sessionId);
    if (session == null)
    {
        return Results.NotFound($"セッションが見つかりません: {sessionId}");
    }
    var resolved = TerminalPathResolver.Resolve(session.FolderPath, path);
    if (resolved == null || !File.Exists(resolved))
    {
        return Results.NotFound($"ファイルが見つかりません: {path}");
    }
    var ext = Path.GetExtension(resolved);
    if (!ext.Equals(".md", StringComparison.OrdinalIgnoreCase) && !ext.Equals(".markdown", StringComparison.OrdinalIgnoreCase))
    {
        return Results.BadRequest("Markdown ファイル（.md / .markdown）ではありません");
    }
    var info = new FileInfo(resolved);
    if (info.Length > maxBytes)
    {
        return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);
    }
    var modified = info.LastWriteTimeUtc.Ticks.ToString();
    if (since != null && since == modified)
    {
        return Results.NoContent();
    }
    string content;
    try
    {
        // 書き込み中（共有違反）は一時的な失敗として 503 を返し、ビューアは次のポーリングで取り直す
        content = File.ReadAllText(resolved);
    }
    catch (IOException)
    {
        return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
    }
    return Results.Json(new
    {
        name = info.Name,
        fullPath = resolved,
        modified,
        modifiedAt = new DateTimeOffset(info.LastWriteTimeUtc).ToLocalTime(),
        content
    });
});

// 固定ビューア（wwwroot/terminal-snapshot.html）のパスリンク・右クリックメニュー用。本体は Blazor の JS 相互運用
// （Root.razor の OnTerminalPathClick 等）で同じことをするが、ビューアは Blazor の回線を持たない単独ページなのでここで受ける。
// 解決と起動は本体と共通（TerminalPathResolver / TerminalPathOpener）。いずれも POST + application/json のみ受け付け、
// Origin・Sec-Fetch-Site があれば同一オリジンであることを求める（他サイトのページから叩かせる CSRF 対策。LocalRequestGuard）。
// 応答: 成功 200 { fullPath, kind }。セッションが無い 404 { error: "session" }、パスが無い 404 { error: "notFound" }、
// 起動に失敗 500 { error: "failed", fullPath }。
async Task<(IResult? Rejected, SessionInfo? Session, string? Path)> ReadTerminalPathRequestAsync(
    HttpRequest request, Guid sessionId, ISessionManager sessionManager, Microsoft.Extensions.Logging.ILogger logger)
{
    if (!LocalRequestGuard.IsJsonContentType(request.ContentType))
        return (Results.StatusCode(StatusCodes.Status415UnsupportedMediaType), null, null);
    var origin = request.Headers.Origin.ToString();
    var fetchSite = request.Headers["Sec-Fetch-Site"].ToString();
    if (!LocalRequestGuard.IsSameOrigin(origin, request.Scheme, request.Host.Host, request.Host.Port) ||
        !LocalRequestGuard.IsAllowedFetchSite(fetchSite))
    {
        logger.LogWarning("[TerminalPath] 他オリジンからの要求を拒否: Origin={Origin} Sec-Fetch-Site={Site} Host={Host}",
            origin, fetchSite, request.Host.Value);
        return (Results.StatusCode(StatusCodes.Status403Forbidden), null, null);
    }

    TerminalPathRequest? body;
    try
    {
        body = await request.ReadFromJsonAsync<TerminalPathRequest>();
    }
    catch (System.Text.Json.JsonException)
    {
        return (Results.BadRequest(), null, null);
    }
    if (string.IsNullOrWhiteSpace(body?.Path))
        return (Results.BadRequest(), null, null);

    var session = sessionManager.GetSessionInfo(sessionId);
    if (session == null)
        return (Results.NotFound(new { error = "session" }), null, null);
    return (null, session, body.Path);
}

IResult TerminalPathOpenResponse(TerminalPathOpenResult result, string? fullPath) => result switch
{
    TerminalPathOpenResult.NotFound => Results.NotFound(new { error = "notFound" }),
    TerminalPathOpenResult.Failed => Results.Json(new { error = "failed", fullPath }, statusCode: StatusCodes.Status500InternalServerError),
    TerminalPathOpenResult.OpenedFolder => Results.Ok(new { fullPath, kind = "folder" }),
    _ => Results.Ok(new { fullPath, kind = "file" }),
};

// パスを開く（フォルダ=エクスプローラー / ファイル=既定のアプリ）。リンクの左クリック・メニューの「開く」
app.MapPost("/api/terminal/{sessionId:guid}/path/open", async (Guid sessionId, HttpRequest request,
    ISessionManager sessionManager, IExplorerLauncherService explorer, ILogger<Program> logger) =>
{
    var (rejected, session, path) = await ReadTerminalPathRequestAsync(request, sessionId, sessionManager, logger);
    if (rejected != null) return rejected;
    var (result, fullPath) = TerminalPathOpener.Open(explorer, session!.FolderPath, path);
    if (result == TerminalPathOpenResult.Failed)
        logger.LogWarning("[TerminalPath] 開けませんでした: {Path}", fullPath);
    return TerminalPathOpenResponse(result, fullPath);
});

// 親フォルダを開いて対象を選択状態にする。メニューの「フォルダを開く」。成功時の fullPath は対象のフルパス
app.MapPost("/api/terminal/{sessionId:guid}/path/open-folder", async (Guid sessionId, HttpRequest request,
    ISessionManager sessionManager, IExplorerLauncherService explorer, ILogger<Program> logger) =>
{
    var (rejected, session, path) = await ReadTerminalPathRequestAsync(request, sessionId, sessionManager, logger);
    if (rejected != null) return rejected;
    var (result, fullPath) = TerminalPathOpener.OpenContainingFolder(explorer, session!.FolderPath, path);
    if (result == TerminalPathOpenResult.Failed)
        logger.LogWarning("[TerminalPath] フォルダを開けませんでした: {Path}", fullPath);
    return TerminalPathOpenResponse(result, fullPath);
});

// 実在するフルパスに解決するだけ（副作用なし）。メニューの「フルパスをコピー」。
// パスを URL に載せないため、これも POST で受ける
app.MapPost("/api/terminal/{sessionId:guid}/path/resolve", async (Guid sessionId, HttpRequest request,
    ISessionManager sessionManager, ILogger<Program> logger) =>
{
    var (rejected, session, path) = await ReadTerminalPathRequestAsync(request, sessionId, sessionManager, logger);
    if (rejected != null) return rejected;
    var fullPath = TerminalPathResolver.Resolve(session!.FolderPath, path);
    return fullPath == null
        ? Results.NotFound(new { error = "notFound" })
        : Results.Ok(new { fullPath, kind = Directory.Exists(fullPath) ? "folder" : "file" });
});

// 診断用: 生チャンクリングのダンプ取得（xterm 表示崩れの事後調査。docs/raw-chunk-ring.md 参照）。
// 一覧でセッションを確認し、崩れたセッションの GUID を指定して取り出す。
// いずれも設定「開発ツール > ターミナル診断」が ON のときだけ応答する（OFF の間はリングに何も溜まらない）
const string rawRingDisabledMessage = "ターミナル診断が無効です（設定 > 特殊 > 開発ツール > ターミナル診断 を ON にしてください）";
app.MapGet("/api/debug/raw-ring", (ISessionManager sessionManager) =>
{
    if (!TerminalHub.Terminal.RawChunkRing.CaptureEnabled)
    {
        return Results.NotFound(rawRingDisabledMessage);
    }
    var lines = sessionManager.GetAllSessions()
        .Select(s => $"{s.SessionId}  entries={s.TerminalRawRing?.Count ?? 0}  {s.GetDisplayName()}");
    return Results.Text(string.Join(Environment.NewLine, lines), "text/plain; charset=utf-8");
});
app.MapGet("/api/debug/raw-ring/{sessionId:guid}", (Guid sessionId, ISessionManager sessionManager) =>
{
    if (!TerminalHub.Terminal.RawChunkRing.CaptureEnabled)
    {
        return Results.NotFound(rawRingDisabledMessage);
    }
    var session = sessionManager.GetSessionInfo(sessionId);
    var ring = session?.TerminalRawRing;
    if (session == null || ring == null)
    {
        return Results.NotFound($"セッションが見つかりません: {sessionId}");
    }
    // ブラウザで見るだけでなく証拠として残るよう、取得時にもファイルへ保存する
    var savedPath = RawRingDump.WriteDump(session, "manual");
    var header = savedPath != null ? $"# saved: {savedPath}{Environment.NewLine}" : string.Empty;
    return Results.Text(header + ring.DumpText(), "text/plain; charset=utf-8");
});
// 診断用: リングを「単体で再現試験できる」自己完結 JSON として書き出す。
// 人間可読ダンプと違い無損失で、端末サイズ・到達間隔・チャンク境界を同梱する。
// wwwroot/rawring-replay.html に読み込ませれば TerminalHub 本体なしで同じ絵を再現できる。
app.MapGet("/api/debug/raw-ring/{sessionId:guid}/export", (Guid sessionId, ISessionManager sessionManager) =>
{
    if (!TerminalHub.Terminal.RawChunkRing.CaptureEnabled)
    {
        return Results.NotFound(rawRingDisabledMessage);
    }
    var session = sessionManager.GetSessionInfo(sessionId);
    if (session == null)
    {
        return Results.NotFound($"セッションが見つかりません: {sessionId}");
    }
    var export = RawRingExport.Build(session);
    if (export == null)
    {
        return Results.NotFound($"このセッションは生チャンクリングを持っていません: {sessionId}");
    }
    var bytes = System.Text.Encoding.UTF8.GetBytes(RawRingExport.Serialize(export));
    return Results.File(bytes, "application/json; charset=utf-8", RawRingExport.BuildFileName(session));
});

// 診断用（実験モード）: リングの内容を「実経路」(per-chunk の JS interop = SignalR)・
// 「記録どおりのチャンク境界」で xterm へ再生する。ローカル直書き実験（term.write 直接=シロ）との
// 差分で、経路起因の決定論的な表示崩れを単離するのが目的。対象セッションを前面表示している
// ブラウザで再生される。エミュレータ・リングには書かない（記録を汚さない）。
// ?pacing=real を付けると、記録された到達時刻の間隔（上限2秒/チャンク）も再現しながら流す。
// タイミング依存（レース・xterm の書き込みキュー消化との交錯等）の崩れを検証する用途。
app.MapPost("/api/debug/raw-ring/{sessionId:guid}/replay", (Guid sessionId, string? pacing, ISessionManager sessionManager) =>
{
    if (!TerminalHub.Terminal.RawChunkRing.CaptureEnabled)
    {
        return Results.NotFound(rawRingDisabledMessage);
    }
    var session = sessionManager.GetSessionInfo(sessionId);
    if (session?.TerminalRawRing == null)
    {
        return Results.NotFound($"セッションが見つかりません: {sessionId}");
    }
    var paced = string.Equals(pacing, "real", StringComparison.OrdinalIgnoreCase);
    sessionManager.RequestRawRingReplay(sessionId, paced);
    var (cols, rows) = session.TerminalBufferSize2D;
    return Results.Text(
        $"リング再生要求を発行しました（pacing={(paced ? "real=記録間隔を再現" : "burst=一括")}）。" +
        "対象セッションを前面表示しているブラウザで再生されます（前面でない場合は何も起きません）。" +
        $"再生側の端末サイズは {cols}x{rows} に合わせること（幅が違うと折り返しがずれ、本物と別種の崩れが出る）。" +
        "終了後はセッション切替で通常表示に戻せます。",
        "text/plain; charset=utf-8");
});

// MCP エンドポイント（/mcp）。Claude Code 等の MCP クライアントがここへ接続する。
app.MapMcp("/mcp");

// プラグインフォルダに「リンクプラグインの作り方」を置く。フォルダで CLI の AI を動かして
// 自作する使い方を想定しているため、仕様がフォルダの中にあるほうが早い。
LinkPluginDocPath.EnsureInPluginsFolder(app.Services.GetRequiredService<ILogger<Program>>());

app.Run();
return 0;

// CLI モード: Hook 通知を送信。
// ここは hook 通知ブリッジの共通入口で、--source で CLI 固有のペイロード変換へ振り分ける設計
// （例: --source codex。将来 Antigravity 等の CLI を追加するときも --source <name> の分岐を足す）。
// --source なしはフォールバックの汎用 --event 経路。誤って単一CLI専用へ簡略化しないこと。
static async Task<int> RunNotifyModeAsync(string[] args)
{
    // Codex CLI ブリッジモード: Codex の lifecycle hook(type:command) から起動され、
    // stdin で渡された Codex ネイティブ JSON を /api/hook/codex/{sessionId} へ転送する。
    if (string.Equals(GetArgValue(args, "--source"), "codex", StringComparison.OrdinalIgnoreCase))
    {
        return await RunCodexBridgeAsync(args);
    }

    var eventType = GetArgValue(args, "--event") ?? "";
    var sessionIdStr = GetArgValue(args, "--session") ?? "";
    var portStr = GetArgValue(args, "--port") ?? "5081";

    if (string.IsNullOrEmpty(eventType) || string.IsNullOrEmpty(sessionIdStr))
    {
        // この --event 経路は現行の hook 定義からは使われない（Claude は type:"http" で直接 POST、
        // Codex は --source codex で上のブリッジ分岐へ入る）。
        // 残している理由は「最も要求の低い汎用アダプタ」であること:
        // 「イベント時に固定引数でコマンドを1本起動できる」だけの CLI（将来の Antigravity 等の
        // hook 対応）は、HTTP 直POST も stdin JSON も不要なこの経路で繋げる。
        // 消す前にこの用途が不要になったか確認すること。
        // （旧バージョンが settings.local.json に残した type:"command" hook の残骸からも到達し得るが、
        //  それは互換保証ではない＝残骸のために維持しているわけではない。2026-07-17 判断）
        // イベント名は HookNotification.GetEventType が受理するもの（9種）すべて渡せる。
        Console.Error.WriteLine("Usage: TerminalHub.exe --notify --event <Stop|UserPromptSubmit|PermissionRequest> --session <sessionId> [--port <port>]");
        return 1;
    }

    if (!Guid.TryParse(sessionIdStr, out var sessionId))
    {
        Console.Error.WriteLine($"Invalid session ID: {sessionIdStr}");
        return 1;
    }

    if (!int.TryParse(portStr, out var port))
    {
        port = 5081;
    }

    var notification = new HookNotification
    {
        Event = eventType,
        SessionId = sessionId,
        Timestamp = DateTime.UtcNow
    };

    try
    {
        using var handler = new HttpClientHandler
        {
            // 自己署名証明書を許可（ローカル開発用）
            ServerCertificateCustomValidationCallback = (message, cert, chain, errors) => true
        };
        using var client = new HttpClient(handler);
        // 5 秒固定。Claude Code の hook timeout (ClaudeHookService.BuildHookEntry) と揃える。
        // 長くすると Claude Code 側が hook の完了を待つ分、Stop / UserPromptSubmit 等の
        // 発火に遅延が乗り、ユーザー体感の処理完了通知が遅れるため短めを維持。
        client.Timeout = TimeSpan.FromSeconds(5);

        var json = JsonSerializer.Serialize(notification);
        var content = new StringContent(json, System.Text.Encoding.UTF8, "application/json");

        // まず HTTP を試す
        try
        {
            var response = await client.PostAsync($"http://localhost:{port}/api/hook", content);
            if (response.IsSuccessStatusCode)
            {
                return 0;
            }
        }
        catch
        {
            // HTTP 失敗時は HTTPS を試す
        }

        // HTTPS を試す
        content = new StringContent(json, System.Text.Encoding.UTF8, "application/json");
        var httpsResponse = await client.PostAsync($"https://localhost:{port}/api/hook", content);

        if (httpsResponse.IsSuccessStatusCode)
        {
            return 0;
        }
        else
        {
            Console.Error.WriteLine($"Failed to send notification: {httpsResponse.StatusCode}");
            return 1;
        }
    }
    catch (Exception ex)
    {
        // 接続失敗時はサイレントに終了（hook 実行をブロックしない）
        Console.Error.WriteLine($"Error: {ex.Message}");
        return 0; // 成功扱いで終了
    }
}

// CLI モード（Codex ブリッジ）: stdin の Codex JSON を /api/hook/codex/{sessionId} へ素通し転送する。
static async Task<int> RunCodexBridgeAsync(string[] args)
{
    var sessionIdStr = GetArgValue(args, "--session") ?? "";
    var portStr = GetArgValue(args, "--port") ?? "5081";

    if (!Guid.TryParse(sessionIdStr, out var sessionId))
    {
        Console.Error.WriteLine($"Invalid session ID: {sessionIdStr}");
        return 0; // hook をブロックしないため成功扱い
    }
    if (!int.TryParse(portStr, out var port)) port = 5081;

    // Codex は hook の JSON を stdin で渡す。全部読み取って素通し転送する。
    // Console.In は日本語 Windows だと CP932 になりうるため、stdin を明示的に UTF-8 で読む
    // （非ASCII（日本語 message 等）の文字化け・二重再エンコードを防ぐ）。
    string body;
    using (var reader = new StreamReader(Console.OpenStandardInput(), System.Text.Encoding.UTF8))
    {
        body = await reader.ReadToEndAsync();
    }
    if (string.IsNullOrWhiteSpace(body)) return 0;

    try
    {
        using var handler = new HttpClientHandler
        {
            ServerCertificateCustomValidationCallback = (m, c, ch, e) => true
        };
        using var client = new HttpClient(handler);
        client.Timeout = TimeSpan.FromSeconds(5);

        var path = $"/api/hook/codex/{sessionId}";
        // まず HTTP、ダメなら HTTPS（Claude ブリッジと同じフォールバック）。
        // http → https の順で試す。起動引数へ注入するブリッジ起動コマンド (CodexHookService.BuildBridgeCommand)
        // は --port しか渡さず、スキームを伝えていない。TerminalHub 本体は既定では HTTP のみで listen する
        // が、SessionManager.GetServerBaseUrl は「HTTPS しかなければ HTTPS を使う」構成も想定しているため、
        // HTTPS-only で起動された場合はこのフォールバックが唯一の到達手段になる。
        // 「本体は HTTP しか listen していないから https 分岐は死んでいる」と判断して消さないこと。
        foreach (var scheme in new[] { "http", "https" })
        {
            try
            {
                using var content = new StringContent(body, System.Text.Encoding.UTF8, "application/json");
                var res = await client.PostAsync($"{scheme}://localhost:{port}{path}", content);
                if (res.IsSuccessStatusCode) return 0;
            }
            catch { /* 次の scheme を試す */ }
        }
        return 0; // 失敗しても hook はブロックしない
    }
    catch (Exception ex)
    {
        Console.Error.WriteLine($"Error: {ex.Message}");
        return 0;
    }
}

static string? GetArgValue(string[] args, string key)
{
    for (int i = 0; i < args.Length - 1; i++)
    {
        if (args[i].Equals(key, StringComparison.OrdinalIgnoreCase))
        {
            return args[i + 1];
        }
    }
    return null;
}

/// <summary>固定ビューアのパス操作 API（/api/terminal/{sessionId}/path/*）の要求本文。</summary>
record TerminalPathRequest(string? Path);
