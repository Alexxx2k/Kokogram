FROM nginx:1.27-alpine

RUN apk add --no-cache openssl

COPY docker/web-entrypoint.sh /docker-entrypoint.d/25-kokogram-tls.sh
RUN sed -i 's/\r$//' /docker-entrypoint.d/25-kokogram-tls.sh \
    && chmod +x /docker-entrypoint.d/25-kokogram-tls.sh

EXPOSE 80 443
