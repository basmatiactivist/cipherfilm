# Caddy with the Cloudflare DNS module: gets Let's Encrypt certificates through the DNS check, so the server never
# has to be reachable from the internet.
FROM caddy:2.11.9-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b AS build
RUN xcaddy build --with github.com/caddy-dns/cloudflare@v0.2.4

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
COPY --from=build /usr/bin/caddy /usr/bin/caddy
# it only listens on 4443 and runs with no capabilities at all; a file capability would stop it from starting
RUN setcap -r /usr/bin/caddy
# and not as root: tailscaled lets this uid fetch certificates (TS_PERMIT_CERT_UID in compose.domain.yaml), nothing more
USER 10001:10001
