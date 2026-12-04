[Unit]
Description=Steward Memory Guardian Watchdog
After=network.target

[Service]
Type=simple
WorkingDirectory=__REPO_ROOT__
Environment=STEWARD_HOME=__STEWARD_HOME__
ExecStart=__NODE_BIN__ __REPO_ROOT__/packages/watchdog/dist/index.js
Restart=always
RestartSec=2
OOMScoreAdjust=-800

[Install]
WantedBy=default.target
