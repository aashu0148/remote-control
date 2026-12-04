<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.steward.banner</string>
  <key>ProgramArguments</key>
  <array>
    <string>__REPO_ROOT__/native/macos/bin/steward-banner</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>STEWARD_LOCAL_URL</key>
    <string>http://127.0.0.1:8443</string>
    <key>STEWARD_BANNER_TOKEN</key>
    <string>__INTERNAL_TOKEN__</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
