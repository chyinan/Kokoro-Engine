// Keep provider response bodies, request URLs and keys out of UI and saved drafts.
export function connectionHint(error: unknown): string | undefined {
    const message = typeof error === "string" ? error
        : error && typeof error === "object" && "message" in error ? String(error.message) : "";
    if (/invalid.*(?:url|endpoint)|relative url|unsupported (?:protocol|scheme)/i.test(message)) return "address";
    if (/\b401\b|unauthorized|invalid[_ ]api[_ ]key|incorrect api key|missing api key|密钥无效/i.test(message)) return "auth";
    if (/\b403\b|forbidden|permission denied/i.test(message)) return "denied";
    if (/\b402\b|insufficient[_ ](?:quota|balance)|余额不足/i.test(message)) return "quota";
    if (/\b429\b|rate[_ ]limit|too many requests/i.test(message)) return "rate";
    if (/\b404\b|model[_ ]not[_ ]found|model.*does not exist|unknown model/i.test(message)) return "model";
    if (/timed? ?out|超时|\b(408|504)\b/i.test(message)) return "timeout";
    if (/connection refused|error sending request|failed to connect|network error|连接失败|无法连接/i.test(message)) return "offline";
    if (/\b50[023]\b|service unavailable/i.test(message)) return "server";
}

export function validEndpoint(value: string) {
    try {
        const url = new URL(value.trim());
        return (url.protocol === "https:" || url.protocol === "http:") && !!url.hostname && !url.username && !url.password;
    } catch { return false; }
}

export function uniqueModels(models: readonly string[]) {
    return [...new Set(models.map(model => model.trim()).filter(Boolean))];
}

export function providerErrorText(message: string, t: (key: string) => string): string {
    return connectionHint(message) === "auth" ? t("connectionHelp.auth") : message;
}
