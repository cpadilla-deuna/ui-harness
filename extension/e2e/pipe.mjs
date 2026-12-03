// Chrome 137+ ignores --load-extension: the extension is loaded over CDP
// (Extensions.loadUnpacked), which only exists on the pipe transport.
import { spawn } from "node:child_process";

export function launchChrome({ chromePath, extensionPath, userDataDir, port, url }) {
  const child = spawn(
    chromePath,
    [
      "--headless=new",
      "--remote-debugging-pipe",
      `--remote-debugging-port=${port}`,
      "--enable-unsafe-extension-debugging",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      url,
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );

  const write = child.stdio[3];
  const read = child.stdio[4];
  const pending = new Map();
  let id = 0;
  let buffer = Buffer.alloc(0);

  read.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    let end;
    while ((end = buffer.indexOf(0)) !== -1) {
      const message = JSON.parse(buffer.subarray(0, end).toString());
      buffer = buffer.subarray(end + 1);
      const call = pending.get(message.id);
      if (!call) continue;
      pending.delete(message.id);
      message.error ? call.reject(new Error(message.error.message)) : call.resolve(message.result);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const callId = ++id;
      pending.set(callId, { resolve, reject });
      write.write(JSON.stringify({ id: callId, method, params }) + "\0");
    });

  return { child, send, loadExtension: () => send("Extensions.loadUnpacked", { path: extensionPath }) };
}
