[Unit]
Description=Steward Personal Home Operator Host Daemon
After=network-online.target graphical-session.target
Wants=steward-watchdog.service

[Service]
Type=simple
WorkingDirectory=__REPO_ROOT__
Environment=DISPLAY=:0
Environment=STEWARD_HOME=__STEWARD_HOME__
Environment=STEWARD_REPO_ROOT=__REPO_ROOT__
ExecStart=__NODE_BIN__ __REPO_ROOT__/packages/host/dist/index.js
Restart=on-failure
RestartSec=3
OOMScoreAdjust=-500

[Install]
WantedBy=default.target
