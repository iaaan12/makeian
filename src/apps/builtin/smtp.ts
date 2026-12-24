import nodemailer from "nodemailer";
import { defineApp, defineModule } from "../sdk";

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

export const smtpApp = defineApp({
  manifest: {
    id: "smtp",
    name: "SMTP Email",
    version: "1.0.0",
    description: "Send email through any SMTP server.",
    auth: [{ type: "none", label: "No SMTP auth" }, { type: "basic", label: "SMTP username/password" }],
    connectionFields: [
      { name: "host", label: "Host", type: "string", required: true },
      { name: "port", label: "Port", type: "number", required: true, default: 587 },
      { name: "secure", label: "TLS from connect", type: "boolean", default: false },
      { name: "allowInsecure", label: "Allow insecure remote SMTP", type: "boolean", default: false, description: "Only enable for a server you trust. Loopback SMTP is allowed without TLS for local testing." },
      { name: "from", label: "Default From", type: "string" },
    ],
    modules: [{
      id: "send",
      name: "Send email",
      kind: "action",
      connection: "required",
      connectionAuth: ["none", "basic"],
      input: [
        { name: "from", label: "From", type: "string" },
        { name: "to", label: "To", type: "string", required: true },
        { name: "subject", label: "Subject", type: "string", required: true },
        { name: "text", label: "Text", type: "string", multiline: true },
        { name: "html", label: "HTML", type: "string", multiline: true },
      ],
      output: [{ name: "messageId", label: "Message ID", type: "string" }, { name: "accepted", label: "Accepted", type: "array" }],
    }],
  },
  modules: {
    send: defineModule({ id: "send", name: "Send email", kind: "action", connection: "required", connectionAuth: ["none", "basic"] }, async ({ parameters, connection }) => {
      if (!connection) throw new Error("SMTP module requires a connection");
      const host = String(connection.settings.host ?? "");
      const secure = connection.settings.secure === true;
      const authenticated = connection.authType === "basic";
      const requireTLS = authenticated && !secure && !isLoopbackHost(host) && connection.settings.allowInsecure !== true;
      const transporter = nodemailer.createTransport({
        host,
        port: Number(connection.settings.port ?? 587),
        secure,
        requireTLS,
        auth: authenticated ? {
          user: String(connection.credentials.username ?? ""),
          pass: String(connection.credentials.password ?? ""),
        } : undefined,
      });
      const info = await transporter.sendMail({
        from: String(parameters.from ?? connection.settings.from ?? ""),
        to: String(parameters.to ?? ""),
        subject: String(parameters.subject ?? ""),
        text: parameters.text === undefined ? undefined : String(parameters.text),
        html: parameters.html === undefined ? undefined : String(parameters.html),
      });
      const bundle: Record<string, string | string[]> = {
        messageId: info.messageId,
        accepted: info.accepted.map(String),
        rejected: info.rejected.map(String),
      };
      if (info.response) bundle.response = info.response;
      return { bundles: [bundle] };
    }),
  },
});
