param([string]$ProcessName = 'DeepSeek Harness')

# Resident focus helper. Starting a PowerShell process per click costs ~1.3 s before the window
# even moves, which is most of the delay between clicking a lamp and seeing the session. This
# one starts once and then waits on stdin: the host writes "focus" and we raise the window in a
# couple of hundred milliseconds. "quit" (or a closed stdin, i.e. the host is gone) ends it.

$ErrorActionPreference = 'SilentlyContinue'

Add-Type -Namespace TLFocusDaemon -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
[DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool alt);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool on);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
'@

$shell = $null
try { $shell = New-Object -ComObject WScript.Shell } catch { }

function Invoke-Focus {
    $proc = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
        Select-Object -First 1
    if (-not $proc) { return 'no-window' }

    $hwnd = $proc.MainWindowHandle
    if ([TLFocusDaemon.Win]::GetForegroundWindow() -eq $hwnd -and -not [TLFocusDaemon.Win]::IsIconic($hwnd)) {
        return 'already'
    }
    # An iconic window cannot be activated reliably; restore it first.
    if ([TLFocusDaemon.Win]::IsIconic($hwnd)) { [void][TLFocusDaemon.Win]::ShowWindow($hwnd, 9) }

    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        switch ($attempt) {
            0 {
                # Alt+Tab semantics; also clears a stale foreground lock in most cases.
                [TLFocusDaemon.Win]::SwitchToThisWindow($hwnd, $true)
            }
            1 {
                $foreground = [TLFocusDaemon.Win]::GetForegroundWindow()
                $target = [uint32]0
                $fgThread = [TLFocusDaemon.Win]::GetWindowThreadProcessId($foreground, [ref]$target)
                $self = [TLFocusDaemon.Win]::GetCurrentThreadId()
                if ($fgThread -ne 0 -and $fgThread -ne $self) {
                    [void][TLFocusDaemon.Win]::AttachThreadInput($self, $fgThread, $true)
                    [void][TLFocusDaemon.Win]::BringWindowToTop($hwnd)
                    [void][TLFocusDaemon.Win]::SetForegroundWindow($hwnd)
                    [void][TLFocusDaemon.Win]::AttachThreadInput($self, $fgThread, $false)
                } else {
                    [void][TLFocusDaemon.Win]::SetForegroundWindow($hwnd)
                }
            }
            default {
                [TLFocusDaemon.Win]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
                [TLFocusDaemon.Win]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
                $done = $false
                if ($shell) { try { $shell.AppActivate($proc.Id) | Out-Null; $done = $true } catch { } }
                if (-not $done) { [void][TLFocusDaemon.Win]::SetForegroundWindow($hwnd) }
            }
        }
        # 120 ms is enough for the window manager to commit; the old one-shot slept 250 ms.
        Start-Sleep -Milliseconds 120
        if ([TLFocusDaemon.Win]::GetForegroundWindow() -eq $hwnd) { return 'focused' }
    }
    return 'failed'
}

try {
    [Console]::Out.WriteLine('ready')
    [Console]::Out.Flush()
} catch { }

while ($true) {
    $line = $null
    try { $line = [Console]::In.ReadLine() } catch { break }
    # A closed stdin means the host is gone: nobody is left to ask for a focus.
    if ($null -eq $line) { break }
    $command = $line.Trim()
    if ($command -eq '') { continue }
    if ($command -eq 'quit') { break }
    if ($command -eq 'ping') {
        try { [Console]::Out.WriteLine('pong'); [Console]::Out.Flush() } catch { }
        continue
    }
    $result = Invoke-Focus
    try {
        [Console]::Out.WriteLine("focus=$result")
        [Console]::Out.Flush()
    } catch { }
}

exit 0
