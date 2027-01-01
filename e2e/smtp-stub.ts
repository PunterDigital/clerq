// A mail server for tests: takes every mail and keeps it in memory. Run as a
// program it also answers GET /mails?to=<address> with what came in
// (playwright.config.ts starts it); unit tests use startSmtpStub() directly.
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

export type StubMail = { to: string[]; text: string };

// Undoes quoted-printable, so links are in one piece again.
function decode(raw: string): string {
  const bytes = raw
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

export async function startSmtpStub(port = 0) {
  const mails: StubMail[] = [];
  const server = createServer((socket) => {
    let to: string[] = [];
    let data: string | null = null;
    let buffer = "";
    socket.setEncoding("latin1");
    socket.on("error", () => {});
    socket.write("220 stub\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== null) {
          if (line !== ".") {
            data += `${line.replace(/^\.\./, ".")}\r\n`;
            continue;
          }
          mails.push({ to, text: decode(data) });
          to = [];
          data = null;
          socket.write("250 ok\r\n");
          continue;
        }
        const command = line.slice(0, 4).toUpperCase();
        if (command === "RCPT") to.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
        if (command === "DATA") data = "";
        socket.write(command === "DATA" ? "354 go\r\n" : command === "QUIT" ? "221 bye\r\n" : "250 ok\r\n");
        if (command === "QUIT") socket.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    mails,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void startSmtpStub(Number(process.env.SMTP_STUB_PORT)).then(({ mails }) => {
    createHttpServer((req, res) => {
      const to = new URL(req.url ?? "/", "http://stub").searchParams.get("to");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(mails.filter((mail) => !to || mail.to.includes(to))));
    }).listen(Number(process.env.SMTP_STUB_HTTP_PORT), "127.0.0.1");
  });
}
