# Rebuild the standalone Windows detector when watermark_scan.py changes.
# The ONNX model is already stored in src-tauri/resources via Git LFS.
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$buildRoot = Join-Path $projectRoot '.build\watermark'
$venvPython = Join-Path $buildRoot 'venv\Scripts\python.exe'
$detectorSource = Join-Path $projectRoot 'src-tauri\src\watermark_scan.py'
$modelPath = Join-Path $projectRoot 'src-tauri\resources\watermark.onnx'
$resourceDir = Join-Path $projectRoot 'src-tauri\resources'

if (-not (Test-Path -LiteralPath $modelPath -PathType Leaf)) {
    throw 'The bundled watermark.onnx model is missing. Fetch Git LFS assets first.'
}
if ((Get-Item -LiteralPath $modelPath).Length -lt 100000000) {
    throw 'The bundled watermark.onnx is an unfetched Git LFS pointer. Run git lfs pull.'
}
if (-not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
    py -3.14 -m venv (Join-Path $buildRoot 'venv')
    if ($LASTEXITCODE -ne 0) { throw 'Could not create Python 3.14 build environment.' }
}

& $venvPython -m pip install --only-binary=:all: `
    onnxruntime-directml==1.24.4 numpy==2.5.5 Pillow==13.0.0 pyinstaller==6.22.3
if ($LASTEXITCODE -ne 0) { throw 'Could not install detector build dependencies.' }

& $venvPython -m PyInstaller --onefile --noconfirm `
    --name watermark-detector `
    --distpath $resourceDir `
    --workpath (Join-Path $buildRoot 'work') `
    --specpath $buildRoot `
    $detectorSource
if ($LASTEXITCODE -ne 0) { throw 'Could not package watermark detector.' }
