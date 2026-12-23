<# : Packing Print: lets the Packing web page send labels straight to a printer of this computer. Double-click to install.
@echo off
set "PACKING_PRINT=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create([IO.File]::ReadAllText($env:PACKING_PRINT)))"
pause
exit /b
#>
# Browsers cannot choose the paper of a Windows printer driver, and shrink the label to the paper that is set there. This program
# takes the finished printer job (TSPL, with the label size in it) from the web page and gives it to Windows as RAW data, which the
# driver passes on unchanged. It listens on this computer only (127.0.0.1) and only answers pages of __ORIGIN__.
# It is installed for the current user, without administrator rights: %LOCALAPPDATA%\PackingPrint and a shortcut in the Startup folder.
# To remove it: delete that shortcut (Win+R, shell:startup) and the folder, then sign out of Windows.
param([switch]$Serve)
$ErrorActionPreference = 'Stop'
$Origin = '__ORIGIN__'
$Port = 19420
$MaxBytes = 4MB

function Install-Helper {
  $dir = Join-Path $env:LOCALAPPDATA 'PackingPrint'
  $file = Join-Path $dir 'packing-print.ps1'
  New-Item -ItemType Directory -Force $dir | Out-Null
  # an older one is replaced
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like "*$file*-Serve*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Copy-Item -LiteralPath $env:PACKING_PRINT -Destination $file -Force
  Unblock-File -LiteralPath $file
  $exe = Join-Path $PSHOME 'powershell.exe'
  $arg = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $file + '" -Serve'
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Startup')) 'PackingPrint.lnk'))
  $link.TargetPath = $exe; $link.Arguments = $arg; $link.WindowStyle = 7; $link.Save()
  Start-Process $exe -ArgumentList $arg -WindowStyle Hidden
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $r = Invoke-RestMethod "http://127.0.0.1:$Port/printers" -Headers @{ Origin = $Origin } -TimeoutSec 5
      Write-Host ''; Write-Host 'Packing Print is installed and running.' -ForegroundColor Green
      Write-Host ('Printers: ' + ($r.printers -join ', '))
      Write-Host "Go back to $Origin and choose the printer there."
      return
    } catch { }
  }
  Write-Host 'Packing Print was installed but does not answer. The log is in:' -ForegroundColor Red
  Write-Host (Join-Path $dir 'error.txt')
}

# ---- Windows printing ----
function Initialize-Printing {
  Add-Type -AssemblyName System.Drawing
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class RawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  class DocInfo { public string Name; public string OutputFile; public string DataType; }
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool OpenPrinterW(string name, out IntPtr printer, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr printer);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern int StartDocPrinterW(IntPtr printer, int level, [In] DocInfo info);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool AbortPrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr printer, byte[] data, int count, out int written);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static void Send(string printer, string dataType, byte[] data) {
    IntPtr h; Check(OpenPrinterW(printer, out h, IntPtr.Zero));
    try {
      DocInfo info = new DocInfo(); info.Name = "Packing label"; info.DataType = dataType;
      Check(StartDocPrinterW(h, 1, info) > 0);
      try {
        Check(StartPagePrinter(h));
        int n; Check(WritePrinter(h, data, data.Length, out n));
        if (n != data.Length) throw new Exception("Only " + n + " of " + data.Length + " bytes were taken");
        Check(EndPagePrinter(h));
      } catch { AbortPrinter(h); throw; }
      Check(EndDocPrinter(h));
    } finally { ClosePrinter(h); }
  }
}
'@
}
function Get-Printers {
  $default = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName
  @{ printers = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters | ForEach-Object { "$_" }); default = $default }
}
$types = @{}
function Send-Job([string]$printer, [byte[]]$data) {
  if (-not $types[$printer]) {
    $types[$printer] = 'RAW'
    # drivers of the "v4" kind take data for the printer itself under another name
    try { if ((Get-PrinterDriver -Name (Get-Printer -Name $printer).DriverName).MajorVersion -eq 4) { $types[$printer] = 'XPS_PASS' } } catch { }
  }
  [RawPrinter]::Send($printer, $types[$printer], $data)
}

# ---- web server ----
function Read-Request($stream) {
  $head = New-Object System.Text.StringBuilder
  while (-not $head.ToString().EndsWith("`r`n`r`n")) {
    $b = $stream.ReadByte()
    if ($b -lt 0 -or $head.Length -gt 16384) { return $null }
    [void]$head.Append([char]$b)
  }
  $lines = $head.ToString() -split "`r`n"; $first = $lines[0] -split ' '
  $q = @{ method = $first[0]; path = $first[1]; headers = @{}; body = $null }
  foreach ($l in $lines[1..($lines.Length - 1)]) { $i = $l.IndexOf(':'); if ($i -gt 0) { $q.headers[$l.Substring(0, $i).Trim().ToLower()] = $l.Substring($i + 1).Trim() } }
  $size = 0; [void][int]::TryParse($q.headers['content-length'], [ref]$size)
  if ($size -lt 0 -or $size -gt $MaxBytes) { return $null }
  $q.body = New-Object byte[] $size
  for ($at = 0; $at -lt $size; $at += $n) { $n = $stream.Read($q.body, $at, $size - $at); if ($n -le 0) { return $null } }
  $q
}
function Write-Answer($stream, [string]$status, $value) {
  $body = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $value -Compress))
  $head = "HTTP/1.1 $status`r`nContent-Type: application/json; charset=utf-8`r`nContent-Length: $($body.Length)`r`nCache-Control: no-store`r`nConnection: close`r`n" +
    "Access-Control-Allow-Origin: $Origin`r`nVary: Origin`r`nAccess-Control-Allow-Methods: GET, POST`r`nAccess-Control-Allow-Headers: Content-Type`r`nAccess-Control-Allow-Private-Network: true`r`n`r`n"
  $all = [Text.Encoding]::ASCII.GetBytes($head) + $body
  $stream.Write($all, 0, $all.Length); $stream.Flush()
}
function Invoke-Request($stream) {
  $q = Read-Request $stream
  if (-not $q) { return }
  if ($q.headers['origin'] -ne $Origin) { Write-Answer $stream '403 Forbidden' @{ error = 'This page may not print here' }; return }
  try {
    if ($q.method -eq 'OPTIONS') { Write-Answer $stream '200 OK' @{} }
    elseif ($q.method -eq 'GET' -and $q.path -eq '/printers') { Write-Answer $stream '200 OK' (Get-Printers) }
    elseif ($q.method -eq 'POST' -and $q.path.StartsWith('/print?printer=')) {
      Send-Job ([Uri]::UnescapeDataString($q.path.Substring(15))) $q.body
      Write-Answer $stream '200 OK' @{ ok = $true }
    } else { Write-Answer $stream '404 Not Found' @{ error = 'Not found' } }
  } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; Write-Answer $stream '500 Error' @{ error = $e.Message } }
}
function Start-Helper {
  Initialize-Printing
  $server = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback), $Port
  $server.Start()
  # browsers also open connections that they do not use at once: only those with a request are read
  $open = New-Object System.Collections.ArrayList
  while ($true) {
    while ($server.Pending()) { $c = $server.AcceptTcpClient(); $c.ReceiveTimeout = 10000; $c.SendTimeout = 10000; [void]$open.Add(@{ tcp = $c; since = Get-Date }) }
    $busy = $false
    foreach ($o in @($open)) {
      if ($o.tcp.Available -gt 0) {
        $busy = $true
        try { Invoke-Request (New-Object System.IO.BufferedStream $o.tcp.GetStream()) } catch { }
      } elseif (((Get-Date) - $o.since).TotalSeconds -lt 30) { continue }
      $o.tcp.Close(); $open.Remove($o)
    }
    if (-not $busy) { Start-Sleep -Milliseconds 30 }
  }
}

if ($Serve) {
  try { Start-Helper } catch { "$(Get-Date) $_" | Out-File (Join-Path $PSScriptRoot 'error.txt') -Append }
} else { Install-Helper }
