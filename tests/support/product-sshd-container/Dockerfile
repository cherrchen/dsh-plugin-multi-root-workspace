FROM debian:13-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server curl ca-certificates xz-utils \
    && useradd --create-home --shell /bin/bash --password '*' w5product \
    && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz -o /tmp/node.tar.xz \
    && echo '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb  /tmp/node.tar.xz' | sha256sum -c - \
    && mkdir /opt/node && tar -xJf /tmp/node.tar.xz --strip-components=1 -C /opt/node \
    && rm /tmp/node.tar.xz
COPY --chmod=0755 entry.sh /usr/local/sbin/w5-product-entry
EXPOSE 22
ENTRYPOINT ["/usr/local/sbin/w5-product-entry"]
