export const ADOPT_BRANCH = "bot/openapi-adopt";
export const BASE_BRANCH = "master";
export const BOT_NAME = "github-actions[bot]";
export const BOT_EMAIL =
    "41898282+github-actions[bot]@users.noreply.github.com";

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_SPEC_BYTES = 25 * 1024 * 1024;
export const MAX_TS_BYTES = 2 * 1024 * 1024;
export const MAX_CHANGESET_BYTES = 8 * 1024;
export const MAX_PR_BODY_CHARS = 60_000;

export const SAFE_PATH_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
export const SAFE_TS_FILENAME = /^[A-Za-z0-9_.-]+\.ts$/;
export const GIT_COMMIT_SHA = /^[0-9a-f]{40}$/;
export const AUTO_CHANGESET_PATH_PATTERN =
    /^\.changeset\/openapi-adopt-[0-9a-f]{12}\.md$/;

export const ALLOWED_ALPACA_HOSTS = new Set([
    "api.alpaca.markets",
    "paper-api.alpaca.markets",
    "data.alpaca.markets",
    "data.sandbox.alpaca.markets",
    "stream.data.alpaca.markets",
    "stream.data.sandbox.alpaca.markets",
]);

// Unicode BiDi overrides/isolates (CVE-2021-42574) and ASCII control chars
// except tab/LF/CR.
export const UNSAFE_CONTROL_OR_BIDI =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional security scan for ASCII control and BiDi chars
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

export const TRIAGE_LABELS = [
    {
        name: "openapi-drift",
        color: "0E8A16",
        description: "OpenAPI pin/generated drift adopt",
    },
    {
        name: "openapi-adopt",
        color: "1D76DB",
        description: "Automated OpenAPI adopt PR",
    },
    {
        name: "breaking",
        color: "D93F0B",
        description: "Generated TypeScript SDK compatibility changes detected",
    },
    {
        name: "sdk-build-failure",
        color: "B60205",
        description: "Adopted SDK does not compile or pass verification",
    },
    {
        name: "openapi-adopt-failed",
        color: "B60205",
        description:
            "OpenAPI adoption failed overlay, contract, or codegen checks",
    },
];
