@echo off
rem Double-click to rebuild TellerKlar's program files (data is kept). See Repair-TellerKlar.ps1.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Repair-TellerKlar.ps1"
