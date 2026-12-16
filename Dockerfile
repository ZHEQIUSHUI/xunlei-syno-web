# syntax=docker/dockerfile:1
ARG GO_IMAGE=golang:1.22-alpine

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS builder
ARG TARGETOS=linux
ARG TARGETARCH=amd64

WORKDIR /src
COPY go.mod ./
COPY . .
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /out/xunlei-web .

FROM scratch
COPY --from=builder /out/xunlei-web /app/xunlei-web

ENV PORT=2345 \
    DATA_DIR=/app/data \
    XUNLEI_SOCK=/run/xunlei/pan-xunlei-com.sock \
    TZ=Asia/Shanghai

VOLUME ["/app/data"]
EXPOSE 2345

ENTRYPOINT ["/app/xunlei-web"]
