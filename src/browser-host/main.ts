#!/usr/bin/env node
import { createInterface } from "node:readline";
import { browserNowIso } from "./clock.ts";
import { parseBrowserHostArgs } from "./config.ts";
import { BrowserHost, stderrLogger } from "./host.ts";
import {
  dispatchHostRequest,
  helloMessage,
  parseBrowserHostClientMessage,
  serializeBrowserHostHostMessage,
  setupMessage,
} from "./protocol.ts";

async function writeLine(line: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${line}\n`, (error) => (error ? reject(error) : resolve()));
  });
}

async function main(): Promise<void> {
  const config = parseBrowserHostArgs(process.argv.slice(2), process.env);
  const host = new BrowserHost({ config });
  const started = await host.start();
  if (started.setup) {
    await writeLine(
      `${serializeBrowserHostHostMessage(helloMessage(started.hello))}\n${serializeBrowserHostHostMessage(setupMessage(started.setup))}`,
    );
    stderrLogger.warn("browser_host.setup_required", {
      need: started.setup.need,
      command: started.setup.command,
    });
    await host.close().catch(() => undefined);
    process.exitCode = 0;
    return;
  }
  await writeLine(serializeBrowserHostHostMessage(helloMessage(started.hello)));

  let shuttingDown = false;
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      await host.close().catch((cause) => {
        stderrLogger.error("browser_host.close_failed", {
          message: cause instanceof Error ? cause.message : String(cause),
        });
      });
    })();
    return shutdownPromise;
  };

  const onSignal = (signal: NodeJS.Signals) => {
    stderrLogger.info("browser_host.shutdown", { signal });
    void shutdown().finally(() => {
      process.removeListener("SIGTERM", onTerm);
      process.removeListener("SIGINT", onInt);
      process.exit(0);
    });
  };
  const onTerm = () => onSignal("SIGTERM");
  const onInt = () => onSignal("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (shuttingDown) return;
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let message;
    try {
      message = parseBrowserHostClientMessage(trimmed);
    } catch (cause) {
      stderrLogger.error("browser_host.invalid_message", {
        message: cause instanceof Error ? cause.message : String(cause),
      });
      return;
    }
    if (message.type === "shutdown") {
      void shutdown().finally(() => {
        rl.close();
        process.exit(0);
      });
      return;
    }
    void dispatchHostRequest(host, message.request)
      .then((response) =>
        writeLine(serializeBrowserHostHostMessage({ type: "response", response })),
      )
      .catch((cause) => {
        stderrLogger.error("browser_host.write_failed", {
          message: cause instanceof Error ? cause.message : String(cause),
        });
      });
  });
  rl.on("close", () => {
    if (shuttingDown) return;
    void shutdown().finally(() => process.exit(0));
  });
}

main().catch((cause) => {
  process.stderr.write(
    `${JSON.stringify({
      at: browserNowIso(),
      level: "error",
      event: "browser_host.fatal",
      message: cause instanceof Error ? cause.message : String(cause),
    })}\n`,
  );
  process.exitCode = 1;
});
