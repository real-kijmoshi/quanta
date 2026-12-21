# syntax=docker/dockerfile:1

FROM alpine:3.22

ARG TARGETARCH

RUN apk add --no-cache ca-certificates \
 && adduser -D -H -u 10001 quanta \
 && mkdir -p /app /home/quanta /data /backups \
 && chown quanta:quanta /home/quanta /data /backups

# The release workflow builds the two Linux binaries before building the image.
COPY dist/linux-amd64/quanta /tmp/quanta-amd64
COPY dist/linux-arm64/quanta /tmp/quanta-arm64
RUN case "$TARGETARCH" in \
      arm64) mv /tmp/quanta-arm64 /app/quanta && rm -f /tmp/quanta-amd64 ;; \
      *) mv /tmp/quanta-amd64 /app/quanta && rm -f /tmp/quanta-arm64 ;; \
    esac \
 && chmod 755 /app/quanta

WORKDIR /app
ENV HOME=/home/quanta HOST=0.0.0.0 PORT=4173 QUANTA_DATA=/data
VOLUME ["/data"]
EXPOSE 4173
USER quanta
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:4173/health || exit 1
ENTRYPOINT ["/app/quanta"]
CMD ["--foreground"]
