// Bind the endpoint and timeout in the host. Edict supplies the cache validator.
export function conditionalGet(url, timeoutMs = 10_000) {
    return {
        http: {
            async getText(etag) {
                const response = await fetch(url, {
                    headers: etag ? { "If-None-Match": etag } : {},
                    signal: AbortSignal.timeout(timeoutMs),
                });
                const { status, headers } = response;
                if (status === 304 && !etag) throw new Error("unexpected_304");
                return { status, etag: headers.get("etag") ?? "", body: await response.text() };
            },
        },
    };
}
