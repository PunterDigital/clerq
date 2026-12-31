// A response body made of chunks that are only produced when the client is ready
// for the next one, so a large download never sits in memory as a whole (#7282).
export function streamChunks(
  chunks: AsyncGenerator<Uint8Array | string, void, void>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await chunks.next();
          if (done) controller.close();
          else controller.enqueue(typeof value === "string" ? encoder.encode(value) : value);
        } catch (error) {
          // The response has started, so all the client sees is a failed
          // download. Keep the reason in the server's log.
          console.error("Download stopped half way:", error);
          throw error;
        }
      },
      async cancel() {
        await chunks.return();
      },
    },
    { highWaterMark: 0 },
  );
}
