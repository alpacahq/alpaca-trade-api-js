import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { RateLimiter } from '../src/rate-limit';

describe('RateLimiter - request rate', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('allows up to maxRequests immediately, then queues until refill', async () => {
        const limiter = new RateLimiter({ maxRequests: 2, intervalMs: 1000 });
        const order: number[] = [];

        const p1 = limiter.acquire().then(() => order.push(1));
        const p2 = limiter.acquire().then(() => order.push(2));
        const p3 = limiter.acquire().then(() => order.push(3));

        // First two have tokens; third must wait for a refill.
        await Promise.resolve();
        await p1;
        await p2;
        expect(order).toEqual([1, 2]);

        // Refill rate is 2 tokens / 1000ms = 1 token / 500ms.
        await vi.advanceTimersByTimeAsync(500);
        await p3;
        expect(order).toEqual([1, 2, 3]);
    });

    it('preserves FIFO order across refills', async () => {
        const limiter = new RateLimiter({ maxRequests: 1, intervalMs: 1000 });
        const order: number[] = [];

        await limiter.acquire().then(() => order.push(0)); // consumes the only token

        const pending = [1, 2, 3].map((n) => limiter.acquire().then(() => order.push(n)));

        await vi.advanceTimersByTimeAsync(1000); // +1 token
        await pending[0];
        await vi.advanceTimersByTimeAsync(1000); // +1 token
        await pending[1];
        await vi.advanceTimersByTimeAsync(1000); // +1 token
        await pending[2];

        expect(order).toEqual([0, 1, 2, 3]);
    });
});

describe('RateLimiter - concurrency cap', () => {
    it('holds further acquisitions until a slot is released', async () => {
        // Plenty of rate budget; the bottleneck is maxConcurrent.
        const limiter = new RateLimiter({ maxRequests: 100, intervalMs: 1000, maxConcurrent: 1 });
        const order: string[] = [];

        const release1 = await limiter.acquire();
        order.push('a-acquired');

        let release2: (() => void) | undefined;
        const p2 = limiter.acquire().then((r) => {
            release2 = r;
            order.push('b-acquired');
        });

        // b cannot proceed while a holds the single slot.
        await Promise.resolve();
        expect(order).toEqual(['a-acquired']);

        release1();
        await p2;
        expect(order).toEqual(['a-acquired', 'b-acquired']);
        release2?.();
    });
});

describe('RateLimiter - abort', () => {
    it('rejects a queued waiter when its signal aborts', async () => {
        const limiter = new RateLimiter({ maxRequests: 1, intervalMs: 60_000 });
        await limiter.acquire(); // exhaust the bucket

        const controller = new AbortController();
        const pending = limiter.acquire(controller.signal);
        controller.abort();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('rejects immediately if the signal is already aborted', async () => {
        const limiter = new RateLimiter({ maxRequests: 5, intervalMs: 1000 });
        const controller = new AbortController();
        controller.abort();
        await expect(limiter.acquire(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    });
});

describe('RateLimiter - process lifetime', () => {
    it('holds the process open with a ref\'d timer until every queued caller has aborted', async () => {
        const limiter = new RateLimiter({ maxRequests: 1, intervalMs: 60_000 });
        await limiter.acquire();

        const setSpy = vi.spyOn(globalThis, 'setTimeout');
        const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
        try {
            const first = new AbortController();
            const second = new AbortController();
            const p1 = limiter.acquire(first.signal);
            const timer = setSpy.mock.results[0]?.value as NodeJS.Timeout;
            const p2 = limiter.acquire(second.signal);

            // An unref'd timer would let Node exit before the callers are served.
            expect(timer.hasRef()).toBe(true);

            first.abort();
            await expect(p1).rejects.toBeInstanceOf(Error);
            expect(clearSpy).not.toHaveBeenCalledWith(timer); // the second caller still needs it

            second.abort();
            await expect(p2).rejects.toBeInstanceOf(Error);
            expect(clearSpy).toHaveBeenCalledWith(timer);
        } finally {
            setSpy.mockRestore();
            clearSpy.mockRestore();
        }
    });

    describe('with fake timers', () => {
        beforeEach(() => {
            vi.useFakeTimers();
            vi.setSystemTime(0);
        });
        afterEach(() => {
            vi.useRealTimers();
        });

        it('only has a timer while a caller is queued for a refill', async () => {
            const limiter = new RateLimiter({ maxRequests: 1, intervalMs: 1000 });
            await limiter.acquire();
            expect(vi.getTimerCount()).toBe(0);

            const queued = limiter.acquire();
            expect(vi.getTimerCount()).toBe(1);

            await vi.advanceTimersByTimeAsync(1000);
            await queued;
            expect(vi.getTimerCount()).toBe(0);
        });

        it('serves new callers after an aborted queue cleared the refill timer', async () => {
            const limiter = new RateLimiter({ maxRequests: 1, intervalMs: 1000 });
            await limiter.acquire();

            const controller = new AbortController();
            const aborted = limiter.acquire(controller.signal);
            controller.abort();
            await expect(aborted).rejects.toBeInstanceOf(Error);
            expect(vi.getTimerCount()).toBe(0);

            const next = limiter.acquire();
            await vi.advanceTimersByTimeAsync(1000);
            await expect(next).resolves.toBeTypeOf('function');
        });

        it('drops the timer when a release serves the last caller after a clock jump', async () => {
            const limiter = new RateLimiter({ maxRequests: 1, intervalMs: 60_000 });
            const release = await limiter.acquire();
            const queued = limiter.acquire();
            expect(vi.getTimerCount()).toBe(1);

            // The wall clock moves on (sleep, NTP step) but the timer does not.
            vi.setSystemTime(60_000);
            release();
            await queued;
            expect(vi.getTimerCount()).toBe(0);
        });

        it('resumes refilling after the wall clock steps backward', async () => {
            vi.setSystemTime(100_000);
            const limiter = new RateLimiter({ maxRequests: 1, intervalMs: 1000 });
            await limiter.acquire();

            // Simulate an NTP step backward of 60 seconds.
            vi.setSystemTime(40_000);
            const queued = limiter.acquire();

            await vi.advanceTimersByTimeAsync(1000);
            await expect(queued).resolves.toBeTypeOf('function');
            expect(vi.getTimerCount()).toBe(0);
        });
    });

    it('rejects non-finite maxRequests and intervalMs instead of stalling', () => {
        expect(() => new RateLimiter({ maxRequests: Number.NaN })).toThrow(RangeError);
        expect(() => new RateLimiter({ maxRequests: Number.POSITIVE_INFINITY })).toThrow(RangeError);
        expect(() => new RateLimiter({ intervalMs: Number.NaN })).toThrow(RangeError);
        expect(() => new RateLimiter({ intervalMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    });
});
