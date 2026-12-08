$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Target = Join-Path $Root "transcribe.ps1"
$Sense = Join-Path $Root "transcribe-sensevoice.ps1"
$Whisper = Join-Path $Root "transcribe-whisper.ps1"
if (-not (Test-Path -LiteralPath $Whisper)) {
  Copy-Item -LiteralPath $Target -Destination $Whisper -Force
}
Copy-Item -LiteralPath $Sense -Destination $Target -Force
Write-Output "SenseVoice enabled."
