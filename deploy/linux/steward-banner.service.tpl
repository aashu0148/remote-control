[Unit]
Description=Steward Linux X11 Control Banner & VNC
After=graphical-session.target steward-host.service

[Service]
Type=simple
Environment=DISPLAY=:0
Environment=STEWARD_LOCAL_URL=http://127.0.0.1:8443
Environment=STEWARD_BANNER_TOKEN=__INTERNAL_TOKEN__
ExecStart=/usr/bin/python3 __REPO_ROOT__/native/linux/steward_banner.py
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
