param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$OutputPath,
  [ValidateSet("zh", "en")][string]$Language = "zh"
)

# Native sherpa-onnx SenseVoice runner. The plugin keeps calling transcribe.ps1
# with the same three arguments, so the engine swap stays invisible to it.
# If the native component is unavailable or fails, the Python runner and then
# whisper.cpp are used as fallbacks, in that order.
$SenseVoiceEngineVersion = "sensevoice-native-v1"
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$NativeRoot = Join-Path $Root "sensevoice-native"
$Exe = Join-Path $NativeRoot "bin\sherpa-onnx-vad-with-offline-asr.exe"
$Vad = Join-Path $NativeRoot "models\silero_vad.onnx"
$ModelDir = Join-Path $NativeRoot "models\sensevoice"
$Model = Join-Path $ModelDir "model.int8.onnx"
$Tokens = Join-Path $ModelDir "tokens.txt"
$PythonWrapper = Join-Path $Root "transcribe-sensevoice-python.ps1"
$WhisperWrapper = Join-Path $Root "transcribe-whisper.ps1"

function Get-EngineSidecarPath {
  $base = if ($OutputPath.ToLowerInvariant().EndsWith(".txt")) {
    $OutputPath.Substring(0, $OutputPath.Length - 4)
  } else {
    $OutputPath
  }
  return $base + ".engine.json"
}

function Get-SegmentsSidecarPath {
  $base = if ($OutputPath.ToLowerInvariant().EndsWith(".txt")) {
    $OutputPath.Substring(0, $OutputPath.Length - 4)
  } else {
    $OutputPath
  }
  return $base + ".segments.json"
}

function Write-Utf8NoBom {
  param([string]$Path, [string]$Value)
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Value, $encoding)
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
    Write-Utf8NoBom -Path (Get-EngineSidecarPath) -Value $payload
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

function Invoke-PythonFallback {
  param([string]$Reason = "native-unavailable")
  if (-not (Test-Path -LiteralPath $PythonWrapper)) {
    Invoke-WhisperFallback -Reason $Reason
  }
  Write-EngineState -Engine "sensevoice-python" -Fallback $true -Reason $Reason
  & $PythonWrapper -InputPath $InputPath -OutputPath $OutputPath -Language $Language
  exit $LASTEXITCODE
}

$Ffmpeg = Get-ChildItem -LiteralPath (Join-Path $Root "ffmpeg") -Recurse -File -Filter "ffmpeg.exe" |
  Select-Object -First 1
$NativeReady = (Test-Path -LiteralPath $Exe) -and
  (Test-Path -LiteralPath $Vad) -and
  (Test-Path -LiteralPath $Model) -and
  (Test-Path -LiteralPath $Tokens) -and
  $Ffmpeg
if (-not $NativeReady) {
  if (Test-Path -LiteralPath $PythonWrapper) {
    Invoke-PythonFallback -Reason "native-not-ready"
  }
  Invoke-WhisperFallback -Reason "native-not-ready"
}

$Threads = [Math]::Max(2, [Math]::Min(8, [Environment]::ProcessorCount))
$TempWav = Join-Path ([System.IO.Path]::GetTempPath()) ("wechat-inbox-sensevoice-" + [Guid]::NewGuid().ToString("N") + ".wav")
$StdoutFile = Join-Path ([System.IO.Path]::GetTempPath()) ("wechat-inbox-sensevoice-" + [Guid]::NewGuid().ToString("N") + ".out.txt")
$StderrFile = Join-Path ([System.IO.Path]::GetTempPath()) ("wechat-inbox-sensevoice-" + [Guid]::NewGuid().ToString("N") + ".err.txt")
try {
  & $Ffmpeg.FullName -hide_banner -loglevel error -y -i $InputPath -vn -ac 1 -ar 16000 -sample_fmt s16 $TempWav
  if ($LASTEXITCODE -ne 0) {
    Invoke-PythonFallback -Reason "ffmpeg-failed"
  }

  # sherpa-onnx writes its configuration to stderr even on success. Use
  # Start-Process so Windows PowerShell does not turn that into a terminating
  # NativeCommandError before the exit code is checked.
  $nativeArguments = @(
    "--silero-vad-model=$Vad",
    "--silero-vad-min-silence-duration=0.4",
    "--silero-vad-max-speech-duration=30",
    "--tokens=$Tokens",
    "--sense-voice-model=$Model",
    "--sense-voice-language=$Language",
    "--sense-voice-use-itn=true",
    "--num-threads=$Threads",
    $TempWav
  )
  $process = Start-Process -FilePath $Exe -ArgumentList $nativeArguments -NoNewWindow -Wait -PassThru `
    -RedirectStandardOutput $StdoutFile -RedirectStandardError $StderrFile
  $exitCode = $process.ExitCode
  if ($exitCode -ne 0) {
    Invoke-PythonFallback -Reason "native-exit-$exitCode"
  }
  $lines = if (Test-Path -LiteralPath $StdoutFile) { Get-Content -LiteralPath $StdoutFile -Encoding UTF8 } else { @() }

  $segments = New-Object System.Collections.Generic.List[object]
  foreach ($line in @($lines)) {
    if ($line -match "^\s*([0-9]+(?:\.[0-9]+)?)\s*--\s*([0-9]+(?:\.[0-9]+)?):\s*(.+?)\s*$") {
      $startMs = [int][Math]::Round(([double]$Matches[1]) * 1000)
      $endMs = [int][Math]::Round(([double]$Matches[2]) * 1000)
      $text = $Matches[3].Trim()
      if ($text) {
        $segments.Add([pscustomobject]@{
          startMs = [Math]::Max(0, $startMs)
          endMs = [Math]::Max($startMs, $endMs)
          text = $text
        })
      }
    }
  }

  if ($segments.Count -eq 0) {
    Write-Utf8NoBom -Path $OutputPath -Value ""
    Write-EngineState -Engine "sensevoice" -Fallback $false -Reason "no-speech"
    exit 2
  }

  $text = ($segments | ForEach-Object { $_.text }) -join "`n"
  Write-Utf8NoBom -Path $OutputPath -Value $text
  $segmentPayload = ConvertTo-Json -InputObject @{ segments = $segments.ToArray() } -Depth 5 -Compress
  Write-Utf8NoBom -Path (Get-SegmentsSidecarPath) -Value $segmentPayload
  Write-EngineState -Engine "sensevoice" -Fallback $false
  exit 0
} catch {
  try {
    Add-Content -LiteralPath (Join-Path $Root "sensevoice-native-error.log") `
      -Value ("{0} {1}`n{2}" -f (Get-Date).ToString("o"), $_.Exception.ToString(), $_.ScriptStackTrace) `
      -Encoding UTF8
  } catch {
    # The fallback log is diagnostic only.
  }
  Invoke-PythonFallback -Reason "native-exception"
} finally {
  try {
    foreach ($temporary in @($TempWav, $StdoutFile, $StderrFile)) {
      if ($temporary -and (Test-Path -LiteralPath $temporary)) {
        Remove-Item -LiteralPath $temporary -Force
      }
    }
  } catch {
    # Temporary-file cleanup must not change the transcription result.
  }
}
