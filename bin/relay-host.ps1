# relay-host.ps1 - keep a Sajilo relay answering on 43915 when no sajilo
# CLI window is open.
#
# A client such as the Rune app cannot start a process on this machine, so
# something has to be listening before the request arrives. This host watches
# the port and starts the standalone relay the moment nothing answers, so the
# endpoint is always there - after a CLI window closes, within one poll.
#
# It never fights an existing relay: while a sajilo instance owns the port this
# loop only watches. Started at logon from
#   HKCU\Software\Microsoft\Windows\CurrentVersion\Run
# (VBScript startup items no longer run on Windows 11 26xxx, which is why this
# is PowerShell and not the .vbs it replaced.)

$ErrorActionPreference = "SilentlyContinue"

$Root     = Split-Path -Parent $PSScriptRoot
$State    = Join-Path $Root "state"
$Log      = Join-Path $State "relay-host.log"
$Launcher = Join-Path $Root "bin\sajilo.cmd"
$Lock     = Join-Path $State "relay-host.lock"
$Port     = 43915

function Say([string]$m) {
  Add-Content -Path $Log -Value ("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m)
}

function Health {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/relay-health" -TimeoutSec 3 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

# One host only: a stale lock (dead pid) is simply taken over.
if (Test-Path $Lock) {
  $other = (Get-Content $Lock -Raw).Trim()
  if ($other -and (Get-Process -Id ([int]$other) -ErrorAction SilentlyContinue)) { exit 0 }
}
Set-Content -Path $Lock -Value $PID

Say "host: watching http://127.0.0.1:$Port/relay-health (pid $PID)"
while ($true) {
  if (Health) {
    # A sajilo instance is serving. Stay out of its way, but check often: the
    # moment that window closes this host has to own the port again.
    Start-Sleep -Seconds 10
    continue
  }

  # Nothing answered. Give a just-started relay a moment before deciding.
  Start-Sleep -Seconds 3
  if (Health) { continue }

  Say "host: nothing serving on $Port - starting the standalone relay"
  # Inherited legs are poison here: launched from a sajilo shell they make the
  # launcher wire slot 0 twice (proxy and alt both 40005). Clearing them makes
  # it derive the legs from tunnels.env again.
  foreach ($v in 'SAJILO_RELAY_PROXY', 'SAJILO_RELAY_PROXY_SLOT',
                 'SAJILO_RELAY_PROXY_ALT', 'SAJILO_RELAY_PROXY_ALT_SLOT',
                 'SAJILO_RELAY_PROXY_ALTS', 'SAJILO_RELAY_PROXY_ALT_SLOTS',
                 'SAJILO_RELAY_PROXY_RESERVE', 'SAJILO_RELAY_PROXY_RESERVE_SLOT',
                 'SAJILO_TUNNEL_PRIMARY', 'SAJILO_SLOTS_ARE_ALT') {
    Remove-Item "Env:$v" -ErrorAction SilentlyContinue
  }
  # The launcher path has no spaces (C:\Users\...\.sajilo\bin\sajilo.cmd), so
  # the argument list needs no quoting here.
  #
  # Hidden, NOT -NoNewWindow: a child that shares this host's console dies with
  # it. That is what happened at the Nov 30 logon - the relay was still coming
  # up when the console went away, and both the host and the relay vanished
  # without writing a line. Its output goes to a file instead, so it survives
  # whatever happens to this window.
  $out = Join-Path $State "relay-host.out.log"
  $err = Join-Path $State "relay-host.err.log"
  try {
    $p = Start-Process -FilePath "cmd.exe" -ArgumentList "/c", $Launcher, "relay" `
      -WindowStyle Hidden -PassThru -Wait -RedirectStandardOutput $out -RedirectStandardError $err
    Say ("host: relay exited ({0}) - restarting in 10s" -f $p.ExitCode)
  } catch {
    Say ("host: could not start the relay ({0}) - retrying in 30s" -f $_.Exception.Message)
    Start-Sleep -Seconds 30
    continue
  }
  Start-Sleep -Seconds 10
}
