import nodemailer from "nodemailer";

import { mailConfig } from "@/lib/mail-config";

export type Mail = { to: string; subject: string; paragraphs: string[]; action?: MailAction };
export type MailAction = { label: string; url: string };

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function renderMail({ paragraphs, action }: Omit<Mail, "to" | "subject">) {
  const [first, ...rest] = paragraphs;
  const text = [first, ...(action ? [`${action.label}:\n${action.url}`] : []), ...rest].join("\n\n");
  const p = (content: string) => `<p style="margin:0 0 16px">${content}</p>`;
  const html = [
    `<div style="font:16px/1.5 Arial,sans-serif;color:#1f2937;max-width:520px">`,
    p(escapeHtml(first)),
    ...(action
      ? [p(`<a href="${escapeHtml(action.url)}" style="color:#0f766e;font-weight:bold">${escapeHtml(action.label)}</a>`)]
      : []),
    ...rest.map((line) => p(escapeHtml(line))),
    `</div>`,
  ].join("");
  return { text, html };
}

// Sends one mail, or throws. Callers check isMailConfigured() first.
export async function sendMail(mail: Mail): Promise<void> {
  const config = mailConfig();
  if (!config) throw new Error("Mail is not configured");
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    // Port 465 is TLS from the start; the others switch to it with STARTTLS.
    secure: config.port === 465,
    // A name and password never go over an unencrypted connection.
    requireTLS: config.user !== null,
    auth: config.user ? { user: config.user, pass: config.password ?? "" } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  try {
    await transport.sendMail({
      from: config.from,
      to: { name: "", address: mail.to },
      subject: mail.subject,
      ...renderMail(mail),
    });
  } finally {
    transport.close();
  }
}
