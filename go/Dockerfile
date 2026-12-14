# syntax=docker/dockerfile:1.7
# The Guard API image. Build context is go/: docker build -f go/Dockerfile go
FROM golang:1.27.1-alpine AS builder

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/guard-api ./cmd/guard-api


FROM alpine:3.24.1

RUN apk add --no-cache ca-certificates && adduser -D -H -u 10001 guard
COPY --from=builder /out/guard-api /usr/local/bin/guard-api
USER guard

ENV GUARD_API_LISTEN=:8090
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8090/health >/dev/null || exit 1

ENTRYPOINT ["guard-api"]
