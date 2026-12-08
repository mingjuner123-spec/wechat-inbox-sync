param(
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [string]$SourceDir = "",
  [string]$ZipUrl = "",
  [string]$ZipPath = "",
  [string]$ZipSha256 = ""
)

# Installs the SenseVoice-Small int8 native component on Windows from the
# plugin's authorized domestic component package. It never downloads from
# GitHub: without a package the existing whisper component stays active.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Write-Utf8NoBom {
  param([string]$Path, [string]$Value)
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Value, $encoding)
}

function Assert-File {
  param([string]$Path, [Int64]$MinBytes, [string]$Label)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "$Label is missing: $Path"
  }
  $length = (Get-Item -LiteralPath $Path).Length
  if ($length -lt $MinBytes) {
    throw "$Label is incomplete: $length bytes at $Path"
  }
}

function Get-Sha256 {
  param([string]$Path)
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Invoke-Download {
  param([string]$Url, [string]$OutFile, [Int64]$MinBytes, [string]$Label, [string]$ExpectedSha256 = "")
  if ((Test-Path -LiteralPath $OutFile) -and ((Get-Item -LiteralPath $OutFile).Length -ge $MinBytes)) {
    if (-not $ExpectedSha256 -or (Get-Sha256 -Path $OutFile) -eq $ExpectedSha256.ToLowerInvariant()) {
      Write-Host "$Label is cached."
      return
    }
    Remove-Item -LiteralPath $OutFile -Force
  }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutFile) | Out-Null
  Write-Host "Downloading $Label..."
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    & $curl.Source -L --fail --retry 2 --connect-timeout 30 -C - -o $OutFile $Url
    if ($LASTEXITCODE -ne 0) {
      throw "$Label download failed (curl $LASTEXITCODE)."
    }
  } else {
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
  }
  Assert-File -Path $OutFile -MinBytes $MinBytes -Label $Label
  if ($ExpectedSha256 -and (Get-Sha256 -Path $OutFile) -ne $ExpectedSha256.ToLowerInvariant()) {
    throw "$Label SHA256 mismatch."
  }
}

function Test-ExecutableRuns {
  param([string]$Path)
  $stdout = Join-Path $env:TEMP ("sherpa-check-" + [Guid]::NewGuid().ToString("N") + ".out.txt")
  $stderr = Join-Path $env:TEMP ("sherpa-check-" + [Guid]::NewGuid().ToString("N") + ".err.txt")
  try {
    $process = Start-Process -FilePath $Path -ArgumentList @("--help") -NoNewWindow -Wait -PassThru `
      -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    return $process.ExitCode -eq 0
  } catch {
    return $false
  } finally {
    foreach ($temporary in @($stdout, $stderr)) {
      try {
        if (Test-Path -LiteralPath $temporary) {
          Remove-Item -LiteralPath $temporary -Force
        }
      } catch {
        # Self-test cleanup is best-effort.
      }
    }
  }
}

$installRootFull = [System.IO.Path]::GetFullPath($InstallRoot)
$nativeRoot = Join-Path $installRootFull "sensevoice-native"
$binDir = Join-Path $nativeRoot "bin"
$modelDir = Join-Path $nativeRoot "models\sensevoice"
$vadPath = Join-Path $nativeRoot "models\silero_vad.onnx"
$exePath = Join-Path $binDir "sherpa-onnx-vad-with-offline-asr.exe"
$modelPath = Join-Path $modelDir "model.int8.onnx"
$tokensPath = Join-Path $modelDir "tokens.txt"

if ((Test-Path -LiteralPath $exePath) -and (Test-Path -LiteralPath $modelPath) -and
    (Test-Path -LiteralPath $tokensPath) -and (Test-Path -LiteralPath $vadPath)) {
  if (Test-ExecutableRuns -Path $exePath) {
    Write-Host "SenseVoice native component is already installed."
    Write-Host "SENSEVOICE_INSTALL_OK"
    exit 0
  }
}

$cacheRoot = Join-Path $env:TEMP "wechat-inbox-sensevoice-install"
New-Item -ItemType Directory -Force -Path $cacheRoot | Out-Null
$zipFile = Join-Path $cacheRoot "sensevoice-native.zip"

if ($ZipPath -and (Test-Path -LiteralPath $ZipPath)) {
  Write-Host "Using packaged SenseVoice component: $ZipPath"
  $zipFile = $ZipPath
} elseif ($ZipUrl) {
  Invoke-Download -Url $ZipUrl -OutFile $zipFile -MinBytes 100000000 -Label "SenseVoice component package" -ExpectedSha256 $ZipSha256
} else {
  throw "No authorized SenseVoice component package was provided; the existing whisper component stays active."
}

New-Item -ItemType Directory -Force -Path $nativeRoot | Out-Null
Expand-Archive -LiteralPath $zipFile -DestinationPath $nativeRoot -Force

if ($SourceDir) {
  foreach ($name in @("transcribe-sensevoice.ps1", "transcribe-sensevoice-python.ps1")) {
    $sourcePath = Join-Path $SourceDir $name
    if (Test-Path -LiteralPath $sourcePath) {
      Copy-Item -LiteralPath $sourcePath -Destination (Join-Path $installRootFull $name) -Force
    }
  }
}

$transcribePath = Join-Path $installRootFull "transcribe.ps1"
$whisperWrapper = Join-Path $installRootFull "transcribe-whisper.ps1"
$senseWrapper = Join-Path $installRootFull "transcribe-sensevoice.ps1"
if ((Test-Path -LiteralPath $transcribePath) -and -not (Test-Path -LiteralPath $whisperWrapper)) {
  Copy-Item -LiteralPath $transcribePath -Destination $whisperWrapper -Force
}
if (Test-Path -LiteralPath $senseWrapper) {
  Copy-Item -LiteralPath $senseWrapper -Destination $transcribePath -Force
}

if (-not (Test-ExecutableRuns -Path $exePath)) {
  throw "Installed sherpa-onnx runtime did not start."
}
Assert-File -Path $modelPath -MinBytes 100000000 -Label "SenseVoice model" | Out-Null
Assert-File -Path $tokensPath -MinBytes 10000 -Label "SenseVoice tokens" | Out-Null
Assert-File -Path $vadPath -MinBytes 500000 -Label "Silero VAD" | Out-Null

$state = @{
  schema = 1
  engine = "sensevoice-native"
  runtime = "sherpa-onnx-v2.0.3"
  model = "sensevoice-zh-en-ja-ko-yue-int8-2024-07-17"
  installedAt = (Get-Date).ToString("o")
  exe = $exePath
  modelPath = $modelPath
  tokensPath = $tokensPath
  vadPath = $vadPath
} | ConvertTo-Json -Compress
Write-Utf8NoBom -Path (Join-Path $installRootFull "sensevoice-install-state.json") -Value $state
Write-Host "SenseVoice native component installed to $nativeRoot"
Write-Host "SENSEVOICE_INSTALL_OK"
