import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { renderAgentSkill } from '../scripts/gen-agent-guidance.mjs';

const projectRoot = resolve(import.meta.dirname, '..');

function pendingReleaseMajor(): number {
    const packageJson = JSON.parse(
        readFileSync(resolve(projectRoot, 'package.json'), 'utf8'),
    );
    const currentMajor = Number(packageJson.version.split('.')[0]);
    const changesetDir = resolve(projectRoot, '.changeset');
    const hasPendingMajor = readdirSync(changesetDir)
        .filter((name) => name.endsWith('.md'))
        .some((name) => {
            const source = readFileSync(
                resolve(changesetDir, name),
                'utf8',
            );
            return source.includes(
                '"@alpacahq/alpaca-trade-api": major',
            );
        });
    return currentMajor + (hasPendingMajor ? 1 : 0);
}

describe('canonical documentation', () => {
    it('fails the docs build for unresolved Markdown links', () => {
        const config = readFileSync(
            resolve(projectRoot, 'docs/docusaurus.config.ts'),
            'utf8',
        );

        expect(config).toMatch(/onBrokenMarkdownLinks:\s*["']throw["']/);
    });

    it('keeps the starter dashboard on the pending release major', () => {
        const starterPackage = JSON.parse(
            readFileSync(
                resolve(
                    projectRoot,
                    'skills/starter-dashboard/template/package.json',
                ),
                'utf8',
            ),
        );

        expect(
            starterPackage.dependencies['@alpacahq/alpaca-trade-api'],
        ).toBe(`^${pendingReleaseMajor()}.0.0`);
    });

    it('keeps the starter dashboard stock adjustment aligned with the generated enum array', () => {
        const stockPage = readFileSync(
            resolve(
                projectRoot,
                'skills/starter-dashboard/template/app/stocks/[symbol]/page.tsx',
            ),
            'utf8',
        );

        expect(stockPage).toContain(
            'adjustment: [marketData.StockAdjustment.All]',
        );
        expect(stockPage).not.toContain('adjustment: "all"');
    });

    it('keeps the runtime identity example on the pending release major', () => {
        const runtimeCompatibility = readFileSync(
            resolve(projectRoot, 'docs/docs/runtime-compatibility.md'),
            'utf8',
        );

        expect(runtimeCompatibility).toContain(
            `APCA-NODE/${pendingReleaseMajor()}.0.0`,
        );
    });

    it('routes API bugs to alpacahq/alpaca-api and feature requests to the community', () => {
        const apiBugUrl =
            'https://github.com/alpacahq/alpaca-api/issues/new/choose';
        const routingFiles = [
            'CONTRIBUTING.md',
            'README.md',
            'docs/docs/getting-started.md',
            '.github/ISSUE_TEMPLATE/config.yml',
            '.github/ISSUE_TEMPLATE/bug_report.yaml',
            '.github/ISSUE_TEMPLATE/feature-request.yml',
            '.github/ISSUE_TEMPLATE/question.yaml',
        ];

        for (const file of routingFiles) {
            const text = readFileSync(resolve(projectRoot, file), 'utf8');
            expect(text.toLowerCase()).toContain(apiBugUrl);
            expect(text).not.toContain('platform feature requests');
        }

        for (const file of [
            'CONTRIBUTING.md',
            'README.md',
            'docs/docs/getting-started.md',
            '.github/ISSUE_TEMPLATE/feature-request.yml',
        ]) {
            expect(readFileSync(resolve(projectRoot, file), 'utf8')).toContain(
                'API feature requests, general questions, and dashboard bugs',
            );
        }

        const issueChooser = readFileSync(
            resolve(projectRoot, '.github/ISSUE_TEMPLATE/config.yml'),
            'utf8',
        );
        expect(issueChooser).toContain('name: Alpaca API issue tracker');
        expect(issueChooser).toContain('name: Alpaca Support');
        expect(issueChooser).toContain('url: https://alpaca.markets/support');
        expect(issueChooser).toContain(
            "about: Follow Alpaca's private vulnerability-disclosure process.",
        );
        expect(issueChooser).toContain(
            'about: Request API features and discuss general Alpaca API and platform questions.',
        );
        expect(issueChooser).toContain(
            'about: Request API features and chat with developers and the Alpaca community.',
        );
    });

    it('separates repository, consumer, and docs-site agent guidance', () => {
        const agents = readFileSync(
            resolve(projectRoot, 'AGENTS.md'),
            'utf8',
        );
        const docsReadme = readFileSync(
            resolve(projectRoot, 'docs/README.md'),
            'utf8',
        );

        expect(agents).toMatch(/repository-maintenance guidance/i);
        expect(agents).toContain('LLMS.md');
        expect(agents).toContain('skills/alpaca-trade-api-sdk/SKILL.md');
        expect(agents).toContain('docs/README.md');
        expect(agents).toMatch(
            /LLMS\.md.*authored.*skills\/alpaca-trade-api-sdk\/SKILL\.md.*generated/is,
        );
        expect(agents).toContain('npm run agent:skill');
        expect(agents).toContain('npm run agent:skill:check');
        expect(agents).toMatch(/hand-written.*src/is);
        expect(docsReadme).toContain('npm --prefix docs start');
        expect(docsReadme).toContain('npm --prefix docs run build');
        expect(docsReadme).toContain('docs/docs/api/');
        expect(docsReadme).toContain('docs/docs/examples.md');
        expect(docsReadme).toContain('docs/docs/migrations.md');
        expect(docsReadme).toContain('docs/docs/migration.md');
        expect(docsReadme).toMatch(/do not edit.*generated/is);
    });

    it('keeps packaged LLMS guidance and the installable skill in exact parity', () => {
        const llms = readFileSync(resolve(projectRoot, 'LLMS.md'), 'utf8');
        const skill = readFileSync(
            resolve(projectRoot, 'skills/alpaca-trade-api-sdk/SKILL.md'),
            'utf8',
        );
        const packageJson = JSON.parse(
            readFileSync(resolve(projectRoot, 'package.json'), 'utf8'),
        );
        const readme = readFileSync(
            resolve(projectRoot, 'README.md'),
            'utf8',
        );
        const intro = readFileSync(
            resolve(projectRoot, 'docs/docs/intro.md'),
            'utf8',
        );
        const contributing = readFileSync(
            resolve(projectRoot, 'CONTRIBUTING.md'),
            'utf8',
        );
        const packageVerifier = readFileSync(
            resolve(projectRoot, 'scripts/verify-package.mjs'),
            'utf8',
        );
        const ci = readFileSync(
            resolve(projectRoot, '.github/workflows/ci.yaml'),
            'utf8',
        );
        const skillBody = skill.replace(
            /^---\n[\s\S]*?\n---\n\n?/,
            '',
        );

        expect(skill).toBe(renderAgentSkill(llms));
        expect(skillBody).toBe(llms);
        expect(renderAgentSkill('body\n\n')).toMatch(/\n\nbody\n\n$/);
        expect(readme).toContain('[LLMS.md](./LLMS.md)');
        expect(readme).toContain(
            'npx skills add alpacahq/alpaca-trade-api-js',
        );
        expect(intro).toContain('LLMS.md');
        expect(intro).toContain(
            'npx skills add alpacahq/alpaca-trade-api-js',
        );
        expect(contributing).toContain('docs/README.md');
        expect(contributing).toMatch(
            /LLMS\.md.*authored.*SKILL\.md.*generated/is,
        );
        expect(contributing).toContain('npm run agent:skill');
        expect(contributing).toMatch(
            /hosted guides.*workflows.*API Reference.*discovery.*declarations.*exact signatures/is,
        );
        expect(packageJson.files).toContain('LLMS.md');
        expect(
            packageJson.files.some(
                (entry: string) =>
                    entry === 'AGENTS.md' ||
                    entry === 'docs' ||
                    entry.startsWith('skills'),
            ),
        ).toBe(false);
        expect(packageVerifier).toContain('"LLMS.md"');
        expect(packageVerifier).toContain('"AGENTS.md"');
        expect(packageVerifier).toContain('"skills/"');
        expect(packageVerifier).toContain('"docs/"');
        expect(ci).toContain('npm run agent:skill:check');
        expect(packageJson.scripts['agent:skill']).toBe(
            'node scripts/gen-agent-guidance.mjs',
        );
        expect(packageJson.scripts['agent:skill:check']).toBe(
            'node scripts/gen-agent-guidance.mjs --check',
        );
        for (const guidance of [llms, skillBody]) {
            expect(guidance).toMatch(
                /Packaged `LLMS\.md` and the installable Agent Skill\s+share this exact guidance body/,
            );
            expect(guidance).not.toContain(
                'This file and the installable Agent Skill',
            );
            for (const guide of [
                '/authentication',
                '/resilience',
                '/testing',
                '/runtime-compatibility',
                '/migrations',
                '/migration',
                '/migration-v6',
            ]) {
                expect(guidance).toContain(guide);
            }
            expect(guidance).toContain('clientOrderId');
            expect(guidance).toContain('Never use `parseFloat` blindly');
            expect(guidance).toMatch(
                /Alpaca`?\s+facade.*2 retries.*3 attempts.*eligible idempotent requests/is,
            );
            expect(guidance).toMatch(
                /bare generated `?Configuration`?.*retries.*off.*unless configured/is,
            );
            expect(guidance).toContain('order/trade updates');
            expect(guidance).toMatch(
                /Only `GET`,\s+`HEAD`, `OPTIONS`, and `TRACE` are automatically retried/,
            );
            expect(guidance).toMatch(
                /`POST`, `PATCH`,\s+`PUT`, and `DELETE` are not automatically retried/,
            );
            expect(guidance).toContain(
                '@alpacahq/alpaca-trade-api/testing',
            );
        }
    });

    it('uses the shared Alpaca documentation branding', () => {
        const config = readFileSync(
            resolve(projectRoot, 'docs/docusaurus.config.ts'),
            'utf8',
        );
        const css = readFileSync(
            resolve(projectRoot, 'docs/src/css/custom.css'),
            'utf8',
        );

        expect(config).toContain('Alpaca JavaScript/TypeScript SDK');
        expect(config).toContain('favicon: "img/alpaca-symbol-yellow.png"');
        expect(config).toContain('src: "img/alpaca-symbol-yellow.png"');
        expect(config).toContain('alt: "Alpaca"');
        expect(config).toContain('footer:');
        expect(config).toContain('https://alpaca.markets/docs/');
        expect(config).toContain('https://alpaca.markets/support');
        expect(config).toContain('https://alpaca.markets/security');
        expect(config).toContain('https://alpaca.markets/slack');
        expect(config).toContain('https://forum.alpaca.markets/');
        expect(css).toContain('--ifm-color-primary: #196f6b');
        expect(css).toContain('--ifm-font-family-base: Inter');
        expect(css).not.toContain('#1a73e8');
        expect(css).toContain('[data-theme="dark"]');
        expect(css).toContain('--ifm-color-primary: #39bdb5');
        expect(css).toContain('--ifm-color-primary-darkest: #21928d');
        expect(
            existsSync(
                resolve(
                    projectRoot,
                    'docs/static/img/alpaca-symbol-yellow.png',
                ),
            ),
        ).toBe(true);
    });

    it('preserves advanced public configuration guidance in the canonical guides', () => {
        const authentication = readFileSync(
            resolve(projectRoot, 'docs/docs/authentication.md'),
            'utf8',
        );
        const resilience = readFileSync(
            resolve(projectRoot, 'docs/docs/resilience.md'),
            'utf8',
        );

        expect(authentication).toContain('auth.apiKeyAuth');
        expect(authentication).toContain('trading.TRADING_PAPER_HOST');
        expect(authentication).toContain('trading.TRADING_LIVE_HOST');
        expect(authentication).toContain('marketData.MARKET_DATA_HOST');
        expect(resilience).toContain('maxDelayMs');
        expect(resilience).toContain('retryableStatuses');
        expect(resilience).toContain('respectRetryAfter');
        expect(resilience).toContain('maxConcurrent');
        expect(resilience).toContain(
            'starts before credential resolution and request',
        );
        expect(resilience).toContain(
            'asynchronous API-key or OAuth loading',
        );
        expect(resilience).toContain('init overrides');
        expect(resilience).toContain(
            'first argument for parameterless methods',
        );
        expect(resilience).not.toContain(
            'which is the second argument',
        );
    });

    it('documents terminal-order and curated-reference semantics', () => {
        const trading = readFileSync(
            resolve(projectRoot, 'docs/docs/trading.md'),
            'utf8',
        );
        const marketData = readFileSync(
            resolve(projectRoot, 'docs/docs/market-data.md'),
            'utf8',
        );
        const typesAndValues = readFileSync(
            resolve(projectRoot, 'docs/docs/types-and-values.md'),
            'utf8',
        );

        expect(trading).toContain('const terminalOrder');
        expect(trading).toMatch(/terminalOrder\.status\s*===\s*["']filled["']/);
        expect(trading).toMatch(
            /canceled.*rejected.*expired.*done_for_day|done_for_day.*expired.*rejected.*canceled/s,
        );
        expect(trading).toContain(
            '`done_for_day` only pauses execution until the next trading day',
        );
        expect(trading).toContain('terminal wait outcome');
        expect(trading).toContain('curated');
        expect(trading).toContain('TypeScript declarations');
        expect(marketData).toContain('curated');
        expect(marketData).toContain('TypeScript declarations');
        expect(typesAndValues).toContain('curated');
        expect(typesAndValues).toContain('TypeScript declarations');
    });

    it('documents pure builders and manual market-data normalization', () => {
        const trading = readFileSync(
            resolve(projectRoot, 'docs/docs/trading.md'),
            'utf8',
        );
        const marketData = readFileSync(
            resolve(projectRoot, 'docs/docs/market-data.md'),
            'utf8',
        );

        expect(trading).toContain('orders.buildLimitOrder');
        expect(trading).toContain('postOrder({ createOrderRequest })');
        expect(trading).toMatch(/without.*network.*tests.*inspection.*composition/is);
        expect(marketData).toContain('marketDataShapes.toBarsBySymbol');
        expect(marketData).toContain('marketDataShapes.toTradesBySymbol');
        expect(marketData).toContain('marketDataShapes.toQuotesBySymbol');
        expect(marketData).toContain('const alpaca = new Alpaca');
        expect(marketData).toMatch(/generated endpoints.*canonical/is);
    });

    it('documents advanced generic pagination behavior', () => {
        const pagination = readFileSync(
            resolve(projectRoot, 'docs/docs/pagination.md'),
            'utf8',
        );

        expect(pagination).not.toContain(
            'same shape across every paginated endpoint',
        );
        expect(pagination).toMatch(/symbol-keyed arrays/i);
        expect(pagination).toMatch(/symbol-keyed objects/i);
        expect(pagination).toMatch(/top-level arrays/i);
        expect(pagination).toMatch(/corporate-action envelope/i);
        expect(pagination).toContain('pagination.paginateCursor');
        expect(pagination).toContain('pagination.collectCursor');
        expect(pagination).toContain('pagination.collectBySymbol');
        expect(pagination).toContain('pagination.chunk');
        expect(pagination).toContain('pagination.mapConcurrent');
        expect(pagination).toContain('const cursorOptions:');
        expect(pagination).toContain('const fetchBarsPage:');
        expect(pagination).toContain('data: response.bars ?? {}');
        expect(pagination).toContain('const bigList =');
        expect(pagination).toContain('const start = new Date');
        expect(pagination).toMatch(/paginateCursor.*backpressure|backpressure.*paginateCursor/is);
        expect(pagination).toMatch(/collectCursor.*maxItems/is);
        expect(pagination).toMatch(/collectBySymbol.*maxPerSymbol/is);
        expect(pagination).toMatch(/mapConcurrent.*input\s+order.*in\s+flight/is);
    });

    it('documents actionable API and transport error handling', () => {
        const resilience = readFileSync(
            resolve(projectRoot, 'docs/docs/resilience.md'),
            'utf8',
        );

        expect(resilience).toContain('error instanceof ApiError');
        expect(resilience).toContain('error instanceof FetchError');
        expect(resilience).toContain('orders.buildMarketOrder');
        expect(resilience).toContain('const createOrderRequest =');
        for (const field of ['status', 'code', 'message', 'requestId', 'rateLimit']) {
            expect(resilience).toContain(`error.${field}`);
        }
        expect(resilience).toMatch(/transport.*ambiguous.*reconcile.*before.*resubmitt/is);
        expect(resilience).toMatch(/Error.*DOMException.*cause.*primitive.*AbortError/is);
    });

    it('documents retry defaults, abort signals, and abort reasons', () => {
        const resilience = readFileSync(
            resolve(projectRoot, 'docs/docs/resilience.md'),
            'utf8',
        );

        expect(resilience).toMatch(
            /Retry-After.*replaces.*computed.*backoff.*capped.*maxDelayMs/is,
        );
        expect(resilience).toMatch(
            /facade.*default.*bare.*generated.*retries.*off/is,
        );
        expect(resilience).toContain('{ signal: controller.signal }');
        expect(resilience).toMatch(
            /default abort.*AbortError.*Error.*DOMException.*cause.*primitive.*AbortError/is,
        );
    });

    it('documents the supported trading stream and safe initial subscription', () => {
        const streaming = readFileSync(
            resolve(projectRoot, 'docs/docs/streaming.md'),
            'utf8',
        );
        const subscribe = streaming.indexOf('updates.subscribeTradeUpdates();');
        const connect = streaming.indexOf('updates.connect();');

        expect(streaming).toContain('order/trade updates');
        expect(streaming).not.toContain('order/account updates');
        expect(subscribe).toBeGreaterThan(-1);
        expect(connect).toBeGreaterThan(subscribe);
        expect(streaming).toMatch(/curated.*Streaming API Reference/is);
        expect(streaming).toContain('onEventFailure');
        expect(streaming).toContain('`onEventFailure` is synchronous and is not awaited');
        expect(streaming).toContain('deserializationFailure: "terminate"');
        expect(streaming).toContain('maxConsecutiveEventFailures');
        expect(streaming).toContain('most recently delivered or skipped message');
        for (const file of [
            'README.md',
            'docs/docs/streaming.md',
            'docs/docs/trading.md',
            'docs/docs/market-data.md',
            'skills/alpaca-trade-api-sdk/SKILL.md',
        ]) {
            expect(readFileSync(resolve(projectRoot, file), 'utf8'), file).toContain(
                'onEventFailure',
            );
        }
    });

    it('keeps SDK skill guidance precise about trading streams and retry defaults', () => {
        const skill = readFileSync(
            resolve(projectRoot, 'skills/alpaca-trade-api-sdk/SKILL.md'),
            'utf8',
        );
        const tradingStream = skill.slice(
            skill.indexOf('const updates = alpaca.trading.stream();'),
            skill.indexOf('Every stream also exposes'),
        );

        expect(skill).toContain('order/trade updates');
        expect(skill).not.toContain('order/account updates');
        expect(skill).toContain('onEventFailure');
        expect(skill).toContain('deserializationFailure: "terminate"');
        expect(tradingStream.indexOf('updates.subscribeTradeUpdates();')).toBeGreaterThan(-1);
        expect(tradingStream.indexOf('updates.connect();')).toBeGreaterThan(
            tradingStream.indexOf('updates.subscribeTradeUpdates();'),
        );
        expect(tradingStream).not.toMatch(/onConnect\([^)]*subscribeTradeUpdates/s);
        expect(skill).toMatch(
            /Alpaca`?\s+facade.*2 retries.*3 attempts.*eligible idempotent requests/is,
        );
        expect(skill).toMatch(
            /bare generated Configuration.*retries.*off.*unless configured/is,
        );
    });

    it('keeps the runnable trading bot subscription safe and accurately described', () => {
        const example = readFileSync(
            resolve(projectRoot, 'examples/trading-bot.ts'),
            'utf8',
        );
        const readme = readFileSync(
            resolve(projectRoot, 'examples/README.md'),
            'utf8',
        );
        const subscribe = example.indexOf('updates.subscribeTradeUpdates();');
        const connect = example.indexOf('updates.connect();');

        expect(example).toContain('order/trade updates');
        expect(example).not.toContain('order/account updates');
        expect(readme).toContain('order/trade updates');
        expect(readme).not.toContain('order/account updates');
        expect(subscribe).toBeGreaterThan(-1);
        expect(connect).toBeGreaterThan(subscribe);
        expect(example).not.toContain('await updates.connect();');
        expect(example).not.toMatch(/onConnect\([^)]*subscribeTradeUpdates/s);
    });

    it('documents low-level base paths and lossless unsafe integers', () => {
        const authentication = readFileSync(
            resolve(projectRoot, 'docs/docs/authentication.md'),
            'utf8',
        );
        const marketData = readFileSync(
            resolve(projectRoot, 'docs/docs/market-data.md'),
            'utf8',
        );

        expect(authentication).toMatch(
            /basePath.*low-level.*Configuration.*not.*Alpaca.*option/is,
        );
        expect(marketData).toMatch(
            /lossless.*parser.*any integer.*beyond.*2\^53.*string/is,
        );
        expect(marketData).toMatch(/IDs.*idRaw.*normalization/is);
    });

    it('requires paper credentials before the first call', () => {
        const gettingStarted = readFileSync(
            resolve(projectRoot, 'docs/docs/getting-started.md'),
            'utf8',
        );
        const firstCall = gettingStarted.indexOf('## Your first call');
        const credentials = gettingStarted.search(/paper\s+credentials/);

        expect(credentials).toBeGreaterThan(-1);
        expect(credentials).toBeLessThan(firstCall);
        expect(gettingStarted).toContain(
            'https://docs.alpaca.markets/docs/paper-trading',
        );
        expect(gettingStarted).toContain('export APCA_API_KEY_ID=');
        expect(gettingStarted).toContain('export APCA_API_SECRET_KEY=');
    });

    it('lists canonical guides in sidebar order in the README', () => {
        const readme = readFileSync(resolve(projectRoot, 'README.md'), 'utf8');
        const documentation = readme.slice(
            readme.indexOf('## Documentation'),
            readme.indexOf('## Build from source'),
        );
        const linkTitles = [...documentation.matchAll(/^- \[([^\]]+)\]\(/gm)].map(
            ([, title]) => title,
        );

        expect(linkTitles).toEqual([
            'Getting started',
            'Trading',
            'Market data',
            'Streaming',
            'Authentication',
            'Resilience & configuration',
            'Pagination',
            'Values & types',
            'Testing your integration',
            'Runtime & module compatibility',
            'Examples',
            'Migration from 3.x',
            'Migration overview',
            'Migration from 4.x to 5.0',
            'Migration from 5.x to 6.0',
            'API reference',
        ]);
        expect(readme).toMatch(
            /maps(?:\s*>\s*)?common 3\.x calls and workflows/,
        );
        expect(
            documentation.indexOf('[Migration from 3.x]'),
        ).toBeLessThan(documentation.indexOf('[Migration overview]'));
        expect(readme).toContain('[Migration from 4.x to 5.0]');
        expect(readme).toContain('[Migration from 5.x to 6.0]');
        expect(readme).not.toContain('maps every endpoint old → new');
    });
});
