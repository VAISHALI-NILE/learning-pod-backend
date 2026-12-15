const nodemailer = require("nodemailer");
const { config } = require("../config/env");

let transport = null;
if (config.smtpUrl) {
  transport = nodemailer.createTransport(config.smtpUrl);
}

const outbox = []; // used by tests to read the last email

function mailConfigured() {
  return Boolean(transport);
}

async function sendMail({ to, subject, text }) {
  if (config.isTest) {
    outbox.push({ to, subject, text });
    return { delivered: false };
  }
  if (!transport) {
    // No email provider configured: in development print the message so the
    // flow can be exercised; in production nothing is sent (see README).
    if (!config.isProd) console.log(`[mail:dev] to=${to} subject=${subject}\n${text}`);
    else console.warn("[mail] SMTP_URL not configured; email not sent");
    return { delivered: false };
  }
  await transport.sendMail({ from: config.mailFrom, to, subject, text });
  return { delivered: true };
}

module.exports = { sendMail, mailConfigured, outbox };
