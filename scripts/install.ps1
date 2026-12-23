# pi-toolkit installer: links the extensions into ~/.pi/agent and merges the
# decision-model declarations into ~/.pi/agent/models.json.
#
#   scripts\install.ps1            install (idempotent)
#   scripts\install.ps1 -Uninstall remove the extension junctions
#   scripts\install.ps1 -WhatIf    show what would happen
#
# Junctions (no admin rights needed on Windows) keep ONE source of truth: the
# repo. Edit config/*.json in the repo; the gate reads them fresh per call, so
# /reload is enough. models.json must live in ~/.pi/agent because that is where
# pi reads it - we MERGE, never overwrite (PLAN.md §1.3, §4.1).

[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$Repo   = Split-Path -Parent $PSScriptRoot
$Agent  = Join-Path $env:USERPROFILE ".pi\agent"
$ExtDir = Join-Path $Agent "extensions"
$OvrDir = Join-Path $Agent "pi-toolkit"
$Names  = @("policy", "router", "feedback")

function Write-Step($msg) { Write-Host "install: $msg" }

# --- extension junctions -----------------------------------------------------
if (-not (Test-Path $ExtDir)) { New-Item -ItemType Directory -Path $ExtDir | Out-Null }

foreach ($name in $Names) {
  $src  = Join-Path $Repo "extensions\$name"
  $link = Join-Path $ExtDir $name

  if (-not (Test-Path $src)) { throw "missing extension source: $src" }

  if (Test-Path $link) {
    $item = Get-Item $link -Force
    $isJunction = $item.LinkType -eq "Junction"
    $targetsOurs = $isJunction -and (@($item.Target) -contains $src)

    if ($Uninstall) {
      if ($targetsOurs) {
        if ($PSCmdlet.ShouldProcess($link, "remove junction")) {
          # Removing a junction deletes the link, not the repo directory.
          [System.IO.Directory]::Delete($link, $false)
          Write-Step "removed junction $name"
        }
      } else {
        Write-Step "SKIP $name (exists and is not our junction - resolve manually)"
      }
      continue
    }

    if ($targetsOurs) { Write-Step "ok (junction already present): $name"; continue }
    throw "$link already exists and is not a junction to $src - resolve manually (refusing to touch it)"
  }

  if ($PSCmdlet.ShouldProcess($link, "create junction -> $src")) {
    New-Item -ItemType Junction -Path $link -Target $src | Out-Null
    Write-Step "junction: $name -> $src"
  }
}

# --- user override directory (gitignored, optional) --------------------------
if (-not $Uninstall) {
  if (-not (Test-Path $OvrDir)) {
    if ($PSCmdlet.ShouldProcess($OvrDir, "create directory")) {
      New-Item -ItemType Directory -Path $OvrDir | Out-Null
      Write-Step "created override dir: $OvrDir (policy.json / environments.json / session-state.json live here)"
    }
  }
}

# --- models.json merge (NEVER overwrite) -------------------------------------
$srcModels = Join-Path $Repo "config\models.json"
$dstModels = Join-Path $Agent "models.json"

if ($Uninstall) {
  Write-Step "models.json left in place at $dstModels (remove by hand if you want)"
  Write-Step "uninstalled"
  exit 0
}

if (-not (Test-Path $dstModels)) {
  if ($PSCmdlet.ShouldProcess($dstModels, "create from config/models.json")) {
    Copy-Item $srcModels $dstModels
    Write-Step "created $dstModels from config/models.json"
  }
} else {
  if ($PSCmdlet.ShouldProcess($dstModels, "merge decision models")) {
    $src = Get-Content $srcModels -Raw | ConvertFrom-Json
    $dst = Get-Content $dstModels -Raw | ConvertFrom-Json

    if (-not $dst.PSObject.Properties["providers"]) {
      $dst | Add-Member -NotePropertyName "providers" -NotePropertyValue ([pscustomobject]@{})
    }

    foreach ($prov in $src.providers.PSObject.Properties) {
      $pName = $prov.Name
      if (-not $dst.providers.PSObject.Properties[$pName]) {
        $dst.providers | Add-Member -NotePropertyName $pName -NotePropertyValue $prov.Value
        Write-Step "merged provider: $pName (new)"
        continue
      }

      $dstProv = $dst.providers.PSObject.Properties[$pName].Value
      if (-not $dstProv.PSObject.Properties["models"]) {
        $dstProv | Add-Member -NotePropertyName "models" -NotePropertyValue (@())
      }
      # provider-level fields: fill in only what is missing
      foreach ($f in @("name", "baseUrl", "apiKey", "api")) {
        if ($prov.Value.PSObject.Properties[$f] -and -not $dstProv.PSObject.Properties[$f]) {
          $dstProv | Add-Member -NotePropertyName $f -NotePropertyValue $prov.Value.$f
        }
      }
      foreach ($m in @($prov.Value.models)) {
        $mType = "chat"
        if ($m.PSObject.Properties["type"] -and $m.type) { $mType = $m.type }
        $exists = $null
        foreach ($dm in @($dstProv.models)) {
          $dmType = "chat"
          if ($dm.PSObject.Properties["type"] -and $dm.type) { $dmType = $dm.type }
          if ($dm.id -eq $m.id -and $dmType -eq $mType) { $exists = $dm; break }
        }
        if (-not $exists) {
          $dstProv.models = @($dstProv.models) + @($m)
          Write-Step "merged model: $pName/$($m.id)"
        } else {
          Write-Step "ok (already present): $pName/$($m.id)"
        }
      }
    }

    $dst | ConvertTo-Json -Depth 32 | Set-Content $dstModels -Encoding utf8
    Write-Step "wrote $dstModels"
  }
}

Write-Step "done. Start pi and check '/policy status'."
Write-Step "rollout: the gate ships in audit (shadow) posture - collect a week of decisions, review with /calibration, then '/policy posture balanced'."
