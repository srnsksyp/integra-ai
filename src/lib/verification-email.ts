import type { EmailMessage } from "@/lib/email";

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!
  );

export function buildVerificationEmail({
  to,
  name,
  url,
}: {
  to: string;
  name: string;
  url: string;
}): EmailMessage {
  // The name is typed by whoever signed up, so keep it short and one line.
  const safeName = name.replace(/\s+/g, " ").slice(0, 60);
  const ignore =
    "If you did not create this account, ignore this email and do not open the link.";

  return {
    to,
    subject: "Verify your Integra.AI email address",
    text: `Hi ${safeName},\n\nVerify your email address to finish creating your account:\n${url}\n\nThe link expires in one hour. ${ignore}`,
    html: `<p>Hi ${escapeHtml(safeName)},</p><p><a href="${escapeHtml(url)}">Verify your email address</a> to finish creating your account.</p><p>The link expires in one hour. ${ignore}</p>`,
  };
}
