# relay-tunnel-host.ps1 - keep the public edge for the relay up.
#
# The relay stays loopback-only and open; this connector is the single way in
# from outside (relay.sajilokhata.app -> 127.0.0.1:43915). cloudflared
# reconnects on its own after a network blip, but it does not come back from a
# crash or a logoff, so something has to restart it. One connector only.
#
# Started at logon from
#   HKCU\Software\Microsoft\Windows\CurrentVersion\Run   (SajiloRelayTunnel)
# for the same reason relay-host.ps1 is PowerShell and not a .vbs: VBScript
# startup items no longer run on Windows 11 26xxx.

$ErrorActionPreference = "SilentlyContinue"

$Root  = Split-Path -Parent $PSScriptRoot
$State = Join-Path $Root "state"
$Log   = Join-Path $State "relay-tunnel.log"
$Lock  = Join-Path $State "relay-tunnel.lock"
$Cf    = "C:\Program Files (x86)\cloudflared\cloudflared.exe"
$Cfg   = Join-Path $PSScriptRoot "relay-tunnel.yml"

function Say([string]$m) {
  Add-Content -Path $Log -Value ("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m)
}

# One host only: a stale lock (dead pid) is simply taken over.
if (Test-Path $Lock) {
  $other = (Get-Content $Lock -Raw).Trim()
  if ($other -and (Get-Process -Id ([int]$other) -ErrorAction SilentlyContinue)) { exit 0 }
}
Set-Content -Path $Lock -Value $PID

Say "tunnel-host: serving relay.sajilokhata.app -> 127.0.0.1:43915 (pid $PID)"
$Out  = Join-Path $State "relay-tunnel.out.log"
$Err  = Join-Path $State "relay-tunnel.err.log"
while ($true) {
  # The config path has no spaces, so the argument list needs no quoting here.
  #
  # Hidden, not -NoNewWindow: a connector sharing this host's console is killed
  # with it, and the edge then answers 530 with nothing in the log to say why.
  # -WindowStyle Hidden + redirection survives the console going away.
  try {
    $p = Start-Process -FilePath $Cf -ArgumentList "--config", $Cfg, "--no-autoupdate", "tunnel", "run", "sajilo-relay" `
      -WindowStyle Hidden -PassThru -Wait -RedirectStandardOutput $Out -RedirectStandardError $Err
    Say ("tunnel-host: cloudflared exited ({0}) - restarting in 10s" -f $p.ExitCode)
  } catch {
    Say ("tunnel-host: could not start cloudflared ({0}) - retrying in 30s" -f $_.Exception.Message)
    Start-Sleep -Seconds 30
    continue
  }
  Start-Sleep -Seconds 10
}
