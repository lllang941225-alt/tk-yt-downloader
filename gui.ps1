# 浪驰下载器 - GUI (WinForms)
# Pages: 链接下载 / 主页批量 / 文案提取 / 格式转换 / 设置
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bin = Join-Path $Root "bin"
$YtDlp = Join-Path $Bin "yt-dlp.exe"
$Ffmpeg = Join-Path $Bin "ffmpeg.exe"
$Deno = Join-Path $Bin "deno.exe"
$ConfigPath = Join-Path $Root "config.txt"
$VersionPath = Join-Path $Root "version.txt"
$HistoryPath = Join-Path $Root "history.txt"
$LocalVersion = "0.0.0"
if (Test-Path $VersionPath) {
    $v = (Get-Content $VersionPath -Raw).Trim().TrimStart("v", "V")
    if ($v) { $LocalVersion = $v }
}
$UpdateRepo = "lllang941225-alt/tk-yt-downloader"

# ---------- Pure helpers (unit-testable, no UI) ----------
function Extract-Urls($Text) {
    if (-not $Text) { return @() }
    $found = [regex]::Matches($Text, 'https?://[^\s\x22\x27<>\u3002\uFF0C\uFF1B\u3001\uFF09\u3011]+') | ForEach-Object { $_.Value.TrimEnd('.', ',', ')', ']', '}', ';') }
    return @($found | Select-Object -Unique)
}

function Format-Duration($Seconds) {
    if ($null -eq $Seconds -or "$Seconds" -eq "") { return "-" }
    $s = [int][double]$Seconds
    if ($s -le 0) { return "-" }
    $h = [int][math]::Floor($s / 3600)
    $m = [int][math]::Floor(($s % 3600) / 60)
    $sec = $s % 60
    if ($h -gt 0) { return ('{0}:{1:d2}:{2:d2}' -f $h, $m, $sec) }
    return ('{0}:{1:d2}' -f $m, $sec)
}

function Get-PlatformName($Extractor, $Url) {
    $e = "$Extractor".ToLower()
    if ($e -match "tiktok") { return "TikTok" }
    if ($e -match "youtube") { return "YouTube" }
    if ($e -match "instagram") { return "Instagram" }
    if ($e -match "twitter") { return "X" }
    if ($e -match "bilibili") { return "Bilibili" }
    if ($e -match "douyin") { return "抖音" }
    if ($e -match "facebook") { return "Facebook" }
    if ($Url -match "tiktok\.com") { return "TikTok" }
    if ($Url -match "youtube\.com|youtu\.be") { return "YouTube" }
    if ($Url -match "instagram\.com") { return "Instagram" }
    if ($Url -match "douyin\.com") { return "抖音" }
    if ($Extractor) { return "$Extractor" }
    return "其他"
}

# Turn one parsed yt-dlp -J object into display rows.
# Playlist/channel objects have .entries; single video is itself.
function ConvertTo-Rows($Obj, $SourceUrl) {
    $rows = @()
    if ($null -eq $Obj) { return $rows }
    $items = @()
    if ($Obj.entries) { $items = @($Obj.entries | Where-Object { $_ }) }
    else { $items = @($Obj) }
    foreach ($it in $items) {
        $url = $it.webpage_url
        if (-not $url) { $url = $it.url }
        if (-not $url) { $url = $SourceUrl }
        $thumb = $it.thumbnail
        if (-not $thumb -and $it.thumbnails -and $it.thumbnails.Count -gt 0) {
            $thumb = $it.thumbnails[$it.thumbnails.Count - 1].url
        }
        $author = $it.uploader
        if (-not $author) { $author = $it.channel }
        if (-not $author) { $author = $it.uploader_id }
        if (-not $author) { $author = "-" }
        $title = $it.title
        if (-not $title) { $title = "(无标题)" }
        $views = $null
        if ($null -ne $it.view_count) { $views = [long]$it.view_count }
        $upDate = ""
        if ($it.upload_date -and "$($it.upload_date)" -match "^\d{8}$") {
            $d = "$($it.upload_date)"
            $upDate = $d.Substring(0,4) + "-" + $d.Substring(4,2) + "-" + $d.Substring(6,2)
        } elseif ($it.timestamp) {
            $upDate = [DateTimeOffset]::FromUnixTimeSeconds([long]$it.timestamp).LocalDateTime.ToString("yyyy-MM-dd")
        } elseif ($it.release_date -and "$($it.release_date)" -match "^\d{8}$") {
            $d = "$($it.release_date)"
            $upDate = $d.Substring(0,4) + "-" + $d.Substring(4,2) + "-" + $d.Substring(6,2)
        }
        $rows += @{
            Title = "$title"
            Author = "$author"
            Duration = Format-Duration $it.duration
            Platform = Get-PlatformName $it.extractor $url
            Url = "$url"
            Thumb = "$thumb"
            Id = "$($it.id)"
            Views = $views
            UploadDate = $upDate
        }
    }
    return $rows
}

# Strip WebVTT markup/timestamps into plain subtitle text.
function ConvertFrom-Vtt($Text) {
    if (-not $Text) { return "" }
    $lines = @()
    foreach ($raw in ($Text -split "`r?`n")) {
        $line = $raw.Trim()
        if (-not $line) { continue }
        if ($line -match "^WEBVTT") { continue }
        if ($line -match "^Kind:|^Language:|^NOTE") { continue }
        if ($line -match "-->") { continue }
        if ($line -match "^\d+$") { continue }
        $line = [regex]::Replace($line, "<[^>]+>", "")
        $line = $line.Trim()
        if (-not $line) { continue }
        if ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq $line) { continue }
        $lines += $line
    }
    return ($lines -join "`r`n")
}

function Format-Views($Views) {
    if ($null -eq $Views) { return "-" }
    $v = [long]$Views
    if ($v -ge 100000000) { return ("{0:0.0}亿" -f ($v / 100000000)) }
    if ($v -ge 10000) { return ("{0:0.0}万" -f ($v / 10000)) }
    return "$v"
}

# Filter one row by minimum views and recency. Days=0 means all time.
# Rows missing views/date pass the corresponding filter (unknown != fail).
function Test-RowFilter($Row, $MinViews, $Days, $Now) {
    if ($MinViews -gt 0 -and $null -ne $Row.Views -and $Row.Views -lt $MinViews) { return $false }
    if ($Days -gt 0 -and $Row.UploadDate) {
        try {
            $d = [datetime]::ParseExact($Row.UploadDate, "yyyy-MM-dd", $null)
            if ($d -lt $Now.AddDays(-$Days)) { return $false }
        } catch { }
    }
    return $true
}

function Get-FriendlyError($ErrText) {
    $e = "$ErrText"
    if ($e -match "Unsupported URL") { return "这个链接不支持，换个视频链接试试" }
    if ($e -match "Private video|private account|This video is private") { return "这是私密视频/账号，需要登录 Cookies 才能下（设置页选浏览器）" }
    if ($e -match "Sign in to confirm|age-restricted|age restricted|login required|Login required") { return "平台要求登录验证，设置页选 Cookies 浏览器再试" }
    if ($e -match "HTTP Error 403") { return "平台拒绝了（403），更新内核或换 Cookies 再试" }
    if ($e -match "HTTP Error 404|Video unavailable|not available") { return "视频不存在或已被删除" }
    if ($e -match "HTTP Error 429|rate.?limit|Too Many Requests") { return "请求太频繁被限流了，等几分钟再试" }
    if ($e -match "Unable to extract|Failed to extract") { return "解析失败，点「更新内核」升级 yt-dlp 后再试" }
    if ($e -match "timed out|Timeout|Connection|network|getaddrinfo|Name or service") { return "网络连不上，确认代理/TUN 开着" }
    $first = ($e -split "`r?`n" | Where-Object { $_ -match "ERROR" } | Select-Object -First 1)
    if ($first) { return $first.Trim() }
    return "解析失败，检查链接和网络后重试"
}

# ---------- Config / engine ----------
function Download-File($Url, $Out) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Url -OutFile $Out -UseBasicParsing
}

function Ensure-Engine($StatusLabel) {
    if (-not (Test-Path $Bin)) { New-Item -ItemType Directory -Path $Bin | Out-Null }
    if (-not (Test-Path $YtDlp)) {
        $StatusLabel.Text = "首次运行：正在下载 yt-dlp 内核..."
        [System.Windows.Forms.Application]::DoEvents()
        Download-File "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe" $YtDlp
    }
    if (-not (Test-Path $Ffmpeg)) {
        $StatusLabel.Text = "首次运行：正在下载 ffmpeg（约 80MB）..."
        [System.Windows.Forms.Application]::DoEvents()
        $zip = Join-Path $Bin "ffmpeg.zip"
        Download-File "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip" $zip
        Expand-Archive -Path $zip -DestinationPath $Bin -Force
        $found = Get-ChildItem -Path $Bin -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
        if ($found) { Copy-Item $found.FullName $Ffmpeg -Force }
        Remove-Item $zip -Force -ErrorAction SilentlyContinue
    }
    if (-not (Test-Path $Deno)) {
        $StatusLabel.Text = "首次运行：正在下载 deno（YouTube 解析用）..."
        [System.Windows.Forms.Application]::DoEvents()
        $zip = Join-Path $Bin "deno.zip"
        Download-File "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip" $zip
        Expand-Archive -Path $zip -DestinationPath $Bin -Force
        Remove-Item $zip -Force -ErrorAction SilentlyContinue
    }
    $StatusLabel.Text = "就绪"
}

function Load-Config {
    $cfg = @{}
    if (Test-Path $ConfigPath) {
        Get-Content $ConfigPath | ForEach-Object {
            if ($_ -match "^\s*([^#=]+)=(.*)$") { $cfg[$matches[1].Trim()] = $matches[2].Trim() }
        }
    }
    return $cfg
}

function Save-Config($cfg) {
    $lines = @(
        "# Output folder for downloaded videos",
        "output_dir=$($cfg['output_dir'])",
        "",
        "# Max resolution height: 720 / 1080 / 1440 / 2160 / 9999",
        "max_height=$($cfg['max_height'])",
        "",
        "# Proxy: leave empty if v2rayN TUN mode is ON.",
        "# If TUN is OFF, set: proxy=socks5://127.0.0.1:10808",
        "proxy=$($cfg['proxy'])",
        "",
        "# Cookies from browser: leave empty for public videos.",
        "# For login-only videos set one of: chrome / edge / firefox",
        "cookies_browser=$($cfg['cookies_browser'])",
        "",
        "# Check for software updates on startup: 1 = on, 0 = off",
        "auto_update=$($cfg['auto_update'])"
    )
    Set-Content -Path $ConfigPath -Value $lines -Encoding UTF8
}

if ($env:LANGCHI_TEST -eq "1") { return }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)

# ---------- Theme ----------
$C = @{
    NavBg = [System.Drawing.Color]::FromArgb(22, 35, 63)
    NavHover = [System.Drawing.Color]::FromArgb(36, 54, 92)
    Accent = [System.Drawing.Color]::FromArgb(37, 99, 235)
    AccentDark = [System.Drawing.Color]::FromArgb(29, 78, 216)
    Green = [System.Drawing.Color]::FromArgb(22, 163, 74)
    Bg = [System.Drawing.Color]::FromArgb(243, 246, 251)
    Card = [System.Drawing.Color]::White
    Text = [System.Drawing.Color]::FromArgb(31, 41, 55)
    Muted = [System.Drawing.Color]::FromArgb(107, 114, 128)
    Border = [System.Drawing.Color]::FromArgb(226, 232, 240)
    Danger = [System.Drawing.Color]::FromArgb(220, 38, 38)
}
$FontMain = New-Object System.Drawing.Font("Microsoft YaHei UI", 10)
$FontSmall = New-Object System.Drawing.Font("Microsoft YaHei UI", 9)
$FontTitle = New-Object System.Drawing.Font("Microsoft YaHei UI", 15, [System.Drawing.FontStyle]::Bold)
$FontCardTitle = New-Object System.Drawing.Font("Microsoft YaHei UI", 11, [System.Drawing.FontStyle]::Bold)

function Set-Rounded($Ctrl, $Radius) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $w = $Ctrl.Width; $h = $Ctrl.Height; $r = $Radius
    $path.AddArc(0, 0, $r, $r, 180, 90)
    $path.AddArc($w - $r, 0, $r, $r, 270, 90)
    $path.AddArc($w - $r, $h - $r, $r, $r, 0, 90)
    $path.AddArc(0, $h - $r, $r, $r, 90, 90)
    $path.CloseFigure()
    $Ctrl.Region = New-Object System.Drawing.Region($path)
}

function New-Button($Text, $X, $Y, $W, $H, $Kind) {
    $b = New-Object System.Windows.Forms.Button
    $b.Text = $Text
    $b.Location = New-Object System.Drawing.Point($X, $Y)
    $b.Size = New-Object System.Drawing.Size($W, $H)
    $b.FlatStyle = "Flat"
    $b.Font = $FontMain
    $b.Cursor = [System.Windows.Forms.Cursors]::Hand
    if ($Kind -eq "primary") {
        $b.BackColor = $C.Accent; $b.ForeColor = [System.Drawing.Color]::White
        $b.FlatAppearance.BorderSize = 0
        $b.FlatAppearance.MouseOverBackColor = $C.AccentDark
    } elseif ($Kind -eq "green") {
        $b.BackColor = $C.Green; $b.ForeColor = [System.Drawing.Color]::White
        $b.FlatAppearance.BorderSize = 0
    } elseif ($Kind -eq "danger") {
        $b.BackColor = [System.Drawing.Color]::White; $b.ForeColor = $C.Danger
        $b.FlatAppearance.BorderColor = $C.Border; $b.FlatAppearance.BorderSize = 1
    } else {
        $b.BackColor = [System.Drawing.Color]::White; $b.ForeColor = $C.Text
        $b.FlatAppearance.BorderColor = $C.Border; $b.FlatAppearance.BorderSize = 1
        $b.FlatAppearance.MouseOverBackColor = [System.Drawing.Color]::FromArgb(239, 246, 255)
    }
    Set-Rounded $b 10
    return $b
}

function New-Label($Text, $X, $Y, $Font, $Color) {
    $l = New-Object System.Windows.Forms.Label
    $l.Text = $Text
    $l.Location = New-Object System.Drawing.Point($X, $Y)
    $l.AutoSize = $true
    if ($Font) { $l.Font = $Font }
    if ($Color) { $l.ForeColor = $Color }
    $l.BackColor = [System.Drawing.Color]::Transparent
    return $l
}

function New-Card($X, $Y, $W, $H) {
    $p = New-Object System.Windows.Forms.Panel
    $p.Location = New-Object System.Drawing.Point($X, $Y)
    $p.Size = New-Object System.Drawing.Size($W, $H)
    $p.BackColor = $C.Card
    $p.BorderStyle = "FixedSingle"
    return $p
}

function New-TextBox($X, $Y, $W, $H, $Multi) {
    $t = New-Object System.Windows.Forms.TextBox
    $t.Location = New-Object System.Drawing.Point($X, $Y)
    $t.Size = New-Object System.Drawing.Size($W, $H)
    $t.Font = $FontMain
    $t.BorderStyle = "FixedSingle"
    if ($Multi) { $t.Multiline = $true; $t.ScrollBars = "Vertical" }
    return $t
}

function New-Combo($Items, $X, $Y, $W) {
    $c = New-Object System.Windows.Forms.ComboBox
    $c.DropDownStyle = "DropDownList"
    $c.Items.AddRange($Items)
    $c.Location = New-Object System.Drawing.Point($X, $Y)
    $c.Size = New-Object System.Drawing.Size($W, 28)
    $c.Font = $FontMain
    return $c
}

function New-ResultList($X, $Y, $W, $H) {
    $lv = New-Object System.Windows.Forms.ListView
    $lv.Location = New-Object System.Drawing.Point($X, $Y)
    $lv.Size = New-Object System.Drawing.Size($W, $H)
    $lv.View = "Details"
    $lv.CheckBoxes = $true
    $lv.FullRowSelect = $true
    $lv.GridLines = $false
    $lv.Font = $FontMain
    $lv.BorderStyle = "FixedSingle"
    $lv.Columns.Add("标题", 290) | Out-Null
    $lv.Columns.Add("作者", 120) | Out-Null
    $lv.Columns.Add("时长", 64) | Out-Null
    $lv.Columns.Add("浏览量", 84) | Out-Null
    $lv.Columns.Add("发布时间", 96) | Out-Null
    $lv.Columns.Add("平台", 76) | Out-Null
    $lv.Columns.Add("状态 / 进度", 150) | Out-Null
    $imgs = New-Object System.Windows.Forms.ImageList
    $imgs.ImageSize = New-Object System.Drawing.Size(80, 45)
    $imgs.ColorDepth = [System.Windows.Forms.ColorDepth]::Depth32Bit
    $lv.SmallImageList = $imgs
    return $lv
}

# ---------- Window (single page) ----------
$form = New-Object System.Windows.Forms.Form
$form.Text = "浪驰下载器 v$LocalVersion"
$form.Size = New-Object System.Drawing.Size(920, 760)
$form.MinimumSize = New-Object System.Drawing.Size(820, 640)
$form.StartPosition = "CenterScreen"
$form.Font = $FontMain
$form.BackColor = $C.Bg
$form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::Dpi

# Header
$header = New-Object System.Windows.Forms.Panel
$header.Dock = "Top"
$header.Height = 64
$header.BackColor = $C.NavBg
$form.Controls.Add($header)
$lblLogo = New-Label "浪驰下载器" 20 10 $FontTitle ([System.Drawing.Color]::White)
$header.Controls.Add($lblLogo)
$lblVer = New-Label "v$LocalVersion · TikTok / YouTube 无水印下载" 22 40 $FontSmall ([System.Drawing.Color]::FromArgb(148, 180, 255))
$header.Controls.Add($lblVer)
$script:mode = "link"
$btnModeLink = New-Button "链接下载" 430 16 130 34 "primary"
$btnModeLink.Anchor = "Top,Right"
$header.Controls.Add($btnModeLink)
$btnModeHome = New-Button "主页批量下载" 570 16 150 34 "default"
$btnModeHome.Anchor = "Top,Right"
$header.Controls.Add($btnModeHome)
$btnCheckUpdate = New-Button "检查更新" 770 16 110 34 "primary"
$btnCheckUpdate.Anchor = "Top,Right"
$header.Controls.Add($btnCheckUpdate)

# Card: links + extract
$cardLinks = New-Card 16 80 872 188
$cardLinks.Anchor = "Top,Left,Right"
$form.Controls.Add($cardLinks)
$lblLinksTitle = New-Label "视频链接（一行一条，分享整段文字直接粘）" 16 12 $FontCardTitle $C.Text
$cardLinks.Controls.Add($lblLinksTitle)
$txtLinks = New-TextBox 16 42 840 58 $true
$txtLinks.Anchor = "Top,Left,Right"
$cardLinks.Controls.Add($txtLinks)
$btnExtract = New-Button "提 取" 16 108 130 34 "primary"
$cardLinks.Controls.Add($btnExtract)
$btnDirect = New-Button "直接下载" 158 108 130 34 "default"
$cardLinks.Controls.Add($btnDirect)
$lblExtractHint = New-Label "先点「提取」看标题/封面，确认没贴错再下；赶时间也可以直接下载" 302 116 $FontSmall $C.Muted
$cardLinks.Controls.Add($lblExtractHint)
$lblLimit = New-Label "提取条数" 620 116 $FontMain $C.Text
$lblLimit.Visible = $false
$cardLinks.Controls.Add($lblLimit)
$numLimit = New-Object System.Windows.Forms.NumericUpDown
$numLimit.Minimum = 1; $numLimit.Maximum = 200; $numLimit.Value = 50
$numLimit.Location = New-Object System.Drawing.Point(692, 110)
$numLimit.Size = New-Object System.Drawing.Size(64, 28)
$numLimit.Font = $FontMain
$numLimit.Visible = $false
$cardLinks.Controls.Add($numLimit)
$lblLimitUnit = New-Label "条" 762 116 $FontMain $C.Text
$lblLimitUnit.Visible = $false
$cardLinks.Controls.Add($lblLimitUnit)

function Set-Mode($Mode) {
    $script:mode = $Mode
    if ($Mode -eq "home") {
        $btnModeHome.BackColor = $C.Accent; $btnModeHome.ForeColor = [System.Drawing.Color]::White
        $btnModeLink.BackColor = [System.Drawing.Color]::White; $btnModeLink.ForeColor = $C.Text
        $lblLinksTitle.Text = "主页 / 播放列表链接（贴一个主页或播放列表链接）"
        $lblExtractHint.Text = "点「提取」列出条目，勾选后批量下载"
        $lblLimit.Visible = $true; $numLimit.Visible = $true; $lblLimitUnit.Visible = $true
        if (Get-Variable -Name lblMinViews -Scope Script -ErrorAction SilentlyContinue) {
            $lblMinViews.Visible = $true; $txtMinViews.Visible = $true; $lblMinViewsHint.Visible = $true
            $lblTimeRange.Visible = $true; $cmbTimeRange.Visible = $true; $lblFilterCount.Visible = $true
        }
    } else {
        $btnModeLink.BackColor = $C.Accent; $btnModeLink.ForeColor = [System.Drawing.Color]::White
        $btnModeHome.BackColor = [System.Drawing.Color]::White; $btnModeHome.ForeColor = $C.Text
        $lblLinksTitle.Text = "视频链接（一行一条，分享整段文字直接粘）"
        $lblExtractHint.Text = "先点「提取」看标题/封面，确认没贴错再下；赶时间也可以直接下载"
        $lblLimit.Visible = $false; $numLimit.Visible = $false; $lblLimitUnit.Visible = $false
        if (Get-Variable -Name lblMinViews -Scope Script -ErrorAction SilentlyContinue) {
            $lblMinViews.Visible = $false; $txtMinViews.Visible = $false; $lblMinViewsHint.Visible = $false
            $lblTimeRange.Visible = $false; $cmbTimeRange.Visible = $false; $lblFilterCount.Visible = $false
        }
    }
}
$lblMinViews = New-Label "最低浏览量" 16 154 $FontMain $C.Text
$lblMinViews.Visible = $false
$cardLinks.Controls.Add($lblMinViews)
$txtMinViews = New-TextBox 106 150 110 28 $false
$txtMinViews.Visible = $false
$cardLinks.Controls.Add($txtMinViews)
$lblMinViewsHint = New-Label "（如 100000，留空不限）" 222 154 $FontSmall $C.Muted
$lblMinViewsHint.Visible = $false
$cardLinks.Controls.Add($lblMinViewsHint)
$lblTimeRange = New-Label "时间范围" 430 154 $FontMain $C.Text
$lblTimeRange.Visible = $false
$cardLinks.Controls.Add($lblTimeRange)
$cmbTimeRange = New-Combo @("全部时间", "最近7天", "最近30天", "最近90天", "最近180天", "最近一年") 502 150 120
$cmbTimeRange.SelectedIndex = 0
$cmbTimeRange.Visible = $false
$cardLinks.Controls.Add($cmbTimeRange)
$lblFilterCount = New-Label "" 640 154 $FontSmall $C.Muted
$lblFilterCount.Visible = $false
$cardLinks.Controls.Add($lblFilterCount)
$btnModeLink.Add_Click({ Set-Mode "link" })
$btnModeHome.Add_Click({ Set-Mode "home" })

# Card: extracted results
$cardList = New-Card 16 280 872 200
$cardList.Anchor = "Top,Left,Right"
$form.Controls.Add($cardList)
$cardList.Controls.Add((New-Label "提取结果（勾选要下载的）" 16 10 $FontCardTitle $C.Text))
$btnSelAll = New-Button "全选" 600 6 76 30 "default"
$btnSelAll.Anchor = "Top,Right"
$cardList.Controls.Add($btnSelAll)
$btnSelNone = New-Button "反选" 684 6 76 30 "default"
$btnSelNone.Anchor = "Top,Right"
$cardList.Controls.Add($btnSelNone)
$btnDownloadSel = New-Button "下载选中" 768 6 88 30 "green"
$btnDownloadSel.Anchor = "Top,Right"
$cardList.Controls.Add($btnDownloadSel)
$lvResults = New-ResultList 16 44 840 140
$lvResults.Anchor = "Top,Left,Right"
$cardList.Controls.Add($lvResults)

# Card: settings
$cardSet = New-Card 16 492 872 104
$cardSet.Anchor = "Top,Left,Right"
$form.Controls.Add($cardSet)
$cardSet.Controls.Add((New-Label "保存文件夹" 16 14 $FontMain $C.Text))
$txtOut = New-TextBox 92 10 520 28 $false
$txtOut.Anchor = "Top,Left,Right"
$cardSet.Controls.Add($txtOut)
$btnBrowse = New-Button "更改保存文件夹" 596 9 128 30 "default"
$btnBrowse.Anchor = "Top,Right"
$cardSet.Controls.Add($btnBrowse)
$btnOpen = New-Button "打开保存文件夹" 732 9 104 30 "default"
$btnOpen.Anchor = "Top,Right"
$cardSet.Controls.Add($btnOpen)

$cardSet.Controls.Add((New-Label "清晰度" 16 56 $FontMain $C.Text))
$cmbQuality = New-Combo @("720p", "1080p", "1440p", "2160p", "最高") 92 52 96
$cardSet.Controls.Add($cmbQuality)
$cardSet.Controls.Add((New-Label "格式" 202 56 $FontMain $C.Text))
$cmbFormat = New-Combo @("mp4", "mkv") 244 52 76
$cardSet.Controls.Add($cmbFormat)
$cardSet.Controls.Add((New-Label "分片并发" 334 56 $FontMain $C.Text))
$numFrag = New-Object System.Windows.Forms.NumericUpDown
$numFrag.Minimum = 1; $numFrag.Maximum = 16; $numFrag.Value = 4
$numFrag.Location = New-Object System.Drawing.Point(406, 52)
$numFrag.Size = New-Object System.Drawing.Size(56, 28)
$numFrag.Font = $FontMain
$cardSet.Controls.Add($numFrag)
$cardSet.Controls.Add((New-Label "代理（开 TUN 留空）" 478 56 $FontMain $C.Text))
$txtProxy = New-TextBox 616 52 150 28 $false
$cardSet.Controls.Add($txtProxy)
$cardSet.Controls.Add((New-Label "Cookies" 16 86 $FontSmall $C.Muted))
# second settings row inside taller card
$cardSet.Height = 132
$cmbCookies = New-Combo @("不用", "chrome", "edge", "firefox") 92 82 100
$cardSet.Controls.Add($cmbCookies)
$chkAutoUpdate = New-Object System.Windows.Forms.CheckBox
$chkAutoUpdate.Text = "自动检查更新"
$chkAutoUpdate.Location = New-Object System.Drawing.Point(214, 84)
$chkAutoUpdate.Size = New-Object System.Drawing.Size(140, 24)
$chkAutoUpdate.Font = $FontMain
$chkAutoUpdate.Checked = $true
$cardSet.Controls.Add($chkAutoUpdate)
$btnUpdate = New-Button "更新内核" 368 80 110 30 "default"
$cardSet.Controls.Add($btnUpdate)
$btnStop = New-Button "停 止" 490 80 110 30 "danger"
$btnStop.Enabled = $false
$cardSet.Controls.Add($btnStop)

# Log + status
$txtLog = New-TextBox 16 636 872 52 $true
$txtLog.Anchor = "Bottom,Left,Right"
$txtLog.ReadOnly = $true
$txtLog.Font = New-Object System.Drawing.Font("Consolas", 9)
$txtLog.BackColor = [System.Drawing.Color]::FromArgb(248, 250, 252)
$form.Controls.Add($txtLog)
$lblStatus = New-Label "就绪" 16 694 $FontMain $C.Muted
$lblStatus.Anchor = "Bottom,Left,Right"
$lblStatus.AutoSize = $false
$lblStatus.Size = New-Object System.Drawing.Size(872, 24)
$form.Controls.Add($lblStatus)

function Write-Log($Text) { $txtLog.AppendText($Text + "`r`n") }

# ---------- Load saved settings ----------
$cfg = Load-Config
$txtOut.Text = if ($cfg["output_dir"]) { $cfg["output_dir"] } else { "E:\VideoDownloaded" }
$txtProxy.Text = $cfg["proxy"]
$heightMap = @{ "720" = "720p"; "1080" = "1080p"; "1440" = "1440p"; "2160" = "2160p"; "9999" = "最高" }
$cmbQuality.SelectedItem = if ($heightMap.ContainsKey($cfg["max_height"])) { $heightMap[$cfg["max_height"]] } else { "1080p" }
$cmbFormat.SelectedItem = "mp4"
$cmbCookies.SelectedItem = if ($cfg["cookies_browser"]) { $cfg["cookies_browser"] } else { "不用" }
$chkAutoUpdate.Checked = ($cfg["auto_update"] -ne "0")
$linksFile = Join-Path $Root "links.txt"
if (Test-Path $linksFile) {
    $saved = Extract-Urls (Get-Content $linksFile -Raw)
    if ($saved.Count -gt 0) { $txtLinks.Text = ($saved -join "`r`n") }
}

function Save-Settings {
    $height = switch ($cmbQuality.SelectedItem) {
        "720p" { "720" } "1080p" { "1080" } "1440p" { "1440" } "2160p" { "2160" } default { "9999" }
    }
    Save-Config @{
        output_dir = $txtOut.Text
        max_height = $height
        proxy = $txtProxy.Text.Trim()
        cookies_browser = if ($cmbCookies.SelectedItem -eq "不用") { "" } else { $cmbCookies.SelectedItem }
        auto_update = if ($chkAutoUpdate.Checked) { "1" } else { "0" }
    }
    return $height
}

function Get-CommonArgs {
    $args = @()
    if (Test-Path $Deno) { $args += @("--js-runtimes", ('"' + "deno:$Deno" + '"')) }
    if ($txtProxy.Text.Trim()) { $args += @("--proxy", $txtProxy.Text.Trim()) }
    if ($cmbCookies.SelectedItem -ne "不用") { $args += @("--cookies-from-browser", $cmbCookies.SelectedItem) }
    return $args
}

# ---------- Extract (parse before download) ----------
$script:extractJob = $null
$script:thumbJob = $null
$script:rows = @()

$script:checkedUrls = @{}
function Show-Rows {
    foreach ($it in $lvResults.Items) { $script:checkedUrls[$it.Tag.Url] = $it.Checked }
    $minViews = 0
    $mvText = $txtMinViews.Text.Trim() -replace "[,，\s]", ""
    if ($mvText -match "^\d+$") { $minViews = [long]$mvText }
    $days = switch ($cmbTimeRange.SelectedItem) {
        "最近7天" { 7 } "最近30天" { 30 } "最近90天" { 90 } "最近180天" { 180 } "最近一年" { 365 } default { 0 }
    }
    $now = Get-Date
    $shown = @($script:rows | Where-Object { Test-RowFilter $_ $minViews $days $now })
    $lvResults.Items.Clear()
    $lvResults.SmallImageList.Images.Clear()
    $script:shownRows = $shown
    foreach ($row in $shown) {
        $item = New-Object System.Windows.Forms.ListViewItem($row.Title)
        $item.SubItems.Add($row.Author) | Out-Null
        $item.SubItems.Add($row.Duration) | Out-Null
        $item.SubItems.Add((Format-Views $row.Views)) | Out-Null
        $item.SubItems.Add($(if ($row.UploadDate) { $row.UploadDate } else { "-" })) | Out-Null
        $item.SubItems.Add($row.Platform) | Out-Null
        $item.SubItems.Add("待下载") | Out-Null
        $item.Checked = ($script:checkedUrls[$row.Url] -ne $false)
        $item.Tag = $row
        $lvResults.Items.Add($item) | Out-Null
    }
    if ($script:mode -eq "home") {
        $lblFilterCount.Text = "符合 $($shown.Count) / 共 $($script:rows.Count) 条"
    }
    $thumbKey = ($shown | ForEach-Object { $_.Url }) -join "|"
    if ($shown.Count -gt 0 -and $thumbKey -ne $script:lastThumbKey) {
        $script:lastThumbKey = $thumbKey
        Start-ThumbDownload $shown
    }
}
$txtMinViews.Add_TextChanged({ if ($script:rows.Count -gt 0) { Show-Rows } })
$cmbTimeRange.Add_SelectedIndexChanged({ if ($script:rows.Count -gt 0) { Show-Rows } })

$extractTimer = New-Object System.Windows.Forms.Timer
$extractTimer.Interval = 400
$extractTimer.Add_Tick({
    if (-not $script:extractJob) { $extractTimer.Stop(); return }
    if ($script:extractJob.State -eq "Running") { return }
    $extractTimer.Stop()
    $dir = $script:extractDir
    Receive-Job $script:extractJob -ErrorAction SilentlyContinue | Out-Null
    Remove-Job $script:extractJob -Force -ErrorAction SilentlyContinue
    $script:extractJob = $null
    $btnExtract.Enabled = $true
    $btnExtract.Text = "提 取"
    $allRows = @()
    $errors = @()
    Get-ChildItem $dir -Filter "meta*.json" -ErrorAction SilentlyContinue | Sort-Object Name | ForEach-Object {
        $idx = $_.BaseName -replace "meta", ""
        $errFile = Join-Path $dir ("err" + $idx + ".txt")
        $raw = Get-Content $_.FullName -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
        $parsed = $null
        if ($raw -and $raw.Trim()) {
            try { $parsed = $raw | ConvertFrom-Json } catch { $parsed = $null }
        }
        if ($parsed) {
            $src = $script:extractUrls[[int]$idx]
            $allRows += @(ConvertTo-Rows $parsed $src)
        } else {
            $errText = ""
            if (Test-Path $errFile) { $errText = Get-Content $errFile -Raw -Encoding UTF8 }
            $errors += (Get-FriendlyError $errText)
        }
    }
    $script:rows = $allRows
    $script:checkedUrls = @{}
    foreach ($row in $allRows) { $script:checkedUrls[$row.Url] = $true }
    Show-Rows
    foreach ($e in $errors) { Write-Log "提取失败：$e" }
    if ($allRows.Count -gt 0) {
        $lblStatus.Text = "提取到 $($allRows.Count) 条，勾选后点「下载选中」"
        Write-Log "==== 提取完成：$($allRows.Count) 条 ===="
    } else {
        $lblStatus.Text = "没提取到内容，看下面日志"
        if ($errors.Count -gt 0) {
            [System.Windows.Forms.MessageBox]::Show("提取失败：$($errors[0])", "提取") | Out-Null
        }
    }
    Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
})

function Start-ThumbDownload($Rows) {
    $thumbDir = Join-Path $env:TEMP "langchi-thumbs"
    if (Test-Path $thumbDir) { Remove-Item $thumbDir -Recurse -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Path $thumbDir | Out-Null
    $script:thumbDir = $thumbDir
    $urls = @($Rows | ForEach-Object { $_.Thumb })
    $script:thumbJob = Start-Job -ScriptBlock {
        param($Urls, $Dir)
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        for ($i = 0; $i -lt $Urls.Count; $i++) {
            if (-not $Urls[$i]) { continue }
            try {
                Invoke-WebRequest -Uri $Urls[$i] -OutFile (Join-Path $Dir ("$i.jpg")) -UseBasicParsing -TimeoutSec 15
            } catch { }
        }
        "done"
    } -ArgumentList (,$urls), $thumbDir
    $thumbTimer.Start()
}

$thumbTimer = New-Object System.Windows.Forms.Timer
$thumbTimer.Interval = 500
$thumbTimer.Add_Tick({
    if (-not $script:thumbJob) { $thumbTimer.Stop(); return }
    if ($script:thumbJob.State -eq "Running") { return }
    $thumbTimer.Stop()
    Receive-Job $script:thumbJob -ErrorAction SilentlyContinue | Out-Null
    Remove-Job $script:thumbJob -Force -ErrorAction SilentlyContinue
    $script:thumbJob = $null
    for ($i = 0; $i -lt $lvResults.Items.Count; $i++) {
        $file = Join-Path $script:thumbDir ("$i.jpg")
        if (Test-Path $file) {
            try {
                $img = [System.Drawing.Image]::FromFile($file)
                $lvResults.SmallImageList.Images.Add($img)
                $lvResults.Items[$i].ImageIndex = $lvResults.SmallImageList.Images.Count - 1
                $img.Dispose()
            } catch { }
        }
    }
})

$btnExtract.Add_Click({
    $links = Extract-Urls $txtLinks.Text
    if ($links.Count -eq 0) {
        [System.Windows.Forms.MessageBox]::Show("先把视频链接贴进上面的框里，一行一条。", "提示") | Out-Null
        return
    }
    if ($script:extractJob) { return }
    try { Ensure-Engine $lblStatus } catch {
        [System.Windows.Forms.MessageBox]::Show("引擎下载失败：$($_.Exception.Message)`n请确认 v2rayN 开着（TUN 模式）能连 GitHub。", "错误") | Out-Null
        return
    }
    Save-Settings | Out-Null
    $dir = Join-Path $env:TEMP "langchi-extract"
    if (Test-Path $dir) { Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Path $dir | Out-Null
    $script:extractDir = $dir
    $script:extractUrls = $links
    $common = (Get-CommonArgs) -join " "
    $limit = if ($script:mode -eq "home") { [int]$numLimit.Value } else { 50 }
    $btnExtract.Enabled = $false
    $btnExtract.Text = "提取中..."
    $lblStatus.Text = "正在解析 $($links.Count) 条链接..."
    Write-Log "==== 开始提取 $($links.Count) 条 ===="
    $script:extractJob = Start-Job -ScriptBlock {
        param($YtDlpPath, $Urls, $Dir, $Common, $Limit)
        for ($i = 0; $i -lt $Urls.Count; $i++) {
            $argStr = "-J --no-warnings --ignore-errors --playlist-end $Limit $Common " + '"' + $Urls[$i] + '"'
            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName = $YtDlpPath
            $psi.Arguments = $argStr
            $psi.UseShellExecute = $false
            $psi.RedirectStandardOutput = $true
            $psi.RedirectStandardError = $true
            $psi.CreateNoWindow = $true
            $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
            $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
            $p = [System.Diagnostics.Process]::Start($psi)
            $out = $p.StandardOutput.ReadToEnd()
            $err = $p.StandardError.ReadToEnd()
            $p.WaitForExit()
            [System.IO.File]::WriteAllText((Join-Path $Dir ("meta$i.json")), $out, [System.Text.Encoding]::UTF8)
            [System.IO.File]::WriteAllText((Join-Path $Dir ("err$i.txt")), $err, [System.Text.Encoding]::UTF8)
        }
        "done"
    } -ArgumentList $YtDlp, (,$links), $dir, $common, $limit
    $extractTimer.Start()
})

$btnSelAll.Add_Click({ foreach ($it in $lvResults.Items) { $it.Checked = $true } })
$btnSelNone.Add_Click({ foreach ($it in $lvResults.Items) { $it.Checked = -not $it.Checked } })

# ---------- Download ----------
$script:proc = $null
$script:stopped = $false
$script:queue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$script:currentItem = $null

function Set-ItemStatus($Item, $Text) {
    if ($Item -and $Item.SubItems.Count -gt 6) { $Item.SubItems[6].Text = $Text }
}

$dlTimer = New-Object System.Windows.Forms.Timer
$dlTimer.Interval = 200
$dlTimer.Add_Tick({
    $line = $null
    while ($script:queue.TryDequeue([ref]$line)) {
        if (-not $line) { continue }
        if ($line -match "\[download\]\s+Destination:\s+(.+)$") {
            $dest = $matches[1]
            foreach ($it in $lvResults.Items) {
                if ($it.Tag.Id -and $dest -match [regex]::Escape("[" + $it.Tag.Id + "]")) {
                    if ($script:currentItem -and $script:currentItem -ne $it) {
                        Set-ItemStatus $script:currentItem "完成"
                    }
                    $script:currentItem = $it
                    Set-ItemStatus $it "下载中..."
                    break
                }
            }
            Write-Log $line
        } elseif ($line -match "\[download\]\s+([\d\.]+)%\s+of\s+~?\s*(\S+)\s+at\s+(\S+)\s+ETA\s+(\S+)") {
            $pct = $matches[1]; $speed = $matches[3]; $eta = $matches[4]
            $lblStatus.Text = "下载中 $pct% · $speed · 剩余 $eta"
            if ($script:currentItem) { Set-ItemStatus $script:currentItem "$pct% · $speed" }
        } elseif ($line -match "has already been downloaded") {
            Write-Log $line
            if ($script:currentItem) { Set-ItemStatus $script:currentItem "已下过，跳过" }
        } elseif ($line -match "ERROR") {
            Write-Log $line
            if ($script:currentItem) { Set-ItemStatus $script:currentItem "失败" }
        } else {
            Write-Log $line
        }
    }
    if ($script:proc -and $script:proc.HasExited) {
        $dlTimer.Stop()
        $btnDirect.Enabled = $true
        $btnDownloadSel.Enabled = $true
        $btnStop.Enabled = $false
        if ($script:stopped) {
            $lblStatus.Text = "已停止"
            if ($script:currentItem) { Set-ItemStatus $script:currentItem "已停止" }
        } else {
            if ($script:currentItem) { Set-ItemStatus $script:currentItem "完成" }
            foreach ($it in $lvResults.Items) {
                if ($it.Checked -and $it.SubItems[6].Text -eq "下载中...") { Set-ItemStatus $it "完成" }
            }
            $lblStatus.Text = "完成。文件在 $($txtOut.Text)"
            Write-Log "==== 完成 ===="
        }
        $script:stopped = $false
        $script:proc = $null
        $script:currentItem = $null
    }
})

function Start-YtDlp($Arguments) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $YtDlp
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $script:proc = New-Object System.Diagnostics.Process
    $script:proc.StartInfo = $psi
    $action = { if ($EventArgs.Data) { $Event.MessageData.Enqueue($EventArgs.Data) } }
    Register-ObjectEvent -InputObject $script:proc -EventName OutputDataReceived -Action $action -MessageData $script:queue | Out-Null
    Register-ObjectEvent -InputObject $script:proc -EventName ErrorDataReceived -Action $action -MessageData $script:queue | Out-Null
    $script:proc.Start() | Out-Null
    $script:proc.BeginOutputReadLine()
    $script:proc.BeginErrorReadLine()
    $dlTimer.Start()
}

function Start-Download($Links) {
    if ($Links.Count -eq 0) {
        [System.Windows.Forms.MessageBox]::Show("没有要下载的链接。先贴链接点「提取」，或勾选提取结果。", "提示") | Out-Null
        return
    }
    try { Ensure-Engine $lblStatus } catch {
        [System.Windows.Forms.MessageBox]::Show("引擎下载失败：$($_.Exception.Message)`n请确认 v2rayN 开着（TUN 模式）能连 GitHub。", "错误") | Out-Null
        return
    }
    $height = Save-Settings
    $batchFile = Join-Path $Root "links_gui.txt"
    Set-Content -Path $batchFile -Value $Links -Encoding UTF8
    if (-not (Test-Path $txtOut.Text)) { New-Item -ItemType Directory -Path $txtOut.Text | Out-Null }
    $fmt = $cmbFormat.SelectedItem
    $outTemplate = Join-Path $txtOut.Text "%(uploader)s - %(title).80B [%(id)s].%(ext)s"
    $argList = @(
        "--ffmpeg-location", ('"' + $Bin + '"'),
        "-f", ('"' + "bv*[height<=$height][ext=mp4]+ba[ext=m4a]/b[height<=$height][ext=mp4]/bv*[height<=$height]+ba/b" + '"'),
        "--merge-output-format", $fmt,
        "-o", ('"' + $outTemplate + '"'),
        "--embed-thumbnail",
        "--concurrent-fragments", $numFrag.Value,
        "--retries", "10",
        "--fragment-retries", "10",
        "--ignore-errors",
        "--download-archive", ('"' + (Join-Path $Root 'archive.txt') + '"'),
        "--no-mtime",
        "--progress", "--newline"
    )
    $argList += Get-CommonArgs
    if ($script:mode -eq "home") { $argList += @("--playlist-end", [int]$numLimit.Value) }
    $argList += @("-a", ('"' + $batchFile + '"'))
    Write-Log "==== 开始下载 $($Links.Count) 条 ===="
    $btnDirect.Enabled = $false
    $btnDownloadSel.Enabled = $false
    $btnStop.Enabled = $true
    $lblStatus.Text = "下载中..."
    Start-YtDlp ($argList -join " ")
}

$btnDirect.Add_Click({ Start-Download (Extract-Urls $txtLinks.Text) })
$btnDownloadSel.Add_Click({
    $links = @()
    foreach ($it in $lvResults.Items) {
        if ($it.Checked) {
            $links += $it.Tag.Url
            Set-ItemStatus $it "排队中"
        }
    }
    Start-Download $links
})
$btnStop.Add_Click({
    if ($script:proc -and -not $script:proc.HasExited) {
        $script:stopped = $true
        & taskkill.exe /PID $script:proc.Id /T /F | Out-Null
        Write-Log "==== 已停止 ===="
    }
})
$btnBrowse.Add_Click({
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    if ($dlg.ShowDialog() -eq "OK") { $txtOut.Text = $dlg.SelectedPath }
})
$btnOpen.Add_Click({
    if (-not (Test-Path $txtOut.Text)) { New-Item -ItemType Directory -Path $txtOut.Text | Out-Null }
    Start-Process explorer.exe $txtOut.Text
})
$btnUpdate.Add_Click({
    try { Ensure-Engine $lblStatus } catch {
        [System.Windows.Forms.MessageBox]::Show("引擎下载失败：$($_.Exception.Message)", "错误") | Out-Null
        return
    }
    Write-Log "==== 更新内核 ===="
    $btnDirect.Enabled = $false
    $btnDownloadSel.Enabled = $false
    $btnStop.Enabled = $true
    Start-YtDlp "-U"
})

# ---------- Online update ----------
# Only script files are replaced; config.txt, links.txt, archive.txt
# and the downloaded engine in bin\ are never touched.
$script:updateJob = $null
$script:updateManual = $false

function Compare-VersionStr($A, $B) {
    try {
        $va = [version]$A; $vb = [version]$B
        if ($va -gt $vb) { return 1 }
        if ($va -lt $vb) { return -1 }
        return 0
    } catch {
        return [string]::Compare($A, $B)
    }
}

function Apply-Update($AssetName, $AssetUrl, $AssetSize, $ShaUrl, $NewVersion) {
    if ($script:proc -and -not $script:proc.HasExited) {
        [System.Windows.Forms.MessageBox]::Show("正在下载视频，等下载完成或先停止，再更新软件。", "提示") | Out-Null
        return
    }
    $tmpZip = Join-Path $env:TEMP "tk-yt-downloader-update.zip"
    $tmpDir = Join-Path $env:TEMP "tk-yt-downloader-update"
    try {
        $lblStatus.Text = "正在下载新版本 v$NewVersion ..."
        [System.Windows.Forms.Application]::DoEvents()
        Download-File $AssetUrl $tmpZip
        if ($AssetSize -gt 0 -and (Get-Item $tmpZip).Length -ne $AssetSize) {
            throw "下载文件大小对不上，可能没下完整"
        }
        if ($ShaUrl) {
            $shaText = (Invoke-WebRequest -Uri $ShaUrl -UseBasicParsing -Headers @{ "User-Agent" = "tk-yt-downloader" }).Content
            $expected = ([regex]::Match($shaText, "[0-9a-fA-F]{64}")).Value.ToLower()
            $actual = (Get-FileHash -Path $tmpZip -Algorithm SHA256).Hash.ToLower()
            if ($expected -and $actual -ne $expected) { throw "文件校验（SHA256）没通过，已取消更新" }
        }
        if (Test-Path $tmpDir) { Remove-Item $tmpDir -Recurse -Force }
        Expand-Archive -Path $tmpZip -DestinationPath $tmpDir -Force
        $guiFound = Get-ChildItem -Path $tmpDir -Recurse -Filter "gui.ps1" | Select-Object -First 1
        if (-not $guiFound) { throw "更新包里没找到 gui.ps1" }
        $pkgRoot = $guiFound.Directory.FullName
        $pkgVersionFile = Join-Path $pkgRoot "version.txt"
        if (Test-Path $pkgVersionFile) {
            $pkgVersion = (Get-Content $pkgVersionFile -Raw).Trim().TrimStart("v", "V")
            if ($pkgVersion -ne $NewVersion) { throw "更新包版本对不上（包内 $pkgVersion，发布 $NewVersion）" }
        }
        foreach ($name in @("gui.ps1", "engine.ps1", "START-GUI.bat", "START.bat", "UPDATE.bat", "README.txt", "version.txt")) {
            $src = Join-Path $pkgRoot $name
            if (Test-Path $src) { Copy-Item $src (Join-Path $Root $name) -Force }
        }
        $lblStatus.Text = "已更新到 v$NewVersion"
        $answer = [System.Windows.Forms.MessageBox]::Show("已更新到 v$NewVersion。你的设置、链接、下载记录和引擎都保留着。`n现在重新打开软件吗？", "更新完成", "YesNo")
        if ($answer -eq "Yes") {
            Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Root\gui.ps1`""
            $form.Close()
        }
    } catch {
        $lblStatus.Text = "就绪"
        [System.Windows.Forms.MessageBox]::Show("更新失败：$($_.Exception.Message)`n软件还能照常用，网络好了再点「检查更新」试试。", "更新") | Out-Null
    } finally {
        Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
        Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Start-UpdateCheck($Manual) {
    if ($script:updateJob) { return }
    $script:updateManual = $Manual
    if ($Manual) {
        $btnCheckUpdate.Enabled = $false
        $lblStatus.Text = "正在检查更新..."
    }
    $script:updateJob = Start-Job -ScriptBlock {
        param($Repo)
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "tk-yt-downloader" } -TimeoutSec 10
            "OK $($rel.tag_name)"
            foreach ($a in $rel.assets) { "ASSET $($a.name)|$($a.browser_download_url)|$($a.size)" }
        } catch {
            "ERR $($_.Exception.Message)"
        }
    } -ArgumentList $UpdateRepo
    $updateTimer.Start()
}

$updateTimer = New-Object System.Windows.Forms.Timer
$updateTimer.Interval = 500
$updateTimer.Add_Tick({
    if (-not $script:updateJob) { $updateTimer.Stop(); return }
    if ($script:updateJob.State -eq "Running") { return }
    $updateTimer.Stop()
    $lines = @(Receive-Job $script:updateJob -ErrorAction SilentlyContinue)
    Remove-Job $script:updateJob -Force -ErrorAction SilentlyContinue
    $script:updateJob = $null
    $btnCheckUpdate.Enabled = $true
    $manual = $script:updateManual
    $script:updateManual = $false
    if ($manual) { $lblStatus.Text = "就绪" }
    if ($lines.Count -eq 0 -or $lines[0] -notmatch "^OK\s+v?(.+)$") {
        if ($manual) {
            [System.Windows.Forms.MessageBox]::Show("检查更新失败，可能是网络连不上 GitHub（开 TUN 再试）。软件照常用没问题。", "检查更新") | Out-Null
        }
        return
    }
    $newVersion = $matches[1].Trim()
    if ((Compare-VersionStr $newVersion $LocalVersion) -le 0) {
        if ($manual) {
            [System.Windows.Forms.MessageBox]::Show("已经是最新版本 v$LocalVersion。", "检查更新") | Out-Null
        }
        return
    }
    $zipName = $null; $zipUrl = $null; $zipSize = 0; $shaUrl = $null
    foreach ($line in $lines) {
        if ($line -match "^ASSET\s+(.+)\|(.+)\|(\d+)$") {
            $aName = $matches[1]; $aUrl = $matches[2]; $aSize = [long]$matches[3]
            if ($aName -match "^tk-yt-downloader-v.*\.zip$") {
                $zipName = $aName; $zipUrl = $aUrl; $zipSize = $aSize
            } elseif ($aName -match "\.zip\.sha256$") {
                $shaUrl = $aUrl
            }
        }
    }
    if (-not $zipUrl) {
        if ($manual) {
            [System.Windows.Forms.MessageBox]::Show("发现新版本 v$newVersion，但发布包没找到，先手动去 GitHub 下载。", "检查更新") | Out-Null
        }
        return
    }
    $answer = [System.Windows.Forms.MessageBox]::Show("发现新版本 v$newVersion（当前 v$LocalVersion），现在更新吗？`n你的设置、链接、已下载记录和引擎都会保留。", "软件更新", "YesNo")
    if ($answer -eq "Yes") { Apply-Update $zipName $zipUrl $zipSize $shaUrl $newVersion }
})

$btnCheckUpdate.Add_Click({ Start-UpdateCheck $true })
$chkAutoUpdate.Add_CheckedChanged({
    $c = Load-Config
    if (-not $c["output_dir"]) { $c["output_dir"] = $txtOut.Text }
    if (-not $c["max_height"]) { $c["max_height"] = "1080" }
    if ($null -eq $c["proxy"]) { $c["proxy"] = "" }
    if ($null -eq $c["cookies_browser"]) { $c["cookies_browser"] = "" }
    $c["auto_update"] = if ($chkAutoUpdate.Checked) { "1" } else { "0" }
    Save-Config $c
})

$form.Add_Shown({
    if (-not (Test-Path $YtDlp)) {
        $lblStatus.Text = "首次运行将自动下载引擎（约 150MB），点「提取」或「直接下载」时进行"
    }
    if ($chkAutoUpdate.Checked) { Start-UpdateCheck $false }
})

try {
    [System.Windows.Forms.Application]::Run($form)
} catch {
    [System.Windows.Forms.MessageBox]::Show("启动出错：$($_.Exception.Message)", "错误") | Out-Null
}
