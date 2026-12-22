/** A reader that closes the pipe early (`tabhand read <url> | head -3`) is a normal end, not a crash. Any other stream error is thrown as before. */
export function quietOnEpipe(stream: { on(event: "error", fn: (e: NodeJS.ErrnoException) => void): unknown }, exit: (code: number) => void): void {
  stream.on("error", (e) => {
    if (e.code === "EPIPE") exit(0);
    else throw e;
  });
}
