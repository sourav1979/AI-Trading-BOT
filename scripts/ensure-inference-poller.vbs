Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""D:\My AI Trading Bot\scripts\ensure-inference-poller.ps1""", 0, False

