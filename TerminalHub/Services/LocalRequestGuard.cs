namespace TerminalHub.Services;

/// <summary>
/// 他サイトのページからブラウザ経由で localhost の操作系 API を叩かせる CSRF を塞ぐための判定。
/// 認証の代わりではない（この PC の API に直接届くクライアントは止めない。ローカル利用前提の方針どおり）。
/// 使い方: Content-Type が application/json であること（CORS の安全な型ではないので、他オリジンからは
/// プリフライトが必要になり、CORS を許可していないこのサーバーでは送られない）に加えて、
/// Origin・Sec-Fetch-Site があれば同一オリジンであることを求める。
/// ASP.NET の型に依存させない（テストからそのまま呼べるように）。
/// </summary>
public static class LocalRequestGuard
{
    /// <summary>メディアタイプが application/json か（charset 等のパラメータは許容）。</summary>
    public static bool IsJsonContentType(string? contentType)
    {
        if (string.IsNullOrWhiteSpace(contentType))
            return false;
        var mediaType = contentType.Split(';', 2)[0].Trim();
        return mediaType.Equals("application/json", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Origin ヘッダが要求先と同一オリジン（スキーム・ホスト・実効ポート）か。
    /// ヘッダが無ければ true（非ブラウザのクライアント等。JSON 制約の側で守る）。
    /// "null"（サンドボックス化された iframe 等）や解釈できない値は false。
    /// </summary>
    public static bool IsSameOrigin(string? origin, string requestScheme, string requestHost, int? requestPort)
    {
        if (string.IsNullOrEmpty(origin))
            return true;
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var o))
            return false;
        if (!o.Scheme.Equals(requestScheme, StringComparison.OrdinalIgnoreCase))
            return false;
        if (!o.Host.Equals(requestHost, StringComparison.OrdinalIgnoreCase))
            return false;
        var port = requestPort ?? DefaultPort(requestScheme);
        return o.Port == port;
    }

    /// <summary>
    /// Sec-Fetch-Site が同一オリジン由来か。ヘッダが無ければ true（古いブラウザ・非ブラウザ）。
    /// same-site は別ポートの別アプリも含むので許さない。none は利用者自身の操作（アドレスバー等）。
    /// </summary>
    public static bool IsAllowedFetchSite(string? secFetchSite)
        => string.IsNullOrEmpty(secFetchSite) || secFetchSite == "same-origin" || secFetchSite == "none";

    private static int DefaultPort(string scheme)
        => scheme.Equals("https", StringComparison.OrdinalIgnoreCase) ? 443 : 80;
}
