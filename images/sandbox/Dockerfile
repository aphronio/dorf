# Debian's gh (2.46) fails on `gh issue view` since GitHub retired classic Projects, so take GitHub's own build.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS gh
ADD --checksum=sha256:1bbab1a7006c882dcfb729ea48dd592958b0a681b38da26692018f941955266d \
    https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_linux_amd64.tar.gz /gh.tgz
RUN tar -xzf /gh.tgz --strip-components=2 -C /usr/local/bin gh_2.106.1_linux_amd64/bin/gh

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates chromium curl git python3 tini \
 && rm -rf /var/lib/apt/lists/* && mkdir /workspace
# Root in a Sandbox lacks setuid and DAC override, so apt must not hand its dirs to _apt.
RUN echo 'APT::Sandbox::User "root";' > /etc/apt/apt.conf.d/90sandbox \
 && chown -R root:root /var/cache/apt /var/lib/apt
# A placeholder the egress gateway swaps for the real token, so the Sandbox never holds it.
RUN git config --system credential.https://github.com.helper \
  '!f() { echo username=x-access-token; echo password=placeholder; }; f' \
 && git config --system user.name Dorf \
 && git config --system user.email dorf@users.noreply.github.com
COPY --from=pienv pi-env /usr/local/bin/pi-env
COPY --from=gh /usr/local/bin/gh /usr/local/bin/gh
# Browser Harness drives the headless Chromium over CDP; its skill sits where a Thread's skills section finds it.
RUN --mount=from=ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af,source=/uv,target=/usr/local/bin/uv \
    UV_PYTHON_DOWNLOADS=never uv venv -q --python /usr/bin/python3 /opt/browser-harness \
 && VIRTUAL_ENV=/opt/browser-harness uv pip install -q --no-cache browser-harness==0.1.15 \
 && mkdir -p /.agents/skills/browser-harness \
 && /opt/browser-harness/bin/browser-harness skill > /.agents/skills/browser-harness/SKILL.md
COPY browser-harness /usr/local/bin/browser-harness
COPY --from=oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 /usr/local/bin/bun /usr/local/bin/bun
COPY package.json bun.lock /init/
RUN cd /init && bun install --frozen-lockfile --ignore-scripts --production
COPY init.mts /init/init.mts
# gh needs a token to send; the egress gateway replaces it, so the Sandbox never holds the real one.
ENV GH_TOKEN=placeholder \
    SSL_CERT_FILE=/run/ate/egress-trust-bundle/trust-bundle.pem \
    NODE_EXTRA_CA_CERTS=/run/ate/egress-trust-bundle/trust-bundle.pem \
    GIT_SSL_CAINFO=/run/ate/egress-trust-bundle/trust-bundle.pem \
    REQUESTS_CA_BUNDLE=/run/ate/egress-trust-bundle/trust-bundle.pem \
    BU_CDP_URL=http://127.0.0.1:9222
WORKDIR /workspace
# tini reaps orphans, which init.mts as PID 1 would leave as zombies.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/init/init.mts"]
