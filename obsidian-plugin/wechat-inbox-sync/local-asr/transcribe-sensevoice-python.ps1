param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$OutputPath,
  [ValidateSet("zh", "en")][string]$Language = "zh"
)

# SenseVoice first, whisper.cpp as the fallback. The plugin keeps calling
# transcribe.ps1 with the same three arguments, so the engine swap stays
# invisible to it.
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$SenseRoot = Join-Path $Root "sensevoice"
$Python = Join-Path $SenseRoot "venv\Scripts\python.exe"
$Runner = Join-Path $SenseRoot "sensevoice_transcribe.py"
$ModelDir = Join-Path $SenseRoot "models\sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17"
$Model = Join-Path $ModelDir "model.int8.onnx"
$Tokens = Join-Path $ModelDir "tokens.txt"
$Vad = Join-Path $SenseRoot "models\silero_vad.onnx"
$WhisperWrapper = Join-Path $Root "transcribe-whisper.ps1"

function Get-EngineSidecarPath {
  $base = if ($OutputPath.ToLowerInvariant().EndsWith(".txt")) {
    $OutputPath.Substring(0, $OutputPath.Length - 4)
  } else {
    $OutputPath
  }
  return $base + ".engine.json"
}

function Write-EngineState {
  param([string]$Engine, [bool]$Fallback, [string]$Reason = "")
  try {
    $payload = @{
      engine = $Engine
      fallback = $Fallback
      reason = $Reason
      at = (Get-Date).ToString("o")
    } | ConvertTo-Json -Compress
    Set-Content -LiteralPath (Get-EngineSidecarPath) -Value $payload -Encoding UTF8
  } catch {
    # Telemetry metadata is best-effort and must not fail transcription.
  }
}

function Invoke-WhisperFallback {
  param([string]$Reason = "sensevoice-unavailable")
  if (-not (Test-Path -LiteralPath $WhisperWrapper)) {
    throw "Neither SenseVoice nor whisper wrapper is available. Please reinstall the local ASR component."
  }
  Write-EngineState -Engine "whisper" -Fallback $true -Reason $Reason
  & $WhisperWrapper -InputPath $InputPath -OutputPath $OutputPath -Language $Language
  exit $LASTEXITCODE
}

$Ffmpeg = Get-ChildItem -LiteralPath (Join-Path $Root "ffmpeg") -Recurse -File -Filter "ffmpeg.exe" |
  Select-Object -First 1
$Ready = (Test-Path -LiteralPath $Python) -and
  (Test-Path -LiteralPath $Runner) -and
  (Test-Path -LiteralPath $Model) -and
  (Test-Path -LiteralPath $Tokens) -and
  $Ffmpeg
if (-not $Ready) {
  Invoke-WhisperFallback -Reason "not-ready"
}

$Threads = [Math]::Max(2, [Math]::Min(8, [Environment]::ProcessorCount))
$arguments = @(
  $Runner,
  "--input", $InputPath,
  "--output", $OutputPath,
  "--language", $Language,
  "--model", $Model,
  "--tokens", $Tokens,
  "--ffmpeg", $Ffmpeg.FullName,
  "--threads", [string]$Threads
)
if (Test-Path -LiteralPath $Vad) {
  $arguments += @("--vad-model", $Vad)
}

try {
  & $Python @arguments
  $code = $LASTEXITCODE
} catch {
  Invoke-WhisperFallback -Reason "exception"
}

if ($code -eq 0) {
  Write-EngineState -Engine "sensevoice" -Fallback $false
  exit 0
}
if ($code -eq 2) {
  # No speech detected. Leave the empty transcript in place and let the plugin
  # apply its own no-speech handling instead of guessing with whisper.
  Write-EngineState -Engine "sensevoice" -Fallback $false -Reason "no-speech"
  if (-not (Test-Path -LiteralPath $OutputPath)) {
    $base = if ($OutputPath.ToLowerInvariant().EndsWith(".txt")) { $OutputPath.Substring(0, $OutputPath.Length - 4) } else { $OutputPath }
    Set-Content -LiteralPath ($base + ".txt") -Value "" -NoNewline -Encoding UTF8
  }
  exit 0
}
Invoke-WhisperFallback -Reason "nonzero-exit"
