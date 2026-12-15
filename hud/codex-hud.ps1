<#
.SYNOPSIS
  Codex Auto Router 顶部贴合常驻 HUD 状态栏（v0.4.3）
  - 启用 Per-Monitor V2 DPI 感知 + DWM 真实可见边框 + 物理像素定位
  - 原生级 Z-Order 贴合：无论单屏前台还是双屏可见，稳稳粘在 Codex 顶部标题栏正上方；Codex 最小化或被遮挡时自然隐藏/退后
  - 实时读取 ~/.codex/auto-router/live-state.json，鼠标悬停展开 Token/缓存/路由理由
#>
param(
    [switch]$AlwaysOnTop
)

$ErrorActionPreference = 'SilentlyContinue'

# 1. 单实例互斥锁
$createdNew = $false
$script:Mutex = New-Object System.Threading.Mutex($true, 'Global\CodexAutoRouterHudOverlayV100', [ref]$createdNew)
if (-not $createdNew) {
    exit 0
}

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, UIAutomationClient, UIAutomationTypes

# 2. Win32 API（含 EnumWindows 精确枚举真正 Codex 主窗口，排除透明覆盖小窗）
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class HudNative4 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll")]
    public static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("dwmapi.dll")]
    public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    public static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);
    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    public const uint GW_HWNDPREV = 3;
    public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TOOLWINDOW = 0x00000080;
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const int WS_EX_TRANSPARENT = 0x00000020;

    public static IntPtr FindBestCodexWindow(HashSet<uint> codexPids, IntPtr selfHwnd) {
        if (codexPids == null || codexPids.Count == 0) return IntPtr.Zero;

        // 1. 优先命中当前前台窗口（防止误选 ChatGPT/Codex 内部的隐藏伴随小窗）
        IntPtr fg = GetForegroundWindow();
        if (fg != IntPtr.Zero && fg != selfHwnd && IsWindowVisible(fg) && !IsIconic(fg)) {
            uint fgPid;
            GetWindowThreadProcessId(fg, out fgPid);
            if (codexPids.Contains(fgPid)) {
                int ex = GetWindowLong(fg, GWL_EXSTYLE);
                if ((ex & WS_EX_TRANSPARENT) == 0 && (ex & WS_EX_TOOLWINDOW) == 0) {
                    RECT r;
                    if (DwmGetWindowAttribute(fg, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT))) != 0)
                        GetWindowRect(fg, out r);
                    if ((r.Right - r.Left) >= 600 && (r.Bottom - r.Top) >= 350) {
                        return fg;
                    }
                }
            }
        }

        // 2. 非前台时枚举所有可见、非最小化、非透明覆盖的主窗口，取面积最大者（且宽 >= 850）
        IntPtr best = IntPtr.Zero;
        long bestArea = 0;
        EnumWindows((h, l) => {
            if (h == selfHwnd || !IsWindowVisible(h) || IsIconic(h)) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (!codexPids.Contains(pid)) return true;

            int ex = GetWindowLong(h, GWL_EXSTYLE);
            if ((ex & WS_EX_TRANSPARENT) != 0 || (ex & WS_EX_TOOLWINDOW) != 0) return true;

            var sb = new StringBuilder(64);
            GetClassName(h, sb, 64);
            if (sb.ToString() != "Chrome_WidgetWin_1") return true;

            RECT r;
            if (DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT))) != 0)
                GetWindowRect(h, out r);
            long w = r.Right - r.Left;
            long ht = r.Bottom - r.Top;
            if (w < 850 || ht < 450) return true;
            long area = w * ht;
            if (area > bestArea) {
                bestArea = area;
                best = h;
            }
            return true;
        }, IntPtr.Zero);

        return best;
    }
}
"@

[void][HudNative4]::SetProcessDpiAwarenessContext([HudNative4]::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)

$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$dataDir = Join-Path $codexHome 'auto-router'
$routerConfigPath = Join-Path $dataDir 'config.json'
$modelsCachePath = Join-Path $codexHome 'models_cache.json'
$liveStatePath = Join-Path $dataDir 'live-state.json'
$activeThreadStatePath = Join-Path $dataDir 'active-thread-state.json'
$historyPath = Join-Path $dataDir 'history.jsonl'
$posPath = Join-Path $dataDir 'hud-pos.json'
$diagPath = Join-Path $dataDir 'hud-diag.json'
$threadSyncScript = Join-Path $PSScriptRoot 'thread-sync.py'

# 相对 Codex 右上角逻辑像素偏移（留足右上角三按钮空间，避免右侧裁边）
$script:OffsetRightDip = 185.0
$script:OffsetTopDip = 4.0
$script:PinAlways = [bool]$AlwaysOnTop

if (Test-Path $posPath) {
    try {
        $p = Get-Content $posPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -ne $p.offsetRightDip) { $script:OffsetRightDip = [double]$p.offsetRightDip }
        if ($null -ne $p.offsetTopDip) { $script:OffsetTopDip = [double]$p.offsetTopDip }
        if ($null -ne $p.pinAlways -and -not $AlwaysOnTop) { $script:PinAlways = [bool]$p.pinAlways }
    } catch {}
}

function Save-HudPos {
    try {
        if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
        $obj = @{
            offsetRightDip = [Math]::Round($script:OffsetRightDip, 1)
            offsetTopDip = [Math]::Round($script:OffsetTopDip, 1)
            pinAlways = $script:PinAlways
        }
        [System.IO.File]::WriteAllText($posPath, ($obj | ConvertTo-Json), [System.Text.Encoding]::UTF8)
    } catch {}
}

[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="CodexAutoRouterHUD"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="False"
        ShowInTaskbar="False"
        ShowActivated="False"
        SizeToContent="WidthAndHeight"
        ResizeMode="NoResize">
    <StackPanel x:Name="RootStack" Orientation="Vertical" Margin="1">
        <!-- 主顶栏紧凑 HUD 胶囊（高度 ~24px，贴合 Codex 顶部黑色标题栏） -->
        <Border x:Name="MainBar"
                Background="#F214161B"
                BorderBrush="#2CFFFFFF"
                BorderThickness="1"
                CornerRadius="11"
                Padding="9,2,9,2"
                Cursor="Arrow">
            <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                <Ellipse x:Name="RunDot" Width="7" Height="7" Fill="#6B7280" Margin="0,0,5,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="RunText" Text="0 运行中" Foreground="#9CA3AF" FontSize="11.5" FontFamily="Segoe UI, Microsoft YaHei UI" VerticalAlignment="Center"/>

                <Border Background="#2238BDF8" BorderBrush="#4838BDF8" BorderThickness="1" CornerRadius="9" Padding="6,0,6,0" Margin="7,0,0,0" VerticalAlignment="Center">
                    <StackPanel Orientation="Horizontal">
                        <TextBlock x:Name="ModelText" Text="auto-router" Foreground="#E0F2FE" FontSize="11" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        <TextBlock x:Name="EffortText" Text="" Foreground="#38BDF8" FontSize="11" Margin="4,0,0,0" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </StackPanel>
                </Border>

                <TextBlock Text="|" Foreground="#33FFFFFF" FontSize="11" Margin="7,0,7,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="TpsText" Text="0.0 t/s" Foreground="#38BDF8" FontSize="11.5" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI" VerticalAlignment="Center"/>

                <TextBlock Text="|" Foreground="#33FFFFFF" FontSize="11" Margin="7,0,7,0" VerticalAlignment="Center"/>
                <TextBlock x:Name="DurText" Text="0.0s" Foreground="#D1D5DB" FontSize="11.5" FontFamily="Segoe UI, Microsoft YaHei UI" VerticalAlignment="Center"/>

                <TextBlock Text="|" Foreground="#33FFFFFF" FontSize="11" Margin="7,0,7,0" VerticalAlignment="Center"/>

                <Grid Width="14" Height="14" Margin="0,0,4,0" VerticalAlignment="Center">
                    <Ellipse Stroke="#2EFFFFFF" StrokeThickness="2.1" Width="12" Height="12"/>
                    <Path x:Name="CtxArc" Stroke="#3B82F6" StrokeThickness="2.1" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
                </Grid>
                <TextBlock x:Name="CtxText" Text="0%" Foreground="#F3F4F6" FontSize="11.5" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI" VerticalAlignment="Center"/>
            </StackPanel>
        </Border>

        <!-- 悬停展开的详情面板（复刻上下文窗口多段进度条 + 分项明细 + 路由历史） -->
        <Border x:Name="DetailCard"
                Visibility="Collapsed"
                HorizontalAlignment="Right"
                Margin="0,6,0,0"
                Background="#FA121318"
                BorderBrush="#24FFFFFF"
                BorderThickness="1"
                CornerRadius="12"
                Padding="14,12,14,12"
                Width="350">
            <StackPanel Orientation="Vertical">
                <!-- 标题行：上下文窗口 + 用量/上限 -->
                <Grid Margin="0,0,0,8">
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>
                    <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                        <TextBlock Text="❖" Foreground="#94A3B8" FontSize="12" Margin="0,0,6,0" VerticalAlignment="Center"/>
                        <TextBlock Text="上下文窗口" Foreground="#F3F4F6" FontSize="13" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </StackPanel>
                    <TextBlock x:Name="CtxSummaryText" Grid.Column="1" Text="0 / 272.0k (0.0%)" Foreground="#9CA3AF" FontSize="12" FontFamily="Segoe UI, Microsoft YaHei UI" VerticalAlignment="Center"/>
                </Grid>

                <!-- 多段彩色堆叠进度条（按参考图 5 色上下文构成 + 剩余可用） -->
                <Border Background="#23262F" CornerRadius="3" Height="6" Margin="0,0,0,10" ClipToBounds="True">
                    <Grid x:Name="SegBarGrid">
                        <Grid.ColumnDefinitions>
                            <ColumnDefinition x:Name="SegAssistCol" Width="0*"/>
                            <ColumnDefinition x:Name="SegToolsCol" Width="0*"/>
                            <ColumnDefinition x:Name="SegUserCol" Width="0*"/>
                            <ColumnDefinition x:Name="SegSysCol" Width="0*"/>
                            <ColumnDefinition x:Name="SegReasonCol" Width="0*"/>
                            <ColumnDefinition x:Name="SegRemCol" Width="100*"/>
                        </Grid.ColumnDefinitions>
                        <Border Grid.Column="0" Background="#7C9BFF" Margin="0,0,1,0"/>
                        <Border Grid.Column="1" Background="#34D399" Margin="0,0,1,0"/>
                        <Border Grid.Column="2" Background="#A78BFA" Margin="0,0,1,0"/>
                        <Border Grid.Column="3" Background="#FB923C" Margin="0,0,1,0"/>
                        <Border Grid.Column="4" Background="#94A3B8" Margin="0,0,1,0"/>
                        <Border Grid.Column="5" Background="Transparent"/>
                    </Grid>
                </Border>

                <!-- 分项彩色色块明细表（对齐 Antigravity 上下文窗口参考样式） -->
                <StackPanel Orientation="Vertical" Margin="0,0,0,8">
                    <Grid Margin="0,2.5,0,2.5">
                        <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                            <Border Width="7" Height="7" CornerRadius="2" Background="#7C9BFF" Margin="0,0,8,0"/>
                            <TextBlock Text="模型回复" Foreground="#9CA3AF" FontSize="12" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        </StackPanel>
                        <TextBlock x:Name="ValAssist" Text="0" HorizontalAlignment="Right" Foreground="#E5E7EB" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </Grid>
                    <Grid Margin="0,2.5,0,2.5">
                        <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                            <Border Width="7" Height="7" CornerRadius="2" Background="#34D399" Margin="0,0,8,0"/>
                            <TextBlock Text="工具调用与结果" Foreground="#9CA3AF" FontSize="12" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        </StackPanel>
                        <TextBlock x:Name="ValTools" Text="0" HorizontalAlignment="Right" Foreground="#E5E7EB" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </Grid>
                    <Grid Margin="0,2.5,0,2.5">
                        <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                            <Border Width="7" Height="7" CornerRadius="2" Background="#A78BFA" Margin="0,0,8,0"/>
                            <TextBlock Text="用户消息" Foreground="#9CA3AF" FontSize="12" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        </StackPanel>
                        <TextBlock x:Name="ValUser" Text="0" HorizontalAlignment="Right" Foreground="#E5E7EB" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </Grid>
                    <Grid Margin="0,2.5,0,2.5">
                        <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                            <Border Width="7" Height="7" CornerRadius="2" Background="#FB923C" Margin="0,0,8,0"/>
                            <TextBlock Text="系统提示与规则" Foreground="#9CA3AF" FontSize="12" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        </StackPanel>
                        <TextBlock x:Name="ValSystem" Text="0" HorizontalAlignment="Right" Foreground="#E5E7EB" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </Grid>
                    <Grid Margin="0,2.5,0,2.5">
                        <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                            <Border Width="7" Height="7" CornerRadius="2" Background="#94A3B8" Margin="0,0,8,0"/>
                            <TextBlock Text="思考推理" Foreground="#9CA3AF" FontSize="12" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        </StackPanel>
                        <TextBlock x:Name="ValReasoning" Text="0" HorizontalAlignment="Right" Foreground="#E5E7EB" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </Grid>
                    <Grid Margin="0,2.5,0,2.5">
                        <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                            <Border Width="7" Height="7" CornerRadius="2" Background="#38BDF8" Margin="0,0,8,0"/>
                            <TextBlock Text="缓存命中 / 速率" Foreground="#9CA3AF" FontSize="12" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        </StackPanel>
                        <TextBlock x:Name="ValCacheSpeed" Text="0% · 0.0 t/s" HorizontalAlignment="Right" Foreground="#38BDF8" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </Grid>
                    <Grid Margin="0,2.5,0,2.5">
                        <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                            <Border Width="7" Height="7" CornerRadius="2" Background="#4B5563" Margin="0,0,8,0"/>
                            <TextBlock Text="剩余可用" Foreground="#9CA3AF" FontSize="12" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        </StackPanel>
                        <TextBlock x:Name="ValRemaining" Text="272.0k" HorizontalAlignment="Right" Foreground="#E5E7EB" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </Grid>
                </StackPanel>

                <!-- 分割线 + 自动路由模式开关（ON=Codex 自己选模型；OFF=用户手动选模型与推理强度） -->
                <Border Height="1" Background="#16FFFFFF" Margin="0,0,0,8"/>
                <Grid Margin="0,0,0,6">
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>
                    <StackPanel Orientation="Vertical" VerticalAlignment="Center">
                        <TextBlock Text="自动路由" Foreground="#E5E7EB" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        <TextBlock x:Name="AutoRouteSubText" Text="已开启 · 由 Codex 自主按任务选模型" Foreground="#9CA3AF" FontSize="10.5" Margin="0,1,0,0" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </StackPanel>
                    <Border x:Name="AutoRouteToggleBtn" Grid.Column="1" Width="46" Height="22" CornerRadius="11" Background="#22C55E" Cursor="Hand" VerticalAlignment="Center" Padding="2">
                        <Grid>
                            <TextBlock x:Name="AutoRouteToggleLabel" Text="ON" Foreground="#FFFFFF" FontSize="9.5" FontWeight="Bold" HorizontalAlignment="Left" Margin="5,0,0,0" VerticalAlignment="Center" FontFamily="Segoe UI"/>
                            <Ellipse x:Name="AutoRouteToggleKnob" Width="16" Height="16" Fill="#FFFFFF" HorizontalAlignment="Right" VerticalAlignment="Center"/>
                        </Grid>
                    </Border>
                </Grid>

                <!-- 手动模式选择器（仅在关闭自动路由时展开，面板内嵌暗色胶囊按钮，无外部弹窗遮挡） -->
                <Border x:Name="ManualPickerPanel" Visibility="Collapsed" Background="#16FFFFFF" CornerRadius="8" Padding="8,7,8,7" Margin="0,0,0,8">
                    <StackPanel Orientation="Vertical">
                        <TextBlock Text="选择模型" Foreground="#9CA3AF" FontSize="10.5" Margin="0,0,0,5" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        <WrapPanel x:Name="ManualModelsWrap" Orientation="Horizontal" Margin="0,0,0,6"/>
                        <TextBlock Text="推理强度" Foreground="#9CA3AF" FontSize="10.5" Margin="0,0,0,5" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        <WrapPanel x:Name="ManualEffortsWrap" Orientation="Horizontal"/>
                    </StackPanel>
                </Border>

                <!-- 分模型专属规则可视拨动开关（左键点击即刻切换） -->
                <Grid Margin="0,0,0,8">
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>
                    <StackPanel Orientation="Vertical" VerticalAlignment="Center">
                        <TextBlock Text="分模型专属规则" Foreground="#E5E7EB" FontSize="12" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                        <TextBlock x:Name="RulesSubText" Text="已开启 · 按目标模型自动套用专属规则" Foreground="#6B7280" FontSize="10.5" Margin="0,1,0,0" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    </StackPanel>
                    <Border x:Name="RulesToggleBtn" Grid.Column="1" Width="46" Height="22" CornerRadius="11" Background="#22C55E" Cursor="Hand" VerticalAlignment="Center" Padding="2">
                        <Grid>
                            <TextBlock x:Name="RulesToggleLabel" Text="ON" Foreground="#FFFFFF" FontSize="9.5" FontWeight="Bold" HorizontalAlignment="Left" Margin="5,0,0,0" VerticalAlignment="Center" FontFamily="Segoe UI"/>
                            <Ellipse x:Name="RulesToggleKnob" Width="16" Height="16" Fill="#FFFFFF" HorizontalAlignment="Right" VerticalAlignment="Center"/>
                        </Grid>
                    </Border>
                </Grid>

                <!-- 路由决策信息 -->
                <Border Height="1" Background="#16FFFFFF" Margin="0,0,0,8"/>
                <Grid Margin="0,0,0,4">
                    <TextBlock Text="当前路由模型" Foreground="#9CA3AF" FontSize="11.5" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                    <TextBlock x:Name="ValRouteMeta" Text="-" HorizontalAlignment="Right" Foreground="#E0F2FE" FontSize="11.5" FontWeight="SemiBold" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                </Grid>
                <TextBlock x:Name="ReasonDetailText" Text="" Foreground="#A5B4FC" FontSize="11.5" Margin="0,2,0,6" TextWrapping="Wrap" FontFamily="Segoe UI, Microsoft YaHei UI"/>

                <!-- 最近 3 次路由历史 -->
                <Border x:Name="HistoryDivider" Height="1" Background="#16FFFFFF" Margin="0,2,0,6" Visibility="Collapsed"/>
                <TextBlock x:Name="HistoryTitle" Text="近期路由切换" Foreground="#6B7280" FontSize="11" Margin="0,0,0,4" Visibility="Collapsed" FontFamily="Segoe UI, Microsoft YaHei UI"/>
                <StackPanel x:Name="RecentHistoryPanel" Orientation="Vertical"/>
            </StackPanel>
        </Border>
    </StackPanel>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)

$mainBar = $window.FindName('MainBar')
$detailCard = $window.FindName('DetailCard')
$runDot = $window.FindName('RunDot')
$runText = $window.FindName('RunText')
$modelText = $window.FindName('ModelText')
$effortText = $window.FindName('EffortText')
$tpsText = $window.FindName('TpsText')
$durText = $window.FindName('DurText')
$ctxArc = $window.FindName('CtxArc')
$ctxText = $window.FindName('CtxText')
$ctxSummaryText = $window.FindName('CtxSummaryText')
$segAssistCol = $window.FindName('SegAssistCol')
$segToolsCol = $window.FindName('SegToolsCol')
$segUserCol = $window.FindName('SegUserCol')
$segSysCol = $window.FindName('SegSysCol')
$segReasonCol = $window.FindName('SegReasonCol')
$segRemCol = $window.FindName('SegRemCol')
$valAssist = $window.FindName('ValAssist')
$valTools = $window.FindName('ValTools')
$valUser = $window.FindName('ValUser')
$valSystem = $window.FindName('ValSystem')
$valReasoning = $window.FindName('ValReasoning')
$valCacheSpeed = $window.FindName('ValCacheSpeed')
$valRemaining = $window.FindName('ValRemaining')
$autoRouteSubText = $window.FindName('AutoRouteSubText')
$autoRouteToggleBtn = $window.FindName('AutoRouteToggleBtn')
$autoRouteToggleLabel = $window.FindName('AutoRouteToggleLabel')
$autoRouteToggleKnob = $window.FindName('AutoRouteToggleKnob')
$manualPickerPanel = $window.FindName('ManualPickerPanel')
$manualModelsWrap = $window.FindName('ManualModelsWrap')
$manualEffortsWrap = $window.FindName('ManualEffortsWrap')
$rulesSubText = $window.FindName('RulesSubText')
$rulesToggleBtn = $window.FindName('RulesToggleBtn')
$rulesToggleLabel = $window.FindName('RulesToggleLabel')
$rulesToggleKnob = $window.FindName('RulesToggleKnob')
$valRouteMeta = $window.FindName('ValRouteMeta')
$reasonDetailText = $window.FindName('ReasonDetailText')
$historyDivider = $window.FindName('HistoryDivider')
$historyTitle = $window.FindName('HistoryTitle')
$recentHistoryPanel = $window.FindName('RecentHistoryPanel')

function Read-RouterConfigObj {
    if (Test-Path $routerConfigPath) {
        try {
            return (Get-Content $routerConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json)
        } catch {}
    }
    return $null
}

function Save-RouterConfigPatch([hashtable]$patch) {
    try {
        if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
        $cfg = @{}
        $existing = Read-RouterConfigObj
        if ($null -ne $existing) {
            foreach ($prop in $existing.PSObject.Properties) { $cfg[$prop.Name] = $prop.Value }
        }
        foreach ($k in $patch.Keys) { $cfg[$k] = $patch[$k] }
        [System.IO.File]::WriteAllText($routerConfigPath, ($cfg | ConvertTo-Json -Depth 8), [System.Text.Encoding]::UTF8)
    } catch {}
}

function Get-RouterModeState {
    $cfg = Read-RouterConfigObj
    $mode = if ($cfg -and $cfg.routing_mode -eq 'manual') { 'manual' } else { 'auto' }
    $mModel = if ($cfg -and $cfg.manual_model) { [string]$cfg.manual_model } else { 'gpt-6.2-sol' }
    $mEffort = if ($cfg -and $cfg.manual_reasoning_effort) { [string]$cfg.manual_reasoning_effort } else { 'medium' }
    return @{
        routing_mode = $mode
        manual_model = $mModel
        manual_reasoning_effort = $mEffort
    }
}

function Get-ActiveModelsForPicker {
    $list = @()
    if (Test-Path $modelsCachePath) {
        try {
            $cache = Get-Content $modelsCachePath -Raw -Encoding UTF8 | ConvertFrom-Json
            $models = @($cache.models | Sort-Object { if ($null -ne $_.priority) { [int]$_.priority } else { 999 } })
            foreach ($m in $models) {
                if (-not $m.slug) { continue }
                $desc = [string]$m.description
                $isLegacy = $desc -match '\b(legacy|previous generation)\b'
                $isReview = $m.slug -match 'review'
                if (($m.visibility -eq 'list' -and -not $isLegacy) -or $isReview) {
                    $effs = @()
                    if ($m.supported_reasoning_levels) {
                        foreach ($rl in $m.supported_reasoning_levels) {
                            if ($rl.effort) { $effs += [string]$rl.effort }
                        }
                    }
                    if ($effs.Count -eq 0) { $effs = @('low', 'medium', 'high') }
                    $list += @{ slug = [string]$m.slug; efforts = $effs }
                }
            }
        } catch {}
    }
    if ($list.Count -eq 0) {
        $list = @(
            @{ slug = 'gpt-6.3-astra'; efforts = @('low', 'medium', 'high', 'xhigh') },
            @{ slug = 'gpt-6.2-sol'; efforts = @('low', 'medium', 'high', 'xhigh') },
            @{ slug = 'gpt-6.1-terra'; efforts = @('low', 'medium', 'high', 'xhigh') },
            @{ slug = 'gpt-6-luna'; efforts = @('low', 'medium', 'high', 'xhigh') },
            @{ slug = 'codex-auto-review'; efforts = @('low', 'medium', 'high', 'xhigh') }
        )
    }
    return $list
}

function Rebuild-ManualPickerControls($modeState) {
    $bc = New-Object System.Windows.Media.BrushConverter
    $manualModelsWrap.Children.Clear()
    $manualEffortsWrap.Children.Clear()

    $models = Get-ActiveModelsForPicker
    $selectedModel = $modeState.manual_model
    $selectedEffort = $modeState.manual_reasoning_effort
    $matchedEfforts = @('low', 'medium', 'high', 'xhigh')

    foreach ($m in $models) {
        $slug = $m.slug
        $isSelected = ($slug -eq $selectedModel)
        if ($isSelected -and $m.efforts.Count -gt 0) {
            $matchedEfforts = @($m.efforts | Where-Object { $_ -in @('low', 'medium', 'high', 'xhigh', 'max') })
            if ($matchedEfforts.Count -eq 0) { $matchedEfforts = $m.efforts }
        }
        $pill = New-Object System.Windows.Controls.Border
        $pill.CornerRadius = New-Object System.Windows.CornerRadius(6)
        $pill.Padding = New-Object System.Windows.Thickness(7, 3, 7, 3)
        $pill.Margin = New-Object System.Windows.Thickness(0, 0, 5, 5)
        $pill.Cursor = [System.Windows.Input.Cursors]::Hand
        $pill.BorderThickness = New-Object System.Windows.Thickness(1)
        if ($isSelected) {
            $pill.Background = $bc.ConvertFromString('#2563EB')
            $pill.BorderBrush = $bc.ConvertFromString('#60A5FA')
        } else {
            $pill.Background = $bc.ConvertFromString('#1E222B')
            $pill.BorderBrush = $bc.ConvertFromString('#26FFFFFF')
        }
        $tb = New-Object System.Windows.Controls.TextBlock
        $tb.Text = $slug
        $tb.FontSize = 11
        $tb.FontWeight = if ($isSelected) { [System.Windows.FontWeights]::SemiBold } else { [System.Windows.FontWeights]::Normal }
        $tb.Foreground = $bc.ConvertFromString($(if ($isSelected) { '#FFFFFF' } else { '#CBD5E1' }))
        $pill.Child = $tb
        $pill.Tag = $slug
        $pill.Add_MouseLeftButtonUp({
            param($sender, $ev)
            $ev.Handled = $true
            $chosen = [string]$sender.Tag
            Save-RouterConfigPatch @{ routing_mode = 'manual'; manual_model = $chosen }
            Update-AutoRouteUi (Get-RouterModeState)
        })
        [void]$manualModelsWrap.Children.Add($pill)
    }

    foreach ($ef in $matchedEfforts) {
        $isSelEff = ($ef -eq $selectedEffort)
        $ep = New-Object System.Windows.Controls.Border
        $ep.CornerRadius = New-Object System.Windows.CornerRadius(6)
        $ep.Padding = New-Object System.Windows.Thickness(8, 2.5, 8, 2.5)
        $ep.Margin = New-Object System.Windows.Thickness(0, 0, 5, 2)
        $ep.Cursor = [System.Windows.Input.Cursors]::Hand
        $ep.BorderThickness = New-Object System.Windows.Thickness(1)
        if ($isSelEff) {
            $ep.Background = $bc.ConvertFromString('#0284C7')
            $ep.BorderBrush = $bc.ConvertFromString('#38BDF8')
        } else {
            $ep.Background = $bc.ConvertFromString('#1E222B')
            $ep.BorderBrush = $bc.ConvertFromString('#26FFFFFF')
        }
        $etb = New-Object System.Windows.Controls.TextBlock
        $etb.Text = $ef
        $etb.FontSize = 10.5
        $etb.FontWeight = if ($isSelEff) { [System.Windows.FontWeights]::SemiBold } else { [System.Windows.FontWeights]::Normal }
        $etb.Foreground = $bc.ConvertFromString($(if ($isSelEff) { '#FFFFFF' } else { '#CBD5E1' }))
        $ep.Child = $etb
        $ep.Tag = $ef
        $ep.Add_MouseLeftButtonUp({
            param($sender, $ev)
            $ev.Handled = $true
            $chosenEff = [string]$sender.Tag
            Save-RouterConfigPatch @{ routing_mode = 'manual'; manual_reasoning_effort = $chosenEff }
            Update-AutoRouteUi (Get-RouterModeState)
        })
        [void]$manualEffortsWrap.Children.Add($ep)
    }
}

function Update-AutoRouteUi($modeState) {
    $bc = New-Object System.Windows.Media.BrushConverter
    $isAuto = ($modeState.routing_mode -ne 'manual')
    if ($isAuto) {
        $autoRouteToggleBtn.Background = $bc.ConvertFromString('#22C55E')
        $autoRouteToggleLabel.Text = 'ON'
        $autoRouteToggleLabel.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
        $autoRouteToggleLabel.Margin = New-Object System.Windows.Thickness(5, 0, 0, 0)
        $autoRouteToggleKnob.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Right
        $autoRouteSubText.Text = '已开启 · 由 Codex 自主按任务选模型'
        $autoRouteSubText.Foreground = $bc.ConvertFromString('#9CA3AF')
        $manualPickerPanel.Visibility = [System.Windows.Visibility]::Collapsed
    } else {
        $autoRouteToggleBtn.Background = $bc.ConvertFromString('#374151')
        $autoRouteToggleLabel.Text = 'OFF'
        $autoRouteToggleLabel.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Right
        $autoRouteToggleLabel.Margin = New-Object System.Windows.Thickness(0, 0, 4, 0)
        $autoRouteToggleKnob.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
        $autoRouteSubText.Text = "手动锁定 · $($modeState.manual_model) ($($modeState.manual_reasoning_effort))"
        $autoRouteSubText.Foreground = $bc.ConvertFromString('#60A5FA')
        Rebuild-ManualPickerControls $modeState
        $manualPickerPanel.Visibility = [System.Windows.Visibility]::Visible
    }
}

$autoRouteToggleBtn.Add_MouseLeftButtonUp({
    param($s, $e)
    $e.Handled = $true
    $cur = Get-RouterModeState
    $nextMode = if ($cur.routing_mode -eq 'manual') { 'auto' } else { 'manual' }
    Save-RouterConfigPatch @{ routing_mode = $nextMode }
    $updated = Get-RouterModeState
    Update-AutoRouteUi $updated
    $miAutoRoute.Header = if ($updated.routing_mode -eq 'manual') { '自动路由：手动选模型（点击切回自动）' } else { '自动路由：Codex 自主选型（点击切手动）' }
})

function Get-ModelRulesEnabled {
    $cfg = Read-RouterConfigObj
    if ($cfg -and $null -ne $cfg.model_rules_enabled) { return [bool]$cfg.model_rules_enabled }
    return $true
}

function Set-ModelRulesEnabled([bool]$enabled) {
    Save-RouterConfigPatch @{ model_rules_enabled = $enabled }
}

function Update-RulesToggleUi([bool]$enabled) {
    $bc = New-Object System.Windows.Media.BrushConverter
    if ($enabled) {
        $rulesToggleBtn.Background = $bc.ConvertFromString('#22C55E')
        $rulesToggleLabel.Text = 'ON'
        $rulesToggleLabel.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
        $rulesToggleLabel.Margin = New-Object System.Windows.Thickness(5, 0, 0, 0)
        $rulesToggleKnob.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Right
        $rulesSubText.Text = '已开启 · 按目标模型自动套用专属规则'
        $rulesSubText.Foreground = $bc.ConvertFromString('#9CA3AF')
    } else {
        $rulesToggleBtn.Background = $bc.ConvertFromString('#374151')
        $rulesToggleLabel.Text = 'OFF'
        $rulesToggleLabel.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Right
        $rulesToggleLabel.Margin = New-Object System.Windows.Thickness(0, 0, 4, 0)
        $rulesToggleKnob.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
        $rulesSubText.Text = '已关闭 · 路由派发原样透传任务'
        $rulesSubText.Foreground = $bc.ConvertFromString('#6B7280')
    }
}

$rulesToggleBtn.Add_MouseLeftButtonUp({
    param($s, $e)
    $e.Handled = $true
    $nextVal = -not (Get-ModelRulesEnabled)
    Set-ModelRulesEnabled $nextVal
    Update-RulesToggleUi $nextVal
    $miRules.Header = if ($nextVal) { '分模型规则：已开启（点击关闭）' } else { '分模型规则：已关闭（点击开启）' }
})

$script:IsContextMenuOpen = $false
$ctxMenu = New-Object System.Windows.Controls.ContextMenu
$miAutoRoute = New-Object System.Windows.Controls.MenuItem
$initMode = Get-RouterModeState
$miAutoRoute.Header = if ($initMode.routing_mode -eq 'manual') { '自动路由：手动选模型（点击切回自动）' } else { '自动路由：Codex 自主选型（点击切手动）' }
$miAutoRoute.Add_Click({
    $cur = Get-RouterModeState
    $nextMode = if ($cur.routing_mode -eq 'manual') { 'auto' } else { 'manual' }
    Save-RouterConfigPatch @{ routing_mode = $nextMode }
    $updated = Get-RouterModeState
    Update-AutoRouteUi $updated
    $miAutoRoute.Header = if ($updated.routing_mode -eq 'manual') { '自动路由：手动选模型（点击切回自动）' } else { '自动路由：Codex 自主选型（点击切手动）' }
})
$miRules = New-Object System.Windows.Controls.MenuItem
$miRules.Header = if (Get-ModelRulesEnabled) { '分模型规则：已开启（点击关闭）' } else { '分模型规则：已关闭（点击开启）' }
$miRules.Add_Click({
    $nextVal = -not (Get-ModelRulesEnabled)
    Set-ModelRulesEnabled $nextVal
    Update-RulesToggleUi $nextVal
    $miRules.Header = if ($nextVal) { '分模型规则：已开启（点击关闭）' } else { '分模型规则：已关闭（点击开启）' }
})
$ctxMenu.Add_Opened({
    $script:IsContextMenuOpen = $true
    $detailCard.Visibility = [System.Windows.Visibility]::Collapsed
    $curM = Get-RouterModeState
    $miAutoRoute.Header = if ($curM.routing_mode -eq 'manual') { '自动路由：手动选模型（点击切回自动）' } else { '自动路由：Codex 自主选型（点击切手动）' }
    $miRules.Header = if (Get-ModelRulesEnabled) { '分模型规则：已开启（点击关闭）' } else { '分模型规则：已关闭（点击开启）' }
})
$ctxMenu.Add_Closed({
    $script:IsContextMenuOpen = $false
})
$miPin = New-Object System.Windows.Controls.MenuItem
$miPin.Header = if ($script:PinAlways) { '切换为：贴合 Codex 窗口' } else { '切换为：始终置顶显示' }
$miPin.Add_Click({
    $script:PinAlways = -not $script:PinAlways
    $miPin.Header = if ($script:PinAlways) { '切换为：贴合 Codex 窗口' } else { '切换为：始终置顶显示' }
    Save-HudPos
})
$miReset = New-Object System.Windows.Controls.MenuItem
$miReset.Header = '重置顶栏位置'
$miReset.Add_Click({
    $script:OffsetRightDip = 185.0
    $script:OffsetTopDip = 4.0
    Save-HudPos
})
$miExit = New-Object System.Windows.Controls.MenuItem
$miExit.Header = '关闭顶栏 HUD'
$miExit.Add_Click({
    $window.Close()
})
[void]$ctxMenu.Items.Add($miAutoRoute)
[void]$ctxMenu.Items.Add($miRules)
[void]$ctxMenu.Items.Add($miPin)
[void]$ctxMenu.Items.Add($miReset)
[void]$ctxMenu.Items.Add($miExit)
$mainBar.ContextMenu = $ctxMenu

$window.Add_SourceInitialized({
    $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
    $exStyle = [HudNative4]::GetWindowLong($hwnd, [HudNative4]::GWL_EXSTYLE)
    [void][HudNative4]::SetWindowLong($hwnd, [HudNative4]::GWL_EXSTYLE, $exStyle -bor [HudNative4]::WS_EX_TOOLWINDOW -bor [HudNative4]::WS_EX_NOACTIVATE)
})

$window.Add_MouseEnter({
    $detailCard.Visibility = [System.Windows.Visibility]::Visible
})
$window.Add_MouseLeave({
    if (-not $env:CODEX_HUD_FORCE_EXPAND) {
        $detailCard.Visibility = [System.Windows.Visibility]::Collapsed
    }
})

# 固定锁死在 Codex 顶部标题栏，禁止鼠标误拖动
$script:LastCodexRectPx = $null
$script:LastCodexScale = 1.0

function Format-Tok([double]$n) {
    if ($n -le 0) { return '0' }
    if ($n -ge 1000000) { return ('{0:N2}M' -f ($n / 1000000)) }
    if ($n -ge 1000) { return ('{0:N1}k' -f ($n / 1000)) }
    return ([int][Math]::Round($n)).ToString()
}

function Update-CtxRing([double]$pct) {
    $clamped = [Math]::Max(0.0, [Math]::Min(100.0, $pct))
    $color = if ($clamped -ge 80) { '#EF4444' } elseif ($clamped -ge 60) { '#F59E0B' } else { '#3B82F6' }
    $ctxArc.Stroke = (New-Object System.Windows.Media.BrushConverter).ConvertFromString($color)

    if ($clamped -le 0.2) {
        $ctxArc.Data = $null
        return
    }
    $angle = if ($clamped -ge 99.9) { 359.5 } else { $clamped * 3.6 }
    $rad = ($angle - 90.0) * [Math]::PI / 180.0
    $cx = 7.0; $cy = 7.0; $r = 5.0
    $startX = $cx; $startY = $cy - $r
    $endX = $cx + $r * [Math]::Cos($rad)
    $endY = $cy + $r * [Math]::Sin($rad)
    $isLarge = if ($angle -gt 180.0) { 1 } else { 0 }
    $geomStr = "M {0:F2},{1:F2} A {2:F2},{2:F2} 0 {3} 1 {4:F2},{5:F2}" -f $startX, $startY, $r, $isLarge, $endX, $endY
    $ctxArc.Data = [System.Windows.Media.Geometry]::Parse($geomStr)
}

$script:LastStateMtime = [DateTime]::MinValue
$script:LastThreadMtime = [DateTime]::MinValue
$script:LastSyncTick = 0
$script:LastUiTitle = ''
$script:CurrentState = $null

# 通过 Windows UI Automation 读取 Codex 顶部标题栏当前打开的对话名称（切换对话毫秒级感知）
function Get-CodexActiveConversationTitle([IntPtr]$codexHwnd, $codexRect, [double]$scale) {
    if ($codexHwnd -eq [IntPtr]::Zero -or $null -eq $codexRect) { return '' }
    try {
        $el = [System.Windows.Automation.AutomationElement]::FromHandle($codexHwnd)
        if ($null -eq $el) { return '' }
        $cond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Button
        )
        $btns = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        $minTop = $codexRect.Top + (25 * $scale)
        $maxTop = $codexRect.Top + (100 * $scale)
        $minLeft = $codexRect.Left + (170 * $scale)
        $maxLeft = $codexRect.Left + (950 * $scale)
        $ignoreNames = @('搜索', '分享', '摘要', '显示标签页', '新聊天', 'Codex', '续订', '筛选', 'Search', 'Share')
        foreach ($b in $btns) {
            $r = $b.Current.BoundingRectangle
            if ($r.Top -ge $minTop -and $r.Top -le $maxTop -and $r.Left -ge $minLeft -and $r.Left -le $maxLeft) {
                $nm = ($b.Current.Name + '').Trim()
                if ($nm.Length -ge 2 -and ($ignoreNames -notcontains $nm)) {
                    return $nm
                }
            }
        }
    } catch {}
    return ''
}

function Invoke-ThreadSyncAsync([string]$uiTitle = '', [bool]$isNewChat = $false) {
    if (-not (Test-Path $threadSyncScript)) { return }
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = 'python.exe'
        if ($isNewChat) {
            $psi.Arguments = "`"$threadSyncScript`" --new-chat"
        } elseif ($uiTitle) {
            $safeTitle = $uiTitle.Replace('"', '\"')
            $psi.Arguments = "`"$threadSyncScript`" --title `"$safeTitle`""
        } else {
            $psi.Arguments = "`"$threadSyncScript`""
        }
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
        [void][System.Diagnostics.Process]::Start($psi)
    } catch {}
}

function Refresh-DisplayState {
    $liveObj = $null
    if (Test-Path $liveStatePath) {
        try {
            $liveObj = Get-Content $liveStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
            $script:LastStateMtime = (Get-Item $liveStatePath).LastWriteTimeUtc
        } catch {}
    }

    # 1. 若自动路由正在运行中，最高优先级展示实时路由任务
    if ($null -ne $liveObj -and [int]$liveObj.running_count -gt 0) {
        $script:CurrentState = $liveObj
        Render-State
        return
    }

    # 2. 否则优先展示当前活跃 Codex 对话自己的真实模型与 Token 遥测
    $threadObj = $null
    if (Test-Path $activeThreadStatePath) {
        try {
            $threadObj = Get-Content $activeThreadStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
            $script:LastThreadMtime = (Get-Item $activeThreadStatePath).LastWriteTimeUtc
        } catch {}
    }

    if ($null -ne $threadObj) {
        $script:CurrentState = $threadObj
        Render-State
        return
    }

    # 3. 兜底：展示最近一次自动路由记录
    if ($null -ne $liveObj) {
        $script:CurrentState = $liveObj
        Render-State
        return
    }
    if (Test-Path $historyPath) {
        try {
            $lastLine = Get-Content $historyPath -Tail 1 -Encoding UTF8
            if ($lastLine) {
                $h = $lastLine | ConvertFrom-Json
                $script:CurrentState = [PSCustomObject]@{
                    running_count = 0
                    model = $h.model
                    reasoning_effort = $h.reasoning_effort
                    reason = $h.reason
                    telemetry = $h.telemetry
                }
                Render-State
            }
        } catch {}
    }
}

function Load-InitialState {
    Invoke-ThreadSyncAsync
    Refresh-DisplayState
}

function Render-State {
    $st = $script:CurrentState
    if ($null -eq $st) { return }

    $running = [int]($st.running_count)
    if ($running -gt 0) {
        $runDot.Fill = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#22C55E')
        $runText.Text = "$running 运行中"
        $runText.Foreground = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#E5E7EB')
    } else {
        $runDot.Fill = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#6B7280')
        $runText.Text = '0 运行中'
        $runText.Foreground = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#9CA3AF')
    }

    $modelText.Text = if ($st.model) { [string]$st.model } else { 'auto-router' }
    $effortText.Text = if ($st.reasoning_effort) { "· $($st.reasoning_effort)" } else { '' }

    if ($running -gt 0 -and $st.started_at_ms) {
        $elapsed = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [int64]$st.started_at_ms) / 1000.0
        if ($elapsed -lt 0) { $elapsed = 0 }
        $tpsText.Text = '推理中…'
        $durText.Text = ('{0:F1}s' -f $elapsed)
    } else {
        $tel = $st.telemetry
        $tps = if ($tel -and $null -ne $tel.tokens_per_sec) { [double]$tel.tokens_per_sec } else { 0.0 }
        $dur = if ($tel -and $null -ne $tel.duration_s) { [double]$tel.duration_s } else { 0.0 }
        $ctx = if ($tel -and $null -ne $tel.context_percent) { [double]$tel.context_percent } else { 0.0 }
        $tpsText.Text = ('{0:F1} t/s' -f $tps)
        $durText.Text = ('{0:F1}s' -f $dur)
        $ctxText.Text = if ($ctx -ge 10) { ('{0:F0}%' -f $ctx) } else { ('{0:F1}%' -f $ctx) }
        Update-CtxRing $ctx

        $inNum = if ($tel) { [double]$tel.input_tokens } else { 0.0 }
        $outNum = if ($tel) { [double]$tel.output_tokens } else { 0.0 }
        $reasonOutNum = if ($tel) { [double]$tel.reasoning_output_tokens } else { 0.0 }
        $winNum = if ($tel -and $tel.context_window -gt 0) { [double]$tel.context_window } else { 272000.0 }
        $remNum = [Math]::Max(0.0, $winNum - $inNum)
        $cachePct = if ($tel) { [int]$tel.cache_hit_percent } else { 0 }

        $bd = if ($tel -and $tel.breakdown) { $tel.breakdown } else { $null }
        $assistNum = if ($bd) { [double]$bd.assistant } else { $outNum }
        $toolsNum = if ($bd) { [double]$bd.tools } else { 0.0 }
        $userNum = if ($bd) { [double]$bd.user } else { [Math]::Max(0.0, $inNum - (if ($tel) { [double]$tel.cached_input_tokens } else { 0.0 })) }
        $sysNum = if ($bd) { [double]$bd.system } else { if ($tel) { [double]$tel.cached_input_tokens } else { 0.0 } }
        $reasonNum = if ($bd) { [double]$bd.reasoning } else { $reasonOutNum }

        $ctxSummaryText.Text = "{0} / {1} ({2:F1}%)" -f (Format-Tok $inNum), (Format-Tok $winNum), $ctx
        $valAssist.Text = Format-Tok $assistNum
        $valTools.Text = Format-Tok $toolsNum
        $valUser.Text = Format-Tok $userNum
        $valSystem.Text = Format-Tok $sysNum
        $valReasoning.Text = Format-Tok $reasonNum
        $valCacheSpeed.Text = "{0}% · {1:F1} t/s" -f $cachePct, $tps
        $valRemaining.Text = Format-Tok $remNum

        # 更新 6 段彩色堆叠进度条比例
        $segAssistCol.Width = New-Object System.Windows.GridLength([Math]::Max(0.0, $assistNum), [System.Windows.GridUnitType]::Star)
        $segToolsCol.Width = New-Object System.Windows.GridLength([Math]::Max(0.0, $toolsNum), [System.Windows.GridUnitType]::Star)
        $segUserCol.Width = New-Object System.Windows.GridLength([Math]::Max(0.0, $userNum), [System.Windows.GridUnitType]::Star)
        $segSysCol.Width = New-Object System.Windows.GridLength([Math]::Max(0.0, $sysNum), [System.Windows.GridUnitType]::Star)
        $segReasonCol.Width = New-Object System.Windows.GridLength([Math]::Max(0.0, $reasonNum), [System.Windows.GridUnitType]::Star)
        $segRemCol.Width = New-Object System.Windows.GridLength([Math]::Max(1.0, $remNum), [System.Windows.GridUnitType]::Star)

        $tierStr = if ($st.tier) { " · $($st.tier)" } else { '' }
        $valRouteMeta.Text = "$($modelText.Text)$($effortText.Text)$tierStr"
    }

    if ($st.reason) {
        $reasonDetailText.Text = "路由理由: $($st.reason)"
        $reasonDetailText.Visibility = [System.Windows.Visibility]::Visible
    } else {
        $reasonDetailText.Text = ''
        $reasonDetailText.Visibility = [System.Windows.Visibility]::Collapsed
    }

    Update-AutoRouteUi (Get-RouterModeState)
    Update-RulesToggleUi (Get-ModelRulesEnabled)
    # 刷新最近 3 条路由历史
    $recentHistoryPanel.Children.Clear()
    if (Test-Path $historyPath) {
        try {
            $lines = @(Get-Content $historyPath -Tail 3 -Encoding UTF8)
            [array]::Reverse($lines)
            if ($lines.Count -gt 0) {
                $historyDivider.Visibility = [System.Windows.Visibility]::Visible
                $historyTitle.Visibility = [System.Windows.Visibility]::Visible
                foreach ($ln in $lines) {
                    if (-not $ln.Trim()) { continue }
                    $h = $ln | ConvertFrom-Json
                    $row = New-Object System.Windows.Controls.Grid
                    $row.Margin = New-Object System.Windows.Thickness(0, 1.5, 0, 1.5)
                    $leftTb = New-Object System.Windows.Controls.TextBlock
                    $mark = if ($h.ok) { '●' } else { '✕' }
                    $leftTb.Text = "$mark $($h.model) ($($h.reasoning_effort))"
                    $leftTb.Foreground = (New-Object System.Windows.Media.BrushConverter).ConvertFromString($(if ($h.ok) { '#CBD5E1' } else { '#F87171' }))
                    $leftTb.FontSize = 11
                    $rightTb = New-Object System.Windows.Controls.TextBlock
                    $htps = if ($h.telemetry -and $null -ne $h.telemetry.tokens_per_sec) { [double]$h.telemetry.tokens_per_sec } else { 0.0 }
                    $hdur = if ($h.telemetry -and $null -ne $h.telemetry.duration_s) { [double]$h.telemetry.duration_s } elseif ($h.duration_ms) { [double]$h.duration_ms / 1000.0 } else { 0.0 }
                    $hctx = if ($h.telemetry -and $null -ne $h.telemetry.context_percent) { [double]$h.telemetry.context_percent } else { 0.0 }
                    $rightTb.Text = "{0:F1} t/s · {1:F1}s · {2:F1}%" -f $htps, $hdur, $hctx
                    $rightTb.Foreground = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#6B7280')
                    $rightTb.FontSize = 11
                    $rightTb.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Right
                    [void]$row.Children.Add($leftTb)
                    [void]$row.Children.Add($rightTb)
                    [void]$recentHistoryPanel.Children.Add($row)
                }
            }
        } catch {}
    }
}

function Get-VisibleWindowRectPx([IntPtr]$hwnd) {
    $rect = New-Object HudNative4+RECT
    $hr = [HudNative4]::DwmGetWindowAttribute($hwnd, [HudNative4]::DWMWA_EXTENDED_FRAME_BOUNDS, [ref]$rect, [System.Runtime.InteropServices.Marshal]::SizeOf($rect))
    if ($hr -eq 0 -and ($rect.Right - $rect.Left) -gt 200) {
        return $rect
    }
    if ([HudNative4]::GetWindowRect($hwnd, [ref]$rect)) {
        return $rect
    }
    return $null
}

# 定时刷新 Codex/ChatGPT 进程 PID 集合，通过 EnumWindows 精准找真正主窗口
$script:CodexPids = New-Object 'System.Collections.Generic.HashSet[uint32]'
$script:LastPidScanTick = 0

function Find-CodexMainWindow([IntPtr]$selfHwnd) {
    $now = [Environment]::TickCount
    if ($script:CodexPids.Count -eq 0 -or ($now - $script:LastPidScanTick) -gt 2000) {
        $script:LastPidScanTick = $now
        $script:CodexPids.Clear()
        try {
            Get-Process -ErrorAction SilentlyContinue | Where-Object {
                $_.ProcessName -match '^(ChatGPT|Codex)$'
            } | ForEach-Object {
                [void]$script:CodexPids.Add([uint32]$_.Id)
            }
        } catch {}
    }
    return [HudNative4]::FindBestCodexWindow($script:CodexPids, $selfHwnd)
}

Load-InitialState
Render-State

$script:LastDiagTick = 0

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(180)
$timer.Add_Tick({
    # 1. 每 900ms 检测 Codex 当前显示的对话标题并实时同步该对话的真实模型与上下文构成
    $nowSync = [Environment]::TickCount
    if (($nowSync - $script:LastSyncTick) -gt 900) {
        $script:LastSyncTick = $nowSync
        $curHwnd = Find-CodexMainWindow ((New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle)
        if ($curHwnd -ne [IntPtr]::Zero -and -not [HudNative4]::IsIconic($curHwnd)) {
            $curRect = Get-VisibleWindowRectPx $curHwnd
            $curDpi = [HudNative4]::GetDpiForWindow($curHwnd)
            if ($curDpi -le 0) { $curDpi = 96 }
            $uiTitle = Get-CodexActiveConversationTitle $curHwnd $curRect ($curDpi / 96.0)
            if ($uiTitle) {
                $script:LastUiTitle = $uiTitle
                Invoke-ThreadSyncAsync $uiTitle $false
            } else {
                # 顶部标题栏无历史会话标题按钮 → 当前为空白新对话，上下文归零为 0%
                $script:LastUiTitle = '__NEW_CHAT__'
                Invoke-ThreadSyncAsync '' $true
            }
        }
    }

    $needRefresh = $false
    if (Test-Path $liveStatePath) {
        try {
            $mt = (Get-Item $liveStatePath).LastWriteTimeUtc
            if ($mt -gt $script:LastStateMtime) { $needRefresh = $true }
        } catch {}
    }
    if (Test-Path $activeThreadStatePath) {
        try {
            $mt2 = (Get-Item $activeThreadStatePath).LastWriteTimeUtc
            if ($mt2 -gt $script:LastThreadMtime) { $needRefresh = $true }
        } catch {}
    }
    if ($needRefresh) {
        Refresh-DisplayState
    } elseif ($script:CurrentState -and [int]$script:CurrentState.running_count -gt 0) {
        Render-State
    }

    # 2. 贴合真正的 Codex 主窗口顶部栏
    $selfHwnd = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
    if ($selfHwnd -eq [IntPtr]::Zero) { return }

    $codexHwnd = Find-CodexMainWindow $selfHwnd
    if ($codexHwnd -ne [IntPtr]::Zero -and -not [HudNative4]::IsIconic($codexHwnd)) {
        $rect = Get-VisibleWindowRectPx $codexHwnd
        if ($null -ne $rect -and ($rect.Right - $rect.Left) -gt 500) {
            $dpi = [HudNative4]::GetDpiForWindow($codexHwnd)
            if ($dpi -le 0) { $dpi = 96 }
            $scale = $dpi / 96.0
            $script:LastCodexRectPx = $rect
            $script:LastCodexScale = $scale

            if ($window.Visibility -ne [System.Windows.Visibility]::Visible) {
                $window.Visibility = [System.Windows.Visibility]::Visible
            }

            $selfRect = New-Object HudNative4+RECT
            [void][HudNative4]::GetWindowRect($selfHwnd, [ref]$selfRect)
            $hudW = $selfRect.Right - $selfRect.Left
            if ($hudW -le 10) { $hudW = [int]([Math]::Round(360 * $scale)) }

            $targetX = [int]([Math]::Max($rect.Left + [int](260 * $scale), $rect.Right - $hudW - [int]($script:OffsetRightDip * $scale)))
            $targetY = [int]($rect.Top + [int]($script:OffsetTopDip * $scale))

            $fg = [HudNative4]::GetForegroundWindow()
            $insertAfter = if ($script:PinAlways -or $fg -eq $codexHwnd -or $fg -eq $selfHwnd) {
                [HudNative4]::HWND_TOPMOST
            } else {
                $prev = [HudNative4]::GetWindow($codexHwnd, [HudNative4]::GW_HWNDPREV)
                if ($prev -eq $selfHwnd) { $prev = [HudNative4]::GetWindow($prev, [HudNative4]::GW_HWNDPREV) }
                if ($prev -eq [IntPtr]::Zero) { [HudNative4]::HWND_NOTOPMOST } else { $prev }
            }

            if (-not $script:IsContextMenuOpen) {
                if ($insertAfter -ne [HudNative4]::HWND_TOPMOST) {
                    [void][HudNative4]::SetWindowPos($selfHwnd, [HudNative4]::HWND_NOTOPMOST, $targetX, $targetY, 0, 0, ([HudNative4]::SWP_NOSIZE -bor [HudNative4]::SWP_NOACTIVATE))
                }
                [void][HudNative4]::SetWindowPos($selfHwnd, $insertAfter, $targetX, $targetY, 0, 0, ([HudNative4]::SWP_NOSIZE -bor [HudNative4]::SWP_NOACTIVATE))
            }

            # 使用 Win32 GetCursorPos 精准判断悬停展开/收起（右键菜单打开时不展开遮挡菜单）
            $pt = New-Object HudNative4+POINT
            if (-not $script:IsContextMenuOpen -and [HudNative4]::GetCursorPos([ref]$pt)) {
                $curSelfRect = New-Object HudNative4+RECT
                if ([HudNative4]::GetWindowRect($selfHwnd, [ref]$curSelfRect)) {
                    $pad = 6
                    $isHover = ($pt.X -ge ($curSelfRect.Left - $pad)) -and ($pt.X -le ($curSelfRect.Right + $pad)) -and
                               ($pt.Y -ge ($curSelfRect.Top - $pad)) -and ($pt.Y -le ($curSelfRect.Bottom + $pad))
                    if ($isHover -or $env:CODEX_HUD_FORCE_EXPAND -eq '1') {
                        if ($detailCard.Visibility -ne [System.Windows.Visibility]::Visible) {
                            Update-AutoRouteUi (Get-RouterModeState)
                            Update-RulesToggleUi (Get-ModelRulesEnabled)
                            $detailCard.Visibility = [System.Windows.Visibility]::Visible
                        }
                    } else {
                        if ($detailCard.Visibility -eq [System.Windows.Visibility]::Visible) {
                            $detailCard.Visibility = [System.Windows.Visibility]::Collapsed
                        }
                    }
                }
            }

            $nowTick = [Environment]::TickCount
            if (($nowTick - $script:LastDiagTick) -gt 1200) {
                $script:LastDiagTick = $nowTick
                try {
                    if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
                    $diag = @{
                        pid = $PID
                        hud_hwnd = [int64]$selfHwnd
                        codex_hwnd = [int64]$codexHwnd
                        codex_rect = @($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)
                        hud_pos = @($targetX, $targetY)
                        hud_width = $hudW
                        dpi = $dpi
                        ui_title = $script:LastUiTitle
                        visible = $true
                        updated_at = (Get-Date).ToString('o')
                    }
                    [System.IO.File]::WriteAllText($diagPath, ($diag | ConvertTo-Json), [System.Text.Encoding]::UTF8)
                } catch {}
            }
        }
    } else {
        if (-not $script:PinAlways -and $window.Visibility -eq [System.Windows.Visibility]::Visible) {
            $window.Visibility = [System.Windows.Visibility]::Collapsed
        }
    }
})

$window.Add_Closed({
    $timer.Stop()
    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown()
})

$window.Left = -32000
$window.Top = -32000
if ($env:CODEX_HUD_FORCE_EXPAND -eq '1') {
    $detailCard.Visibility = [System.Windows.Visibility]::Visible
}
$window.Show()
$timer.Start()
[System.Windows.Threading.Dispatcher]::Run()
try { $script:Mutex.ReleaseMutex() } catch {}
