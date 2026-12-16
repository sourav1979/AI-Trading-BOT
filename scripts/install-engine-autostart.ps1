# Registers two Windows scheduled tasks for the current user that keep the local prediction engine running:
#   1. at logon, and
#   2. every 5 minutes (restarts it after a crash).
# Both run `control ensure`, which starts the engine only if it is not running and was not stopped on purpose
# (`control stop` / stop_models.bat leave it stopped). Remove them with: Unregister-ScheduledTask -TaskName 'ATB Engine Autostart*' -Confirm:$false
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$py = Join-Path $root 'models\.venv\Scripts\pythonw.exe'
if (-not (Test-Path $py)) { throw "Engine Python not found: $py" }

# Run pythonw.exe directly: launching through cmd.exe opened a black console window every 5 minutes. pythonw has no console.
$action = New-ScheduledTaskAction -Execute $py -Argument '-m ai_agent.control ensure' -WorkingDirectory $root
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$every5 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)

Register-ScheduledTask -TaskName 'ATB Engine Autostart (logon)' -Action $action -Trigger $logon -Settings $settings -Principal $principal `
  -Description 'Starts the local prediction engine at logon unless it was stopped on purpose (control stop).' -Force | Out-Null
Register-ScheduledTask -TaskName 'ATB Engine Autostart (every 5 min)' -Action $action -Trigger $every5 -Settings $settings -Principal $principal `
  -Description 'Restarts the local prediction engine after a crash unless it was stopped on purpose (control stop).' -Force | Out-Null

Get-ScheduledTask -TaskName 'ATB Engine Autostart*' | Select-Object TaskName, State | Format-Table -AutoSize
