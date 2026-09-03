#!/bin/bash
# Devbox bootstrap: XFCE desktop reachable over the web, for testing Claude Code
# against the gateway.
#
# Why this shape:
#   CloudFront only proxies HTTP/HTTPS, so plain RDP/VNC on a TCP port cannot go
#   through it. And CloudFront validates origin certificates on HTTPS origins, which
#   rules out serving the desktop over a self-signed cert (what Amazon DCV would give
#   us) without also standing up an ALB with a real certificate. So the desktop is
#   served as plain HTTP inside the VPC and TLS terminates at CloudFront:
#
#     browser --HTTPS--> CloudFront --HTTP (VPC origin)--> nginx :80
#                                                            |  basic auth
#                                                            v
#                                                       websockify :6080 (noVNC)
#                                                            |
#                                                            v
#                                                    TigerVNC :5901 (localhost only)
#                                                            |
#                                                            v
#                                                          XFCE
#
# The basic-auth password is read from Secrets Manager at boot, never baked in here:
# user data is readable by anyone holding ec2:DescribeInstanceAttribute.
set -euxo pipefail
exec > >(tee -a /var/log/devbox-bootstrap.log) 2>&1

echo "=== devbox bootstrap starting $(date -Is) ==="

export DEBIAN_FRONTEND=noninteractive
DESKTOP_USER=dev
VNC_DISPLAY=1
VNC_PORT=5901
NOVNC_PORT=6080

# --- packages ---------------------------------------------------------------
apt-get update -y
apt-get install -y --no-install-recommends \
  xfce4 xfce4-terminal xfce4-goodies dbus-x11 x11-xserver-utils \
  tigervnc-standalone-server tigervnc-common \
  novnc websockify \
  nginx apache2-utils \
  curl ca-certificates git jq unzip less vim \
  fonts-dejavu-core \
  epiphany-browser

# AWS CLI v2 (the apt package is v1 and lags; the gateway setup script and our own
# secret fetch both work better with v2).
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip" -o /tmp/awscliv2.zip
unzip -q /tmp/awscliv2.zip -d /tmp
/tmp/aws/install --update
rm -rf /tmp/awscliv2.zip /tmp/aws

# Node.js 22 — Claude Code needs 18+, and Ubuntu 24.04 ships 18 at best.
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
npm install -g @anthropic-ai/claude-code || echo "WARN: claude-code install failed, retry manually"

# --- desktop user ----------------------------------------------------------
if ! id "$DESKTOP_USER" >/dev/null 2>&1; then
  useradd -m -s /bin/bash "$DESKTOP_USER"
  usermod -aG sudo "$DESKTOP_USER"
  # Passwordless sudo: there is no interactive login password for this user by
  # design (access is gated at nginx and by SSM), so a sudo password would just be
  # an unusable prompt.
  echo "$DESKTOP_USER ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-devbox
  chmod 440 /etc/sudoers.d/90-devbox
fi

# XFCE session for VNC
install -d -o "$DESKTOP_USER" -g "$DESKTOP_USER" -m 700 "/home/$DESKTOP_USER/.vnc"
cat > "/home/$DESKTOP_USER/.vnc/xstartup" <<'XSTARTUP'
#!/bin/sh
unset SESSION_MANAGER
unset DBUS_SESSION_BUS_ADDRESS
exec dbus-launch --exit-with-session startxfce4
XSTARTUP
chmod 755 "/home/$DESKTOP_USER/.vnc/xstartup"
chown "$DESKTOP_USER:$DESKTOP_USER" "/home/$DESKTOP_USER/.vnc/xstartup"

# --- TigerVNC service ------------------------------------------------------
# -localhost yes + -SecurityTypes None: the X server is only reachable from this
# machine, so websockify can attach without a VNC password. Classic VNC auth caps
# passwords at 8 characters, so leaning on it would be weaker than the basic-auth
# gate in front.
cat > /etc/systemd/system/devbox-vnc.service <<VNCUNIT
[Unit]
Description=TigerVNC server for the devbox desktop
After=network.target

[Service]
Type=simple
User=$DESKTOP_USER
WorkingDirectory=/home/$DESKTOP_USER
Environment=HOME=/home/$DESKTOP_USER
ExecStartPre=-/usr/bin/vncserver -kill :$VNC_DISPLAY
ExecStart=/usr/bin/vncserver :$VNC_DISPLAY -fg -localhost yes -SecurityTypes None \\
  -geometry 1920x1080 -depth 24 -xstartup /home/$DESKTOP_USER/.vnc/xstartup
ExecStop=/usr/bin/vncserver -kill :$VNC_DISPLAY
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
VNCUNIT

# --- noVNC / websockify service -------------------------------------------
cat > /etc/systemd/system/devbox-novnc.service <<NOVNCUNIT
[Unit]
Description=websockify bridge serving noVNC
After=devbox-vnc.service
Requires=devbox-vnc.service

[Service]
Type=simple
ExecStart=/usr/bin/websockify --web=/usr/share/novnc 127.0.0.1:$NOVNC_PORT localhost:$VNC_PORT
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
NOVNCUNIT

# --- nginx: basic auth + WebSocket proxy ----------------------------------
# Password comes from Secrets Manager. If the fetch fails we deliberately leave
# nginx down rather than serving an unauthenticated desktop.
REGION="$(curl -fsS -H "X-aws-ec2-metadata-token: $(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')" http://169.254.169.254/latest/meta-data/placement/region)"
BASIC_PW="$(aws secretsmanager get-secret-value --secret-id "${DEVBOX_SECRET_ID}" --region "$REGION" --query SecretString --output text | jq -r '.password')"

if [ -z "$BASIC_PW" ] || [ "$BASIC_PW" = "null" ]; then
  echo "FATAL: could not read the basic-auth password from Secrets Manager; leaving nginx stopped"
  systemctl stop nginx || true
  systemctl disable nginx || true
else
  htpasswd -bc /etc/nginx/.devbox-htpasswd "$DESKTOP_USER" "$BASIC_PW"
  chmod 640 /etc/nginx/.devbox-htpasswd
  chown root:www-data /etc/nginx/.devbox-htpasswd
  unset BASIC_PW

  rm -f /etc/nginx/sites-enabled/default
  cat > /etc/nginx/sites-available/devbox <<'NGINXCONF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80 default_server;
    server_name _;

    # CloudFront's ALL_VIEWER_EXCEPT_HOST_HEADER policy replaces the Host header with
    # the origin's own name, so this instance sees Host: ip-10-x-x-x.ec2.internal.
    # With nginx's default absolute_redirect, that internal name ends up in the
    # Location header and the browser is sent off to an unreachable address. Emitting
    # a relative Location instead lets the browser resolve it against whatever host it
    # actually used (the CloudFront domain).
    absolute_redirect off;
    port_in_redirect off;

    # Health probe for CloudFront/ops. Intentionally unauthenticated and does not
    # reveal anything about the desktop.
    location = /healthz {
        auth_basic off;
        add_header Content-Type text/plain;
        return 200 "ok\n";
    }

    location = / {
        return 302 /vnc.html?autoconnect=1&resize=scale&reconnect=1;
    }

    location / {
        auth_basic "devbox";
        auth_basic_user_file /etc/nginx/.devbox-htpasswd;

        proxy_pass http://127.0.0.1:6080;
        proxy_http_version 1.1;

        # noVNC is a WebSocket app; these three lines are what make the upgrade
        # survive the extra hop.
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;

        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;

        # A desktop session is long-lived and mostly idle between keystrokes.
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}
NGINXCONF
  ln -sf /etc/nginx/sites-available/devbox /etc/nginx/sites-enabled/devbox
  nginx -t
  systemctl enable --now nginx
  systemctl reload nginx
fi

# --- start the desktop ----------------------------------------------------
systemctl daemon-reload
systemctl enable --now devbox-vnc.service
systemctl enable --now devbox-novnc.service

echo "=== devbox bootstrap finished $(date -Is) ==="
systemctl --no-pager --plain is-active devbox-vnc devbox-novnc nginx || true
