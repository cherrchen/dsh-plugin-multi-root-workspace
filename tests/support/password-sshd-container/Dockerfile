FROM debian:13-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server \
    && useradd --create-home --shell /bin/sh pwtest \
    && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub \
    && rm -rf /var/lib/apt/lists/*
COPY sshd_config /etc/ssh/w5-sshd_config
COPY --chmod=0755 entry.sh control.sh command.sh /usr/local/lib/w5/
RUN ln -s /usr/local/lib/w5/control.sh /usr/local/sbin/w5-control
EXPOSE 22
ENTRYPOINT ["/usr/local/lib/w5/entry.sh"]
