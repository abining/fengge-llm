import nodemailer from 'nodemailer';

export function createEmailSender(config, { transport } = {}) {
  if (config.emailProvider === 'demo') {
    if (config.production) throw new Error('Demo email is forbidden in production');
    return async () => {};
  }
  if (config.emailProvider !== 'smtp') throw new Error('Unsupported email provider');
  // Creating a transport performs no network request. Only an explicit OTP request sends mail.
  const smtp = transport || nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    requireTLS: config.production || config.smtpRequireTLS,
    auth: { user: config.smtpUser, pass: config.smtpPassword },
    tls: { rejectUnauthorized: true },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return async ({ email, code, purpose }) => {
    const action = purpose === 'reset' ? '重置密码' : '注册账号';
    const result = await smtp.sendMail({
      from: config.smtpFrom,
      to: email,
      subject: `解答世间万物 · ${action}验证码`,
      text: `您正在${action}，验证码为：${code}\n\n验证码 5 分钟内有效，请勿透露给他人。如果这不是您的操作，请忽略本邮件。`,
    });
    if (result.rejected?.length || (Array.isArray(result.accepted) && !result.accepted.length)) throw new Error('SMTP rejected recipient');
  };
}
