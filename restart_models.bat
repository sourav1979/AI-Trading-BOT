@echo off
REM Safely stops and restarts the local AI prediction engine.
chcp 65001 >nul
cd /d "%~dp0"
if not exist "models\.venv\Scripts\python.exe" (
  echo Python environment missing. Run: python -m venv models\.venv ^&^& models\.venv\Scripts\python -m pip install -r requirements.txt
  pause
  exit /b 1
)
"models\.venv\Scripts\python.exe" -m ai_agent.control restart
pause
