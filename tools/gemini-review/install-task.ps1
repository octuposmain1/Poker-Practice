# Registers a Windows scheduled task that runs the Gemini PR reviewer every N minutes
# while you are logged in. Run from the repo root in PowerShell:
#   powershell -ExecutionPolicy Bypass -File tools\gemini-review\install-task.ps1
# Remove with:  Unregister-ScheduledTask -TaskName GeminiPRReview -Confirm:$false
param([int]$EveryMinutes = 10)

$ErrorActionPreference = 'Stop'
$script = (Resolve-Path "$PSScriptRoot\gemini-review.mjs").Path
$node = (Get-Command node).Source
$agy = (Get-Command agy -ErrorAction SilentlyContinue).Source
if (-not $agy) { throw 'agy (Antigravity CLI) not found on PATH. Install it and sign in first.' }
$gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
if (-not $gh -and -not $env:GITHUB_TOKEN) { throw 'GitHub CLI not found. Run: winget install GitHub.cli ; gh auth login' }

# cmd wrapper sets the agy path for the scheduled (non-interactive) environment.
$cmd = "set GEMINI_REVIEW_AGY=`"$agy`"&& `"$node`" `"$script`" prs"
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c $cmd" -WorkingDirectory (Split-Path $script)
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'GeminiPRReview' -Action $action -Trigger $trigger -Settings $settings `
  -Description 'Gemini reviews open Poker-Practice PRs (tools/gemini-review)' -Force | Out-Null

Write-Host "Scheduled 'GeminiPRReview' every $EveryMinutes min. Log: $env:USERPROFILE\.gemini-review\review.log"
