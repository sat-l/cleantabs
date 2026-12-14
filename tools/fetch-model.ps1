# Downloads the on-device AI model cleantabs uses (all-MiniLM-L6-v2, int8, ~23 MB) from Hugging Face
# into models\all-MiniLM-L6-v2\. Run once from PowerShell:
#     powershell -ExecutionPolicy Bypass -File tools\fetch-model.ps1
# After this, cleantabs never goes online: the model is loaded from the extension folder.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $root "models\all-MiniLM-L6-v2"
New-Item -ItemType Directory -Force -Path $dest | Out-Null

function Get-File($urls, $out) {
  foreach ($u in $urls) {
    try {
      Write-Host "Downloading $u"
      Invoke-WebRequest -Uri $u -OutFile $out -UseBasicParsing
      return
    } catch { Write-Host "  failed: $($_.Exception.Message)" }
  }
  throw "Could not download $out"
}

Get-File @(
  "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model_quantized.onnx"
) (Join-Path $dest "model_quantized.onnx")

Get-File @(
  "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/vocab.txt",
  "https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/main/vocab.txt"
) (Join-Path $dest "vocab.txt")

Get-ChildItem $dest | ForEach-Object { "{0,-24} {1,10:N0} bytes  sha256 {2}" -f $_.Name, $_.Length, (Get-FileHash $_.FullName -Algorithm SHA256).Hash }
Write-Host "`nDone. Reload cleantabs in chrome://extensions or edge://extensions."
