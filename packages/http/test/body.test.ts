import { describe, expect, it, vi } from "vitest";

import { readBodyUpTo } from "@cyspbot/http/body";

describe("bounded body reading", () => {
  it("cancels a pending read on abort even when cancellation rejects", async () => {
    const controller = new AbortController();
    const reason = new Error("read deadline exceeded");
    const cancel = vi.fn(() => Promise.reject(new Error("transport cancellation failed")));
    const body = new ReadableStream<Uint8Array>({ cancel });
    const reading = readBodyUpTo(body, 3, controller.signal);

    controller.abort(reason);

    await expect(reading).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(body.locked).toBe(false);
  });

  it("cancels without reading when the signal is already aborted", async () => {
    const reason = new Error("read deadline exceeded");
    const cancel = vi.fn();
    const pull = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel, pull }, { highWaterMark: 0 });

    await expect(readBodyUpTo(body, 3, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(pull).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
  });

  it("accepts an absent body as empty", async () => {
    await expect(readBodyUpTo(null, 0)).resolves.toEqual({
      bytes: new Uint8Array(),
      ok: true,
    });
  });

  it("assembles chunks in order at the exact byte limit", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0, 255]));
        controller.enqueue(new Uint8Array([3]));
        controller.close();
      },
    });

    await expect(readBodyUpTo(body, 3)).resolves.toEqual({
      bytes: new Uint8Array([0, 255, 3]),
      ok: true,
    });
    expect(body.locked).toBe(false);
  });

  it.each([
    ["resolves", () => Promise.resolve()],
    ["stalls", () => new Promise<void>(() => undefined)],
    ["rejects", () => Promise.reject(new Error("transport cancellation failed"))],
  ] as const)(
    "stops at the first oversized chunk even when cancellation %s",
    async (_name, cancelBody) => {
      const cancel = vi.fn(cancelBody);
      const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
        if (pull.mock.calls.length > 2) throw new Error("read beyond the oversized chunk");
        controller.enqueue(new Uint8Array(2));
      });
      const body = new ReadableStream<Uint8Array>({ cancel, pull }, { highWaterMark: 0 });

      await expect(readBodyUpTo(body, 3)).resolves.toEqual({ ok: false });
      expect(pull).toHaveBeenCalledTimes(2);
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    },
  );
});
