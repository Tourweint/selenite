# 生成 desktop/.mygo/：从 Go 模块缓存复制 mygo，并打上 patches/ 里的补丁。
#
#   powershell -ExecutionPolicy Bypass -File .\prepare-mygo.ps1
#
# 补丁清单（按文件名排序依次应用，都只针对 go.mod 钉的版本）：
#   1. mygo-0.10.0-webview-autofill.patch —— WebView2 的「通用自动填充」
#      （general autofill）默认开启，会把用户在页面表单里输入的值存进 profile 的
#      Web Data，之后聚焦字段时弹下拉。autocomplete="off" 拦不住它；唯一的开关是
#      引擎层的 ICoreWebView2Settings4.put_IsGeneralAutofillEnabled，而 mygo
#      v0.10.0 没有暴露。
#   2. mygo-0.10.0-fit-content-ceil.patch —— FitContent 的尺寸取整改为只入不舍。
#      高度按未取整的小数宽度量、窗口宽度却被抹掉 1/128 DIP 后向下取整，边界上
#      会把最后一个字折进窗口外的第二行（原生悬停提示尾部缺字，2026-12-02 报障）。
#
# go.mod 用 `replace github.com/egoist/mygo => ./.mygo` 指向这里，所以：
#   - 新克隆、或升级 mygo 之后，先跑一次本脚本再 go build / go run；
#   - 没准备时 go 会直接报 replace 目录不存在（不会静默退回未打补丁的 mygo）；
#   - build.ps1 会自动先跑本脚本。
# .mygo/ 不入库（desktop/.gitignore），也不含任何业务代码。
$ErrorActionPreference = "Stop"

Push-Location $PSScriptRoot
try {
    $want = "0.10.0"
    $patches = @(Get-ChildItem (Join-Path $PSScriptRoot "patches") -Filter "mygo-$want-*.patch" | Sort-Object Name)
    $line = Select-String -Path (Join-Path $PSScriptRoot "go.mod") -Pattern 'github\.com/egoist/mygo v([0-9][^\s]*)'
    if (-not $line) {
        throw "go.mod 里找不到 github.com/egoist/mygo 的版本"
    }
    $version = $line.Matches[0].Groups[1].Value
    if ($version -ne $want) {
        throw "补丁只针对 mygo v$want，go.mod 现在是 v$version；先按新版本重做 patches\mygo-$version-*.patch"
    }
    if (-not $patches.Count) {
        throw "找不到补丁：patches\mygo-$want-*.patch"
    }

    $dst = Join-Path $PSScriptRoot ".mygo"
    $stamp = "v$version " + (($patches | ForEach-Object { (Get-FileHash $_.FullName -Algorithm SHA256).Hash }) -join ",")
    $marker = Join-Path $dst ".patched"
    if ((Test-Path $marker) -and ((Get-Content $marker -Raw).Trim() -eq $stamp)) {
        Write-Host "mygo v$version 已就绪（.mygo）"
        return
    }

    $modCache = (go env GOMODCACHE).Trim()
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($modCache)) {
        throw "读不到 GOMODCACHE（go env 失败）"
    }
    $src = Join-Path $modCache "github.com\egoist\mygo@v$version"
    if (-not (Test-Path (Join-Path $src "go.mod"))) {
        go mod download github.com/egoist/mygo
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $src "go.mod"))) {
            throw "模块缓存里没有 mygo v$version；先设好 GOPROXY 并跑 go mod download github.com/egoist/mygo"
        }
    }

    if (-not (Test-Path $dst)) {
        New-Item -ItemType Directory $dst | Out-Null
    } elseif (Get-ChildItem $dst -Force | Select-Object -First 1) {
        Get-ChildItem $dst -Force | Remove-Item -Recurse -Force
    }
    Copy-Item -Path (Join-Path $src "*") -Destination $dst -Recurse -Force
    # 模块缓存里的文件是只读的，补丁写不进去
    Get-ChildItem $dst -Recurse -File -Force | ForEach-Object { $_.IsReadOnly = $false }

    Push-Location $dst
    $ceiling = $env:GIT_CEILING_DIRECTORIES
    try {
        # .mygo 在上层仓库里且被 .gitignore 忽略；不设 ceiling 时 git apply 会静默 Skip。
        $env:GIT_CEILING_DIRECTORIES = $PSScriptRoot
        foreach ($patch in $patches) {
            git apply --check $patch.FullName
            if ($LASTEXITCODE -ne 0) {
                throw "补丁打不上（mygo v$version 的源码和补丁不匹配）：$($patch.Name)"
            }
            git apply $patch.FullName
            if ($LASTEXITCODE -ne 0) {
                throw "git apply 失败：$($patch.Name)"
            }
        }
    } finally {
        $env:GIT_CEILING_DIRECTORIES = $ceiling
        Pop-Location
    }

    if (-not (Select-String -Path (Join-Path $dst "internal\windows\webview.go") -Pattern "LIFEDIARY_SHELL_AUTOFILL" -Quiet)) {
        throw "自动填充补丁没有落盘（.mygo 的 webview.go 里找不到标记）"
    }
    if (-not (Select-String -Path (Join-Path $dst "fit_content.go") -Pattern "Selenite: 一个像素的零头向上取整" -Quiet)) {
        throw "FitContent 取整补丁没有落盘（.mygo 的 fit_content.go 里找不到标记）"
    }

    Set-Content -Path $marker -Value $stamp -Encoding ASCII
    Write-Host "已生成 .mygo（mygo v$version + $($patches.Count) 个补丁）"
} finally {
    Pop-Location
}
