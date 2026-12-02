using TerminalHub.Services;
using Xunit;

namespace TerminalHub.Terminal.Tests;

/// <summary>
/// 操作系 API（固定ビューアのパス操作）の CSRF 対策判定 LocalRequestGuard の検証。
/// </summary>
public class LocalRequestGuardTests
{
    [Theory]
    [InlineData("application/json", true)]
    [InlineData("application/json; charset=utf-8", true)]
    [InlineData("Application/JSON", true)]
    [InlineData("text/plain", false)]                              // CORS の安全な型（プリフライト無しで送れてしまう）
    [InlineData("application/x-www-form-urlencoded", false)]
    [InlineData("multipart/form-data; boundary=x", false)]
    [InlineData("application/jsonp", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void Only_json_content_type_is_accepted(string? contentType, bool expected)
        => Assert.Equal(expected, LocalRequestGuard.IsJsonContentType(contentType));

    [Theory]
    [InlineData(null, true)]                                       // ヘッダ無し（非ブラウザ等）は JSON 制約に任せる
    [InlineData("", true)]
    [InlineData("http://localhost:5080", true)]
    [InlineData("http://LOCALHOST:5080", true)]
    [InlineData("http://localhost:5081", false)]                  // 別ポート＝別アプリ
    [InlineData("https://localhost:5080", false)]                 // スキーム違い
    [InlineData("http://evil.example", false)]
    [InlineData("http://localhost", false)]                        // 実効ポート 80 ≠ 5080
    [InlineData("null", false)]                                    // サンドボックス化された iframe 等
    [InlineData("not a url", false)]
    public void Origin_must_match_scheme_host_and_port(string? origin, bool expected)
        => Assert.Equal(expected, LocalRequestGuard.IsSameOrigin(origin, "http", "localhost", 5080));

    [Fact]
    public void Default_port_is_used_when_request_has_no_port()
    {
        Assert.True(LocalRequestGuard.IsSameOrigin("http://myhost", "http", "myhost", null));
        Assert.True(LocalRequestGuard.IsSameOrigin("https://myhost:443", "https", "myhost", null));
        Assert.False(LocalRequestGuard.IsSameOrigin("http://myhost:8080", "http", "myhost", null));
    }

    [Theory]
    [InlineData(null, true)]
    [InlineData("", true)]
    [InlineData("same-origin", true)]
    [InlineData("none", true)]
    [InlineData("same-site", false)]                               // 同じホストの別ポート（別アプリ）も含むので許さない
    [InlineData("cross-site", false)]
    public void Fetch_site_must_be_same_origin(string? site, bool expected)
        => Assert.Equal(expected, LocalRequestGuard.IsAllowedFetchSite(site));
}
