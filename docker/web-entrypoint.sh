#!/bin/sh
set -eu

CERT_DIR="/etc/nginx/certs"
CERT_FILE="${CERT_DIR}/tls.crt"
KEY_FILE="${CERT_DIR}/tls.key"
HTTPS_PORT="${WEB_HTTPS_PORT:-8443}"

mkdir -p "${CERT_DIR}"

if [ ! -f "${CERT_FILE}" ] || [ ! -f "${KEY_FILE}" ]; then
    openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
        -keyout "${KEY_FILE}" \
        -out "${CERT_FILE}" \
        -subj "/CN=localhost" \
        -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
        >/dev/null 2>&1
    chmod 600 "${KEY_FILE}"
fi

if [ "${HTTPS_PORT}" = "443" ]; then
    printf 'return 301 https://$host$request_uri;\n' > /etc/nginx/https-redirect.inc
else
    printf 'return 301 https://$host:%s$request_uri;\n' "${HTTPS_PORT}" > /etc/nginx/https-redirect.inc
fi
