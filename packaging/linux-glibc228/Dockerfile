# Reproducible multi-arch Linux build image targeting glibc 2.28
# for UOS 20, Kylin, Zhaoxin/Phytium (amd64 & aarch64), and Debian 10 workstations (#601).
#
# Base on Ubuntu 22.04 so Tauri v2's compile-time GNOME stack (GLib >= 2.70,
# libwebkit2gtk-4.1-dev) is satisfied, while cargo-zigbuild links SoloMD and
# solomd-mcp strictly against glibc 2.28 symbol versions.
FROM ubuntu:22.04

ARG TARGETARCH
ENV DEBIAN_FRONTEND=noninteractive \
    APPIMAGE_EXTRACT_AND_RUN=1 \
    SOLOMD_GLIBC_VERSION=2.28

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       build-essential binutils curl ca-certificates git perl pkg-config \
       python3 python3-pip libssl-dev libgtk-3-dev libwebkit2gtk-4.1-dev \
       libappindicator3-dev librsvg2-dev patchelf file xz-utils \
       libdbus-1-dev xdg-utils squashfs-tools fuse libfuse2 zsync \
  && rm -rf /var/lib/apt/lists/*

# Install Node.js 20 (matching target arch) + pnpm 10
RUN ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
  && if [ "$ARCH" = "arm64" ]; then \
       NODE_URL="https://nodejs.org/dist/v20.18.0/node-v20.18.0-linux-arm64.tar.xz"; \
     else \
       NODE_URL="https://nodejs.org/dist/v20.18.0/node-v20.18.0-linux-x64.tar.xz"; \
     fi \
  && curl -fsSL "$NODE_URL" | tar -xJ -C /usr/local --strip-components=1 \
  && npm install -g pnpm@10

# Install Rust stable toolchain
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/local/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --default-toolchain stable --profile minimal

# Install cargo-zigbuild + ziglang (prebuilt wheels for both x86_64 and aarch64)
RUN pip3 install --no-cache-dir cargo-zigbuild

WORKDIR /workspace
CMD ["bash"]
