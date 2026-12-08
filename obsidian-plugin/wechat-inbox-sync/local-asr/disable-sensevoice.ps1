$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Target = Join-Path $Root "transcribe.ps1"
$Whisper = Join-Path $Root "transcribe-whisper.ps1"
Copy-Item -LiteralPath $Whisper -Destination $Target -Force
Write-Output "SenseVoice disabled; whisper restored."
