$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$python = Join-Path $root 'models\.venv\Scripts\pythonw.exe'
if (-not (Test-Path -LiteralPath $python)) { throw "Inference poller Python is missing: $python" }

$commandPrefix = '"' + $python + '"'
$running = Get-CimInstance Win32_Process -Filter "Name = 'pythonw.exe'" |
  Where-Object { $_.CommandLine.StartsWith($commandPrefix, [StringComparison]::OrdinalIgnoreCase) -and
    $_.CommandLine -match '(?i)(^|\s)-m\s+ai_agent\.inference_poller(\s|$)' }
if ($running) { return }

# The task must use the laptop's network settings, not a proxy inherited from a diagnostic shell.
foreach ($key in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'GIT_HTTP_PROXY', 'GIT_HTTPS_PROXY')) {
  [Environment]::SetEnvironmentVariable($key, $null, 'Process')
}
Start-Process -FilePath $python -ArgumentList '-m ai_agent.inference_poller' -WorkingDirectory $root -WindowStyle Hidden | Out-Null
